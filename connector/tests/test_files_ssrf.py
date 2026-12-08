"""Tests for the Plan-008 SSRF guard. No network: DNS is faked with an
injected resolver, and nothing here opens a socket."""

from __future__ import annotations

import pytest

from chainlake_connector.files import ssrf
from chainlake_connector.files.ssrf import (
    CheckedUrl,
    SSRFError,
    check_body_size,
    check_url,
    clear_dns_cache,
    is_allowed_by_robots,
    is_blocked_ip,
    parse_robots_txt,
    resolve_host,
    resolve_redirect_url,
)


def _resolver(mapping):
    def resolve(hostname: str):
        return list(mapping.get(hostname, []))

    return resolve


PUBLIC = _resolver({"example.com": ["93.184.216.34"]})


def test_public_url_passes():
    checked = check_url("https://example.com/a?b=1", resolver=PUBLIC)
    assert isinstance(checked, CheckedUrl)
    assert (checked.scheme, checked.host, checked.port) == ("https", "example.com", 443)
    assert checked.ips == ("93.184.216.34",)


@pytest.mark.parametrize(
    "url",
    [
        "ftp://example.com/x",
        "file:///etc/passwd",
        "gopher://example.com/x",
        "javascript:alert(1)",
        "data:text/html,hi",
        "//example.com/no-scheme",
        "",
    ],
)
def test_non_http_schemes_blocked(url):
    with pytest.raises(SSRFError):
        check_url(url, resolver=PUBLIC)


@pytest.mark.parametrize(
    "url",
    [
        "http://user:pass@example.com/",
        "http://user@example.com/",
        "https://example.com@evil.test/",
    ],
)
def test_userinfo_blocked(url):
    with pytest.raises(SSRFError):
        check_url(url, resolver=PUBLIC)


@pytest.mark.parametrize(
    "host",
    [
        "127.0.0.1",
        "10.0.0.5",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.1.1",
        "0.0.0.0",
        "169.254.169.254",  # cloud metadata (also link-local)
        "100.100.100.200",  # Alibaba metadata (public-looking)
        "::1",
        "::ffff:127.0.0.1",  # IPv4-mapped dodge
        "224.0.0.1",
        "localhost",
        "LOCALHOST",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
    ],
)
def test_blocked_literals_and_hostnames(host):
    with pytest.raises(SSRFError) as exc_info:
        check_url(f"http://{host}/", resolver=PUBLIC)
    assert exc_info.value.CODE == "blocked_ssrf"


def test_hostname_resolving_to_private_blocked():
    resolver = _resolver({"evil.test": ["10.9.9.9"]})
    with pytest.raises(SSRFError):
        check_url("http://evil.test/", resolver=resolver)


def test_hostname_resolving_to_metadata_ip_blocked():
    resolver = _resolver({"cdn.test": ["169.254.169.254"]})
    with pytest.raises(SSRFError):
        check_url("http://cdn.test/latest/meta-data", resolver=resolver)


def test_unresolvable_host_blocked():
    with pytest.raises(SSRFError):
        check_url("http://does-not-exist.invalid/", resolver=_resolver({}))


def test_disallowed_port_blocked():
    with pytest.raises(SSRFError):
        check_url("http://example.com:8080/", resolver=PUBLIC)
    with pytest.raises(SSRFError):
        check_url("http://example.com:22/", resolver=PUBLIC)


def test_explicit_port_opt_in():
    checked = check_url("http://example.com:8080/", resolver=PUBLIC, extra_ports=(8080,))
    assert checked.port == 8080


def test_default_ports_ok_and_normalized():
    assert check_url("http://example.com/", resolver=PUBLIC).port == 80
    assert check_url("https://example.com:443/", resolver=PUBLIC).port == 443


@pytest.mark.parametrize(
    "ip, blocked",
    [
        ("93.184.216.34", False),
        ("8.8.8.8", False),
        ("127.0.0.1", True),
        ("10.1.2.3", True),
        ("172.16.0.1", True),
        ("192.168.0.1", True),
        ("169.254.10.20", True),
        ("::1", True),
        ("fe80::1", True),
        ("ff02::1", True),
        ("0.0.0.0", True),
        ("::", True),
        ("100.100.100.200", True),
        ("::ffff:10.0.0.1", True),
        ("not-an-ip", True),
    ],
)
def test_is_blocked_ip_matrix(ip, blocked):
    assert is_blocked_ip(ip) is blocked


def test_redirect_resolution_and_hop_revalidation():
    assert resolve_redirect_url("http://example.com/a", "/b") == "http://example.com/b"
    assert (
        resolve_redirect_url("http://example.com/a", "https://other.test/x")
        == "https://other.test/x"
    )
    assert resolve_redirect_url("http://example.com/a", None) is None
    assert resolve_redirect_url("http://example.com/a", "   ") is None
    # A redirect hop to a blocked host must fail the guard, not the fetch.
    target = resolve_redirect_url("http://example.com/a", "http://169.254.169.254/x")
    with pytest.raises(SSRFError):
        check_url(target, resolver=PUBLIC)


def test_body_cap():
    check_body_size(0)
    check_body_size(ssrf.MAX_BODY_BYTES)
    with pytest.raises(SSRFError):
        check_body_size(ssrf.MAX_BODY_BYTES + 1)


def test_robots_allow_disallow_and_fail_open():
    txt = "User-agent: *\nDisallow: /private/\n"
    parser = parse_robots_txt(txt, url="http://example.com/robots.txt")
    assert is_allowed_by_robots(parser, user_agent="*", url="http://example.com/public") is True
    assert is_allowed_by_robots(parser, user_agent="*", url="http://example.com/private/x") is False
    # No robots file (unfetchable) fails open.
    assert is_allowed_by_robots(None, user_agent="*", url="http://example.com/any") is True


def test_dns_cache_reuses_system_resolver(monkeypatch):
    clear_dns_cache()
    calls: list[str] = []

    def fake_default(hostname: str):
        calls.append(hostname)
        return ["93.184.216.34"]

    monkeypatch.setattr(ssrf, "default_resolver", fake_default)
    try:
        assert resolve_host("example.com") == ["93.184.216.34"]
        assert resolve_host("example.com") == ["93.184.216.34"]
        assert calls == ["example.com"]
    finally:
        clear_dns_cache()


def test_injected_resolver_bypasses_cache():
    calls: list[str] = []
    resolver = _resolver({"example.com": ["93.184.216.34"]})

    def counting(hostname: str):
        calls.append(hostname)
        return resolver(hostname)

    resolve_host("example.com", resolver=counting)
    resolve_host("example.com", resolver=counting)
    assert calls == ["example.com", "example.com"]


def test_ssrf_error_message_is_stable_and_safe():
    try:
        check_url("http://10.1.2.3/secret?token=abc", resolver=PUBLIC)
    except SSRFError as exc:
        assert "10.1.2.3" not in str(exc)
        assert "secret" not in str(exc)
    else:
        raise AssertionError("expected SSRFError")


# ------------------------------------------------------------------
# Plan 011 adversarial matrix (all mocked — zero live network)
# ------------------------------------------------------------------


def test_dns_rebinding_second_resolution_blocked():
    """A hostname that is safe on first resolution but flips to a private
    address on re-resolution must be refused on the second check. Injected
    resolvers bypass the cache, so the flip is always observed."""
    calls = {"n": 0}

    def flipflop(hostname: str):
        assert hostname == "rebind.test"
        calls["n"] += 1
        return ["93.184.216.34"] if calls["n"] == 1 else ["10.9.9.9"]

    checked = check_url("http://rebind.test/", resolver=flipflop)
    assert checked.ips == ("93.184.216.34",)
    with pytest.raises(SSRFError):
        check_url("http://rebind.test/", resolver=flipflop)
    assert calls["n"] == 2


@pytest.mark.parametrize(
    "ip",
    [
        "100.100.100.200",  # Alibaba metadata (public-looking)
        "fd00:ec2::254",  # AWS EC2 IPv6 metadata
    ],
)
def test_metadata_ips_reached_via_hostname_blocked(ip):
    resolver = _resolver({"cdn.test": [ip]})
    with pytest.raises(SSRFError) as exc_info:
        check_url("http://cdn.test/latest/meta-data", resolver=resolver)
    assert exc_info.value.CODE == "blocked_ssrf"


def test_any_blocked_address_in_multi_answer_blocks():
    """One private answer among several public ones still refuses the URL."""
    resolver = _resolver({"mixed.test": ["93.184.216.34", "10.0.0.1"]})
    with pytest.raises(SSRFError):
        check_url("http://mixed.test/", resolver=resolver)


def test_ipv6_metadata_literal_blocked():
    with pytest.raises(SSRFError):
        check_url("http://[fd00:ec2::254]/latest", resolver=PUBLIC)


def test_location_with_surrounding_whitespace_resolves_then_revalidates():
    target = resolve_redirect_url("http://example.com/a", "  /b  \n")
    assert target == "http://example.com/b"
    target = resolve_redirect_url("http://example.com/a", "\t https://other.test/x \n")
    assert target == "https://other.test/x"
    # Whitespace-padded hops to blocked hosts are still refused downstream.
    target = resolve_redirect_url("http://example.com/a", "  http://169.254.169.254/x \n")
    assert target == "http://169.254.169.254/x"
    with pytest.raises(SSRFError):
        check_url(target, resolver=PUBLIC)


def test_location_with_control_chars_never_crashes_guard():
    # Control characters must either resolve to something the guard can
    # vet, or resolve to nothing — never raise outside SSRFError/None.
    for location in (
        "http://example.com/\x00.evil/",
        "http://example.com/\r\nX-Injected: 1",
        "/a\x7fb",
    ):
        try:
            target = resolve_redirect_url("http://example.com/a", location)
        except SSRFError:
            continue
        assert target is None or isinstance(target, str)
        if target is not None:
            try:
                check_url(target, resolver=PUBLIC)
            except SSRFError:
                pass  # blocked is a valid outcome


def test_scheme_relative_redirect_resolves_then_revalidates():
    target = resolve_redirect_url("http://example.com/a", "//other.test/x")
    assert target == "http://other.test/x"
    with pytest.raises(SSRFError):
        check_url(resolve_redirect_url("http://example.com/a", "//10.0.0.1/x"), resolver=PUBLIC)


@pytest.mark.parametrize(
    "location",
    [None, "", "   ", "\t\n ", 123],
)
def test_empty_location_has_no_redirect_target(location):
    assert resolve_redirect_url("http://example.com/a", location) is None


def test_negative_body_size_refused():
    with pytest.raises(SSRFError):
        check_body_size(-1)


# ------------------------------------------------------------------
# Plan 013 connect-time re-resolution (all mocked — zero live network)
# ------------------------------------------------------------------

from chainlake_connector.files.ssrf import confirm_connect_targets


def test_confirm_accepts_stable_order_wobble_and_shrink():
    checked = check_url(
        "http://cdn.test/",
        resolver=_resolver({"cdn.test": ["93.184.216.34", "93.184.216.35"]}),
    )
    # Same set, different order: not a flip.
    confirm_connect_targets(
        checked, resolver=_resolver({"cdn.test": ["93.184.216.35", "93.184.216.34"]})
    )
    # Shrunken-but-vetted subset: records come and go, only additions matter.
    confirm_connect_targets(checked, resolver=_resolver({"cdn.test": ["93.184.216.35"]}))
    assert checked.ips == ("93.184.216.34", "93.184.216.35")


def test_confirm_rejects_flip_to_blocked():
    checked = check_url("http://rebind.test/", resolver=_resolver({"rebind.test": ["93.184.216.34"]}))
    with pytest.raises(SSRFError):
        confirm_connect_targets(checked, resolver=_resolver({"rebind.test": ["10.9.9.9"]}))


def test_confirm_rejects_unvetted_public_escape():
    """A flip to an address that was never vetted aborts even when the new
    address is itself public — DNS moved between check and connect."""
    checked = check_url("http://cdn.test/", resolver=_resolver({"cdn.test": ["93.184.216.34"]}))
    with pytest.raises(SSRFError):
        confirm_connect_targets(
            checked, resolver=_resolver({"cdn.test": ["93.184.216.34", "93.184.216.99"]})
        )


def test_confirm_rejects_unresolvable_at_connect():
    checked = check_url("http://cdn.test/", resolver=_resolver({"cdn.test": ["93.184.216.34"]}))
    with pytest.raises(SSRFError):
        confirm_connect_targets(checked, resolver=_resolver({"cdn.test": []}))


def test_confirm_skips_ip_literals_without_resolving():
    checked = check_url("http://93.184.216.34/", resolver=PUBLIC)

    def _boom(hostname: str):
        raise AssertionError("literals must never reach the resolver")

    confirm_connect_targets(checked, resolver=_boom)


def test_confirm_normalizes_mapped_ipv6_forms():
    checked = check_url(
        "http://cdn.test/", resolver=_resolver({"cdn.test": ["::ffff:93.184.216.34"]})
    )
    # Same address, plain form: representational wobble, not a flip.
    confirm_connect_targets(checked, resolver=_resolver({"cdn.test": ["93.184.216.34"]}))
