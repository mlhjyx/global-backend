"""Build-time, fail-loud patch for the pinned Crawl4AI egress broker."""

from pathlib import Path

TARGET = Path("/app/egress_broker.py")
MARKER = "# global-backend fake-IP fallback (R1-safety)"
PATCH = f"""

{MARKER}
from fakeip_resolver import make_resolver as _global_make_resolver
_resolve = _global_make_resolver(_resolve)
"""

PORT_PATCH = """
import ipaddress as _ipaddress
import socket as _socket
from urllib.parse import urlsplit as _split_url

_ENGINE_BLOCKED_PORTS = frozenset((
  1080, 1099, 1433, 1521, 2049, 2181, 2375, 2376, 2379, 2380,
  3306, 3389, 4369, 4646, 4647, 4648, 5000, 5060, 5061, 5432,
  5672, 5900, 5984, 5985, 5986, 6000, 6379, 6432, 6443, 6665,
  6666, 6667, 6668, 6669, 6697, 8123, 8200, 8201, 8300, 8301,
  8302, 8500, 8501, 8502, 8503, 8600, 9042, 9090, 9100, 9200,
  9300, 10250, 10255, 10256, 10257, 10259, 11211, 11434, 15671,
  15672, 16379, 26379, 27017,
))
# Python is_global includes multicast and some special-purpose globally reachable
# networks. The engine admits only ordinary unicast (ipaddr.js SpecialRanges).
_ENGINE_SPECIAL = tuple(map(_ipaddress.ip_network, (
    "192.0.0.0/24", "192.88.99.0/24", "192.175.48.0/24", "192.31.196.0/24", "192.52.193.0/24",
    "fec0::/10", "::ffff:0:0:0/96", "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16",
    "2001::/23", "2620:4f:8000::/48", "5f00::/16", "3fff::/20",
)))
_upstream_forbidden_ip = is_forbidden_ip


def is_forbidden_ip(ip_str):
    if _upstream_forbidden_ip(ip_str):
        return True
    address = _ipaddress.ip_address(ip_str)
    return address.is_multicast or any(address in network for network in _ENGINE_SPECIAL)


_upstream_resolve_and_pin = resolve_and_pin


def resolve_and_pin(url):
    parts = _split_url(str(url))
    try:
        host = parts.hostname
        port = parts.port if parts.port is not None else (443 if parts.scheme == "https" else 80)
        if (not host or parts.username is not None or parts.password is not None or len(str(url)) > 2000
                or port in _ENGINE_BLOCKED_PORTS or (port < 1024 and port not in (80, 443))):
            raise EgressBlocked()
        try:
            _socket.inet_aton(host)
        except OSError:
            try:
                _ipaddress.ip_address(host)
            except ValueError:
                return _upstream_resolve_and_pin(url)
    except (ValueError, UnicodeError):
        pass
    raise EgressBlocked()
"""

source = TARGET.read_text(encoding="utf-8")
for required in ("def _resolve(host: str, port: int):", "def resolve_and_pin", "def set_egress_proxy"):
    if required not in source:
        raise SystemExit(f"pinned Crawl4AI egress contract changed: missing {required}")
if MARKER in source:
    raise SystemExit("fake-IP fallback patch already present unexpectedly")
TARGET.write_text(source + PATCH + PORT_PATCH, encoding="utf-8")
compile(TARGET.read_text(encoding="utf-8"), str(TARGET), "exec")
