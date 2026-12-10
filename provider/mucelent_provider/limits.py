"""Per-client abuse limits for the provider's free and unpaid endpoints.

The client is the TCP peer, except that cloudflared runs on this host: a request it forwards
arrives from loopback and carries the visitor's address in CF-Connecting-IP. That header is
trusted only from a loopback peer, because any other peer could set it (as `site/src/ip.ts`).
"""
from __future__ import annotations

import ipaddress
from collections import deque

# An IPv6 visitor usually controls at least a /64 and often a /48 (a VPS or a home delegation),
# so counting per address, or per /64, lets one person rotate past the limit.
IPV6_PREFIX = 48
WINDOW_S = 3600.0
MAX_TRACKED = 10_000


def _parse(addr: str | None) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    if not addr:
        return None
    try:
        ip = ipaddress.ip_address(addr.strip())
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def client_ip(peer: str | None, cf_connecting_ip: str | None) -> str:
    """The address a request is counted under, before bucketing."""
    peer_ip = _parse(peer)
    if peer_ip is None:
        return "unknown"
    if peer_ip.is_loopback:
        forwarded = _parse(cf_connecting_ip)
        if forwarded is not None:
            return str(forwarded)
    return str(peer_ip)


def rate_key(ip: str) -> str:
    """IPv4 whole; IPv6 reduced to its /48."""
    parsed = _parse(ip)
    if isinstance(parsed, ipaddress.IPv6Address):
        return str(ipaddress.ip_network(f"{parsed}/{IPV6_PREFIX}", strict=False))
    return str(parsed) if parsed is not None else ip


def client_key(peer: str | None, cf_connecting_ip: str | None) -> str:
    return rate_key(client_ip(peer, cf_connecting_ip))


class SlidingQuota:
    """At most `limit` uses per key in any `window_s`; a use can be handed back."""

    def __init__(self, limit: int, window_s: float = WINDOW_S):
        self.limit, self.window_s = limit, window_s
        self._uses: dict[str, deque[float]] = {}

    def _prune(self, key: str, now: float) -> deque[float]:
        q = self._uses.get(key, deque())
        while q and now - q[0] >= self.window_s:
            q.popleft()
        return q

    def take(self, key: str, now: float) -> bool:
        q = self._prune(key, now)
        if len(q) >= self.limit:
            return False
        if key not in self._uses and len(self._uses) >= MAX_TRACKED:
            self._evict(now)
        q.append(now)
        self._uses[key] = q
        return True

    def give_back(self, key: str) -> None:
        q = self._uses.get(key)
        if q:
            q.pop()

    def _evict(self, now: float) -> None:
        for k in [k for k in self._uses if not self._prune(k, now)]:
            del self._uses[k]
        if len(self._uses) >= MAX_TRACKED:  # all live: drop the oldest entry
            self._uses.pop(next(iter(self._uses)))
