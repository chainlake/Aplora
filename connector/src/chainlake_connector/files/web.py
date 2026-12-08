"""Stateless web fetch (Plan 008 static + Plan 012 dynamic opt-in).

Static path: no browser (see below). Dynamic path (``mode='dynamic'`` or a
single ``auto`` escalation on a JS app shell): one headless-Chromium render
of the seed page via :mod:`browser`, then the same Scrapling ``Selector``
tree + bounded renderers. The module stays stateless — no pooling, no
crawl jobs; at most one browser render per request, always inside the
shared 45 s envelope.

Verified against the installed ``scrapling==0.5.1`` (recorded here, not
from memory):

* ``Response`` subclasses the lxml-based ``Selector``, so static parsing
  works without any browser — ``Selector(content=<bytes>, url=...)``,
  ``.css("a::attr(href)")`` (list of strings), ``.css("h1::text").get()``
  (first string), ``row.css("th::text, td::text")`` (cell strings),
  ``el.tag`` / ``str(el.html_content)`` for rendering.
* ``Fetcher`` (the static transport) is NOT usable with the base install:
  ``scrapling.fetchers.requests`` → ``engines/static.py`` →
  ``toolbelt/convertor.py`` hard-imports ``curl_cffi`` AND ``patchright``
  at module import time, both from the ``fetchers`` extra — which also
  drags in playwright/patchright/browserforge (a browser stack, out of
  scope for this service). ``Fetcher`` also reads the whole body into
  memory with no streaming hook, so the SSRF body cap could only be
  enforced post-hoc.
* ``Response.markdown()`` requires ``markdownify`` (the ``rag`` extra).

Therefore: transport is ``httpx`` (streaming reads for a precise body
cap, redirects disabled so every hop is re-validated by ``ssrf.check_url``;
``httpx`` moved to runtime deps) and extraction is Scrapling's
``Selector`` tree plus small bounded renderers of our own (headings,
paragraphs, lists, code, quotes, GitHub-syntax tables). Plain-Python
extraction is explicitly allowed by the plan; this is not a shim around a
missing browser. Plan 012 adds one opt-in browser path (official
playwright + headless Chromium in :mod:`browser`, seed page only, once per
request): the rendered HTML is fed back into the same ``Selector`` tree
and renderers, so extraction stays in one grammar.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from urllib.parse import urljoin, urlsplit

from . import ssrf
from . import browser as browser_module
from .ssrf import USER_AGENT, check_url, is_allowed_by_robots, parse_robots_txt, resolve_redirect_url

FETCH_MODES = ("auto", "static", "dynamic")
EXTRACT_ITEMS = frozenset({"markdown", "tables", "links"})

#: Per-page transport timeout (seconds). Small enough that the worst case
#: (max_pages pages each timing out) still fits the total budget.
PER_PAGE_TIMEOUT = 10.0
#: Total wall-clock budget for one request (seconds). Fits the gateway's
#: 60 s parse timeout with headroom. Never raised without lowering caps —
#: see the STOP conditions in the plan.
TOTAL_BUDGET = 45.0
#: Minimum remaining budget (seconds) to start another fetch; below this we
#: stop crawling instead of issuing a request that cannot usefully finish.
MIN_REMAINING = 1.0
#: Redirect hops followed per page (each hop re-validated by the SSRF guard).
MAX_REDIRECT_HOPS = 5
#: Robots.txt fetch timeout (seconds); failures fail open.
ROBOTS_TIMEOUT = 5.0

MAX_TABLES_PER_PAGE = 20
MAX_TABLE_ROWS = 100
MAX_TABLE_COLS = 20
MAX_CELL_CHARS = 500
MAX_MARKDOWN_CHARS_PER_PAGE = 50_000
MAX_MARKDOWN_TOTAL = 200_000
MAX_LINKS_TOTAL = 500
MAX_TITLE_CHARS = 500
#: Anchors rewritten as [text](url) per page; the rest render as plain text.
MAX_MD_LINKS_PER_PAGE = 200

_ERROR_STATUSES_NOTE = "page returned an error status"

_ERROR_CODES = frozenset(
    {"fetch_failed", "blocked_robots", "blocked_ssrf", "unsupported_mode", "budget_exceeded"}
)


class WebFetchError(Exception):
    """Stable, caller-safe fetch failure. ``code`` is one of the contract
    error strings; ``message`` never echoes upstream content."""

    def __init__(self, code: str, message: str) -> None:
        if code not in _ERROR_CODES and code != "invalid_request":
            raise ValueError(f"unknown web fetch error code: {code!r}")
        super().__init__(message)
        self.code = code


@dataclass
class TransportResponse:
    status: int
    headers: Dict[str, str]
    body: bytes


#: (url, timeout_secs) -> response. Redirects MUST be disabled in the
#: transport: the crawl loop follows them hop-by-hop through the SSRF guard.
Transport = Callable[[str, float], TransportResponse]


def build_transport() -> Transport:
    """httpx streaming transport: no redirects, precise body-cap enforcement."""

    def fetch(url: str, timeout: float) -> TransportResponse:
        import httpx

        try:
            with httpx.Client(follow_redirects=False) as client:
                with client.stream(
                    "GET", url, headers={"User-Agent": USER_AGENT}, timeout=max(timeout, 0.1)
                ) as resp:
                    chunks: List[bytes] = []
                    total = 0
                    for chunk in resp.iter_bytes(65536):
                        total += len(chunk)
                        if total > ssrf.MAX_BODY_BYTES:
                            # Stable refusal, no upstream text.
                            raise ssrf.SSRFError("Response body exceeds the size cap.")
                        chunks.append(chunk)
                    body = b"".join(chunks)
                    headers = {k.lower(): v for k, v in resp.headers.items()}
                    return TransportResponse(
                        status=resp.status_code, headers=headers, body=body
                    )
        except ssrf.SSRFError:
            raise
        except WebFetchError:
            raise
        except Exception as exc:
            if exc.__class__.__name__ in ("TimeoutException", "ConnectTimeout", "ReadTimeout"):
                raise WebFetchError("fetch_failed", "Page fetch timed out.")
            raise WebFetchError("fetch_failed", "Page fetch failed.")

    return fetch


def _load_selector_class():  # lazy: keeps the module importable w/o the web extra
    try:
        from scrapling.parser import Selector
    except ImportError as exc:
        raise RuntimeError(
            "Web fetch requires the 'web' extra (scrapling) to be installed."
        ) from exc
    return Selector


def _registrable_domain(url: str) -> Optional[str]:
    """eTLD+1 for same-domain link following; None when indeterminable
    (IP literals, unknown suffixes) — callers then require exact-host match."""
    try:
        from tld import get_fld
    except ImportError:
        return None
    try:
        return get_fld(url, fail_silently=True)
    except Exception:
        return None


def canonicalize_url(url: str) -> str:
    """Canonical form for dedupe/loop-guard: lowercase scheme+host, drop
    fragment, normalize default ports and empty paths."""
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower().rstrip(".")
    try:
        port = parts.port
    except ValueError:
        port = None
    default = 443 if scheme == "https" else 80
    netloc = host if port in (None, default) else f"{host}:{port}"
    path = parts.path or "/"
    query = f"?{parts.query}" if parts.query else ""
    auth = ""
    if parts.username:
        auth = parts.username + "@"  # unreachable post-guard; preserved, never fetched
    return f"{scheme}://{auth}{netloc}{path}{query}"


def _host_matches_allowed(host: str, allowed_domains: Sequence[str]) -> bool:
    host = host.lower().rstrip(".")
    for entry in allowed_domains:
        domain = entry.strip().lower().rstrip(".")
        if not domain:
            continue
        if host == domain or host.endswith("." + domain):
            return True
    return False


def _passes_patterns(url: str, includes: List[re.Pattern], excludes: List[re.Pattern]) -> bool:
    if includes and not any(p.search(url) for p in includes):
        return False
    return not any(p.search(url) for p in excludes)


def _compile_patterns(patterns: Sequence[str], *, name: str) -> List[re.Pattern]:
    compiled = []
    for pattern in patterns:
        try:
            compiled.append(re.compile(pattern))
        except re.error:
            raise ValueError(f"Invalid {name} pattern.")
    return compiled


def _check_selector_syntax(selector: str) -> None:
    if not selector or not selector.strip():
        raise ValueError("wait_for_selector must be a non-empty selector.")
    Selector = _load_selector_class()
    try:
        Selector(content=b"<html></html>", url="").css(selector)
    except Exception:
        raise ValueError("Invalid wait_for_selector.")


# ------------------------------------------------------------------
#  Dynamic rendering (Plan 012)
# ------------------------------------------------------------------

#: Script-bundle fingerprints for the JS-shell heuristic: only consulted
#: when the static result is otherwise empty, so server-rendered pages that
#: happen to ship a bundle never escalate.
_JS_BUNDLE_RE = re.compile(
    r"(react|vue|angular|next|nuxt|svelte|solid|preact|"
    r"chunk-[0-9a-f]+|bundle|app\.[0-9a-f]{6,}\.js|_next/static|/assets/index)",
    re.IGNORECASE,
)
_JS_REQUIRED_RE = re.compile(
    r"javascript|java\s*script|enable\s+js|js[-\s]?required", re.IGNORECASE
)


def _any_matches(page_sel: Any, css: str) -> bool:
    try:
        matched = page_sel.css(css)
    except Exception:
        return False
    try:
        return len(matched) > 0
    except TypeError:
        return False


def _looks_like_js_shell(page_sel: Any) -> Optional[str]:
    """Heuristic for "static fetch got an empty JS app shell".

    Returns a short reason when the DOM shows SPA-mount signals, else None.
    Only consulted when the static markdown AND tables are both empty, so
    server-rendered pages (which may also ship bundles) never escalate and
    plain-empty pages do not burn browser budget.
    """
    if _any_matches(page_sel, "#app, #root"):
        return "#app/#root mount node"
    try:
        noscripts = page_sel.css("noscript") or []
    except Exception:
        noscripts = []
    for node in noscripts:
        try:
            text = str(node.text)
        except Exception:
            continue
        if _JS_REQUIRED_RE.search(text or ""):
            return "noscript JS-required note"
    try:
        sources = page_sel.css("script::attr(src)") or []
    except Exception:
        sources = []
    for src in sources:
        try:
            if _JS_BUNDLE_RE.search(str(src)):
                return "framework bundle"
        except Exception:
            continue
    return None


def _map_browser_error(exc: Exception) -> WebFetchError:
    """Browser-typed error to stable contract error (no upstream text)."""
    if isinstance(exc, browser_module.BrowserNotAvailable):
        return WebFetchError(
            "unsupported_mode", "Dynamic rendering is unavailable in this version."
        )
    if isinstance(exc, browser_module.BrowserBudgetExceeded):
        return WebFetchError("budget_exceeded", "Fetch budget exhausted.")
    if isinstance(exc, browser_module.BrowserBlocked):
        return WebFetchError("blocked_ssrf", "Rendered URL failed the SSRF guard.")
    return WebFetchError("fetch_failed", "Page fetch failed.")


def _render_seed(
    url: str,
    *,
    remaining: float,
    wait_for_selector: Optional[str],
    extra_ports: Sequence[int],
    resolver: Any,
) -> Tuple[Any, List[str]]:
    """Render the seed page via the shared headless browser.

    The shared budget envelope is enforced from ``remaining``; raises
    :class:`WebFetchError` with stable codes. ``web`` calls this at most
    once per request (explicit ``dynamic`` seed, or one ``auto`` escalation).
    """
    try:
        return browser_module.render_page(
            url,
            timeout_secs=remaining,
            wait_for_selector=wait_for_selector,
            extra_ports=extra_ports,
            resolver=resolver,
        )
    except browser_module.BrowserError as exc:
        raise _map_browser_error(exc)


# ------------------------------------------------------------------
#  Robots
# ------------------------------------------------------------------


def _robots_allows(
    page_url: str,
    checked_host_key: str,
    cache: Dict[str, Any],
    transport: Transport,
    timeout: float,
    *,
    extra_ports: Sequence[int] = (),
    resolver: Any = None,
) -> bool:
    """Cached robots verdict for one page. Unfetchable robots.txt fails open."""
    if checked_host_key not in cache:
        parts = urlsplit(page_url)
        netloc = parts.netloc
        robots_url = f"{parts.scheme}://{netloc}/robots.txt"
        parser = None
        try:
            checked = check_url(robots_url, extra_ports=extra_ports, resolver=resolver)
            resp = transport(checked.url, timeout)
            if 200 <= resp.status < 300 and resp.body:
                parser = parse_robots_txt(resp.body[:65536], url=robots_url)
        except Exception:
            parser = None
        cache[checked_host_key] = parser
    return is_allowed_by_robots(cache[checked_host_key], user_agent=USER_AGENT, url=page_url)


# ------------------------------------------------------------------
#  Extraction
# ------------------------------------------------------------------


def _clean_text(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _inline_markdown(block_html: str, base_url: str, *, link_budget: int) -> Tuple[str, int]:
    """Render one block's inner HTML as inline markdown: anchors become
    [text](absolute-url) (http/https only, within budget), everything else
    is stripped to text. Regex-based and bounded — never a full parser."""
    used = 0

    def _anchor(match: re.Match) -> str:
        nonlocal used
        attrs, inner = match.group(1), match.group(2)
        href = re.search(r"""href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", attrs, re.IGNORECASE)
        raw = (href.group(1) or href.group(2) or href.group(3) or "") if href else ""
        text = _clean_text(re.sub(r"<[^>]+>", " ", inner))
        if not text:
            return " "
        if used >= link_budget or not raw or raw.startswith(("#", "javascript:", "mailto:", "tel:", "data:")):
            return text
        absolute = urljoin(base_url, raw.strip())
        try:
            scheme = urlsplit(absolute).scheme.lower()
        except ValueError:
            return text
        if scheme not in ("http", "https"):
            return text
        used += 1
        return f"[{text}]({absolute})"

    replaced = re.sub(
        r"<a\b([^>]*)>(.*?)</a>", _anchor, block_html, flags=re.IGNORECASE | re.DOTALL
    )
    # <br> and block separators inside inline content become spaces/newlines.
    replaced = re.sub(r"<br\s*/?>", "\n", replaced, flags=re.IGNORECASE)
    try:
        from w3lib.html import remove_tags, replace_entities

        text = replace_entities(remove_tags(replaced))
    except ImportError:  # pragma: no cover — w3lib ships with scrapling
        text = re.sub(r"<[^>]+>", " ", replaced)
    return _clean_text(text), used


def _extract_tables(page_sel: Any) -> Tuple[List[Dict[str, Any]], List[str], bool]:
    """(response tables, markdown snippets, truncated). Bounded and
    upstream-text-free in structure (cell text is content, returned as data)."""
    tables: List[Dict[str, Any]] = []
    snippets: List[str] = []
    truncated = False
    for table in list(page_sel.css("table"))[: MAX_TABLES_PER_PAGE + 1]:
        if len(tables) >= MAX_TABLES_PER_PAGE:
            truncated = True
            break
        rows = table.css("tr")
        if not rows:
            continue
        header_cells = rows[0].css("th")
        if header_cells:
            columns = [_clean_text(str(c.text))[:MAX_CELL_CHARS] for c in header_cells]
            data_rows = rows[1:]
        else:
            first = [_clean_text(str(c.text))[:MAX_CELL_CHARS] for c in rows[0].css("td")]
            if first and any(first):
                columns = first
                data_rows = rows[1:]
            else:
                columns = []
                data_rows = rows
        if not columns:
            width = 0
            for r in data_rows:
                width = max(width, len(r.css("td")))
            columns = [f"col{i + 1}" for i in range(min(width, MAX_TABLE_COLS))]
        columns = columns[:MAX_TABLE_COLS]
        out_rows: List[List[str]] = []
        for row in data_rows:
            if len(out_rows) >= MAX_TABLE_ROWS:
                truncated = True
                break
            cells = [_clean_text(str(c.text))[:MAX_CELL_CHARS] for c in row.css("td, th")]
            if not cells or not any(cells):
                continue
            cells = (cells + [""] * len(columns))[: len(columns)]
            out_rows.append(cells)
        if not columns and not out_rows:
            continue
        tables.append({"columns": columns, "rows": out_rows, "row_count": len(out_rows)})
        header = "| " + " | ".join(c.replace("|", "\\|") for c in columns) + " |"
        sep = "| " + " | ".join(["---"] * len(columns)) + " |"
        body = [
            "| " + " | ".join(c.replace("|", "\\|") for c in r) + " |" for r in out_rows
        ]
        snippets.append("\n".join([header, sep] + body))
    if len(list(page_sel.css("table"))[: MAX_TABLES_PER_PAGE + 1]) > MAX_TABLES_PER_PAGE:
        truncated = True
    return tables, snippets, truncated


def _extract_links(page_sel: Any, base_url: str) -> List[str]:
    """Absolute http(s) outlinks in document order, canonicalized + deduped."""
    seen: set[str] = set()
    links: List[str] = []
    for raw in page_sel.css("a::attr(href)"):
        try:
            href = str(raw).strip()
        except Exception:
            continue
        if not href or href.startswith(("#", "javascript:", "mailto:", "tel:", "data:")):
            continue
        try:
            absolute = urljoin(base_url, href)
            if urlsplit(absolute).scheme.lower() not in ("http", "https"):
                continue
            canonical = canonicalize_url(absolute)
        except (ValueError, AttributeError):
            continue
        if canonical not in seen:
            seen.add(canonical)
            links.append(canonical)
    return links


_BLOCK_TAGS = (
    "h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "pre", "blockquote", "hr", "table"
)


def _render_page_markdown(
    page_sel: Any, *, base_url: str, budget: int
) -> Tuple[str, List[str], bool]:
    """Render one page to markdown within ``budget`` chars. Returns
    (markdown, table_snippets_unused_separately, truncated). Table markdown
    is spliced inline at each table's position."""
    try:
        scope = (
            page_sel.css("main").first
            or page_sel.css("article").first
            or page_sel.css("body").first
            or page_sel
        )
    except Exception:
        scope = page_sel
    query = ".//" + " | .//".join(_BLOCK_TAGS)
    try:
        candidates = list(scope.xpath(query))
    except Exception:
        candidates = []
    blocks: List[str] = []
    used_chars = 0
    truncated = False
    link_budget = MAX_MD_LINKS_PER_PAGE

    def _push(text: str) -> bool:
        nonlocal used_chars
        if not text:
            return True
        room = budget - used_chars
        if room <= 0:
            return False
        if len(text) > room:
            blocks.append(text[:room])
            used_chars = budget
            return False
        blocks.append(text)
        used_chars += len(text) + 2
        return True

    for el in candidates:
        try:
            tag = (el.tag or "").lower()
        except Exception:
            continue
        # Nested blocks are rendered by their parent (li by ul/ol, rows by table).
        try:
            nested = bool(el.xpath("ancestor::ul | ancestor::ol | ancestor::table"))
        except Exception:
            nested = False
        if nested:
            continue
        try:
            html = str(el.html_content)
        except Exception:
            continue
        if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
            level = int(tag[1])
            text, link_budget_used = _inline_markdown(html, base_url, link_budget=link_budget)
            link_budget -= link_budget_used
            if not _push(f"{'#' * level} {text}"):
                truncated = True
                break
        elif tag == "hr":
            if not _push("---"):
                truncated = True
                break
        elif tag in ("ul", "ol"):
            items = []
            for i, li in enumerate(el.css("li")):
                try:
                    li_html = str(li.html_content)
                except Exception:
                    continue
                text, used = _inline_markdown(li_html, base_url, link_budget=link_budget)
                link_budget -= used
                if text:
                    bullet = f"{i + 1}." if tag == "ol" else "-"
                    items.append(f"{bullet} {text}")
            if not _push("\n".join(items)):
                truncated = True
                break
        elif tag == "pre":
            try:
                code = _clean_text(str(el.text))
            except Exception:
                code = ""
            if not _push(f"```\n{code[:2000]}\n```"):
                truncated = True
                break
        elif tag == "blockquote":
            text, used = _inline_markdown(html, base_url, link_budget=link_budget)
            link_budget -= used
            if not _push(f"> {text}"):
                truncated = True
                break
        elif tag == "table":
            _, snippets, _ = _extract_tables(el)
            snippet = snippets[0] if snippets else ""
            if snippet and not _push(snippet):
                truncated = True
                break
        else:  # p and anything else paragraph-like
            text, used = _inline_markdown(html, base_url, link_budget=link_budget)
            link_budget -= used
            if not _push(text):
                truncated = True
                break
    return "\n\n".join(b for b in blocks if b).strip(), truncated


# ------------------------------------------------------------------
#  Crawl
# ------------------------------------------------------------------


def _fetch_with_redirects(
    start_url: str,
    *,
    transport: Transport,
    timeout: float,
    extra_ports: Sequence[int],
    resolver: Any,
) -> Tuple[str, TransportResponse]:
    """Fetch one page, following same-guard redirects manually. Returns the
    final URL and response. Every hop is re-validated by ``check_url``."""
    current = start_url
    for _ in range(MAX_REDIRECT_HOPS + 1):
        checked = check_url(current, extra_ports=extra_ports, resolver=resolver)
        # Plan 013: connect-time re-resolution — refuse when DNS moved
        # between the check above and this connect (blocked or unvetted
        # address). Raises SSRFError (blocked_ssrf); robots fetches
        # deliberately skip this (they fail open, so a refusal there would
        # be swallowed with zero security gain).
        ssrf.confirm_connect_targets(checked, resolver=resolver)
        resp = transport(checked.url, timeout)
        if resp.status in (301, 302, 303, 307, 308):
            location = resp.headers.get("location", "")
            nxt = resolve_redirect_url(current, location)
            if nxt is None:
                raise WebFetchError("fetch_failed", _ERROR_STATUSES_NOTE + ".")
            current = nxt
            continue
        return current, resp
    raise WebFetchError("fetch_failed", "Too many redirects.")


def _page_content_type(resp: TransportResponse) -> str:
    raw = resp.headers.get("content-type", "")
    return raw.split(";")[0].strip().lower()


def fetch_pages(
    url: str,
    *,
    mode: str = "auto",
    max_pages: int = 1,
    max_depth: int = 0,
    allowed_domains: Sequence[str] = (),
    include_patterns: Sequence[str] = (),
    exclude_patterns: Sequence[str] = (),
    wait_for_selector: Optional[str] = None,
    extract: Sequence[str] = ("markdown", "tables", "links"),
    include_links: bool = True,
    include_tables: bool = True,
    extra_ports: Sequence[int] = (),
    transport: Optional[Transport] = None,
    clock: Optional[Callable[[], float]] = None,
    dns_resolver: Any = None,
) -> Dict[str, Any]:
    """Fetch up to ``max_pages`` static pages starting at ``url``.

    Pure orchestration over an injectable ``transport`` (tests pass fakes;
    production uses :func:`build_transport`). Stateless: no shared sessions,
    no persistence. Raises :class:`WebFetchError` (stable codes) for seed
    failures; child-page failures become ``warnings`` entries with partial
    results.
    """
    normalized_mode = (mode or "").lower()
    if normalized_mode not in FETCH_MODES:
        raise WebFetchError(
            "unsupported_mode", "Only auto, static, or dynamic fetching is supported."
        )
    if not 1 <= int(max_pages) <= 20:
        raise ValueError("max_pages must be between 1 and 20.")
    if not 0 <= int(max_depth) <= 2:
        raise ValueError("max_depth must be between 0 and 2.")
    want = set(extract or ())
    unknown = want - EXTRACT_ITEMS
    if unknown:
        raise ValueError("Unknown extract item.")
    includes = _compile_patterns(include_patterns, name="include_patterns")
    excludes = _compile_patterns(exclude_patterns, name="exclude_patterns")
    if wait_for_selector is not None:
        _check_selector_syntax(wait_for_selector)

    seed = check_url(url, extra_ports=extra_ports, resolver=dns_resolver)
    carry = transport or build_transport()
    now = clock or time.monotonic
    deadline = now() + TOTAL_BUDGET

    def _remaining() -> float:
        return deadline - now()

    robots_cache: Dict[str, Any] = {}
    seed_key = f"{seed.scheme}://{seed.host}:{seed.port}"
    if not _robots_allows(
        seed.url, seed_key, robots_cache, carry, min(ROBOTS_TIMEOUT, PER_PAGE_TIMEOUT),
        extra_ports=extra_ports, resolver=dns_resolver,
    ):
        raise WebFetchError("blocked_robots", "Seed URL is disallowed by robots.txt.")

    want_markdown = "markdown" in want
    want_tables = "tables" in want and include_tables
    want_links = "links" in want and include_links

    seed_fld = _registrable_domain(seed.url)
    visited: set[str] = set()
    queue: List[Tuple[str, int]] = [(seed.url, 0)]
    markdown_parts: List[str] = []
    markdown_used = 0
    markdown_truncated = False
    tables: List[Dict[str, Any]] = []
    links: List[str] = []
    warnings: List[str] = []
    pages_fetched = 0
    pages_failed = 0
    final_url = seed.url
    title = ""
    first_page = True
    fetch_mode = "static"
    escalated = False
    browser_ok: Optional[bool] = None

    def _browser_ready() -> bool:
        nonlocal browser_ok
        if browser_ok is None:
            browser_ok = browser_module.browser_available()
        return browser_ok

    while queue and pages_fetched < max_pages:
        if _remaining() < MIN_REMAINING:
            if pages_fetched == 0:
                raise WebFetchError("budget_exceeded", "Fetch budget exhausted.")
            warnings.append(f"budget_exceeded: stopped after {pages_fetched} page(s).")
            break
        page_url, depth = queue.pop(0)
        canonical = canonicalize_url(page_url)
        if canonical in visited:
            continue
        visited.add(canonical)
        try:
            if _remaining() < MIN_REMAINING:
                raise WebFetchError("budget_exceeded", "Fetch budget exhausted.")
            page_timeout = min(PER_PAGE_TIMEOUT, max(_remaining(), 0.1))
            from_dynamic = first_page and normalized_mode == "dynamic"
            if from_dynamic:
                # Explicit dynamic seed: render instead of static-fetching.
                # Followed pages stay static (one render per request).
                rendered, render_warnings = _render_seed(
                    page_url,
                    remaining=_remaining(),
                    wait_for_selector=wait_for_selector,
                    extra_ports=extra_ports,
                    resolver=dns_resolver,
                )
                fetched_url = rendered.final_url
                if first_page:
                    final_url = fetched_url
                warnings.extend(render_warnings)
                warnings.append(
                    "dynamic: seed rendered via headless Chromium (mode='dynamic')."
                )
                host_key = f"{urlsplit(fetched_url).scheme}://{urlsplit(fetched_url).hostname}:{urlsplit(fetched_url).port or ''}"
                if not _robots_allows(
                    fetched_url, host_key, robots_cache, carry, min(ROBOTS_TIMEOUT, page_timeout),
                    extra_ports=extra_ports, resolver=dns_resolver,
                ):
                    raise WebFetchError("blocked_robots", "Seed URL is disallowed by robots.txt.")
                Selector = _load_selector_class()
                try:
                    page_sel = Selector(
                        content=rendered.html.encode("utf-8"), url=fetched_url
                    )
                except Exception:
                    raise WebFetchError("fetch_failed", "Page could not be parsed.")
                fetch_mode = "dynamic"
            else:
                fetched_url, resp = _fetch_with_redirects(
                    page_url,
                    transport=carry,
                    timeout=page_timeout,
                    extra_ports=extra_ports,
                    resolver=dns_resolver,
                )
                if first_page:
                    final_url = fetched_url
                if not 200 <= resp.status < 300:
                    raise WebFetchError("fetch_failed", _ERROR_STATUSES_NOTE + ".")
                mime = _page_content_type(resp)
                if mime and mime not in ("text/html", "application/xhtml+xml", "text/plain"):
                    raise WebFetchError("fetch_failed", "Unsupported content type.")
                host_key = f"{urlsplit(fetched_url).scheme}://{urlsplit(fetched_url).hostname}:{urlsplit(fetched_url).port or ''}"
                if not _robots_allows(
                    fetched_url, host_key, robots_cache, carry, min(ROBOTS_TIMEOUT, page_timeout),
                    extra_ports=extra_ports, resolver=dns_resolver,
                ):
                    warnings.append(f"blocked_robots: skipped {canonicalize_url(fetched_url)}")
                    pages_failed += 1
                    continue
                Selector = _load_selector_class()
                try:
                    page_sel = Selector(content=resp.body, url=fetched_url)
                except Exception:
                    raise WebFetchError("fetch_failed", "Page could not be parsed.")
            if first_page:
                try:
                    raw_title = page_sel.css("title::text").get() or ""
                except Exception:
                    raw_title = ""
                title = _clean_text(str(raw_title))[:MAX_TITLE_CHARS]
                # On the static path the selector is a presence check only;
                # on the dynamic path the browser already waited for real
                # (a miss is recorded in the render warnings instead).
                if wait_for_selector is not None and not from_dynamic:
                    try:
                        matched = page_sel.css(wait_for_selector)
                        is_empty = (not matched) or (
                            hasattr(matched, "__len__") and len(matched) == 0
                        )
                    except Exception:
                        raise ValueError("Invalid wait_for_selector.")
                    if is_empty:
                        warnings.append("selector: wait_for_selector matched no elements.")
            page_md = ""
            if want_markdown and markdown_used < MAX_MARKDOWN_TOTAL:
                page_md, page_truncated = _render_page_markdown(
                    page_sel, base_url=fetched_url, budget=MAX_MARKDOWN_CHARS_PER_PAGE
                )
                room = MAX_MARKDOWN_TOTAL - markdown_used
                if len(page_md) > room:
                    page_md = page_md[:room]
                    page_truncated = True
                if page_md:
                    markdown_parts.append(page_md)
                    markdown_used += len(page_md)
                if page_truncated:
                    markdown_truncated = True
                    warnings.append(f"truncated: markdown capped for {canonical}")
            page_tables: List[Dict[str, Any]] = []
            if want_tables:
                page_tables, _, tables_truncated = _extract_tables(page_sel)
                tables.extend(page_tables)
                if tables_truncated:
                    warnings.append(f"truncated: tables capped for {canonical}")
            page_links = _extract_links(page_sel, fetched_url) if want_links else []
            links_dropped = False
            for link in page_links:
                if link in links:
                    continue
                if len(links) >= MAX_LINKS_TOTAL:
                    links_dropped = True
                    continue
                links.append(link)
            if links_dropped and not any(w.startswith("truncated: links") for w in warnings):
                warnings.append("truncated: links capped.")
            # Plan 012 auto-escalation: the static seed came back empty but
            # shows JS app-shell signals — render it once via the browser.
            # Seed only, once per request; failures stay warnings (the static
            # result is kept), never errors. Shell links already accumulated
            # above are replaced with the rendered DOM's links.
            shell_reason = (
                _looks_like_js_shell(page_sel)
                if (
                    first_page
                    and normalized_mode == "auto"
                    and not escalated
                    and not page_md
                    and not page_tables
                )
                else None
            )
            if shell_reason is not None:
                escalated = True
                links_before = len(links)
                if not _browser_ready():
                    warnings.append("dynamic: browser unavailable, static result kept.")
                else:
                    # Lenient by design: call render_page directly (not the
                    # _render_seed mapper — its WebFetchError mapping is for
                    # the explicit-dynamic path, which must raise).
                    try:
                        rendered, render_warnings = browser_module.render_page(
                            page_url,
                            timeout_secs=_remaining(),
                            wait_for_selector=wait_for_selector,
                            extra_ports=extra_ports,
                            resolver=dns_resolver,
                        )
                    except browser_module.BrowserError:
                        warnings.append("dynamic: render failed, static result kept.")
                    else:
                        try:
                            page_sel = Selector(
                                content=rendered.html.encode("utf-8"),
                                url=rendered.final_url,
                            )
                        except Exception:
                            warnings.append("dynamic: render failed, static result kept.")
                        else:
                            final_url = rendered.final_url
                            fetched_url = rendered.final_url
                            try:
                                raw_title = page_sel.css("title::text").get() or ""
                            except Exception:
                                raw_title = ""
                            title = _clean_text(str(raw_title))[:MAX_TITLE_CHARS]
                            page_md, page_truncated = _render_page_markdown(
                                page_sel,
                                base_url=rendered.final_url,
                                budget=MAX_MARKDOWN_CHARS_PER_PAGE,
                            )
                            room = MAX_MARKDOWN_TOTAL - markdown_used
                            if len(page_md) > room:
                                page_md = page_md[:room]
                                page_truncated = True
                            if page_md:
                                markdown_parts.append(page_md)
                                markdown_used += len(page_md)
                            if page_truncated:
                                markdown_truncated = True
                                warnings.append(
                                    f"truncated: markdown capped for {canonical}"
                                )
                            page_tables, _, tables_truncated = _extract_tables(page_sel)
                            tables.extend(page_tables)
                            if tables_truncated:
                                warnings.append(
                                    f"truncated: tables capped for {canonical}"
                                )
                            del links[links_before:]
                            page_links = (
                                _extract_links(page_sel, rendered.final_url)
                                if want_links
                                else []
                            )
                            links_dropped = False
                            for link in page_links:
                                if link in links:
                                    continue
                                if len(links) >= MAX_LINKS_TOTAL:
                                    links_dropped = True
                                    continue
                                links.append(link)
                            if links_dropped and not any(
                                w.startswith("truncated: links") for w in warnings
                            ):
                                warnings.append("truncated: links capped.")
                            warnings.append(
                                "dynamic: escalated static→dynamic for JS app shell "
                                f"({shell_reason})."
                            )
                            warnings.extend(render_warnings)
                            fetch_mode = "dynamic"
            # Enqueue followable links.
            if depth < max_depth and pages_fetched + len(queue) < max_pages:
                for link in page_links:
                    if pages_fetched + len(queue) >= max_pages:
                        break
                    link_canon = canonicalize_url(link)
                    if link_canon in visited or any(q == link for q, _ in queue):
                        continue
                    if not _passes_patterns(link, includes, excludes):
                        continue
                    try:
                        link_host = (urlsplit(link).hostname or "").lower()
                    except ValueError:
                        continue
                    if _host_matches_allowed(link_host, allowed_domains):
                        allowed = True
                    elif seed_fld is not None:
                        allowed = _registrable_domain(link) == seed_fld
                    else:
                        allowed = link_host == seed.host
                    if allowed:
                        queue.append((link, depth + 1))
            pages_fetched += 1
        except WebFetchError as exc:
            if first_page and pages_fetched == 0:
                raise
            tag = exc.code
            if tag in ("blocked_ssrf", "blocked_robots"):
                warnings.append(f"{tag}: skipped {canonical}")
            elif tag == "budget_exceeded":
                if pages_fetched == 0:
                    raise
                warnings.append(f"budget_exceeded: stopped after {pages_fetched} page(s).")
                break
            else:
                warnings.append(f"fetch_failed: skipped {canonical}")
            pages_failed += 1
        except ssrf.SSRFError:
            if first_page and pages_fetched == 0:
                raise
            warnings.append(f"blocked_ssrf: skipped {canonical}")
            pages_failed += 1
        except ValueError:
            raise
        except RuntimeError:
            # Missing optional 'web' extra (or another runtime fault) must
            # stay loud: never relabel it as an upstream fetch failure.
            raise
        except Exception:
            if first_page and pages_fetched == 0:
                raise WebFetchError("fetch_failed", "Page fetch failed.")
            warnings.append(f"fetch_failed: skipped {canonical}")
            pages_failed += 1
        finally:
            first_page = False

    markdown = "\n\n---\n\n".join(markdown_parts)[:MAX_MARKDOWN_TOTAL]
    return {
        "url": url,
        "final_url": final_url,
        "title": title,
        "fetch_mode": fetch_mode,
        "markdown": markdown,
        "tables": tables[: MAX_TABLES_PER_PAGE * max_pages],
        "links": links[:MAX_LINKS_TOTAL],
        "warnings": warnings,
        "pages_fetched": pages_fetched,
        "pages_failed": pages_failed,
    }
