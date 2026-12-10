"""End-to-end bridge tests: Bridge loop + MockPrinter + in-memory database."""
import asyncio
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

import quickprint_bridge.main as main
from quickprint_bridge.config import AutoPrintConfig, PrinterConfig, Settings
from quickprint_bridge.mock_printer import MockPrinter
from quickprint_bridge.notify import Notifier

from .fake_db import FakeDB

SPEED = 20000.0   # 20 minutes simulated in 0.06 s


@pytest.fixture(autouse=True)
def fast(monkeypatch):
    monkeypatch.setattr(main, "START_GRACE_S", 0.05)
    monkeypatch.setattr(main, "AUTO_PRINT_EVERY_S", 0.0)


def make(tmp_path: Path, dry_run=False):
    db = FakeDB()
    db.add("settings", id=1, auto_print_global=False, paused=False, min_print_seconds=None, max_print_seconds=None)
    db.add("settings_private", id=1, ntfy_topic=None, ntfy_server="https://ntfy.sh")
    for pid, model, cam in (("a1", "A1", "none"), ("p1s", "P1S", "jpeg6000")):
        db.add("printers", id=pid, name=pid, model=model, auto_print_enabled=False,
               auto_print_supported=cam != "none", needs_plate_clear=False, last_job_outcome=None,
               current_request_id=None, plate_roi=None, calibrate_requested_at=None, reference_at=None,
               snapshot_requested_at=None, snapshot_at=None, last_seen=None)
    d_a1 = db.add("designs", id=101, slug="stand", name="Stand", file_path="local:demo/x.gcode.3mf",
                  print_seconds=1200, printer_model="A1", enabled=True, force_visible=None, plate=1)
    d_p1s = db.add("designs", id=102, slug="spinner", name="Spinner", file_path="local:demo/y.gcode.3mf",
                   print_seconds=1200, printer_model="P1S", enabled=True, force_visible=None, plate=1)
    printers = {
        "a1": PrinterConfig(id="a1", model="A1"),
        "p1s": PrinterConfig(id="p1s", model="P1S", camera="jpeg6000",
                             auto_print=AutoPrintConfig(confirm_delay_s=0.01)),
    }
    s = Settings(supabase_url="http://x", supabase_key="k", printers=printers, catalog_dir=tmp_path / "cat",
                 data_dir=tmp_path / "data", dry_run=dry_run, mock_speed=SPEED, progress_interval_s=0)
    b = main.Bridge(s, db=db, notifier=Notifier())
    b.realtime = None
    return b, db, d_a1, d_p1s


async def boot(b):
    for c in b.clients.values():
        await c.connect()
    b._last_request_id = 0
    b.mode = "mock"


async def run_until(b, cond, timeout=5.0):
    t = time.monotonic()
    while time.monotonic() - t < timeout:
        await b.tick()
        if cond():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("condition not reached")


def titles(b):
    return [t for t, _ in b.notifier.sent]


def test_happy_path(tmp_path):
    async def go():
        b, db, d_a1, _ = make(tmp_path)
        await boot(b)
        r = db.request(d_a1["id"], status="approved", printer_id="a1", approved_via="admin",
                       approved_at=datetime.now(timezone.utc).isoformat())
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "printing"
        assert db.get("printers", "a1")["current_request_id"] == r["id"]
        await run_until(b, lambda: db.get("print_requests", r["id"])["status"] == "done")
        p = db.get("printers", "a1")
        assert p["needs_plate_clear"] is True and p["last_job_outcome"] == "done"
        assert db.get("print_requests", r["id"])["progress"] == 100
        assert "✅ Print done" in titles(b)
        assert db.tables["bridge_status"][0]["mode"] == "mock"
    asyncio.run(go())


def test_busy_printer_requeues_and_notifies(tmp_path):
    async def go():
        b, db, d_a1, _ = make(tmp_path)
        await boot(b)
        mock: MockPrinter = b.clients["a1"]
        mock.speed = 1.0          # make the "other" print last
        await mock.upload_file(Path("x"), "other")
        await mock.start_print("other", 1, b.s.printers["a1"].print_options, "someone at the printer")
        r = db.request(d_a1["id"], status="approved", printer_id="a1", approved_at="2026-01-01T00:00:00Z")
        await b.tick()
        row = db.get("print_requests", r["id"])
        assert row["status"] == "queued" and "PREPARE" in row["reason"]
        assert "Print not started" in titles(b)
    asyncio.run(go())


def test_admin_stop_is_executed(tmp_path):
    async def go():
        b, db, d_a1, _ = make(tmp_path)
        await boot(b)
        b.clients["a1"].speed = 1.0
        r = db.request(d_a1["id"], status="approved", printer_id="a1", approved_at="2026-01-01T00:00:00Z")
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "printing"
        # admin presses Stop (possibly while the bridge was offline: the flag just waits in the DB)
        db.get("print_requests", r["id"])["control_requested"] = "stop"
        await b.tick()
        row = db.get("print_requests", r["id"])
        assert row["status"] == "stopped"
        assert db.get("printers", "a1")["last_job_outcome"] == "stopped"
        assert b.clients["a1"].state.gcode_state == "IDLE"
    asyncio.run(go())


def test_stop_before_start_never_starts(tmp_path):
    async def go():
        b, db, d_a1, _ = make(tmp_path)
        await boot(b)
        r = db.request(d_a1["id"], status="stopped", printer_id="a1")
        await b.tick()
        assert b.clients["a1"].state.gcode_state == "IDLE"
        assert db.get("print_requests", r["id"])["status"] == "stopped"
    asyncio.run(go())


def test_failure_is_reported(tmp_path):
    async def go():
        b, db, d_a1, _ = make(tmp_path)
        b.clients["a1"].cfg.mock_fail_rate = 1.0
        await boot(b)
        r = db.request(d_a1["id"], status="approved", printer_id="a1", approved_at="2026-01-01T00:00:00Z")
        await run_until(b, lambda: db.get("print_requests", r["id"])["status"] == "failed")
        assert db.get("printers", "a1")["last_job_outcome"] == "failed"
        assert "❌ Print failed" in titles(b)
    asyncio.run(go())


def test_new_request_notification(tmp_path):
    async def go():
        b, db, d_a1, _ = make(tmp_path)
        await boot(b)
        db.request(d_a1["id"])
        await b.tick()
        await b.tick()
        assert titles(b).count("🖨️ New print request") == 1
    asyncio.run(go())


def enable_auto(db):
    db.get("settings", 1)["auto_print_global"] = True
    db.get("printers", "p1s")["auto_print_enabled"] = True


def test_auto_print_end_to_end(tmp_path):
    async def go():
        b, db, _, d_p1s = make(tmp_path)
        await boot(b)
        # 1. calibrate the empty plate
        db.get("printers", "p1s")["calibrate_requested_at"] = datetime.now(timezone.utc).isoformat()
        await b.tick()
        assert (tmp_path / "data" / "reference" / "p1s.jpg").exists()
        assert db.get("printers", "p1s")["reference_path"] == "reference/p1s.jpg"
        # 2. a maker requests a P1S design; auto-print approves it
        enable_auto(db)
        r = db.request(d_p1s["id"])
        await b.tick()
        row = db.get("print_requests", r["id"])
        assert row["status"] in ("approved", "printing"), db.get("printers", "p1s")["last_plate_check"]
        assert row["approved_via"] == "auto"
        check = db.get("printers", "p1s")["last_plate_check"]
        assert check["allowed"] and len(check["snapshot_paths"]) == 2
        assert any(a["action"] == "autoprint.decision" for a in db.tables["audit_log"])
        await run_until(b, lambda: db.get("print_requests", r["id"])["status"] == "done")
        # 3. the finished part is still on the plate -> next request must NOT auto-start
        r2 = db.request(d_p1s["id"], maker="Lin")
        await b.tick()
        assert db.get("print_requests", r2["id"])["status"] == "pending"
        check = db.get("printers", "p1s")["last_plate_check"]
        assert check["allowed"] is False and check["verdict"] == "blocked"
        assert any("Auto-print waiting" in t for t in titles(b))
        # 4. a human removes the part and taps "Mark plate clear" -> now it auto-starts
        db.get("printers", "p1s")["needs_plate_clear"] = False
        await b.tick()     # mock notices the flag change and clears its simulated plate
        await run_until(b, lambda: db.get("print_requests", r2["id"])["status"] in ("approved", "printing"))
    asyncio.run(go())


def test_auto_print_blocked_after_failure_and_by_kill_switch(tmp_path):
    async def go():
        b, db, _, d_p1s = make(tmp_path)
        await boot(b)
        db.get("printers", "p1s")["calibrate_requested_at"] = datetime.now(timezone.utc).isoformat()
        await b.tick()
        enable_auto(db)
        db.get("printers", "p1s")["last_job_outcome"] = "failed"
        r = db.request(d_p1s["id"])
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "pending"
        assert "previous_job" in db.get("printers", "p1s")["last_plate_check"]["summary"]
        # kill switch: nothing is even evaluated
        db.get("printers", "p1s")["last_job_outcome"] = None
        db.get("settings", 1)["auto_print_global"] = False
        db.get("printers", "p1s")["last_plate_check"] = None
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "pending"
        assert db.get("printers", "p1s")["last_plate_check"] is None
    asyncio.run(go())


def test_dry_run_never_starts(tmp_path):
    async def go():
        b, db, d_a1, d_p1s = make(tmp_path, dry_run=True)
        await boot(b)
        db.get("printers", "p1s")["calibrate_requested_at"] = datetime.now(timezone.utc).isoformat()
        await b.tick()
        enable_auto(db)
        r = db.request(d_p1s["id"])
        r2 = db.request(d_a1["id"], status="approved", printer_id="a1", approved_at="2026-01-01T00:00:00Z")
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "pending"
        assert db.get("print_requests", r2["id"])["status"] == "approved"
        assert db.get("printers", "p1s")["last_plate_check"]["dry_run"] is True
        assert b.clients["a1"].state.gcode_state == "IDLE"
    asyncio.run(go())
