"""Regression tests for the QC review fixes (stop during start, file cache, auto-print
of makers' files, Bambuddy restart, background starts, database blips, upload sweep)."""
import asyncio
import time
from datetime import datetime, timedelta, timezone

import httpx
import pytest

import quickprint_bridge.main as main
from quickprint_bridge.auto_print import filament_problem, static_gates, wish_type
from quickprint_bridge.bambuddy import BambuddyApi, BambuddyPrinter
from quickprint_bridge.config import PrinterConfig
from quickprint_bridge.printer_base import PrinterState
from quickprint_bridge.supabase_api import SupabaseError

from .test_bambuddy import FakeBambuddy, make_bridge as make_bambuddy_bridge
from .test_bridge_flow import boot, make


@pytest.fixture(autouse=True)
def fast(monkeypatch):
    monkeypatch.setattr(main, "START_GRACE_S", 0.05)
    monkeypatch.setattr(main, "AUTO_PRINT_EVERY_S", 0.0)


def now(dt=0.0):
    return (datetime.now(timezone.utc) + timedelta(seconds=dt)).isoformat()


def test_stop_pressed_while_sending_stops_the_printer(tmp_path):
    async def go():
        b, db, d_a1, _ = make(tmp_path)
        await boot(b)
        r = db.request(d_a1["id"], status="approved", printer_id="a1", approved_at=now())
        cl = b.clients["a1"]
        orig = cl.start_print

        async def start_then_stop_lands(*a, **k):
            db.get("print_requests", r["id"])["status"] = "stopped"     # admin pressed Stop meanwhile
            await orig(*a, **k)
        cl.start_print = start_then_stop_lands
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "stopped"
        assert cl.state.status != "printing"
        p = db.get("printers", "a1")
        assert p["needs_plate_clear"] and p["last_job_outcome"] == "stopped"
        assert any("stopped right after starting" in t for t, _ in b.notifier.sent)
    asyncio.run(go())


def test_database_blip_after_start_does_not_send_it_twice(tmp_path):
    async def go():
        b, db, d_a1, _ = make(tmp_path)
        await boot(b)
        r = db.request(d_a1["id"], status="approved", printer_id="a1", approved_at=now())
        orig = db.update
        fails = {"n": 1}

        async def flaky(table, filters, values):
            if table == "print_requests" and values.get("status") == "printing" and fails["n"]:
                fails["n"] -= 1
                raise SupabaseError("PATCH 503")
            return await orig(table, filters, values)
        db.update = flaky
        sent = {"n": 0}
        cl = b.clients["a1"]
        o2 = cl.start_print

        async def counting(*a, **k):
            sent["n"] += 1
            await o2(*a, **k)
        cl.start_print = counting
        with pytest.raises(SupabaseError):
            await b.tick()
        await b.tick()
        assert sent["n"] == 1
        assert db.get("print_requests", r["id"])["status"] == "printing"
    asyncio.run(go())


def test_same_file_name_from_two_makers_does_not_mix(tmp_path):
    async def go():
        b, db, _, _ = make(tmp_path)
        db.storage["designs/uploads/userA/part.gcode.3mf"] = b"A"
        db.storage["designs/uploads/userB/part.gcode.3mf"] = b"B"
        pa = await b.fetch_file({"file_path": "storage:uploads/userA/part.gcode.3mf", "printer_model": "A1"})
        pb = await b.fetch_file({"file_path": "storage:uploads/userB/part.gcode.3mf", "printer_model": "A1"})
        assert pa != pb and pa.read_bytes() == b"A" and pb.read_bytes() == b"B"
        # no checksum: a replaced file is fetched again, not served from the cache
        db.storage["designs/uploads/userA/part.gcode.3mf"] = b"A2"
        pa = await b.fetch_file({"file_path": "storage:uploads/userA/part.gcode.3mf", "printer_model": "A1"})
        assert pa.read_bytes() == b"A2"
    asyncio.run(go())


def test_auto_print_never_takes_a_makers_own_file(tmp_path):
    async def go():
        b, db, _, d_p1s = make(tmp_path)
        await boot(b)
        db.get("settings", 1).update(auto_print_global=True)
        db.get("printers", "p1s").update(auto_print_enabled=True)
        up = db.add("designs", id=900, slug="upload-x", name="Maker upload", file_path="local:demo/y.gcode.3mf",
                    print_seconds=600, printer_model="P1S", enabled=True, plate=1, source="upload",
                    needs_slicing=False)
        r_up = db.request(up["id"])
        await b.calibrate("p1s", b.clients["p1s"])
        r_cat = db.request(d_p1s["id"])
        for _ in range(30):
            await b.tick()
            await asyncio.sleep(0.02)
            if db.get("print_requests", r_cat["id"])["status"] != "pending":
                break
        assert db.get("print_requests", r_up["id"])["status"] == "pending"
        assert db.get("print_requests", r_cat["id"])["approved_via"] == "auto"
    asyncio.run(go())


def test_auto_print_gates_on_source_and_filament():
    row = {"model": "P1S", "auto_print_enabled": True, "auto_print_supported": True,
           "loaded_filaments": [{"slot": "Ext", "type": "PETG", "color": "#A4AAAC"}]}
    cfg = PrinterConfig(id="p1s", model="P1S", camera="jpeg6000")
    st = PrinterState(connected=True, gcode_state="IDLE", bed_temp=25.0, door_open=False)
    s = {"auto_print_global": True}
    cat = {"printer_model": "P1S", "enabled": True, "source": "catalog", "name": "x"}

    def job_gate(design, wish=None):
        return next(c for c in static_gates(settings=s, printer_row=row, printer_cfg=cfg, state=st,
                                            design=design, wish=wish) if c.name == "job")
    assert job_gate(cat).ok
    assert not job_gate({**cat, "source": "upload"}).ok
    assert not job_gate({**cat, "needs_slicing": True}).ok
    assert not job_gate(cat, "PLA · #DDC8F2").ok
    assert job_gate(cat, "PETG · #A4AAAC").ok and job_gate(cat, "Any").ok
    assert wish_type("pla · #fff000") == "PLA" and wish_type("#DDC8F2") is None
    assert filament_problem("PLA", []) is None


def test_slow_upload_does_not_hold_up_stop_on_another_printer(tmp_path):
    async def go():
        b, db, d_a1, d_p1s = make(tmp_path)
        await boot(b)
        b.inline_starts = False            # as in the running service
        rp = db.request(d_p1s["id"], status="approved", printer_id="p1s", approved_at=now())
        await b.tick()
        await asyncio.gather(*b._start_tasks.values())
        assert db.get("print_requests", rp["id"])["status"] == "printing"
        ra = db.request(d_a1["id"], status="approved", printer_id="a1", approved_at=now())
        cl = b.clients["a1"]
        orig = cl.upload_file

        async def slow_upload(*a, **k):
            await asyncio.sleep(1.5)
            await orig(*a, **k)
        cl.upload_file = slow_upload
        await b.tick()                     # A1 starts sending in the background
        db.get("print_requests", rp["id"])["control_requested"] = "stop"
        t = time.monotonic()
        await b.tick()
        assert db.get("print_requests", rp["id"])["status"] == "stopped"
        assert time.monotonic() - t < 1.0
        await asyncio.gather(*b._start_tasks.values())
        await b.tick()
        assert db.get("print_requests", ra["id"])["status"] == "printing"
    asyncio.run(go())


def test_bambuddy_job_is_picked_up_again_after_a_restart(tmp_path):
    async def go():
        fake = FakeBambuddy()
        b, db, d = make_bambuddy_bridge(tmp_path, fake)
        db.get("settings_private", 1).update(print_backend="bambuddy", bambuddy_url="http://bambuddy.lan:8000")
        db.get("bridge_secrets", 1)["bambuddy_api_key"] = "bb_good"
        db.get("printers", "p1s")["bambuddy_printer_id"] = 7
        for c in b.clients.values():
            await c.connect()
        await b.tick()
        r = db.request(d["id"], status="approved", printer_id="p1s", approved_at=now())
        await b.tick()
        row = db.get("print_requests", r["id"])
        assert row["status"] == "printing" and row["backend_job_id"] == str(max(fake.queue))

        # bridge restarts while Bambuddy still holds the job (e.g. waiting for filament)
        for c in b.clients.values():
            await c.close()
        b2, _, _ = make_bambuddy_bridge(tmp_path, fake)
        b2.db = db
        row["started_at"] = now(-600)       # long past the start grace period
        for c in b2.clients.values():
            await c.connect()
        await b2.tick()
        await b2.tick()
        assert db.get("print_requests", r["id"])["status"] == "printing"   # not "stopped at the printer"
        assert b2.clients["p1s"].job_id == int(row["backend_job_id"])
        # and Stop still cancels the queued item
        row["control_requested"] = "stop"
        await b2.tick()
        assert fake.queue[int(row["backend_job_id"])]["status"] == "cancelled"
        for c in b2.clients.values():
            await c.close()
    asyncio.run(go())


def test_unused_uploads_are_swept(tmp_path):
    async def go():
        b, db, _, _ = make(tmp_path)
        db.storage["designs/uploads/u1/used.gcode"] = b"x"
        db.storage["designs/uploads/u1/orphan.gcode"] = b"x"
        db.storage["designs/uploads/u2/fresh.gcode"] = b"x"
        db.storage_created["designs/uploads/u2/fresh.gcode"] = now()
        db.add("designs", id=950, slug="upload-u", name="u", file_path="storage:uploads/u1/used.gcode",
               printer_model="A1", source="upload", enabled=True)
        await b.sweep_uploads()
        assert set(k for k in db.storage if k.startswith("designs/uploads/")) == {
            "designs/uploads/u1/used.gcode", "designs/uploads/u2/fresh.gcode"}
    asyncio.run(go())
