"""Failover between two bridges (the Pi and a standby PC) through the database lease."""
import asyncio
from dataclasses import replace
from datetime import datetime, timezone

import pytest

import quickprint_bridge.main as main
from quickprint_bridge.notify import Notifier

from .test_bambuddy import FakeBambuddy, make_bridge as make_bambuddy_bridge
from .test_bridge_flow import boot, make


def pair(tmp_path):
    """Two bridges sharing one database: 'pi' and 'pc'."""
    a, db, d_a1, _ = make(tmp_path)
    a.s = replace(a.s, bridge_id="pi", lease_ttl_s=10)
    b = main.Bridge(replace(a.s, bridge_id="pc"), db=db, notifier=Notifier())
    b.realtime = None
    db.add("bridge_status", id=1, last_seen=None)
    for x in (a, b):
        x._lease_in_use = True
    return a, b, db, d_a1


def expire(db):
    db.lease["expires"] = 0.0


def test_only_one_bridge_holds_the_lease(tmp_path):
    async def go():
        a, b, db, _ = pair(tmp_path)
        assert await a.claim_lease() is True
        assert await b.claim_lease() is False and b.lease_holder == "pi"
        assert await a.claim_lease() is True          # renewal
        expire(db)
        assert await b.claim_lease() is True          # takeover after the pi stopped renewing
        assert await a.claim_lease() is False and a.lease_holder == "pc"
    asyncio.run(go())


def test_standby_waits_then_takes_over_and_tells_admins(tmp_path):
    async def go():
        a, b, db, _ = pair(tmp_path)
        assert await a.claim_lease()
        waiter = asyncio.create_task(b.wait_for_lease())
        await asyncio.sleep(0.1)
        assert not waiter.done()
        assert db.get("bridge_status", 1)["standby_host"] == "pc"       # dashboard can show the standby
        assert db.get("bridge_status", 1)["standby_seen"]
        expire(db)
        b.wake.set()
        await asyncio.wait_for(waiter, 2)
        assert db.lease["holder"] == "pc"
        assert any("took over" in t for t, _ in b.notifier.sent)
    asyncio.run(go())


def test_active_bridge_that_loses_the_lease_stops_acting(tmp_path, monkeypatch):
    async def go():
        a, b, db, d_a1 = pair(tmp_path)
        await boot(a)
        assert await a.claim_lease()
        expire(db)
        assert await b.claim_lease()                  # e.g. the pi was cut off for longer than the TTL
        a.s = replace(a.s, lease_ttl_s=0.2)
        await asyncio.wait_for(a.keep_lease(), 2)
        assert a.lease_lost and a.stopping and not a.lease_valid()
        r = db.request(d_a1["id"], status="approved", printer_id="a1", approved_at=datetime.now(timezone.utc).isoformat())
        await a.tick()                                # does nothing any more
        assert db.get("print_requests", r["id"])["status"] == "approved"
    asyncio.run(go())


def test_no_start_once_the_lease_is_too_old(tmp_path, monkeypatch):
    """A bridge that couldn't renew for 2/3 of the TTL must not send a start: a standby may be taking over."""
    async def go():
        a, b, db, d_a1 = pair(tmp_path)
        await boot(a)
        assert await a.claim_lease()
        a._lease_ok_at -= a.s.lease_ttl_s              # last renewal long ago
        r = db.request(d_a1["id"], status="approved", printer_id="a1", approved_via="admin",
                       approved_at=datetime.now(timezone.utc).isoformat())
        await a.tick()
        assert db.get("print_requests", r["id"])["status"] == "approved"   # left for the lease holder
        assert a.clients["a1"].state.status != "printing"
        assert await a.claim_lease()                   # renewed: now it starts
        await a.tick()
        assert db.get("print_requests", r["id"])["status"] == "printing"
    asyncio.run(go())


def test_clean_stop_hands_over_at_once(tmp_path):
    async def go():
        a, b, db, _ = pair(tmp_path)
        assert await a.claim_lease()
        await a.release_lease()
        assert await b.claim_lease() is True
    asyncio.run(go())


def test_old_database_without_lease_runs_as_single_bridge(tmp_path):
    async def go():
        a, b, db, _ = pair(tmp_path)
        db.lease_missing = True
        assert await a.claim_lease() is True and not a.lease_supported
        assert a.lease_valid()
        await a.heartbeat(message="x")
        assert "host" not in db.get("bridge_status", 1)       # column may not exist yet
    asyncio.run(go())


def test_heartbeat_names_the_active_bridge(tmp_path):
    async def go():
        a, b, db, _ = pair(tmp_path)
        assert await a.claim_lease()
        await a.heartbeat(message="x")
        assert db.get("bridge_status", 1)["host"] == "pi"
    asyncio.run(go())


def test_print_backend_lan_ignores_bambuddy_setting(tmp_path):
    async def go():
        fake = FakeBambuddy()
        b, db, _ = make_bambuddy_bridge(tmp_path, fake)
        b.s = replace(b.s, print_backend="lan")
        for c in b.clients.values():
            await c.connect()
        db.get("settings_private", 1).update(print_backend="bambuddy", bambuddy_url="http://bambuddy.lan:8000")
        db.get("bridge_secrets", 1)["bambuddy_api_key"] = "bb_good"
        db.get("printers", "p1s")["bambuddy_printer_id"] = 7
        await b.tick()
        assert b.bambuddy is None
        assert type(b.clients["p1s"]).__name__ == "MockPrinter"
    asyncio.run(go())


def test_bad_print_backend_value_is_refused(tmp_path):
    a, db, _, _ = make(tmp_path)
    with pytest.raises(SystemExit):
        main.Bridge(replace(a.s, print_backend="bambuddy"), db=db, notifier=Notifier())


def test_standby_fetches_the_empty_plate_reference_from_supabase(tmp_path):
    async def go():
        a, db, _, _ = make(tmp_path)
        db.storage["snapshots/reference/p1s.jpg"] = b"JPEG-REF"
        row = {"reference_path": "reference/p1s.jpg", "reference_at": datetime.now(timezone.utc).isoformat()}
        assert await a.load_reference("p1s", row) == b"JPEG-REF"          # no local copy yet
        assert a.reference_file("p1s").read_bytes() == b"JPEG-REF"
        db.storage["snapshots/reference/p1s.jpg"] = b"NEWER"
        assert await a.load_reference("p1s", row) == b"JPEG-REF"          # local copy is current
        assert await a.load_reference("p1s", {"reference_path": None}) == b"JPEG-REF"
    asyncio.run(go())
