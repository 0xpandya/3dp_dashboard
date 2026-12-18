"""Bambuddy backend: driver against a fake Bambuddy API + live backend switching in the bridge."""
import asyncio
import json
from datetime import datetime, timezone
from pathlib import Path

import httpx
import pytest

import quickprint_bridge.main as main
from quickprint_bridge.bambuddy import BambuddyApi, BambuddyPrinter, merge_state
from quickprint_bridge.config import PrinterConfig, Settings
from quickprint_bridge.mock_printer import MockPrinter
from quickprint_bridge.notify import Notifier

from .fake_db import FakeDB


class FakeBambuddy:
    """Just enough of Bambuddy's /api/v1 to exercise the driver."""

    def __init__(self, key="bb_good"):
        self.key = key
        self.printers = {7: {"id": 7, "name": "P1S bay", "model": "P1S", "serial_number": "01P", "is_active": True}}
        self.state = {7: "IDLE"}
        self.progress = {7: 0.0}
        self.subtask: dict[int, str] = {}
        self.files: dict[int, str] = {}
        self.queue: dict[int, dict] = {}
        self.calls: list[str] = []
        self.manual_start = False
        self._id = 100

    def handler(self, req: httpx.Request) -> httpx.Response:
        path = req.url.path.removeprefix("/api/v1")
        self.calls.append(f"{req.method} {path}")
        if req.headers.get("X-API-Key") != self.key:
            return httpx.Response(401, json={"detail": "Invalid API key"})
        if req.method == "GET" and path == "/printers/":
            return httpx.Response(200, json=list(self.printers.values()))
        if req.method == "GET" and path.startswith("/printers/") and path.endswith("/status"):
            bid = int(path.split("/")[2])
            return httpx.Response(200, json={"id": bid, "name": "x", "connected": True, "state": self.state[bid],
                                             "progress": self.progress[bid], "remaining_time": 12,
                                             "temperatures": {"nozzle": 220.0, "bed": 60.0}, "hms_errors": [],
                                             "subtask_name": self.subtask.get(bid)})
        if req.method == "POST" and path == "/library/files":
            self._id += 1
            self.files[self._id] = "file"
            assert b"filename=" in req.content
            return httpx.Response(200, json={"id": self._id, "filename": "f", "file_type": "3mf", "file_size": 1,
                                             "thumbnail_path": None})
        if req.method == "GET" and path.startswith("/library/files/"):
            fid = int(path.split("/")[3])
            return httpx.Response(200 if fid in self.files else 404, json={"id": fid, "detail": "Not found"})
        if req.method == "POST" and path == "/queue/":
            body = json.loads(req.content)
            self._id += 1
            item = {"id": self._id, "status": "pending", "printer_id": body["printer_id"],
                    "library_file_id": body["library_file_id"], "plate_id": body["plate_id"],
                    "manual_start": self.manual_start, "waiting_reason": None}
            self.queue[self._id] = item
            return httpx.Response(200, json=item)
        if req.method == "GET" and path.startswith("/queue/"):
            return httpx.Response(200, json=self.queue[int(path.split("/")[2])])
        if req.method == "POST" and path.endswith("/cancel"):
            self.queue[int(path.split("/")[2])]["status"] = "cancelled"
            return httpx.Response(200, json={})
        if req.method == "POST" and path.startswith("/printers/"):
            bid = int(path.split("/")[2])
            if path.endswith("/print/stop"):
                self.state[bid] = "IDLE"
            return httpx.Response(200, json={})
        if req.method == "GET" and path.endswith("/camera/snapshot"):
            return httpx.Response(200, content=b"\xff\xd8jpeg")
        return httpx.Response(404, json={"detail": f"no route {path}"})

    # simulate Bambuddy's scheduler dispatching and the printer finishing
    def dispatch(self, item_id: int):
        it = self.queue[item_id]
        it["status"] = "printing"
        self.state[it["printer_id"]] = "RUNNING"
        self.progress[it["printer_id"]] = 40

    def finish(self, item_id: int):
        it = self.queue[item_id]
        it["status"] = "completed"
        self.state[it["printer_id"]] = "FINISH"
        self.progress[it["printer_id"]] = 100


def api_for(fake: FakeBambuddy, key="bb_good"):
    return BambuddyApi("http://bambuddy.lan:8000", key, transport=httpx.MockTransport(fake.handler))


# ------------------------------------------------------------------ pure state merge
def test_merge_state_pending_item_reads_as_prepare():
    st = merge_state({"connected": True, "state": "IDLE", "progress": 0}, {"status": "pending"})
    assert st.gcode_state == "PREPARE" and st.status == "printing"


def test_merge_state_dispatched_item_on_leftover_failed_state():
    st = merge_state({"connected": True, "state": "FAILED"}, {"status": "printing"})
    assert st.gcode_state == "PREPARE"


def test_printer_left_in_failed_state_can_start():
    st = merge_state({"connected": True, "state": "FAILED"}, None)
    assert st.idle_problem() is None
    st = merge_state({"connected": True, "state": "FAILED", "hms_errors": [{"code": "0500_1", "severity": 1}]}, None)
    assert "HMS" in st.idle_problem()


def test_merge_state_dead_item_reads_as_failed():
    st = merge_state({"connected": True, "state": "IDLE"}, {"status": "failed"})
    assert st.gcode_state == "FAILED" and st.status == "error"


def test_merge_state_no_status_is_offline():
    st = merge_state(None, None, "can't reach")
    assert st.status == "offline"


def test_merge_state_units_and_warnings():
    st = merge_state({"connected": True, "state": "RUNNING", "progress": 41.6, "remaining_time": 5,
                      "temperatures": {"nozzle": 215, "bed": 55},
                      "hms_errors": [{"code": "0300_1", "severity": 3}]}, None)
    assert (st.progress, st.remaining_seconds, st.nozzle_temp, st.hms_errors) == (42, 300, 215, [])


# ------------------------------------------------------------------ driver
def test_driver_upload_queue_and_stop(tmp_path):
    async def go():
        fake = FakeBambuddy()
        p = BambuddyPrinter("p1s", "P1S", 7, api_for(fake), tmp_path, has_camera=True, poll_s=0.01)
        await p.connect()
        assert p.state.status == "idle" and p.state.nozzle_temp == 220.0
        f = tmp_path / "x.gcode.3mf"
        f.write_bytes(b"data")
        await p.upload_file(f, "qp_x_1.gcode.3mf")
        await p.upload_file(f, "qp_x_1.gcode.3mf")      # cached: no second upload
        assert sum(c == "POST /library/files" for c in fake.calls) == 1
        await p.start_print("qp_x_1.gcode.3mf", 2, None, "Mo - Robot")
        item = next(iter(fake.queue.values()))
        assert item["plate_id"] == 2 and "POST /printers/7/clear-plate" in fake.calls
        assert p.state.gcode_state == "PREPARE"
        await p.stop()                                      # still pending: cancels the queue item
        assert item["status"] == "cancelled"
        assert await p.get_snapshot() == b"\xff\xd8jpeg"
        await p.close()
    asyncio.run(go())


def test_driver_refuses_review_held_jobs(tmp_path):
    async def go():
        fake = FakeBambuddy()
        fake.manual_start = True
        p = BambuddyPrinter("p1s", "P1S", 7, api_for(fake), tmp_path)
        f = tmp_path / "x.gcode"
        f.write_bytes(b"G28")
        await p.upload_file(f, "x.gcode")
        with pytest.raises(main.PrinterError, match="review"):
            await p.start_print("x.gcode", 1, None, "job")
        assert next(iter(fake.queue.values()))["status"] == "cancelled"
    asyncio.run(go())


def test_bad_key_is_a_clear_error(tmp_path):
    async def go():
        fake = FakeBambuddy()
        with pytest.raises(main.PrinterError, match="API key"):
            await api_for(fake, key="bb_wrong").list_printers()
    asyncio.run(go())


# ------------------------------------------------------------------ bridge integration
@pytest.fixture(autouse=True)
def fast(monkeypatch):
    monkeypatch.setattr(main, "START_GRACE_S", 0.05)


def make_bridge(tmp_path: Path, fake: FakeBambuddy):
    db = FakeDB()
    db.add("settings", id=1, auto_print_global=False, paused=False)
    db.add("settings_private", id=1, ntfy_topic=None, ntfy_server="https://ntfy.sh", print_backend="lan",
           bambuddy_url=None, bambuddy_check_requested_at=None)
    db.add("bridge_secrets", id=1, bambuddy_api_key=None)
    db.add("bambuddy_status", id=1, ok=False, printers=[])
    for pid, model in (("a1", "A1"), ("p1s", "P1S")):
        db.add("printers", id=pid, name=pid, model=model, auto_print_enabled=False, camera_available=False,
               needs_plate_clear=False, last_job_outcome=None, current_request_id=None, last_seen=None,
               bambuddy_printer_id=None, calibrate_requested_at=None, snapshot_requested_at=None)
    db.storage["designs/uploads/u1/abc-robot.gcode"] = b"G28\n"
    d = db.add("designs", id=201, slug="upload-abc", name="Robot", file_path="storage:uploads/u1/abc-robot.gcode",
               print_seconds=600, printer_model="P1S", enabled=True, plate=1, source="upload", needs_slicing=False)
    s = Settings(supabase_url="http://x", supabase_key="k", catalog_dir=tmp_path / "cat", data_dir=tmp_path / "data",
                 printers={"a1": PrinterConfig(id="a1", model="A1"), "p1s": PrinterConfig(id="p1s", model="P1S")},
                 mock_speed=20000.0, progress_interval_s=0)
    b = main.Bridge(s, db=db, notifier=Notifier())
    b.realtime = None
    b._last_request_id = 0
    b.bambuddy_factory = lambda url, key: BambuddyApi(url, key, transport=httpx.MockTransport(fake.handler))
    b.resolve_host = lambda host: {"bambuddy.lan": ["192.168.1.50"], "pi.tail1234.ts.net": ["100.101.102.103"]}.get(host, ["93.184.216.34"])
    return b, db, d


def test_backend_switch_and_print_through_bambuddy(tmp_path):
    async def go():
        fake = FakeBambuddy()
        b, db, d = make_bridge(tmp_path, fake)
        for c in b.clients.values():
            await c.connect()
        await b.tick()
        assert isinstance(b.clients["p1s"], MockPrinter)

        # admin switches to Bambuddy but forgot the key
        db.get("settings_private", 1).update(print_backend="bambuddy", bambuddy_url="http://bambuddy.lan:8000")
        await b.tick()
        assert "API key" in db.get("bambuddy_status", 1)["error"]
        assert isinstance(b.clients["p1s"], MockPrinter)

        # key set: connection test lists Bambuddy's printers
        db.get("bridge_secrets", 1)["bambuddy_api_key"] = "bb_good"
        db.get("settings_private", 1)["bambuddy_check_requested_at"] = "now"
        await b.tick()
        st = db.get("bambuddy_status", 1)
        assert st["ok"] and st["printers"][0]["id"] == 7 and st["printers"][0]["state"] == "IDLE"

        # link p1s to Bambuddy printer 7: client swaps, a1 stays on its LAN/mock client
        db.get("printers", "p1s")["bambuddy_printer_id"] = 7
        await b.tick()
        assert isinstance(b.clients["p1s"], BambuddyPrinter) and isinstance(b.clients["a1"], MockPrinter)
        assert db.get("printers", "p1s")["status"] == "idle" and b.mode == "mixed"

        # an approved plain .gcode upload goes to Bambuddy's library + queue
        r = db.request(d["id"], status="approved", printer_id="p1s", approved_via="admin",
                       approved_at=datetime.now(timezone.utc).isoformat())
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "printing"
        item_id = max(fake.queue)
        assert fake.queue[item_id]["library_file_id"] in fake.files
        assert any(c == "POST /library/files" for c in fake.calls)

        # Bambuddy is still uploading to the printer: no false "stopped at the printer"
        await asyncio.sleep(0.1)
        await b.clients["p1s"].poll()
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "printing"

        fake.dispatch(item_id)
        await b.clients["p1s"].poll()
        await b.tick()
        assert db.get("print_requests", r["id"])["progress"] == 40

        # a backend change while printing waits for the job to finish
        db.get("settings_private", 1)["print_backend"] = "lan"
        await b.tick()
        assert isinstance(b.clients["p1s"], BambuddyPrinter)
        db.get("settings_private", 1)["print_backend"] = "bambuddy"

        fake.finish(item_id)
        await b.clients["p1s"].poll()
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "done"
        assert db.get("printers", "p1s")["needs_plate_clear"] is True

        # back to LAN once idle
        db.get("settings_private", 1)["print_backend"] = "lan"
        await b.tick()
        assert isinstance(b.clients["p1s"], MockPrinter)
        for c in b.clients.values():
            await c.close()
    asyncio.run(go())


def test_lan_backend_refuses_plain_gcode_on_real_printers(tmp_path):
    assert main.file_ext("storage:uploads/u/a.GCODE") == ".gcode"
    assert main.file_ext("local:x.gcode.3mf") == ".gcode.3mf"
    assert main.safe_name("Robot arm (v2)!") == "Robot_arm_v2"


def test_unsliced_upload_is_requeued(tmp_path):
    async def go():
        fake = FakeBambuddy()
        b, db, d = make_bridge(tmp_path, fake)
        d["needs_slicing"] = True
        for c in b.clients.values():
            await c.connect()
        r = db.request(d["id"], status="approved", printer_id="p1s", approved_via="admin",
                       approved_at=datetime.now(timezone.utc).isoformat())
        await b.tick()
        row = db.get("print_requests", r["id"])
        assert row["status"] == "queued" and "slicing" in row["reason"]
        for c in b.clients.values():
            await c.close()
    asyncio.run(go())


def test_bambuddy_failure_reason_reaches_the_request(tmp_path):
    async def go():
        fake = FakeBambuddy()
        b, db, d = make_bridge(tmp_path, fake)
        db.get("settings_private", 1).update(print_backend="bambuddy", bambuddy_url="http://bambuddy.lan:8000")
        db.get("bridge_secrets", 1)["bambuddy_api_key"] = "bb_good"
        db.get("printers", "p1s")["bambuddy_printer_id"] = 7
        await b.tick()
        r = db.request(d["id"], status="approved", printer_id="p1s", approved_via="admin",
                       approved_at=datetime.now(timezone.utc).isoformat())
        await b.tick()
        item_id = max(fake.queue)
        fake.queue[item_id].update(status="failed", error_message="No filament loaded matches the file. It needs PLA")
        await asyncio.sleep(0.1)
        await b.clients["p1s"].poll()
        await b.tick()
        row = db.get("print_requests", r["id"])
        assert row["status"] == "failed"
        assert row["reason"].startswith("Bambuddy: No filament loaded")
        for c in b.clients.values():
            await c.close()
    asyncio.run(go())


def test_print_started_in_bambuddy_shows_as_busy(tmp_path):
    async def go():
        fake = FakeBambuddy()
        b, db, d = make_bridge(tmp_path, fake)
        db.get("settings_private", 1).update(print_backend="bambuddy", bambuddy_url="http://bambuddy.lan:8000")
        db.get("bridge_secrets", 1)["bambuddy_api_key"] = "bb_good"
        db.get("printers", "p1s")["bambuddy_printer_id"] = 7
        await b.tick()
        assert db.get("printers", "p1s")["status"] == "idle"
        # someone starts a print in Bambuddy itself
        fake.state[7], fake.progress[7], fake.subtask[7] = "RUNNING", 37.0, "Benchy_PLA.gcode.3mf"
        await b.clients["p1s"].poll()
        await b.tick()
        row = db.get("printers", "p1s")
        assert (row["status"], row["progress"], row["current_file"], row["current_request_id"]) == \
            ("printing", 37, "Benchy_PLA", None)
        # and an approved Quick Print job for that printer waits instead of starting
        r = db.request(d["id"], status="approved", printer_id="p1s", approved_via="admin",
                       approved_at=datetime.now(timezone.utc).isoformat())
        await b.tick()
        assert db.get("print_requests", r["id"])["status"] == "queued"
        assert not fake.queue
        fake.state[7], fake.subtask[7] = "FINISH", ""
        await b.clients["p1s"].poll()
        await b.tick()
        assert db.get("printers", "p1s")["current_file"] is None
        for c in b.clients.values():
            await c.close()
    asyncio.run(go())
