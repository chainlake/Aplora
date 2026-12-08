"""Tests for files/browser.py (Plan 012, Step 2).

Unit tests use fakes (zero real browser, zero network): the guard verdict
core, singleton reuse, per-fetch context isolation, the subresource abort
matrix, final-URL revalidation, selector-wait leniency, budget paths. The
integration test drives the real headless Chromium against a localhost
fixture and is skipped automatically when no browser binary is present, so
frozen-sync CI without the `browser` extra stays green.
"""

from __future__ import annotations

import http.server
import socketserver
import threading
from typing import List

import pytest

from chainlake_connector.files import browser as browser_module
from chainlake_connector.files import ssrf as ssrf_module
from chainlake_connector.files import web as web_module


# ------------------------------------------------------------------
#  Fakes (duck-typed playwright surface used by _render_on_browser)
# ------------------------------------------------------------------


class FakeRequest:
    def __init__(self, url: str, resource_type: str = "other", frame: object = None):
        self.url = url
        self.resource_type = resource_type
        self.frame = frame


class FakeRoute:
    def __init__(self, request: FakeRequest):
        self.request = request
        self.verdict: str | None = None

    def abort(self) -> None:
        self.verdict = "abort"

    def continue_(self) -> None:
        self.verdict = "continue"


class FakeResponse:
    def __init__(self, status: int = 200, headers: dict | None = None):
        self.status = status
        self.headers = dict(headers or {"content-type": "text/html"})


class FakePage:
    def __init__(
        self,
        html: str = "<html><body>hi</body></html>",
        final_url: str = "http://site.test/",
        subresources: tuple = (),
        selector_timeout: bool = False,
        goto_error: Exception | None = None,
        status: int = 200,
        headers: dict | None = None,
    ):
        self._html = html
        self._final_url = final_url
        self._subs = subresources
        self._selector_timeout = selector_timeout
        self._goto_error = goto_error
        self._status = status
        self._headers = headers
        self.main_frame = object()
        self.handler = None
        self.routes: List[FakeRoute] = []
        self.waited: List[str] = []
        self.closed = False

    def route(self, pattern: str, handler) -> None:
        self.handler = handler

    def goto(self, url: str, wait_until: str | None = None, timeout: int | None = None):
        doc = FakeRoute(FakeRequest(url, "document", self.main_frame))
        self.routes.append(doc)
        self.handler(doc)
        if doc.verdict == "abort":
            raise RuntimeError("net::ERR_FAILED")
        if self._goto_error is not None:
            raise self._goto_error
        # Subresources of this page live in the main frame (like a real
        # <img> in the main document) but report a non-document type — this
        # is what distinguishes them from the document request itself.
        for sub in self._subs:
            route = FakeRoute(FakeRequest(sub, "image", self.main_frame))
            self.routes.append(route)
            self.handler(route)
        return FakeResponse(self._status, self._headers)

    def wait_for_selector(self, selector: str, state: str | None = None, timeout: int | None = None):
        self.waited.append(selector)
        if self._selector_timeout:
            raise TimeoutError("waiting for selector")

    @property
    def url(self) -> str:
        return self._final_url

    def content(self) -> str:
        return self._html

    def close(self) -> None:
        self.closed = True


class FakeContext:
    def __init__(self, page: FakePage):
        self._page = page
        self.pages_opened = 0
        self.closed = False

    def new_page(self) -> FakePage:
        self.pages_opened += 1
        return self._page

    def close(self) -> None:
        self.closed = True


class FakeBrowser:
    def __init__(self, pages: list):
        self._pages = list(pages)
        self.contexts: List[FakeContext] = []

    def new_context(self) -> FakeContext:
        page = self._pages.pop(0) if len(self._pages) > 1 else self._pages[0]
        ctx = FakeContext(page)
        self.contexts.append(ctx)
        return ctx

    def is_connected(self) -> bool:
        return True


class FakeOwner:
    """Synchronous stand-in for _Owner: runs the render inline (fakes have
    no thread affinity) and settles the job future."""

    def __init__(self, browser: FakeBrowser):
        self.browser = browser
        self.submitted = 0

    def submit(self, job) -> None:
        self.submitted += 1
        try:
            job.future.set_result(browser_module._render_on_browser(self.browser, job))
        except Exception as exc:  # noqa: BLE001 — mirroring _Owner dispatch
            job.future.set_exception(exc)

    def stop(self) -> None:
        pass


def public_resolver(hostname: str) -> List[str]:
    return ["93.184.216.34"]


def private_resolver(hostname: str) -> List[str]:
    return ["10.1.2.3"]


def metadata_resolver(hostname: str) -> List[str]:
    return ["169.254.169.254"]


def empty_resolver(hostname: str) -> List[str]:
    return []


def raising_resolver(hostname: str) -> List[str]:
    raise OSError("dns down")


@pytest.fixture(autouse=True)
def _fresh_browser_state():
    browser_module.reset_for_tests()
    yield
    browser_module.reset_for_tests()


def _render(factory_browser: FakeBrowser, **kwargs):
    owner = FakeOwner(factory_browser)
    kwargs.setdefault("timeout_secs", 10.0)
    kwargs.setdefault("allow_loopback", False)
    if "resolver" not in kwargs:
        kwargs["resolver"] = public_resolver
    return browser_module.render_page(
        "http://site.test/", _owner_factory=lambda: owner, **kwargs
    ), owner


# ------------------------------------------------------------------
#  Guard verdict matrix (no browser involved)
# ------------------------------------------------------------------


@pytest.mark.parametrize(
    "url,kwargs,allowed",
    [
        ("http://93.184.216.34/", {}, True),
        ("HTTP://93.184.216.34/", {}, True),
        ("http://10.0.0.5/", {}, False),
        ("http://127.0.0.1:8000/", {}, False),
        ("http://127.0.0.1:8000/", {"allow_loopback": True, "extra_ports": (8000,)}, True),
        ("http://[::1]/", {}, False),
        ("http://[::1]/", {"allow_loopback": True}, True),
        ("http://169.254.169.254/", {}, False),
        # allow_loopback bypasses ONLY loopback — metadata link-local stays blocked.
        ("http://169.254.169.254/", {"allow_loopback": True}, False),
        ("http://metadata.google.internal/", {}, False),
        ("http://localhost/", {}, False),
        ("ftp://site.test/x", {}, False),
        ("ws://site.test/sock", {}, False),
        ("data:text/plain,hi", {}, False),
        ("http://user:pass@site.test/", {"resolver": public_resolver}, False),
        ("http://cdn.test:8080/", {"resolver": public_resolver}, False),
        (
            "http://cdn.test:8080/",
            {"resolver": public_resolver, "extra_ports": (8080,)},
            True,
        ),
        ("http://unresolvable.test/", {"resolver": empty_resolver}, False),
        ("http://evil.test/", {"resolver": metadata_resolver}, False),
        ("http://evil.test/", {"resolver": private_resolver}, False),
        ("http://evil.test/", {"resolver": public_resolver}, True),
        ("http://down.test/", {"resolver": raising_resolver}, False),
        ("http:///no-host", {}, False),
    ],
)
def test_guard_verdict_matrix(url, kwargs, allowed):
    verdict = browser_module._guard_verdict(url, **kwargs)
    assert (verdict is None) is allowed, f"{url}: {verdict}"


# ------------------------------------------------------------------
#  Render paths with fakes
# ------------------------------------------------------------------


def test_singleton_browser_reused_across_renders():
    page = FakePage()
    browser = FakeBrowser([page])
    owner_holder: List[FakeOwner] = []

    def factory():
        owner = FakeOwner(browser)
        owner_holder.append(owner)
        return owner

    kwargs = {"timeout_secs": 10.0, "resolver": public_resolver}
    browser_module.render_page("http://site.test/", _owner_factory=factory, **kwargs)
    browser_module.render_page("http://site.test/", _owner_factory=factory, **kwargs)
    assert len(owner_holder) == 1  # cached singleton owner
    assert len(browser.contexts) == 2  # but a fresh context per fetch
    assert all(ctx.closed for ctx in browser.contexts)
    assert page.closed


def test_subresource_abort_matrix_through_goto():
    subs = (
        "http://10.0.0.9/pixel.gif",  # private literal -> abort
        "ftp://site.test/file",  # non-http scheme -> abort
        "http://cdn.test/img.png",  # public -> continue
        "http://unresolvable.test/x",  # dns failure -> abort
    )
    page = FakePage(subresources=subs)
    browser = FakeBrowser([page])
    (rendered, _warnings), _owner = _render(browser, resolver=mixed_resolver)
    verdicts = {r.request.url: r.verdict for r in page.routes}
    assert verdicts["http://site.test/"] == "continue"
    assert verdicts["http://10.0.0.9/pixel.gif"] == "abort"
    assert verdicts["ftp://site.test/file"] == "abort"
    assert verdicts["http://cdn.test/img.png"] == "continue"
    assert verdicts["http://unresolvable.test/x"] == "abort"
    assert rendered.html


def mixed_resolver(hostname: str) -> List[str]:
    if hostname == "unresolvable.test":
        return []
    return ["93.184.216.34"]


def test_evil_document_blocked():
    page = FakePage()
    browser = FakeBrowser([page])
    with pytest.raises(browser_module.BrowserBlocked):
        browser_module.render_page(
            "http://10.0.0.5/",
            timeout_secs=10.0,
            resolver=public_resolver,
            _owner_factory=lambda: FakeOwner(browser),
        )


def test_evil_final_url_revalidated():
    page = FakePage(final_url="http://evil.test/")
    browser = FakeBrowser([page])
    with pytest.raises(browser_module.BrowserBlocked):
        browser_module.render_page(
            "http://site.test/",
            timeout_secs=10.0,
            resolver=private_resolver,
            _owner_factory=lambda: FakeOwner(browser),
        )


def test_selector_timeout_warns_and_returns_partial():
    page = FakePage(selector_timeout=True)
    browser = FakeBrowser([page])
    (rendered, warnings), _owner = _render(browser, wait_for_selector="#nothing")
    assert rendered.html
    assert any(w.startswith("selector:") for w in warnings)
    assert page.waited == ["#nothing"]


def test_selector_threaded_and_waited():
    page = FakePage()
    browser = FakeBrowser([page])
    (_rendered, _warnings), _owner = _render(browser, wait_for_selector="#data")
    assert page.waited == ["#data"]


def test_error_status_is_render_error():
    browser = FakeBrowser([FakePage(status=500)])
    with pytest.raises(browser_module.BrowserRenderError):
        _render(browser)


def test_unsupported_mime_is_render_error():
    browser = FakeBrowser([FakePage(headers={"content-type": "application/pdf"})])
    with pytest.raises(browser_module.BrowserRenderError):
        _render(browser)


def test_plain_text_mime_allowed_like_static():
    browser = FakeBrowser([FakePage(headers={"content-type": "text/plain"})])
    (rendered, _warnings), _owner = _render(browser)
    assert rendered.html


def test_oversize_render_refused():
    big = "x" * (ssrf_module.MAX_BODY_BYTES + 1)
    browser = FakeBrowser([FakePage(html=big)])
    with pytest.raises(browser_module.BrowserRenderError):
        _render(browser)


def test_disabled_browser_never_spawns_owner(monkeypatch):
    calls: List[str] = []
    monkeypatch.setenv("BROWSER_ENABLED", "0")

    def factory():
        calls.append("spawn")
        return FakeOwner(FakeBrowser([FakePage()]))

    with pytest.raises(browser_module.BrowserNotAvailable):
        browser_module.render_page("http://site.test/", timeout_secs=5.0, _owner_factory=factory)
    assert calls == []


def test_tiny_budget_never_spawns_owner():
    calls: List[str] = []

    def factory():
        calls.append("spawn")
        return FakeOwner(FakeBrowser([FakePage()]))

    with pytest.raises(browser_module.BrowserBudgetExceeded):
        browser_module.render_page("http://site.test/", timeout_secs=0.1, _owner_factory=factory)
    assert calls == []


def test_busy_slot_maps_to_budget_exceeded():
    assert browser_module._gate.acquire(blocking=False)
    try:
        with pytest.raises(browser_module.BrowserBudgetExceeded):
            browser_module.render_page(
                "http://site.test/",
                timeout_secs=1.0,
                resolver=public_resolver,
                _owner_factory=lambda: FakeOwner(FakeBrowser([FakePage()])),
            )
    finally:
        browser_module._gate.release()


def test_concurrency_knob_above_one_clamps(caplog):
    import logging

    page = FakePage()
    with caplog.at_level(logging.WARNING, logger="chainlake_connector.files.browser"):
        import os

        os.environ["BROWSER_MAX_CONCURRENCY"] = "4"
        try:
            (rendered, _warnings), _owner = _render(FakeBrowser([page]))
        finally:
            del os.environ["BROWSER_MAX_CONCURRENCY"]
    assert rendered.html
    assert any("clamped to 1" in r.message for r in caplog.records)


# ------------------------------------------------------------------
#  Integration: real headless Chromium vs localhost fixture
# ------------------------------------------------------------------


needs_browser = pytest.mark.skipif(
    not browser_module.browser_available(), reason="headless Chromium binary absent"
)


class _FixtureHandler(http.server.BaseHTTPRequestHandler):
    BODY = (
        "<!DOCTYPE html><html><head><title>JS Fixture</title></head>"
        "<body><div id='app'>Loading...</div>"
        "<noscript>JavaScript is required.</noscript>"
        "<img src='ftp://site.test/pixel.gif'>"
        "<script>setTimeout(function(){document.getElementById('app').innerHTML="
        "\"<main><h1>JS Fixture</h1><table id='data'>"
        "<tr><th>name</th><th>value</th></tr>"
        "<tr><td>alpha</td><td>1</td></tr></table></main>\";},200);</script>"
        "</body></html>"
    ).encode()

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(self.BODY)))
        self.end_headers()
        self.wfile.write(self.BODY)

    def log_message(self, *args):
        pass


@needs_browser
def test_integration_renders_js_fixture():
    server = socketserver.TCPServer(("127.0.0.1", 0), _FixtureHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        url = f"http://127.0.0.1:{port}/"
        rendered, warnings = browser_module.render_page(
            url,
            timeout_secs=30.0,
            wait_for_selector="#data",
            extra_ports=(port,),
            allow_loopback=True,
        )
        assert rendered.final_url == url
        assert "JS Fixture" in rendered.html
        from scrapling.parser import Selector

        sel = Selector(content=rendered.html.encode("utf-8"), url=rendered.final_url)
        markdown, _truncated = web_module._render_page_markdown(
            sel, base_url=url, budget=web_module.MAX_MARKDOWN_CHARS_PER_PAGE
        )
        _tables, snippets, _t = web_module._extract_tables(sel)
        assert "JS Fixture" in markdown
        assert snippets and "alpha" in snippets[0]
        assert isinstance(warnings, list)
    finally:
        server.shutdown()
