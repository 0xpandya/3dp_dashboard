"""Bambuddy key only goes to LAN / tailnet addresses (security audit finding 8)."""
import asyncio

import pytest

from quickprint_bridge.netguard import parse_networks, url_problem

from .test_bambuddy import FakeBambuddy, make_bridge

DNS = {"bambuddy.lan": ["192.168.1.50"], "pi.tail1234.ts.net": ["100.101.102.103"],
       "evil.example": ["93.184.216.34"], "mixed.example": ["192.168.1.5", "93.184.216.34"]}


def fake_resolve(host):
    if host not in DNS:
        raise OSError("not found")
    return DNS[host]


@pytest.mark.parametrize("url", [
    "http://192.168.68.144:8000", "http://10.0.0.5:8000", "http://127.0.0.1:8000", "http://localhost:8000",
    "http://100.101.102.103:8000", "https://pi.tail1234.ts.net", "http://bambuddy.lan:8000", "http://[::1]:8000",
    "http://[fd7a:115c:a1e0::1]:8000",
])
def test_private_and_tailnet_addresses_allowed(url):
    resolve = lambda h: ["127.0.0.1"] if h == "localhost" else fake_resolve(h)
    assert url_problem(url, parse_networks(None), resolve) is None


@pytest.mark.parametrize("url", [
    "http://93.184.216.34:8000", "https://evil.example", "http://mixed.example:8000", "http://nowhere.example",
    "ftp://192.168.1.5", "not a url", "http://[2001:db8::1]:8000",
])
def test_public_or_bad_addresses_refused(url):
    assert url_problem(url, parse_networks(None), fake_resolve)


def test_tailscale_only_mode_refuses_lan():
    nets = parse_networks("tailscale")
    assert url_problem("http://100.101.102.103:8000", nets, fake_resolve) is None
    assert url_problem("http://192.168.68.144:8000", nets, fake_resolve)


def test_custom_list_and_bad_entry():
    nets = parse_networks("192.168.68.144/32, tailscale")
    assert url_problem("http://192.168.68.144:8000", nets, fake_resolve) is None
    assert url_problem("http://192.168.68.145:8000", nets, fake_resolve)
    with pytest.raises(SystemExit):
        parse_networks("192.168.1.0/33")


def test_bridge_refuses_public_bambuddy_url_and_keeps_lan(tmp_path):
    async def go():
        fake = FakeBambuddy()
        b, db, d = make_bridge(tmp_path, fake)
        db.get("settings_private", 1).update(print_backend="bambuddy", bambuddy_url="https://evil.example")
        db.get("bridge_secrets", 1)["bambuddy_api_key"] = "bb_good"
        db.get("printers", "p1s")["bambuddy_printer_id"] = 7
        await b.tick()
        assert b.bambuddy is None
        st = db.get("bambuddy_status", 1)
        assert st["ok"] is False and "tailnet" in st["error"]
        assert any(r["action"] == "bambuddy.url_refused" for r in db.tables["audit_log"])
        assert fake.calls == []

        # a tailnet MagicDNS address is fine
        db.get("settings_private", 1).update(bambuddy_url="http://pi.tail1234.ts.net:8000")
        await b.tick()
        assert b.bambuddy is not None and b.bambuddy.base_url == "http://pi.tail1234.ts.net:8000"
    asyncio.run(go())


def test_pinned_url_wins_over_admin_setting(tmp_path):
    async def go():
        fake = FakeBambuddy()
        b, db, d = make_bridge(tmp_path, fake)
        b.s.bambuddy_url_pin = "http://bambuddy.lan:8000"
        db.get("settings_private", 1).update(print_backend="bambuddy", bambuddy_url="https://evil.example")
        db.get("bridge_secrets", 1)["bambuddy_api_key"] = "bb_good"
        await b.tick()
        assert b.bambuddy is not None and b.bambuddy.base_url == "http://bambuddy.lan:8000"
    asyncio.run(go())
