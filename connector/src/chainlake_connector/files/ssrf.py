"""SSRF guard for outbound web fetches (Plan 008).

The connector historically never fetched attacker-influenced URLs
(``transform.py`` allowlists logical source IDs and bans raw URLs). The web
fetcher is the first code that touches user-supplied URLs, so every URL —
the seed, every redirect hop, every ``robots.txt`` URL, every followed
link — passes through :func:`check_url` before any socket is opened.

Checks, in order: http/https scheme only, no userinfo, explicit port
allowlist (80/443 + caller opt-ins), cloud-metadata hostname blocklist,
DNS resolve (all returned addresses) against private/loopback/link-local/
multicast/reserved/unspecified ranges plus explicit metadata IPs, with a
short-TTL cache.

Residual DNS-rebinding window (documented, accepted): the resolve-then-check
happens before connect, so a hostname whose DNS flips between the check
and the TCP handshake (TTL shorter than :data:`DNS_CACHE_TTL`) could
redirect the already-approved fetch at a different address. Scrapling's
static fetcher defaults to ``follow_redirects="safe"`` (rejects redirects
to internal/private IPs) as a second layer, and every redirect hop is
re-validated here — but a same-hostname rebind mid-redirect-chain is not
fully closable without a pinned resolving dialer, which neither httpx nor
curl_cffi exposes cleanly. Callers that need hard guarantees must resolve
once and fetch by IP with an explicit Host header (not implemented: breaks
TLS SNI for public sites).

Plan 013 narrows the window with :func:`confirm_connect_targets`: a
second, cache-bypassing resolution immediately before each page connect
(check-time set from ``check_url`` vs fresh set). A flip to a blocked
address, or to any address that was not in the vetted set, aborts the
fetch. The transport still resolves a third time internally, so the final
microseconds remain uncovered — shorter fuse, same residual class.
Chromium (dynamic path) resolves on its own: the document relies on
entry + final-URL checks, subresources are re-resolved per request by the
route guard, so the browser path has no separate connect hook.
"""

from __future__ import annotations

import ipaddress
import socket
import threading
import urllib.parse
from dataclasses import dataclass, field
from typing import Callable, Dict, List, Optional, Sequence, Tuple
from urllib.robotparser import RobotFileParser

USER_AGENT = "chainlake-connector-webfetch/0.1 (static fetch; +internal)"

#: Ports fetchable without an explicit caller opt-in.
DEFAULT_ALLOWED_PORTS = frozenset({80, 443})

#: Cloud instance-metadata endpoints that are syntactically "public" but must
#: never be fetched. 169.254.169.254 is link-local (already blocked by range)
#: but listed explicitly so the intent survives any range-table change;
#: 100.100.100.200 (Alibaba Cloud) is routine public space.
METADATA_IPS = frozenset({"169.254.169.254", "100.100.100.200", "fd00:ec2::254"})

#: Hostnames that always resolve (or proxy) to instance metadata.
METADATA_HOSTNAMES = frozenset(
    {
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
        "instance-data-compute",
    }
)

#: Hostnames rejected without even resolving (loopback by name).
LOCAL_HOSTNAMES = frozenset({"localhost"})

#: Cap on a single fetched response body. Enforced while streaming so an
#: unbounded response cannot exhaust the worker before parsing.
MAX_BODY_BYTES = 2 * 1024 * 1024

#: How long resolved addresses are reused. Short on purpose (see the
#: rebinding note in the module docstring).
DNS_CACHE_TTL = 30.0

Resolver = Callable[[str], List[str]]


class SSRFError(ValueError):
    """A URL failed the SSRF guard. Messages are stable, caller-safe strings
    (no upstream text echoed) and the public contract code is ``blocked_ssrf``."""

    CODE = "blocked_ssrf"


@dataclass(frozen=True)
class CheckedUrl:
    """A URL that passed the guard at check time (not a connect-time guarantee)."""

    url: str
    scheme: str
    host: str
    port: int
    ips: Tuple[str, ...] = field(default_factory=tuple)


_dns_cache: Dict[str, Tuple[float, List[str]]] = {}
_dns_lock = threading.Lock()


def clear_dns_cache() -> None:
    """Drop cached resolutions (tests; long-lived processes on DNS change)."""
    with _dns_lock:
        _dns_cache.clear()


def default_resolver(hostname: str) -> List[str]:
    """Resolve via the system resolver, returning every address as text."""
    try:
        infos = socket.getaddrinfo(hostname, None, type=socket.SOCK_STREAM)
    except socket.gaierror:
        return []
    seen: List[str] = []
    for info in infos:
        ip = info[4][0]
        if ip not in seen:
            seen.append(ip)
    return seen


def resolve_host(hostname: str, *, resolver: Optional[Resolver] = None) -> List[str]:
    """Resolve all addresses for a hostname, with a short-TTL cache.

    The cache only applies to the system resolver; injected resolvers
    (tests) are called through every time so fakes stay deterministic.
    """
    if resolver is not None:
        return list(resolver(hostname))
    now = _monotonic()
    with _dns_lock:
        cached = _dns_cache.get(hostname)
        if cached is not None and now - cached[0] < DNS_CACHE_TTL:
            return list(cached[1])
    ips = default_resolver(hostname)
    with _dns_lock:
        _dns_cache[hostname] = (now, list(ips))
    return ips


def _monotonic() -> float:
    import time

    return time.monotonic()


def _unwrap(ip: str) -> str:
    """Map IPv4-mapped IPv6 (``::ffff:1.2.3.4``) to its IPv4 form so range
    checks cannot be dodged with a mapped literal."""
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return ip
    mapped = getattr(addr, "ipv4_mapped", None)
    if mapped is not None:
        return str(mapped)
    # NAT64 / 6to4 style embeddings are out of scope for literal checks;
    # resolved names are still vetted as returned.
    return ip


def is_blocked_ip(ip: str) -> bool:
    """True when no public fetch may go to this literal address."""
    if ip in METADATA_IPS:
        return True
    try:
        addr = ipaddress.ip_address(_unwrap(ip))
    except ValueError:
        return True
    # NOTE: `is_global` alone is not sufficient — this Python reports
    # multicast (ff02::1, 224.0.0.1) as global, so every non-public
    # attribute is checked explicitly.
    if (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    ):
        return True
    return str(addr) in METADATA_IPS


def _default_port(scheme: str) -> int:
    return 443 if scheme == "https" else 80


def check_url(
    url: str,
    *,
    allowed_ports: Sequence[int] = tuple(DEFAULT_ALLOWED_PORTS),
    extra_ports: Sequence[int] = (),
    resolver: Optional[Resolver] = None,
) -> CheckedUrl:
    """Validate one outbound URL. Raises :class:`SSRFError` on any refusal.

    ``allowed_ports`` replaces the default set; ``extra_ports`` adds caller
    opt-ins on top of it. DNS uses ``resolver`` when given (tests), else the
    cached system resolver.
    """
    if not isinstance(url, str) or not url:
        raise SSRFError("URL must be a non-empty string.")
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        raise SSRFError("URL is malformed.")
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https"):
        raise SSRFError("Only http and https URLs may be fetched.")
    host = (parts.hostname or "").lower().rstrip(".")
    if not host:
        raise SSRFError("URL has no host.")
    if parts.username or parts.password or "@" in (parts.netloc or ""):
        raise SSRFError("URLs with credentials may not be fetched.")
    if host in LOCAL_HOSTNAMES or host in METADATA_HOSTNAMES:
        raise SSRFError("URL host is blocked.")
    try:
        port = parts.port if parts.port is not None else _default_port(scheme)
    except ValueError:
        raise SSRFError("URL port is invalid.")
    allowed = set(allowed_ports) | set(extra_ports or ())
    if port not in allowed:
        raise SSRFError("URL port is not allowed.")
    # IP literals are checked as themselves — never sent to the resolver
    # (a resolver answering for a literal would bypass the range check).
    try:
        ipaddress.ip_address(host)
        ips = [host]
    except ValueError:
        ips = resolve_host(host, resolver=resolver)
        if not ips:
            raise SSRFError("URL host does not resolve.")
    blocked = [ip for ip in ips if is_blocked_ip(ip)]
    if blocked:
        raise SSRFError("URL host resolves to a blocked address.")
    return CheckedUrl(url=url, scheme=scheme, host=host, port=port, ips=tuple(ips))


def confirm_connect_targets(
    checked: CheckedUrl, *, resolver: Optional[Resolver] = None
) -> None:
    """Connect-time re-resolution (Plan 013): re-resolve ``checked.host``
    fresh — bypassing the TTL cache on purpose — immediately before the
    socket is opened, and refuse when the fresh set escapes the vetted set.

    Refuses when: the host no longer resolves (fail-closed); any fresh
    address is blocked (:func:`is_blocked_ip`); or any fresh address was
    not in the check-time set (an unvetted address — even a public one —
    means DNS moved between check and connect). A shrunken-but-vetted
    subset is allowed (records come and go; only unvetted additions or
    blocked addresses matter).

    IP literals skip this entirely (no DNS involved — nothing can flip).

    Raises :class:`SSRFError`. Narrows but does not close the window: the
    transport resolves a third time internally (httpx/Chromium do their own
    DNS), so a flip in the final microseconds is still possible. Comparison
    normalizes IPv4-mapped IPv6 forms so a representational wobble is not a
    false flip.
    """
    try:
        ipaddress.ip_address(checked.host)
        return  # Literal address: no DNS, nothing to re-resolve.
    except ValueError:
        pass
    if resolver is not None:
        # Injected resolvers (tests) are called through every time, so
        # scripted flip-flop sequences stay deterministic.
        fresh = list(resolver(checked.host))
    else:
        # Deliberate cache bypass: the TTL cache would hand back the
        # check-time set and the re-resolution would prove nothing.
        fresh = default_resolver(checked.host)
    if not fresh:
        raise SSRFError("URL host does not resolve.")
    if any(is_blocked_ip(ip) for ip in fresh):
        raise SSRFError("URL host resolves to a blocked address.")
    vetted = {_unwrap(ip) for ip in checked.ips}
    if any(_unwrap(ip) not in vetted for ip in fresh):
        raise SSRFError("URL host resolution changed before connect.")


def resolve_redirect_url(base_url: str, location: Optional[str]) -> Optional[str]:
    """Resolve a ``Location`` header value against the requesting URL.

    Returns None when there is no usable redirect target (missing/empty
    header, or unparseable). Callers re-run :func:`check_url` on the result,
    so every redirect hop is re-validated.
    """
    if not location or not isinstance(location, str) or not location.strip():
        return None
    try:
        return urllib.parse.urljoin(base_url, location.strip())
    except ValueError:
        return None


def check_body_size(length: int, *, limit: int = MAX_BODY_BYTES) -> None:
    """Refuse an over-cap response body (stable ``blocked_ssrf`` refusal)."""
    if length < 0:
        raise SSRFError("Response body size is unknown.")
    if length > limit:
        raise SSRFError("Response body exceeds the size cap.")


def parse_robots_txt(body: bytes | str, *, url: str) -> Optional[RobotFileParser]:
    """Parse a fetched robots.txt; None when it is missing/unparseable.

    Callers treat None as "no robots file" (fail-open, the crawler
    convention). ``url`` is only the parser's reference URL, never fetched.
    """
    try:
        text = body.decode("utf-8", errors="replace") if isinstance(body, bytes) else body
        parser = RobotFileParser(url)
        parser.parse(text.splitlines())
        return parser
    except Exception:
        return None


def is_allowed_by_robots(
    parser: Optional[RobotFileParser], *, user_agent: str, url: str
) -> bool:
    """Robots verdict for one page URL. No parser (unfetchable robots.txt)
    means allowed."""
    if parser is None:
        return True
    try:
        return bool(parser.can_fetch(user_agent, url))
    except Exception:
        return True
