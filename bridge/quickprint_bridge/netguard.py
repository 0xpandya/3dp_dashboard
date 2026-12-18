"""
Where the bridge is allowed to send the Bambuddy API key.

The Bambuddy address is set by admins in the web app, so a hijacked admin account
could point it at its own server and collect the key, or use the bridge to probe
other machines. The bridge therefore only talks to Bambuddy when its address is on
a network listed in BAMBUDDY_ALLOWED_NETWORKS (default: this machine, private LAN
ranges and the Tailscale tailnet range). BAMBUDDY_URL in .env pins the address
outright, and the admin setting is then ignored.

Hostnames are resolved and every address they resolve to must be allowed, so a
MagicDNS name such as http://pi.tailnet-name.ts.net:8000 works, while a public
hostname does not.
"""
from __future__ import annotations

import ipaddress
import socket
from typing import Callable, Iterable, Optional
from urllib.parse import urlsplit

IpNet = ipaddress.IPv4Network | ipaddress.IPv6Network

# "private" expands to these. 100.64.0.0/10 and fd7a:115c:a1e0::/48 are the
# addresses Tailscale gives devices on a tailnet.
PRIVATE_NETWORKS = (
    "127.0.0.0/8", "::1/128",                                 # this machine
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",          # LAN
    "fc00::/7",                                               # IPv6 ULA (LAN)
    "100.64.0.0/10", "fd7a:115c:a1e0::/48",                   # Tailscale
)
TAILSCALE_NETWORKS = ("100.64.0.0/10", "fd7a:115c:a1e0::/48", "127.0.0.0/8", "::1/128")


def parse_networks(spec: Optional[str]) -> list[IpNet]:
    """'private' (default), 'tailscale', or a comma list of CIDRs / addresses, freely mixed."""
    out: list[IpNet] = []
    for part in (spec or "private").split(","):
        part = part.strip().lower()
        if not part:
            continue
        if part == "private":
            out += [ipaddress.ip_network(n) for n in PRIVATE_NETWORKS]
        elif part == "tailscale":
            out += [ipaddress.ip_network(n) for n in TAILSCALE_NETWORKS]
        else:
            try:
                out.append(ipaddress.ip_network(part, strict=False))
            except ValueError as e:
                raise SystemExit(f"BAMBUDDY_ALLOWED_NETWORKS: {part!r} is not a network ({e})") from e
    return out


def _resolve(host: str) -> list[str]:
    infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    return sorted({str(i[4][0]) for i in infos})


def url_problem(url: str, allowed: Iterable[IpNet],
                resolve: Callable[[str], list[str]] = _resolve) -> Optional[str]:
    """None if the bridge may send the key to this URL, else a reason for the admin."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return f"{url!r} is not a valid address"
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return f"{url!r} is not an http(s) address"
    host = parts.hostname
    try:
        addrs = [str(ipaddress.ip_address(host))]
    except ValueError:
        try:
            addrs = resolve(host)
        except OSError as e:
            return f"the bridge can't look up {host} ({e})"
        if not addrs:
            return f"the bridge can't look up {host}"
    nets = list(allowed)
    for a in addrs:
        ip = ipaddress.ip_address(a.split("%", 1)[0])
        if getattr(ip, "ipv4_mapped", None):
            ip = ip.ipv4_mapped
        if not any(ip.version == n.version and ip in n for n in nets):
            return (f"{host} ({a}) is not on the LAN or the tailnet, so the bridge won't send the "
                    "Bambuddy key there. Use Bambuddy's LAN or Tailscale address, or change "
                    "BAMBUDDY_ALLOWED_NETWORKS in the bridge's .env.")
    return None
