"""Tests for the Plan-008 static web fetch. No live network: every test
injects a fake ``transport`` (and fake DNS/clock where needed). The default
httpx transport is never constructed here."""

from __future__ import annotations

import re
from typing import Dict, List, Optional, Tuple

import pytest

from chainlake_connector.files import ssrf as ssrf_module
from chainlake_connector.files import browser as browser_module
from chainlake_connector.files import web as web_module
from chainlake_connector.files.web import (
    TransportResponse,
    WebFetchError,
    canonicalize_url,
    fetch_pages,
)

PUBLIC_IP = "93.184.216.34"


def public_resolver(hostname: str) -> List[str]:
    return [PUBLIC_IP]


def html(title: str, body: str) -> bytes:
    return f"<html><head><title>{title}</title></head><body>{body}</body></html>".encode()


class FakeTransport:
    """URL-keyed fake. Values may be (status, headers, body) tuples, raw
    bytes (200 + text/html), or exceptions to raise."""

    def __init__(self, pages: Dict[str, object], *, clock=None, advance: float = 0.0):
        self.pages = pages
        self.calls: List[Tuple[str, float]] = []
        self.clock = clock
        self.advance = advance

    def __call__(self, url: str, timeout: float) -> TransportResponse:
        self.calls.append((url, timeout))
        if self.clock is not None:
            self.clock[0] += self.advance
        if url not in self.pages:
            return TransportResponse(status=404, headers={}, body=b"missing")
        spec = self.pages[url]
        if isinstance(spec, Exception):
            raise spec
        if isinstance(spec, bytes):
            return TransportResponse(
                status=200, headers={"content-type": "text/html"}, body=spec
            )
        status, headers, body = spec
        return TransportResponse(status=status, headers=headers, body=body)


class Clock:
    def __init__(self):
        self.t = [0.0]

    def __call__(self) -> float:
        return self.t[0]


HOME = html(
    "Home",
    '<h1>Hello</h1><p>Para <a href="/page2">two</a> and '
    '<a href="https://external.example/x">ext</a>.</p>'
    "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
)
PAGE2 = html("Second", "<p>Second page.</p>")


def base_pages(**overrides):
    pages = {
        "http://site.test/robots.txt": (404, {}, b""),
        "http://site.test/": HOME,
        "http://site.test/page2": PAGE2,
    }
    pages.update(overrides)
    return pages


def test_single_page_contract_shape():
    result = fetch_pages(
        "http://site.test/",
        transport=FakeTransport(base_pages()),
        dns_resolver=public_resolver,
    )
    assert result["url"] == "http://site.test/"
    assert result["final_url"] == "http://site.test/"
    assert result["title"] == "Home"
    assert result["fetch_mode"] == "static"
    assert "# Hello" in result["markdown"]
    assert "Para" in result["markdown"]
    assert "| A | B |" in result["markdown"]
    assert result["tables"] == [
        {"columns": ["A", "B"], "rows": [["1", "2"]], "row_count": 1}
    ]
    assert "http://site.test/page2" in result["links"]
    assert "https://external.example/x" in result["links"]
    assert result["warnings"] == []
    assert result["pages_fetched"] == 1
    assert result["pages_failed"] == 0


def test_multi_page_follows_same_domain_only():
    transport = FakeTransport(base_pages())
    result = fetch_pages(
        "http://site.test/",
        max_pages=5,
        max_depth=2,
        transport=transport,
        dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 2
    assert result["pages_failed"] == 0
    fetched = [u for u, _ in transport.calls if not u.endswith("robots.txt")]
    assert "https://external.example/x" not in fetched
    assert fetched.count("http://site.test/") == 1


def test_loop_guard_terminates():
    loop = html("A", '<a href="/b">b</a>')
    loop_b = html("B", '<a href="/a">a</a>')
    transport = FakeTransport(
        base_pages(**{"http://site.test/": loop, "http://site.test/a": loop, "http://site.test/b": loop_b})
    )
    result = fetch_pages(
        "http://site.test/a",
        max_pages=20,
        max_depth=2,
        transport=transport,
        dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 2
    assert result["pages_failed"] == 0


def test_depth_zero_does_not_follow():
    transport = FakeTransport(base_pages())
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=0, transport=transport,
        dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 1


def test_max_pages_cap_wins_over_depth():
    transport = FakeTransport(base_pages())
    result = fetch_pages(
        "http://site.test/", max_pages=1, max_depth=2, transport=transport,
        dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 1


def test_fragment_links_deduped_by_canonicalization():
    body = html("H", '<a href="/p">a</a><a href="/p#frag">b</a><a href="/p">c</a>')
    transport = FakeTransport(base_pages(**{"http://site.test/": body, "http://site.test/p": html("P", "<p>x</p>")}))
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=1, transport=transport,
        dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 2
    hits = [u for u, _ in transport.calls if u == "http://site.test/p"]
    assert len(hits) == 1
    assert canonicalize_url("HTTP://Site.TEST:80/p#frag") == "http://site.test/p"


def test_allowed_domains_opt_in():
    body = html("H", '<a href="http://allowed.test/x">y</a>')
    pages = base_pages(**{"http://site.test/": body, "http://allowed.test/x": html("Y", "<p>yes</p>")})
    strict = FakeTransport(dict(pages))
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=1, transport=strict,
        dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 1
    opened = FakeTransport(dict(pages))
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=1, allowed_domains=["allowed.test"],
        transport=opened, dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 2


def test_include_exclude_patterns():
    body = html("H", '<a href="/keep/a">a</a><a href="/skip/b">b</a>')
    pages = base_pages(
        **{
            "http://site.test/": body,
            "http://site.test/keep/a": html("A", "<p>a</p>"),
            "http://site.test/skip/b": html("B", "<p>b</p>"),
        }
    )
    transport = FakeTransport(pages)
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=1,
        include_patterns=[r"/keep/"], exclude_patterns=[r"/skip/"],
        transport=transport, dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 2
    assert not any(u == "http://site.test/skip/b" for u, _ in transport.calls)
    with pytest.raises(ValueError):
        fetch_pages("http://site.test/", include_patterns=["([bad"], transport=transport,
                    dns_resolver=public_resolver)


def test_seed_redirect_updates_final_url():
    pages = base_pages(
        **{"http://site.test/": (302, {"location": "/page2"}, b"")}
    )
    result = fetch_pages(
        "http://site.test/", transport=FakeTransport(pages), dns_resolver=public_resolver
    )
    assert result["final_url"] == "http://site.test/page2"
    assert result["title"] == "Second"


def test_redirect_to_blocked_host_refused_for_seed():
    pages = base_pages(
        **{"http://site.test/": (302, {"location": "http://169.254.169.254/x"}, b"")}
    )
    with pytest.raises(Exception) as exc_info:
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=public_resolver)
    assert getattr(exc_info.value, "CODE", getattr(exc_info.value, "code", "")) in (
        "blocked_ssrf", "fetch_failed",
    )


def test_redirect_escape_on_child_becomes_warning():
    child = html("C", "<p>c</p>")
    pages = base_pages(
        **{
            "http://site.test/page2": (302, {"location": "http://10.0.0.1/x"}, b""),
            "http://site.test/child": child,
        }
    )
    home = html("H", '<a href="/page2">p2</a><a href="/child">c</a>')
    pages["http://site.test/"] = home
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=1,
        transport=FakeTransport(pages), dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 2
    assert result["pages_failed"] == 1
    assert any(w.startswith("blocked_ssrf") for w in result["warnings"])


def test_too_many_redirects_is_stable():
    pages = base_pages(
        **{"http://site.test/": (302, {"location": "/loop"}, b""),
           "http://site.test/loop": (302, {"location": "/loop"}, b"")}
    )
    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=public_resolver)
    assert exc_info.value.code == "fetch_failed"
    assert "loop" not in str(exc_info.value)


def test_seed_500_is_fetch_failed_without_upstream_text():
    secret = b"<html><body>SECRET-UPSTREAM-TEXT</body></html>"
    pages = base_pages(**{"http://site.test/": (500, {"content-type": "text/html"}, secret)})
    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=public_resolver)
    assert exc_info.value.code == "fetch_failed"
    assert "SECRET-UPSTREAM-TEXT" not in str(exc_info.value)


def test_unsupported_content_type_on_seed():
    pages = base_pages(
        **{"http://site.test/": (200, {"content-type": "application/pdf"}, b"%PDF-1.4")}
    )
    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=public_resolver)
    assert exc_info.value.code == "fetch_failed"


def test_child_failure_is_warning_with_partial_results():
    pages = base_pages(**{"http://site.test/page2": (500, {}, b"nope")})
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=1,
        transport=FakeTransport(pages), dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 1
    assert result["pages_failed"] == 1
    assert result["title"] == "Home"
    assert any(w.startswith("fetch_failed") for w in result["warnings"])


@pytest.mark.parametrize("mode", ["stealth", "browser", ""])
def test_unsupported_modes_rejected(mode):
    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages("http://site.test/", mode=mode, transport=FakeTransport(base_pages()),
                    dns_resolver=public_resolver)
    assert exc_info.value.code == "unsupported_mode"


def test_seed_blocked_by_ssrf():
    with pytest.raises(ssrf_module.SSRFError):
        fetch_pages("http://127.0.0.1/", transport=FakeTransport({}),
                    dns_resolver=public_resolver)


def test_seed_disallowed_by_robots():
    pages = base_pages(
        **{"http://site.test/robots.txt": (200, {}, b"User-agent: *\nDisallow: /\n")}
    )
    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=public_resolver)
    assert exc_info.value.code == "blocked_robots"


def test_child_disallowed_by_robots_skipped():
    robots = (
        b"User-agent: *\nDisallow: /page2\n",
    )
    pages = base_pages(
        **{"http://site.test/robots.txt": (200, {"content-type": "text/plain"}, robots[0])}
    )
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=1,
        transport=FakeTransport(pages), dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 1
    assert result["pages_failed"] == 1
    assert any(w.startswith("blocked_robots") for w in result["warnings"])


def test_unfetchable_robots_fails_open():
    def boom(url: str, timeout: float):
        if url.endswith("/robots.txt"):
            raise WebFetchError("fetch_failed", "Page fetch failed.")
        return FakeTransport(base_pages())(url, timeout)

    result = fetch_pages("http://site.test/", transport=boom, dns_resolver=public_resolver)
    assert result["pages_fetched"] == 1


def test_table_row_cap_and_markdown_cap_warnings():
    rows = "".join(f"<tr><td>r{i}</td><td>v{i}</td></tr>" for i in range(150))
    big = html("Big", f"<table><tr><th>C1</th><th>C2</th></tr>{rows}</table>")
    long_para = "<p>" + ("word " * 60000) + "</p>"
    big = big.replace(b"</body>", (long_para).encode() + b"</body>")
    result = fetch_pages(
        "http://site.test/",
        transport=FakeTransport(base_pages(**{"http://site.test/": big})),
        dns_resolver=public_resolver,
    )
    assert result["tables"][0]["row_count"] == web_module.MAX_TABLE_ROWS
    assert len(result["markdown"]) <= web_module.MAX_MARKDOWN_TOTAL
    assert any(w.startswith("truncated:") for w in result["warnings"])


def test_links_cap_warning():
    anchors = "".join(f'<a href="/l{i}">l{i}</a>' for i in range(700))
    body = html("Many", anchors)
    result = fetch_pages(
        "http://site.test/",
        transport=FakeTransport(base_pages(**{"http://site.test/": body})),
        dns_resolver=public_resolver,
    )
    assert len(result["links"]) == web_module.MAX_LINKS_TOTAL
    assert any(w.startswith("truncated: links") for w in result["warnings"])


def test_budget_exhaustion_partial_and_fatal():
    clock = Clock()
    home = html("H", '<a href="/page2">p2</a>')
    robots_first = {"http://site.test/robots.txt": (404, {}, b"")}
    # Slow robots fetch consumes the whole budget before any page is fetched.
    slow = FakeTransport(
        {**robots_first, "http://site.test/": home, "http://site.test/page2": PAGE2},
        clock=clock.t, advance=web_module.TOTAL_BUDGET + 10,
    )
    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages("http://site.test/", max_pages=3, max_depth=1, transport=slow,
                    dns_resolver=public_resolver, clock=clock)
    assert exc_info.value.code == "budget_exceeded"

    # Budget dying mid-crawl returns partial results with a warning.
    clock2 = Clock()
    calls = {"n": 0}

    def flaky(url: str, timeout: float):
        calls["n"] += 1
        if calls["n"] > 2:  # seed + robots consumed; now time jumps
            clock2.t[0] += web_module.TOTAL_BUDGET + 10
        return FakeTransport(
            {**robots_first, "http://site.test/": home, "http://site.test/page2": PAGE2}
        )(url, timeout)

    result = fetch_pages(
        "http://site.test/", max_pages=3, max_depth=1, transport=flaky,
        dns_resolver=public_resolver, clock=clock2,
    )
    assert result["pages_fetched"] == 1
    assert any(w.startswith("budget_exceeded") for w in result["warnings"])


def test_extract_gating():
    result = fetch_pages(
        "http://site.test/", extract=["markdown"],
        transport=FakeTransport(base_pages()), dns_resolver=public_resolver,
    )
    assert result["markdown"] != ""
    assert result["tables"] == []
    assert result["links"] == []
    with pytest.raises(ValueError):
        fetch_pages("http://site.test/", extract=["screenshots"],
                    transport=FakeTransport(base_pages()), dns_resolver=public_resolver)


def test_wait_for_selector():
    transport = FakeTransport(base_pages())
    result = fetch_pages(
        "http://site.test/", wait_for_selector="h1",
        transport=transport, dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 1
    assert not any(w.startswith("selector:") for w in result["warnings"])
    result = fetch_pages(
        "http://site.test/", wait_for_selector=".js-rendered",
        transport=FakeTransport(base_pages()), dns_resolver=public_resolver,
    )
    assert any(w.startswith("selector:") for w in result["warnings"])
    with pytest.raises(ValueError):
        fetch_pages("http://site.test/", wait_for_selector="[[[bad",
                    transport=FakeTransport(base_pages()), dns_resolver=public_resolver)


def test_max_pages_and_depth_validated():
    transport = FakeTransport(base_pages())
    with pytest.raises(ValueError):
        fetch_pages("http://site.test/", max_pages=21, transport=transport,
                    dns_resolver=public_resolver)
    with pytest.raises(ValueError):
        fetch_pages("http://site.test/", max_depth=3, transport=transport,
                    dns_resolver=public_resolver)


def test_markdown_table_uses_github_syntax_and_escapes_pipes():
    body = html(
        "T",
        "<table><tr><td>a|b</td><td>c</td></tr><tr><td>1</td><td>2</td></tr></table>",
    )
    result = fetch_pages(
        "http://site.test/", transport=FakeTransport(base_pages(**{"http://site.test/": body})),
        dns_resolver=public_resolver,
    )
    assert result["tables"][0]["columns"] == ["a|b", "c"]
    assert "a\\|b" in result["markdown"]
    assert re.search(r"^\| --- \| --- \|$", result["markdown"], re.MULTILINE)


# ------------------------------------------------------------------
#  main.py route (direct calls, no TestClient — repo convention)
# ------------------------------------------------------------------

import chainlake_connector.main as main_module
from fastapi import HTTPException


def _route_transport(monkeypatch, pages):
    """Fake the network seam; keep the real DNS guard with a stub resolver."""
    monkeypatch.setattr(web_module, "build_transport", lambda: FakeTransport(pages))
    monkeypatch.setattr(ssrf_module, "default_resolver", lambda hostname: [PUBLIC_IP])
    ssrf_module.clear_dns_cache()


@pytest.mark.asyncio
async def test_route_success_shape(monkeypatch):
    _route_transport(monkeypatch, base_pages())
    result = await main_module.web_fetch(main_module.WebFetchRequest(url="http://site.test/"))
    assert result["title"] == "Home"
    assert result["fetch_mode"] == "static"
    assert result["pages_fetched"] == 1


@pytest.mark.asyncio
async def test_route_rejects_stealth_mode(monkeypatch):
    _route_transport(monkeypatch, base_pages())
    with pytest.raises(HTTPException) as exc_info:
        await main_module.web_fetch(
            main_module.WebFetchRequest(url="http://site.test/", mode="stealth")
        )
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail["code"] == "unsupported_mode"


@pytest.mark.asyncio
async def test_route_dynamic_mode_renders_seed(monkeypatch):
    _route_transport(monkeypatch, base_pages())
    monkeypatch.setattr(
        web_module.browser_module,
        "render_page",
        lambda url, **kwargs: (
            browser_module.RenderedPage(html=HOME.decode(), final_url=url),
            [],
        ),
    )
    result = await main_module.web_fetch(
        main_module.WebFetchRequest(url="http://site.test/", mode="dynamic")
    )
    assert result["fetch_mode"] == "dynamic"
    assert result["title"] == "Home"
    assert result["pages_fetched"] == 1


@pytest.mark.asyncio
async def test_route_blocks_ssrf_seed(monkeypatch):
    _route_transport(monkeypatch, {})
    with pytest.raises(HTTPException) as exc_info:
        await main_module.web_fetch(
            main_module.WebFetchRequest(url="http://169.254.169.254/latest")
        )
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail["code"] == "blocked_ssrf"


@pytest.mark.asyncio
async def test_route_seed_robots_disallowed_is_403(monkeypatch):
    pages = base_pages(
        **{"http://site.test/robots.txt": (200, {}, b"User-agent: *\nDisallow: /\n")}
    )
    _route_transport(monkeypatch, pages)
    with pytest.raises(HTTPException) as exc_info:
        await main_module.web_fetch(main_module.WebFetchRequest(url="http://site.test/"))
    assert exc_info.value.status_code == 403
    assert exc_info.value.detail["code"] == "blocked_robots"


def test_route_request_model_validation():
    import pydantic

    with pytest.raises(pydantic.ValidationError):
        main_module.WebFetchRequest(url="http://site.test/", max_pages=21)
    with pytest.raises(pydantic.ValidationError):
        main_module.WebFetchRequest(url="http://site.test/", max_depth=3)


def test_missing_web_extra_stays_loud(monkeypatch):
    def boom():
        raise RuntimeError("Web fetch requires the 'web' extra (scrapling) to be installed.")

    monkeypatch.setattr(web_module, "_load_selector_class", boom)
    # Selector syntax check runs before any fetch.
    with pytest.raises(RuntimeError):
        fetch_pages("http://site.test/", wait_for_selector="h1",
                    transport=FakeTransport(base_pages()), dns_resolver=public_resolver)
    # And a missing extra during parsing is never relabeled as fetch_failed.
    with pytest.raises(RuntimeError):
        fetch_pages("http://site.test/", transport=FakeTransport(base_pages()),
                    dns_resolver=public_resolver)


# ------------------------------------------------------------------
# Plan 011 adversarial matrix (all mocked — zero live network)
# ------------------------------------------------------------------

from chainlake_connector.files.web import _host_matches_allowed


def test_dns_rebinding_redirect_hop_blocked():
    """Seed resolves safe, but the same hostname flips to a private address
    on the redirect hop: the hop check must refuse it, and the rebound
    address must never be handed to the transport."""
    calls = {"n": 0}

    def flipflop(hostname: str) -> List[str]:
        calls["n"] += 1
        return [PUBLIC_IP] if calls["n"] <= 2 else ["10.9.9.9"]

    pages = base_pages(
        **{"http://site.test/": (302, {"location": "/rebound"}, b"")}
    )
    transport = FakeTransport(pages)
    with pytest.raises(ssrf_module.SSRFError):
        fetch_pages("http://site.test/", transport=transport, dns_resolver=flipflop)
    fetched = [u for u, _ in transport.calls]
    assert "http://site.test/rebound" not in fetched


def test_redirect_chain_escape_to_disallowed_port_refused():
    pages = base_pages(
        **{"http://site.test/": (302, {"location": "http://site.test:22/x"}, b"")}
    )
    with pytest.raises(ssrf_module.SSRFError):
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=public_resolver)


def test_redirect_to_disallowed_host_on_seed_refused():
    pages = base_pages(
        **{"http://site.test/": (302, {"location": "http://evil.test:8080/x"}, b"")}
    )
    with pytest.raises(ssrf_module.SSRFError):
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=public_resolver)


def test_redirect_to_non_http_scheme_refused():
    pages = base_pages(
        **{"http://site.test/": (302, {"location": "javascript:alert(1)"}, b"")}
    )
    with pytest.raises(ssrf_module.SSRFError):
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=public_resolver)


def test_redirect_with_padded_location_is_followed():
    pages = base_pages(
        **{"http://site.test/": (302, {"location": "  /page2  \n"}, b"")}
    )
    result = fetch_pages(
        "http://site.test/", transport=FakeTransport(pages), dns_resolver=public_resolver
    )
    assert result["final_url"] == "http://site.test/page2"
    assert result["title"] == "Second"


def test_redirect_without_location_is_stable_fetch_failed():
    pages = base_pages(**{"http://site.test/": (302, {}, b"")})
    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=public_resolver)
    assert exc_info.value.code == "fetch_failed"


def test_metadata_hostname_via_redirect_hop_blocked():
    def metadata_resolver(hostname: str) -> List[str]:
        return {"site.test": [PUBLIC_IP], "meta.test": ["100.100.100.200"]}.get(hostname, [])

    pages = base_pages(
        **{"http://site.test/": (302, {"location": "http://meta.test/latest"}, b"")}
    )
    with pytest.raises(ssrf_module.SSRFError):
        fetch_pages("http://site.test/", transport=FakeTransport(pages),
                    dns_resolver=metadata_resolver)


@pytest.mark.parametrize(
    "host, expected",
    [
        ("example.com", True),
        ("sub.example.com", True),
        ("deep.sub.example.com", True),
        ("EXAMPLE.COM", True),
        ("example.com.", True),
        ("evil-example.com", False),
        ("example.com.evil.com", False),
        ("examplecom", False),
        ("ample.com", False),
        ("com", False),
        ("", False),
    ],
)
def test_allowed_domains_suffix_confusion(host, expected):
    assert _host_matches_allowed(host, ["example.com"]) is expected


def test_allowed_domains_decoys_not_followed():
    body = html(
        "H",
        '<a href="http://sub.site.test/ok">ok</a>'
        '<a href="http://evil-site.test/x">decoy1</a>'
        '<a href="http://site.test.evil.com/x">decoy2</a>',
    )
    pages = base_pages(
        **{
            "http://site.test/": body,
            "http://sub.site.test/ok": html("OK", "<p>ok</p>"),
            "http://evil-site.test/x": html("X", "<p>no</p>"),
            "http://site.test.evil.com/x": html("X", "<p>no</p>"),
        }
    )
    transport = FakeTransport(pages)
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=1, allowed_domains=["site.test"],
        transport=transport, dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 2
    fetched = [u for u, _ in transport.calls]
    assert "http://evil-site.test/x" not in fetched
    assert "http://site.test.evil.com/x" not in fetched


def test_slow_loris_drip_respects_total_budget():
    """A transport that drips bytes slowly (fake clock jumps per call) must
    still be stopped by the total budget, with per-page timeouts shrinking
    to the remaining budget."""
    clock = Clock()
    home = html(
        "H",
        "".join(f'<a href="/p{i}">p{i}</a>' for i in range(6)),
    )
    pages = {
        "http://site.test/robots.txt": (404, {}, b""),
        "http://site.test/": home,
        **{f"http://site.test/p{i}": html(f"P{i}", "<p>x</p>") for i in range(6)},
    }
    timeouts: List[float] = []

    def drip(url: str, timeout: float) -> TransportResponse:
        timeouts.append(timeout)
        clock.t[0] += 20.0  # each slow response consumes 20 s of budget
        return FakeTransport(pages)(url, timeout)

    result = fetch_pages(
        "http://site.test/", max_pages=6, max_depth=2, transport=drip,
        dns_resolver=public_resolver, clock=clock,
    )
    assert result["pages_fetched"] == 1
    assert any(w.startswith("budget_exceeded") for w in result["warnings"])
    # Robots fetch gets the robots timeout; the seed gets the full per-page
    # timeout; the next page only gets what budget remains.
    assert timeouts[0] == pytest.approx(5.0)
    assert timeouts[1] == pytest.approx(web_module.PER_PAGE_TIMEOUT)
    assert timeouts[2] == pytest.approx(5.0)
    assert all(t <= web_module.PER_PAGE_TIMEOUT for t in timeouts)


def test_seed_timeout_is_stable_fetch_failed():
    def slow(url: str, timeout: float) -> TransportResponse:
        raise WebFetchError("fetch_failed", "Page fetch timed out.")

    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages("http://site.test/", transport=slow, dns_resolver=public_resolver)
    assert exc_info.value.code == "fetch_failed"


def test_streaming_body_cap_holds_against_drip(monkeypatch):
    """build_transport must refuse an over-cap body mid-stream (never
    buffer the whole thing), even when bytes arrive in small drips."""
    import sys
    import types

    yielded = {"n": 0}

    class FakeStreamBody:
        status_code = 200
        headers = {}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def iter_bytes(self, chunk_size):
            for _ in range(40):  # 40 x 64 KiB drips, over the 2 MiB cap
                yielded["n"] += 1
                yield b"x" * 65536

    class FakeClient:
        def __init__(self, **kwargs):
            assert kwargs.get("follow_redirects") is False

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, *args, **kwargs):
            return FakeStreamBody()

    monkeypatch.setitem(sys.modules, "httpx", types.SimpleNamespace(Client=FakeClient))
    transport = web_module.build_transport()
    with pytest.raises(ssrf_module.SSRFError):
        transport("http://site.test/big", 10.0)
    # Refused shortly after crossing 2 MiB — never buffered all 40 chunks.
    assert yielded["n"] <= 33


def test_streaming_body_under_cap_passes(monkeypatch):
    import sys
    import types

    class FakeStreamBody:
        status_code = 200
        headers = {"Content-Type": "text/html"}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def iter_bytes(self, chunk_size):
            yield b"<html><body>tiny</body></html>"

    class FakeClient:
        def __init__(self, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def stream(self, *args, **kwargs):
            return FakeStreamBody()

    monkeypatch.setitem(sys.modules, "httpx", types.SimpleNamespace(Client=FakeClient))
    transport = web_module.build_transport()
    resp = transport("http://site.test/tiny", 10.0)
    assert resp.status == 200
    assert b"tiny" in resp.body


@pytest.mark.parametrize("max_pages", [0, -1, 21])
@pytest.mark.parametrize("max_depth", [0, 1])
def test_max_pages_out_of_range_rejected(max_pages, max_depth):
    with pytest.raises(ValueError):
        fetch_pages("http://site.test/", max_pages=max_pages, max_depth=max_depth,
                    transport=FakeTransport(base_pages()), dns_resolver=public_resolver)


def test_max_depth_negative_rejected():
    with pytest.raises(ValueError):
        fetch_pages("http://site.test/", max_depth=-1,
                    transport=FakeTransport(base_pages()), dns_resolver=public_resolver)


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("HTTP://Site.TEST:80/p#frag", "http://site.test/p"),
        ("https://example.com:443/", "https://example.com/"),
        ("https://example.com:8443/x", "https://example.com:8443/x"),
        ("http://example.com", "http://example.com/"),
        ("http://example.com/?a=1", "http://example.com/?a=1"),
        ("http://example.com./x", "http://example.com/x"),
        ("http://example.com/a?b=2#frag", "http://example.com/a?b=2"),
    ],
)
def test_canonicalization_edge_cases(raw, expected):
    assert canonicalize_url(raw) == expected


def test_max_depth_two_follows_two_levels():
    pages = base_pages(
        **{
            "http://site.test/": html("H", '<a href="/a">a</a>'),
            "http://site.test/a": html("A", '<a href="/b">b</a>'),
            "http://site.test/b": html("B", "<p>deep</p>"),
        }
    )
    transport = FakeTransport(pages)
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=2, transport=transport,
        dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 3
    shallow = FakeTransport(dict(pages))
    result = fetch_pages(
        "http://site.test/", max_pages=5, max_depth=1, transport=shallow,
        dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 2
    assert not any(u == "http://site.test/b" for u, _ in shallow.calls)


def test_max_pages_caps_queue_growth():
    home = html("H", "".join(f'<a href="/p{i}">p{i}</a>' for i in range(10)))
    pages = {
        "http://site.test/robots.txt": (404, {}, b""),
        "http://site.test/": home,
        **{f"http://site.test/p{i}": html(f"P{i}", "<p>x</p>") for i in range(10)},
    }
    result = fetch_pages(
        "http://site.test/", max_pages=3, max_depth=2,
        transport=FakeTransport(pages), dns_resolver=public_resolver,
    )
    assert result["pages_fetched"] == 3


# ------------------------------------------------------------------
#  Plan 012: explicit dynamic mode + auto escalation (browser faked —
#  zero real browser here; the real engine is covered in
#  test_files_browser.py).
# ------------------------------------------------------------------

SHELL = (
    "<!DOCTYPE html><html><head><title>Loading...</title></head>"
    "<body><div id='app'>Loading...</div>"
    "<noscript>JavaScript is required to view this page.</noscript>"
    '<script src="/assets/index-abc123.js"></script></body></html>'
).encode()

RENDERED = html(
    "Rendered",
    "<h1>Hello</h1><p>Rendered paragraph.</p>"
    "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
)


def _shell_pages(**overrides):
    pages = {
        "http://site.test/robots.txt": (404, {}, b""),
        "http://site.test/": SHELL,
    }
    pages.update(overrides)
    return pages


def _fake_render(monkeypatch, calls, html_bytes=RENDERED, final_url=None, warnings=(),
                 error=None):
    def _render(url, **kwargs):
        calls.append((url, kwargs.get("wait_for_selector")))
        if error is not None:
            raise error
        final = final_url or url
        return browser_module.RenderedPage(html=html_bytes.decode(), final_url=final), list(warnings)

    monkeypatch.setattr(web_module.browser_module, "render_page", _render)
    monkeypatch.setattr(web_module.browser_module, "browser_available", lambda: True)


def test_dynamic_mode_renders_seed(monkeypatch):
    calls: list = []
    _fake_render(monkeypatch, calls)
    result = fetch_pages(
        "http://site.test/", mode="dynamic",
        transport=FakeTransport(_shell_pages()), dns_resolver=public_resolver,
    )
    assert result["fetch_mode"] == "dynamic"
    assert result["title"] == "Rendered"
    assert "# Hello" in result["markdown"]
    assert result["tables"] == [
        {"columns": ["A", "B"], "rows": [["1", "2"]], "row_count": 1}
    ]
    assert any(w.startswith("dynamic: seed rendered") for w in result["warnings"])
    assert len(calls) == 1 and calls[0][0] == "http://site.test/"


def test_dynamic_mode_browser_unavailable_is_unsupported(monkeypatch):
    def _missing(url, **kwargs):
        raise browser_module.BrowserNotAvailable("Dynamic rendering is disabled.")

    monkeypatch.setattr(web_module.browser_module, "render_page", _missing)
    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages(
            "http://site.test/", mode="dynamic",
            transport=FakeTransport(_shell_pages()), dns_resolver=public_resolver,
        )
    assert exc_info.value.code == "unsupported_mode"


def test_dynamic_mode_propagates_stable_codes(monkeypatch):
    import chainlake_connector.files.browser as bmod

    cases = [
        (bmod.BrowserBlocked("x"), "blocked_ssrf"),
        (bmod.BrowserBudgetExceeded("x"), "budget_exceeded"),
        (bmod.BrowserRenderError("x"), "fetch_failed"),
    ]
    for error, code in cases:
        calls: list = []
        _fake_render(monkeypatch, calls, error=error)
        with pytest.raises(WebFetchError) as exc_info:
            fetch_pages(
                "http://site.test/", mode="dynamic",
                transport=FakeTransport(_shell_pages()), dns_resolver=public_resolver,
            )
        assert exc_info.value.code == code


def test_dynamic_mode_final_host_robots_disallowed(monkeypatch):
    calls: list = []
    pages = _shell_pages(
        **{"http://other.test/robots.txt": (200, {}, b"User-agent: *\nDisallow: /\n")}
    )
    _fake_render(monkeypatch, calls, final_url="http://other.test/")
    with pytest.raises(WebFetchError) as exc_info:
        fetch_pages(
            "http://site.test/", mode="dynamic",
            transport=FakeTransport(pages), dns_resolver=public_resolver,
        )
    assert exc_info.value.code == "blocked_robots"


def test_dynamic_mode_selector_wait_threaded(monkeypatch):
    calls: list = []
    _fake_render(monkeypatch, calls)
    fetch_pages(
        "http://site.test/", mode="dynamic", wait_for_selector="#app",
        transport=FakeTransport(_shell_pages()), dns_resolver=public_resolver,
    )
    assert calls[0][1] == "#app"


@pytest.mark.parametrize(
    "shell_body",
    [
        "<div id='app'>Loading...</div>",
        "<div id='root'></div>",
        "<noscript>Please enable JavaScript.</noscript>",
        '<script src="/_next/static/chunks/app.js"></script>',
    ],
)
def test_auto_escalates_empty_shell_variants(monkeypatch, shell_body):
    calls: list = []
    _fake_render(monkeypatch, calls)
    body = f"<html><head><title>Shell</title></head><body>{shell_body}</body></html>".encode()
    result = fetch_pages(
        "http://site.test/", mode="auto",
        transport=FakeTransport(_shell_pages(**{"http://site.test/": body})),
        dns_resolver=public_resolver,
    )
    assert result["fetch_mode"] == "dynamic"
    assert "# Hello" in result["markdown"]
    assert any("escalated static→dynamic" in w for w in result["warnings"])
    assert len(calls) == 1


def test_auto_no_escalation_without_shell_signals(monkeypatch):
    calls: list = []

    def _render(url, **kwargs):
        calls.append(url)
        raise AssertionError("browser must not be consulted")

    monkeypatch.setattr(web_module.browser_module, "render_page", _render)
    body = html("Empty", "<div><span>nothing here</span></div>")
    result = fetch_pages(
        "http://site.test/", mode="auto",
        transport=FakeTransport(_shell_pages(**{"http://site.test/": body})),
        dns_resolver=public_resolver,
    )
    assert result["fetch_mode"] == "static"
    assert result["markdown"] == ""
    assert calls == []


def test_auto_no_escalation_when_static_has_content(monkeypatch):
    calls: list = []

    def _render(url, **kwargs):
        calls.append(url)
        raise AssertionError("browser must not be consulted")

    monkeypatch.setattr(web_module.browser_module, "render_page", _render)
    body = html("SSR", "<div id='app'><h1>Server rendered</h1><p>content</p></div>")
    result = fetch_pages(
        "http://site.test/", mode="auto",
        transport=FakeTransport(_shell_pages(**{"http://site.test/": body})),
        dns_resolver=public_resolver,
    )
    assert result["fetch_mode"] == "static"
    assert "Server rendered" in result["markdown"]
    assert calls == []


def test_auto_escalation_failure_keeps_static(monkeypatch):
    calls: list = []
    _fake_render(
        monkeypatch, calls,
        error=browser_module.BrowserRenderError("Page fetch failed."),
    )
    result = fetch_pages(
        "http://site.test/", mode="auto",
        transport=FakeTransport(_shell_pages()), dns_resolver=public_resolver,
    )
    assert result["fetch_mode"] == "static"
    assert any(w.startswith("dynamic: render failed") for w in result["warnings"])


def test_auto_escalation_browser_missing_keeps_static(monkeypatch):
    calls: list = []
    monkeypatch.setattr(
        web_module.browser_module, "render_page",
        lambda url, **kwargs: calls.append(url),
    )
    monkeypatch.setattr(web_module.browser_module, "browser_available", lambda: False)
    result = fetch_pages(
        "http://site.test/", mode="auto",
        transport=FakeTransport(_shell_pages()), dns_resolver=public_resolver,
    )
    assert result["fetch_mode"] == "static"
    assert any("browser unavailable" in w for w in result["warnings"])
    assert calls == []


def test_auto_escalates_only_once_per_request(monkeypatch):
    calls: list = []
    rendered_with_link = RENDERED.replace(b"</table>", b"</table><a href='/child'>c</a>")
    _fake_render(monkeypatch, calls, html_bytes=rendered_with_link)
    pages = _shell_pages(
        **{
            "http://site.test/child": SHELL,
            "http://site.test/": SHELL.replace(
                b"</body>", b'<a href="/child">child</a></body>'
            ),
        }
    )
    result = fetch_pages(
        "http://site.test/", mode="auto", max_pages=3, max_depth=1,
        transport=FakeTransport(pages), dns_resolver=public_resolver,
    )
    assert len(calls) == 1  # seed only; the shell child is recorded statically
    assert result["pages_fetched"] == 2


# ------------------------------------------------------------------
# Plan 013: connect-time re-resolution (scripted resolvers — zero network)
#
# Resolver call order per page fetch is: robots-check (seed host only,
# cached afterwards), entry check, connect confirm. Tests below script
# answers in that exact order; see each test's documented sequence.
# ------------------------------------------------------------------


def _scripted(mapping):
    """Host-aware scripted resolver: mapping[host] is the answer sequence,
    one entry per call; the last entry repeats."""

    calls: dict = {}

    def resolve(hostname: str):
        seq = mapping.get(hostname, [[]])
        i = calls.get(hostname, 0)
        calls[hostname] = i + 1
        return list(seq[min(i, len(seq) - 1)])

    return resolve, calls


_PUB = ["93.184.216.34"]
_PRIV = ["10.9.9.9"]


def test_connect_rebind_aborts_seed():
    # Resolver call order: seed-check, robots-check, page-check,
    # connect-confirm(flip). The flip must land on the confirm, not the
    # entry check — otherwise this would pass for the wrong reason.
    resolve, calls = _scripted({"rebind.test": [_PUB, _PUB, _PUB, _PRIV]})
    with pytest.raises(ssrf_module.SSRFError):
        fetch_pages("http://rebind.test/", transport=FakeTransport({}), dns_resolver=resolve)
    # 4 calls prove the flip was consumed by the confirm (call 4), not the
    # entry check (call 3) — otherwise this test would pass for the wrong
    # reason.
    assert calls == {"rebind.test": 4}


def test_connect_rebind_skips_child_with_warning():
    # Resolver call order on site.test: seed-check, robots-check,
    # page-check, confirm, page-robots-recheck (same host, key-format miss
    # — pre-existing), child-check, child-confirm(flip). The child robots
    # verdict hits the cache, so no extra call there. The flip must land
    # on the child confirm, not its entry check.
    resolve, calls = _scripted({"site.test": [_PUB] * 6 + [_PRIV]})
    pages = base_pages(
        **{"http://site.test/": html("Home", '<h1>Hi</h1><a href="/child">c</a>'),
           "http://site.test/child": html("Child", "<p>unreachable</p>")}
    )
    result = fetch_pages(
        "http://site.test/", max_pages=3, max_depth=1,
        transport=FakeTransport(pages), dns_resolver=resolve,
    )
    assert result["pages_fetched"] == 1
    assert result["pages_failed"] == 1
    assert any(w.startswith("blocked_ssrf") for w in result["warnings"])
    assert "Hi" in result["markdown"]
    # 7 calls prove the flip was consumed by the child confirm (call 7),
    # not the child entry check (call 6).
    assert calls == {"site.test": 7}


def test_connect_slow_drip_flip_mid_crawl():
    # Three-page chain; the flip lands on the third page's confirm.
    # Order: seed-check, robots-check, page-check, confirm,
    # page-robots-recheck, p1-check, p1-confirm, p2-check,
    # p2-confirm(flip). Same-host robots cached after the recheck.
    resolve, calls = _scripted({"site.test": [_PUB] * 8 + [_PRIV]})
    pages = base_pages(
        **{"http://site.test/": html("H", '<h1>H</h1><a href="/p1">1</a>'),
           "http://site.test/p1": html("P1", '<p>one</p><a href="/p2">2</a>'),
           "http://site.test/p2": html("P2", "<p>two</p>")}
    )
    result = fetch_pages(
        "http://site.test/", max_pages=4, max_depth=2,
        transport=FakeTransport(pages), dns_resolver=resolve,
    )
    assert result["pages_fetched"] == 2
    assert result["pages_failed"] == 1
    assert any(w.startswith("blocked_ssrf") for w in result["warnings"])
    assert "one" in result["markdown"]
    assert "two" not in result["markdown"]
    # 9 calls prove the flip was consumed by p2's confirm (call 9).
    assert calls == {"site.test": 9}


def test_connect_confirm_runs_once_per_fetch_not_on_robots():
    # One static seed fetch = 5 resolver calls: seed-check, robots-check,
    # page-check, connect-confirm, page-robots-recheck. The recheck is a
    # pre-existing wart (pre-loop key "http://site.test:80" vs post-fetch
    # key "http://site.test:"), left untouched as out of scope. Robots
    # fetches deliberately skip the confirm (they fail open, so a refusal
    # there buys nothing) — so exactly one confirm per page fetch.
    resolve, calls = _scripted({"site.test": [_PUB] * 5})
    fetch_pages(
        "http://site.test/", transport=FakeTransport(base_pages()), dns_resolver=resolve
    )
    assert calls == {"site.test": 5}


def test_check_time_multi_answer_with_one_bad_still_refused():
    # Multi-A where one answer is bad never reaches connect: refused at check.
    resolve, _calls = _scripted({"mixed.test": [["93.184.216.34", "10.0.0.1"]]})
    with pytest.raises(ssrf_module.SSRFError):
        fetch_pages("http://mixed.test/", transport=FakeTransport({}), dns_resolver=resolve)
