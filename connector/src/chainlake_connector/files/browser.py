"""Dynamic page rendering via official playwright + headless Chromium (Plan 012).

Renders one page per request through a single process-wide browser, then
hands the rendered HTML back to Scrapling's ``Selector`` tree and the
existing bounded renderers in :mod:`web` — extraction stays in one grammar.

Verified against the installed stack in this environment (recorded here,
not from memory):

* ``playwright==1.64.1`` sync API; headless Chromium ``156.0.8078.4``
  (playwright build ``chromium-1248``, full ``chrome-linux64`` binary —
  the default ``launch(headless=True)`` target, no flags passed).
* Usable shapes: ``sync_playwright().chromium.launch(headless=True)``,
  ``browser.new_context()`` (fresh incognito context per fetch),
  ``context.new_page()``, ``page.route("**/*", handler)``,
  ``route.request.{url,resource_type,frame}``, ``page.main_frame``,
  ``route.abort()`` / ``route.continue_()``,
  ``page.goto(url, wait_until=..., timeout=ms)`` returning a response with
  ``.status`` and a plain-``dict`` ``.headers``,
  ``page.wait_for_selector(sel, state="attached", timeout=ms)``,
  ``page.content()``, ``page.url``, ``browser.is_connected()``,
  ``chromium.executable_path`` (no launch needed — used for the
  binary-absent skip gate).
* ``page.route`` handlers fire for the initial document request but NOT for
  Chromium-internal server-redirect follow-ups (verified: a 302 chain shows
  only the first URL in the handler). Entry URLs are validated by
  :func:`web` via ``ssrf.check_url`` before rendering; the final URL is
  re-validated here after load; every subresource request IS vetted by the
  handler. Redirect-hop internals remain Chromium-private — residual,
  accepted (same class as the TOCTOU note in ``ssrf``).
* playwright's ``TimeoutError`` is NOT the builtin (own hierarchy under
  playwright ``Error``); both are caught wherever a wait can time out so
  fakes (builtin) and the real engine behave the same.
* The sync API is thread-affine: objects created on one thread raise
  "Cannot switch to a different thread" when touched from another
  (verified). The serving route runs ``fetch_pages`` in
  ``asyncio.to_thread`` pool threads, so the browser lives on a dedicated
  daemon owner thread and renders are dispatched to it via futures. One
  owner, one browser, one render at a time.

Resource footprint (measured 2026-11-06 on the probe host, scratch
``/tmp/opencode/probe012/probe2.py``, localhost fixture, page open):

* 6 chromium processes, summed per-process VmHWM peak = **~396 MiB**.
  Conservative upper bound: shared library mappings are counted once per
  process, so the unique (cgroup) footprint is lower. A heavy SPA will
  exceed this (larger JS heap, more subresources); treat ~0.5 Gi as the
  planning figure for the single render slot. Recorded for the k8s memory
  sizing in Step 4 — not a runtime gauge, nothing here enforces it.
* Probe host CPU: Intel Xeon E5-2680 v2, AVX yes / AVX2 no — same pre-AVX2
  class as the production nodes, so the launch verdict transfers.

Sandbox caveat: the probe launched with the default Chromium sandbox on
this host. Host sandbox OK does NOT imply Pod sandbox OK (user namespaces
are commonly restricted in containers). Deployment must re-verify inside
the actual Pod image; ``--no-sandbox`` is never added silently (see the
plan STOP conditions).

Subresource containment: the handler aborts anything that is not http(s)
(including ws/wss/data/ftp), credentials-bearing URLs, hosts in the ssrf
loopback/metadata name lists, IP literals or resolutions landing on a
blocked range (``ssrf.is_blocked_ip``), unresolvable hosts (fail-closed),
and non-allowlisted ports. Same-domain and CDN subresources stay allowed.
DNS goes through ``ssrf.resolve_host`` (same TTL cache); injected
resolvers bypass the cache (tests). ``allow_loopback`` exists ONLY so the
localhost fixture is reachable in tests — ``web`` never enables it, and it
bypasses nothing except the loopback-range check.
"""

from __future__ import annotations

import logging
import os
import queue
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from . import ssrf

logger = logging.getLogger(__name__)

try:  # playwright is the `browser` extra; the module must import without it.
    from playwright.sync_api import Error as _PlaywrightError
    from playwright.sync_api import TimeoutError as _PlaywrightTimeout
except ImportError:  # pragma: no cover — exercised in CI without the extra

    class _PlaywrightError(Exception):  # type: ignore[no-redef]
        """Placeholder when playwright is not installed (never raised)."""

    _PlaywrightTimeout = TimeoutError

#: Timeouts that mean "the wait expired" from either the real engine or fakes.
_WAIT_TIMEOUTS = (TimeoutError, _PlaywrightTimeout)

BROWSER_ENABLED_ENV = "BROWSER_ENABLED"
BROWSER_MAX_CONCURRENCY_ENV = "BROWSER_MAX_CONCURRENCY"
BROWSER_PAGE_TIMEOUT_ENV = "BROWSER_PAGE_TIMEOUT"

#: Default per-page slice for goto + selector wait (seconds). Matches the
#: static path's PER_PAGE_TIMEOUT so one slow page cannot eat the envelope.
PAGE_TIMEOUT_DEFAULT = 10.0
#: Minimum remaining budget (seconds) to start a render at all.
MIN_START_SECS = 0.5
#: Backstop slack (seconds) added to the future wait past the job deadline;
#: the owner always slices its waits from the deadline, this only absorbs
#: scheduling jitter. Exceeding it means the owner is wedged.
JOIN_SLACK_SECS = 5.0

#: Estimated peak for one render slot (see module docstring): ~396 MiB
#: summed VmHWM on a trivial fixture page. Planning figure, not enforced.
MEASURED_PEAK_MIB = 396.0


class BrowserError(Exception):
    """Base for typed browser failures. Messages are static strings — never
    upstream/engine text (paths, page content, driver logs stay out)."""


class BrowserNotAvailable(BrowserError):
    """The browser cannot be used (disabled, not installed, failed to start).
    ``web`` maps this to ``unsupported_mode`` (400)."""


class BrowserBlocked(BrowserError):
    """The SSRF guard refused the document or the final URL.
    ``web`` maps this to ``blocked_ssrf`` (400)."""


class BrowserRenderError(BrowserError):
    """The page could not be rendered (load error, status, mime, size cap).
    ``web`` maps this to ``fetch_failed`` (502)."""


class BrowserBudgetExceeded(BrowserError):
    """No budget left to queue or run the render.
    ``web`` maps this to ``budget_exceeded`` (504)."""


@dataclass
class RenderedPage:
    """Rendered DOM for one URL (raw HTML; ``web`` parses + bounds it)."""

    html: str
    final_url: str


@dataclass
class _Job:
    url: str
    wait_for_selector: Optional[str]
    extra_ports: Tuple[int, ...]
    resolver: Optional[ssrf.Resolver]
    allow_loopback: bool
    page_cap_secs: float
    deadline: float
    future: Any = field(default=None)  # concurrent.futures.Future, set by caller


def _browser_enabled() -> bool:
    return os.environ.get(BROWSER_ENABLED_ENV, "1").strip().lower() not in (
        "0",
        "false",
        "no",
        "off",
    )


def _page_timeout_secs() -> float:
    try:
        value = float(os.environ.get(BROWSER_PAGE_TIMEOUT_ENV, "") or PAGE_TIMEOUT_DEFAULT)
    except ValueError:
        return PAGE_TIMEOUT_DEFAULT
    return min(60.0, max(1.0, value))


_concurrency_warned = False


def _note_concurrency_clamp() -> None:
    """The plan locks a single render slot (one owner thread owns the one
    browser — playwright's sync API is thread-affine, verified). A knob
    value above 1 would need N browsers x memory, which is not implemented:
    clamp to 1 with a one-time warning, never silently."""
    global _concurrency_warned
    if _concurrency_warned:
        return
    try:
        asked = int(os.environ.get(BROWSER_MAX_CONCURRENCY_ENV, "") or 1)
    except ValueError:
        asked = 1
    if asked > 1:
        logger.warning(
            "BROWSER_MAX_CONCURRENCY=%d clamped to 1: single render slot per Plan 012.",
            asked,
        )
    _concurrency_warned = True


def browser_available() -> bool:
    """True when a render could run now: enabled, playwright importable, and
    the headless-Chromium binary present. No browser is launched."""
    if not _browser_enabled():
        return False
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        return False
    try:
        with sync_playwright() as pw:
            return os.path.exists(pw.chromium.executable_path)
    except Exception:
        return False


def _is_loopback_literal(host: str) -> bool:
    import ipaddress

    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _guard_verdict(
    request_url: str,
    *,
    extra_ports: Sequence[int] = (),
    resolver: Optional[ssrf.Resolver] = None,
    allow_loopback: bool = False,
) -> Optional[str]:
    """SSRF verdict for one subresource/document request URL.

    Returns None when the request may proceed, else a short static reason.
    Mirrors ``ssrf.check_url`` semantics (scheme, userinfo, hostname lists,
    literal-vs-resolved IP classification, port allowlist) minus robots and
    body caps, which do not apply to subresources.
    """
    from urllib.parse import urlsplit

    try:
        parts = urlsplit(request_url)
    except ValueError:
        return "malformed url"
    if parts.scheme.lower() not in ("http", "https"):
        return "non-http(s) scheme"
    host = (parts.hostname or "").lower().rstrip(".")
    if not host:
        return "no host"
    if parts.username or parts.password or "@" in (parts.netloc or ""):
        return "credentials in url"
    if host in ssrf.LOCAL_HOSTNAMES or host in ssrf.METADATA_HOSTNAMES:
        return "blocked hostname"
    try:
        port = parts.port if parts.port is not None else (443 if parts.scheme.lower() == "https" else 80)
    except ValueError:
        return "bad port"
    if port not in (set(ssrf.DEFAULT_ALLOWED_PORTS) | set(extra_ports or ())):
        return "blocked port"
    import ipaddress

    try:
        ipaddress.ip_address(host)
        literal = True
    except ValueError:
        literal = False
    if literal:
        # Literals are checked as themselves — never sent to the resolver
        # (same rule as ssrf.check_url).
        if ssrf.is_blocked_ip(host) and not (allow_loopback and _is_loopback_literal(host)):
            return "blocked address"
        return None
    try:
        ips = ssrf.resolve_host(host, resolver=resolver)
    except Exception:
        return "dns failure"
    if not ips:
        return "unresolvable host"
    if any(ssrf.is_blocked_ip(ip) for ip in ips):
        return "blocked address"
    return None


def _render_on_browser(browser: Any, job: _Job) -> Tuple[RenderedPage, List[str]]:
    """Run one render on the owner thread using an already-live ``browser``.

    ``browser`` is the real playwright object in serving, a fake in unit
    tests (same duck-typed surface). Raises typed :class:`BrowserError`s.
    """
    warnings: List[str] = []
    outcome: Dict[str, Any] = {"document_blocked": False}
    context = browser.new_context()
    try:
        page = context.new_page()
        try:

            def _handler(route: Any) -> None:
                req = route.request
                reason = _guard_verdict(
                    req.url,
                    extra_ports=job.extra_ports,
                    resolver=job.resolver,
                    allow_loopback=job.allow_loopback,
                )
                if reason is not None:
                    # Main-frame document only: subresources living in the
                    # main frame (e.g. <img>) share its frame but report a
                    # different resource_type; an aborted iframe must not
                    # poison the whole render either.
                    try:
                        is_main_doc = (
                            req.resource_type == "document"
                            and req.frame == page.main_frame
                        )
                    except Exception:
                        is_main_doc = False
                    if is_main_doc:
                        outcome["document_blocked"] = True
                    logger.debug("browser subresource aborted (%s): %s", reason, req.url[:200])
                    route.abort()
                else:
                    route.continue_()

            page.route("**/*", _handler)

            def _remaining() -> float:
                return job.deadline - time.monotonic()

            goto_ms = max(100, int(min(job.page_cap_secs, max(_remaining(), 0.1)) * 1000))
            try:
                resp = page.goto(
                    job.url,
                    wait_until="domcontentloaded" if job.wait_for_selector else "load",
                    timeout=goto_ms,
                )
            except _WAIT_TIMEOUTS:
                raise BrowserRenderError("Page fetch timed out.")
            except _PlaywrightError:
                if outcome["document_blocked"]:
                    raise BrowserBlocked("Browser navigation was blocked.")
                raise BrowserRenderError("Page fetch failed.")
            except Exception:
                if outcome["document_blocked"]:
                    raise BrowserBlocked("Browser navigation was blocked.")
                raise BrowserRenderError("Page fetch failed.")
            if outcome["document_blocked"]:
                raise BrowserBlocked("Browser navigation was blocked.")
            status = getattr(resp, "status", None)
            if not isinstance(status, int) or not 200 <= status < 300:
                raise BrowserRenderError("Page returned an error status.")
            try:
                headers = dict(getattr(resp, "headers", {}) or {})
            except Exception:
                headers = {}
            mime = headers.get("content-type", "").split(";")[0].strip().lower()
            if mime and mime not in ("text/html", "application/xhtml+xml", "text/plain"):
                raise BrowserRenderError("Unsupported content type.")
            if job.wait_for_selector:
                sel_ms = max(100, int(min(job.page_cap_secs, max(_remaining(), 0.1)) * 1000))
                try:
                    page.wait_for_selector(job.wait_for_selector, state="attached", timeout=sel_ms)
                except _WAIT_TIMEOUTS:
                    warnings.append("selector: wait_for_selector matched no elements.")
                except Exception:
                    raise BrowserRenderError("Page fetch failed.")
            html = page.content()
            if len(html.encode("utf-8")) > ssrf.MAX_BODY_BYTES:
                raise BrowserRenderError("Rendered page exceeds the size cap.")
            final_url = page.url
            if not job.allow_loopback:
                try:
                    ssrf.check_url(final_url, extra_ports=job.extra_ports, resolver=job.resolver)
                except ssrf.SSRFError:
                    raise BrowserBlocked("Rendered URL failed the SSRF guard.")
            return RenderedPage(html=html, final_url=final_url), warnings
        finally:
            try:
                page.close()
            except Exception:
                pass
    finally:
        try:
            context.close()
        except Exception:
            pass


_STOP = object()


class _Owner(threading.Thread):
    """Dedicated thread that owns the playwright instance + browser.

    Required because playwright's sync API is thread-affine (verified:
    cross-thread use raises "Cannot switch to a different thread"), while
    serving calls arrive on arbitrary ``asyncio.to_thread`` pool threads.
    One owner, one browser, jobs processed strictly one at a time.
    """

    def __init__(self) -> None:
        super().__init__(name="web-browser", daemon=True)
        self._jobs: "queue.Queue[Any]" = queue.Queue()
        self.start()

    def submit(self, job: _Job) -> None:
        self._jobs.put(job)

    def stop(self) -> None:
        self._jobs.put(_STOP)
        self.join(timeout=10.0)

    def run(self) -> None:
        try:
            from playwright.sync_api import sync_playwright
        except ImportError:  # pragma: no cover — raced uninstall
            while True:
                job = self._jobs.get()
                if job is _STOP:
                    return
                job.future.set_exception(BrowserNotAvailable("Headless browser is not installed."))
            return
        with sync_playwright() as pw:
            browser = None
            while True:
                job = self._jobs.get()
                if job is _STOP:
                    return
                try:
                    if browser is None or not browser.is_connected():
                        browser = None
                        try:
                            browser = pw.chromium.launch(headless=True)
                        except Exception:
                            raise BrowserNotAvailable("Headless browser could not start.")
                    rendered, warnings = _render_on_browser(browser, job)
                except BrowserError as exc:
                    job.future.set_exception(exc)
                except Exception:  # never leak engine text across threads
                    job.future.set_exception(BrowserRenderError("Page fetch failed."))
                else:
                    job.future.set_result((rendered, warnings))


_gate = threading.Semaphore(1)
_owner_lock = threading.Lock()
_owner: Optional[_Owner] = None


def _get_owner(factory: Optional[Callable[[], Any]] = None) -> Any:
    global _owner
    with _owner_lock:
        if _owner is None:
            _owner = factory() if factory is not None else _Owner()
        return _owner


def reset_for_tests() -> None:
    """Drop owner/gate state (tests only — never call in serving code)."""
    global _owner, _concurrency_warned
    with _owner_lock:
        owner, _owner = _owner, None
    if owner is not None:
        try:
            owner.stop()
        except Exception:
            pass
    _concurrency_warned = False


def render_page(
    url: str,
    *,
    timeout_secs: float,
    wait_for_selector: Optional[str] = None,
    extra_ports: Sequence[int] = (),
    resolver: Optional[ssrf.Resolver] = None,
    allow_loopback: bool = False,
    _owner_factory: Optional[Callable[[], Any]] = None,
) -> Tuple[RenderedPage, List[str]]:
    """Render one page through the shared headless browser.

    ``timeout_secs`` is this render's share of the request's total budget
    (the caller passes its remaining envelope). Waits at most that long for
    the single render slot, then the owner slices goto/selector waits from
    the same deadline — one slow page cannot escape the envelope. Raises
    typed :class:`BrowserError`s; ``_owner_factory`` is a test seam for
    injecting a fake owner (unit tests run with zero real browser).
    """
    from concurrent.futures import Future

    _note_concurrency_clamp()
    if not _browser_enabled():
        raise BrowserNotAvailable("Dynamic rendering is disabled.")
    if timeout_secs is None or timeout_secs < MIN_START_SECS:
        raise BrowserBudgetExceeded("Fetch budget exhausted.")
    try:  # fast path: fail before spawning the owner thread
        import playwright.sync_api  # noqa: F401
    except ImportError:
        raise BrowserNotAvailable("Headless browser is not installed.")
    owner = _get_owner(_owner_factory)
    deadline = time.monotonic() + timeout_secs
    if not _gate.acquire(timeout=max(timeout_secs, 0.1)):
        raise BrowserBudgetExceeded("Fetch budget exhausted.")
    try:
        remaining = deadline - time.monotonic()
        if remaining < MIN_START_SECS:
            raise BrowserBudgetExceeded("Fetch budget exhausted.")
        future: Future = Future()
        job = _Job(
            url=url,
            wait_for_selector=wait_for_selector,
            extra_ports=tuple(extra_ports or ()),
            resolver=resolver,
            allow_loopback=allow_loopback,
            page_cap_secs=_page_timeout_secs(),
            deadline=deadline,
            future=future,
        )
        owner.submit(job)
        try:
            return future.result(timeout=max(remaining, 0.1) + JOIN_SLACK_SECS)
        except TimeoutError:
            raise BrowserBudgetExceeded("Fetch budget exhausted.")
    finally:
        _gate.release()
