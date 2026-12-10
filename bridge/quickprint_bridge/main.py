"""
Quick Print bridge service: the only thing that talks to the printers.

Loop (every POLL_INTERVAL seconds, or immediately when Supabase Realtime
reports a change):

  1. read settings, printers and active requests from Supabase
  2. push printer status (state, progress, temps) at most every PROGRESS_INTERVAL
  3. execute admin controls (stop / pause / resume) on printing jobs
  4. start approved jobs: re-check the printer is idle right before sending;
     if not, put the job back to `queued` and notify admins
  5. follow printing jobs -> done / failed / stopped; after any job the printer
     is flagged needs_plate_clear (a human or the camera check clears it)
  6. P1S auto-print evaluation (see auto_print.py)
  7. camera snapshots + "Calibrate empty plate" requests
  8. notify admins about new requests
  9. heartbeat (bridge_status.last_seen) so the dashboard can show "bridge offline"

Safety rules:
  * never retry a start automatically after an error: the job goes back to the
    admins (queued + reason + notification)
  * a lost connection never starts anything; admin stop requests stay flagged in
    the database and are executed when the bridge/printer is reachable again
  * idempotent: every status change is a compare-and-set on the current status
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import logging
import signal
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from . import __version__
from .auto_print import evaluate as evaluate_auto_print
from .bambu_lan import BambuLanPrinter
from .config import PrinterConfig, Settings, load_settings
from .mock_printer import MockPrinter
from .notify import Notifier
from .plate_check import build_checker
from .printer_base import PrinterClient, PrinterError
from .state_machine import Status, can_transition
from .supabase_api import RealtimeListener, SupabaseClient, SupabaseError

log = logging.getLogger("bridge")

START_GRACE_S = 90           # ignore stale IDLE/FINISH reports this long after sending a start
AUTO_PRINT_EVERY_S = 60      # evaluate auto-print at most this often per printer
NOTIFY_DEDUPE_S = 600        # don't repeat the same warning more often than this


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def parse_ts(v: Optional[str]) -> Optional[datetime]:
    if not v:
        return None
    try:
        return datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError:
        return None


def make_client(cfg: PrinterConfig, mock_speed: float = 30.0) -> PrinterClient:
    if cfg.driver == "bambu":
        return BambuLanPrinter(cfg)
    return MockPrinter(cfg, speed=mock_speed)


class Bridge:
    def __init__(self, settings: Settings, db: Optional[SupabaseClient] = None,
                 notifier: Optional[Notifier] = None):
        self.s = settings
        self.db = db or SupabaseClient(settings.supabase_url, settings.supabase_key)
        self.notifier = notifier or Notifier(settings.ntfy_server, settings.ntfy_topic,
                                             settings.telegram_bot_token, settings.telegram_chat_id,
                                             settings.public_app_url)
        self.clients: dict[str, PrinterClient] = {
            pid: make_client(cfg, settings.mock_speed) for pid, cfg in settings.printers.items()}
        self.wake = asyncio.Event()
        self.stopping = False
        self._last_push: dict[str, float] = {}
        self._last_pushed: dict[str, dict] = {}
        self._job_push: dict[int, float] = {}
        self._started_mono: dict[int, float] = {}
        self._last_auto: dict[str, float] = {}
        self._last_snapshot: dict[str, float] = {}
        self._notified: dict[str, float] = {}
        self._plate_flag_seen: dict[str, bool] = {}
        self._last_request_id: Optional[int] = None
        self._last_heartbeat = 0.0
        self.realtime: Optional[RealtimeListener] = None

    # ------------------------------------------------------------------ setup
    async def start(self) -> None:
        mode = "mock" if all(isinstance(c, MockPrinter) for c in self.clients.values()) else (
            "live" if not any(isinstance(c, MockPrinter) for c in self.clients.values()) else "mixed")
        log.info("Quick Print bridge %s starting (%s mode%s) with printers: %s", __version__, mode,
                 ", DRY RUN" if self.s.dry_run else "", ", ".join(self.clients))
        self.mode = mode
        for pid, c in self.clients.items():
            try:
                await c.connect()
            except PrinterError as e:
                log.error("[%s] connect failed: %s", pid, e)
        rows = await self.db.select("print_requests", "select=id&order=id.desc&limit=1")
        self._last_request_id = rows[0]["id"] if rows else 0
        self.realtime = RealtimeListener(self.s.supabase_url, self.s.supabase_key,
                                         ["print_requests", "printers", "settings"], self.wake)

    async def run_forever(self) -> None:
        await self.start()
        rt = asyncio.create_task(self.realtime.run_forever()) if self.realtime else None
        try:
            while not self.stopping:
                try:
                    await self.tick()
                except SupabaseError as e:
                    log.error("Supabase error: %s", e)
                except Exception:  # noqa: BLE001 - keep running, never auto-start on error
                    log.exception("tick failed")
                try:
                    await asyncio.wait_for(self.wake.wait(), timeout=self.s.poll_interval_s)
                except asyncio.TimeoutError:
                    pass
                self.wake.clear()
        finally:
            if rt:
                rt.cancel()
            await self.heartbeat(message="stopped")
            for c in self.clients.values():
                await c.close()
            await self.notifier.close()
            await self.db.close()

    # ------------------------------------------------------------------ main tick
    async def tick(self) -> None:
        settings = await self.db.select_one("settings", "select=*&id=eq.1") or {}
        private = await self.db.select_one("settings_private", "select=ntfy_topic,ntfy_server&id=eq.1") or {}
        self.notifier.configure(private.get("ntfy_topic"), private.get("ntfy_server"))
        printers = {p["id"]: p for p in await self.db.select("printers", "select=*")}
        active = await self.db.select(
            "print_requests",
            "select=*,design:designs(*)&status=in.(approved,printing)&order=approved_at.asc")

        await self.sync_mock_plates(printers)
        await self.push_printer_status(printers, active)
        await self.handle_controls(active)
        for job in [j for j in active if j["status"] == Status.APPROVED.value]:
            await self.start_job(job, printers)
        for job in [j for j in active if j["status"] == Status.PRINTING.value]:
            await self.follow_job(job, printers)
        await self.camera_tasks(printers)
        await self.auto_print_tasks(printers, settings)
        await self.notify_new_requests()
        await self.heartbeat()

    # ------------------------------------------------------------------ helpers
    async def notify_once(self, key: str, title: str, message: str, priority: str = "default") -> None:
        t = time.monotonic()
        if t - self._notified.get(key, -1e9) < NOTIFY_DEDUPE_S:
            return
        self._notified[key] = t
        await self.notifier.send(title, message, priority=priority)

    async def audit(self, action: str, target: str, details: dict[str, Any], actor: str = "bridge") -> None:
        try:
            await self.db.insert("audit_log", {"actor_label": actor, "action": action, "target": target,
                                               "details": details})
        except SupabaseError as e:
            log.warning("audit insert failed: %s", e)

    async def set_status(self, job: dict, new: Status, **extra: Any) -> bool:
        """Compare-and-set the request status. Returns False if someone else changed it first."""
        cur = job["status"]
        if not can_transition(cur, new):
            log.warning("refusing illegal transition %s -> %s for request %s", cur, new.value, job["id"])
            return False
        values = {"status": new.value, **extra}
        rows = await self.db.update("print_requests", f"id=eq.{job['id']}&status=eq.{cur}", values)
        if rows:
            job.update(rows[0])
            return True
        return False

    async def update_printer(self, pid: str, values: dict[str, Any]) -> None:
        await self.db.update("printers", f"id=eq.{pid}", values)

    # ------------------------------------------------------------------ 1. status push
    async def push_printer_status(self, printers: dict[str, dict], active: list[dict]) -> None:
        current = {j["printer_id"]: j["id"] for j in active if j["status"] == "printing"}
        for pid, client in self.clients.items():
            if pid not in printers:
                await self.notify_once(f"missing:{pid}", "Printer not in database",
                                       f"Printer '{pid}' is in printers.toml but not in the printers table.")
                continue
            st = client.state
            values = {
                "status": st.status, "gcode_state": st.gcode_state, "progress": st.progress,
                "remaining_seconds": st.remaining_seconds, "nozzle_temp": st.nozzle_temp,
                "bed_temp": st.bed_temp, "hms_errors": st.hms_errors,
                "current_request_id": current.get(pid),
            }
            t = time.monotonic()
            changed_state = {k: values[k] for k in ("status", "gcode_state", "current_request_id")} != {
                k: self._last_pushed.get(pid, {}).get(k) for k in ("status", "gcode_state", "current_request_id")}
            if changed_state or t - self._last_push.get(pid, 0) >= self.s.progress_interval_s:
                await self.update_printer(pid, {**values, "last_seen": now_iso() if st.connected else
                                                printers[pid].get("last_seen")})
                self._last_push[pid] = t
                self._last_pushed[pid] = values

    # ------------------------------------------------------------------ 2. controls
    async def handle_controls(self, active: list[dict]) -> None:
        for job in active:
            action = job.get("control_requested")
            if not action or job["status"] != "printing":
                continue
            client = self.clients.get(job["printer_id"])
            if client is None:
                continue
            try:
                if action == "stop":
                    await client.stop()
                    if await self.set_status(job, Status.STOPPED, reason=job.get("reason") or "Stopped by the team",
                                             control_requested=None):
                        await self.update_printer(job["printer_id"], {"needs_plate_clear": True,
                                                                      "last_job_outcome": "stopped",
                                                                      "current_request_id": None})
                        await self.audit("printer.stop_sent", f"request:{job['id']}", {"printer": job["printer_id"]})
                elif action == "pause":
                    await client.pause()
                    await self.db.update("print_requests", f"id=eq.{job['id']}&control_requested=eq.pause",
                                         {"control_requested": None})
                elif action == "resume":
                    await client.resume()
                    await self.db.update("print_requests", f"id=eq.{job['id']}&control_requested=eq.resume",
                                         {"control_requested": None})
            except PrinterError as e:
                # leave the flag set: it is retried every tick until the printer is reachable
                await self.notify_once(f"control:{job['id']}", f"⚠️ Could not {action} print",
                                       f"{job['printer_id']}: {e}. Will keep trying. If urgent, use the printer screen.",
                                       priority="high")

    # ------------------------------------------------------------------ 3. start
    def resolve_file(self, design: dict) -> Path:
        fp: str = design["file_path"]
        if fp.startswith("local:"):
            path = (self.s.catalog_dir / fp[len("local:"):]).resolve()
            if self.s.catalog_dir.resolve() not in path.parents:
                raise PrinterError("design file path escapes CATALOG_DIR")
            return path
        if fp.startswith("storage:"):
            return self.s.data_dir / "cache" / Path(fp[len("storage:"):]).name
        raise PrinterError(f"unsupported file_path {fp!r}")

    async def fetch_file(self, design: dict) -> Path:
        path = self.resolve_file(design)
        fp: str = design["file_path"]
        if fp.startswith("storage:") and not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            data = await self.db.download("designs", fp[len("storage:"):])
            path.write_bytes(data)
        if not path.exists():
            if self.mock_for(design.get("printer_model")):
                return path       # mock printers accept missing demo files
            raise PrinterError(f"design file not found on the bridge: {path}")
        if design.get("file_sha256"):
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            if digest != design["file_sha256"]:
                raise PrinterError("file checksum does not match the catalog (re-run ingest)")
        return path

    def mock_for(self, model: Optional[str]) -> bool:
        return any(isinstance(c, MockPrinter) and c.model == model for c in self.clients.values())

    async def requeue(self, job: dict, reason: str) -> None:
        if await self.set_status(job, Status.QUEUED, reason=reason[:200]):
            await self.audit("request.requeued", f"request:{job['id']}", {"reason": reason,
                                                                          "printer": job["printer_id"]})
            await self.notifier.send("Print not started",
                                     f"#{job['id']} {job['maker_name']} on {job['printer_id']}: {reason}. "
                                     "It is back in the queue; approve again when the printer is ready.",
                                     priority="high", tags="warning")

    async def start_job(self, job: dict, printers: dict[str, dict]) -> None:
        pid = job.get("printer_id")
        design = job.get("design") or {}
        client = self.clients.get(pid or "")
        if client is None:
            await self.requeue(job, f"printer '{pid}' is not configured on the bridge")
            return
        # Re-read the row right before sending: an admin may have stopped it a moment ago.
        fresh = await self.db.select_one("print_requests", f"select=status&id=eq.{job['id']}")
        if not fresh or fresh["status"] != "approved":
            return
        if self.s.dry_run:
            await self.notify_once(f"dry:{job['id']}", "Dry run", f"Would start #{job['id']} on {pid}")
            return
        await client.request_full_status()
        await asyncio.sleep(0.5)
        problem = client.state.idle_problem()
        if not problem and printers.get(pid, {}).get("needs_plate_clear"):
            problem = "build plate not confirmed clear"
        if problem:
            await self.requeue(job, problem)
            return
        try:
            path = await self.fetch_file(design)
            remote = f"qp_{design.get('slug', 'job')}.gcode.3mf"
            await client.upload_file(path, remote)
            if isinstance(client, MockPrinter):
                client.next_duration = design.get("print_seconds")
            # last check: still approved? (stop pressed during upload)
            fresh = await self.db.select_one("print_requests", f"select=status&id=eq.{job['id']}")
            if not fresh or fresh["status"] != "approved":
                return
            await client.start_print(remote, int(design.get("plate") or 1),
                                     self.s.printers[pid].print_options, f"{job['maker_name']} - {design.get('name')}")
        except (PrinterError, SupabaseError, OSError) as e:
            await self.requeue(job, f"couldn't start: {e}")
            return
        self._started_mono[job["id"]] = time.monotonic()
        if await self.set_status(job, Status.PRINTING, started_at=now_iso(), progress=0,
                                 attempts=int(job.get("attempts") or 0) + 1):
            await self.update_printer(pid, {"current_request_id": job["id"], "needs_plate_clear": True,
                                            "last_job_outcome": None})
            await self.audit("printer.start_sent", f"request:{job['id']}",
                             {"printer": pid, "design": design.get("slug"), "via": job.get("approved_via")})
            log.info("started request %s on %s", job["id"], pid)

    # ------------------------------------------------------------------ 4. follow
    async def follow_job(self, job: dict, printers: dict[str, dict]) -> None:
        pid = job["printer_id"]
        client = self.clients.get(pid)
        if client is None:
            return
        st = client.state
        if not st.connected:
            await self.notify_once(f"lost:{pid}", f"⚠️ Lost connection to {pid}",
                                   f"Printing #{job['id']} ({job['maker_name']}). Check the printer; nothing will "
                                   "start automatically.", priority="high")
            return
        started = self._started_mono.get(job["id"])
        if started is None:   # bridge restarted mid-print: use DB time
            ts = parse_ts(job.get("started_at"))
            age = (datetime.now(timezone.utc) - ts).total_seconds() if ts else START_GRACE_S
            started = time.monotonic() - age
            self._started_mono[job["id"]] = started
        in_grace = time.monotonic() - started < START_GRACE_S
        gs = (st.gcode_state or "").upper()

        if gs in ("RUNNING", "PREPARE", "SLICING", "PAUSE"):
            t = time.monotonic()
            if t - self._job_push.get(job["id"], 0) >= self.s.progress_interval_s:
                await self.db.update("print_requests", f"id=eq.{job['id']}&status=eq.printing",
                                     {"progress": st.progress, "remaining_seconds": st.remaining_seconds})
                self._job_push[job["id"]] = t
            return
        if in_grace:
            return
        if gs == "FINISH":
            if await self.set_status(job, Status.DONE, progress=100, remaining_seconds=0):
                await self.after_job(pid, "done")
                await self.notifier.send("✅ Print done", f"#{job['id']} for {job['maker_name']} on {pid}. "
                                         "Collect it and clear the plate.", tags="white_check_mark")
        elif gs == "FAILED" or st.hms_errors or st.print_error:
            reason = "Printer reported an error"
            if st.hms_errors:
                reason += f" (HMS {', '.join(str(h.get('code', h)) for h in st.hms_errors[:3])})"
            elif st.print_error:
                reason += f" (code {st.print_error})"
            if await self.set_status(job, Status.FAILED, reason=reason[:200]):
                await self.after_job(pid, "failed")
                await self.notifier.send("❌ Print failed", f"#{job['id']} on {pid}: {reason}. A person must inspect "
                                         "the printer.", priority="high", tags="x")
        elif gs == "IDLE":
            if await self.set_status(job, Status.STOPPED, reason="Stopped at the printer"):
                await self.after_job(pid, "stopped")
                await self.notifier.send("Print stopped at printer", f"#{job['id']} on {pid}", priority="high")

    async def after_job(self, pid: str, outcome: str) -> None:
        await self.update_printer(pid, {"needs_plate_clear": True, "last_job_outcome": outcome,
                                        "current_request_id": None})
        await self.audit(f"printer.job_{outcome}", f"printer:{pid}", {})

    # ------------------------------------------------------------------ 5. camera
    async def camera_tasks(self, printers: dict[str, dict]) -> None:
        for pid, client in self.clients.items():
            row = printers.get(pid)
            if not row or not client.has_camera:
                continue
            # calibration request
            req = parse_ts(row.get("calibrate_requested_at"))
            ref_at = parse_ts(row.get("reference_at"))
            if req and (ref_at is None or req > ref_at):
                await self.calibrate(pid, client)
            # periodic / requested snapshot
            want = parse_ts(row.get("snapshot_requested_at"))
            snap_at = parse_ts(row.get("snapshot_at"))
            periodic = client.state.status in ("printing", "paused") and \
                time.monotonic() - self._last_snapshot.get(pid, 0) >= self.s.snapshot_interval_s
            if (want and (snap_at is None or want > snap_at)) or periodic:
                await self.snapshot(pid, client)

    async def snapshot(self, pid: str, client: PrinterClient) -> Optional[bytes]:
        self._last_snapshot[pid] = time.monotonic()
        try:
            jpeg = await client.get_snapshot()
        except PrinterError as e:
            await self.notify_once(f"cam:{pid}", f"Camera problem on {pid}", str(e))
            await self.update_printer(pid, {"snapshot_at": now_iso()})   # don't loop on a request
            return None
        if not jpeg:
            return None
        path = f"printers/{pid}/latest.jpg"
        await self.db.upload("snapshots", path, jpeg)
        await self.update_printer(pid, {"snapshot_path": path, "snapshot_at": now_iso()})
        return jpeg

    def reference_file(self, pid: str) -> Path:
        return self.s.data_dir / "reference" / f"{pid}.jpg"

    async def calibrate(self, pid: str, client: PrinterClient) -> None:
        try:
            jpeg = await client.get_snapshot()
        except PrinterError as e:
            jpeg = None
            log.warning("calibration snapshot failed: %s", e)
        if not jpeg:
            await self.notifier.send("Calibration failed", f"Couldn't get a camera image from {pid}.")
            await self.update_printer(pid, {"reference_at": now_iso(), "reference_path": None})
            return
        f = self.reference_file(pid)
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(jpeg)
        path = f"reference/{pid}.jpg"
        await self.db.upload("snapshots", path, jpeg)
        await self.update_printer(pid, {"reference_path": path, "reference_at": now_iso()})
        await self.audit("autoprint.calibrated", f"printer:{pid}", {"reference_path": path})
        log.info("[%s] empty-plate reference saved", pid)

    # ------------------------------------------------------------------ 6. auto-print
    async def auto_print_tasks(self, printers: dict[str, dict], settings: dict) -> None:
        if not settings.get("auto_print_global"):
            return
        for pid, client in self.clients.items():
            row = printers.get(pid)
            cfg = self.s.printers[pid]
            if not row or not row.get("auto_print_enabled") or not cfg.has_camera:
                continue
            if row.get("current_request_id") or client.state.status not in ("idle", "finished"):
                continue
            if time.monotonic() - self._last_auto.get(pid, 0) < AUTO_PRINT_EVERY_S:
                continue
            # does this printer already have an approved/printing job?
            busy = await self.db.select("print_requests",
                                        f"select=id&printer_id=eq.{pid}&status=in.(approved,printing)")
            if busy:
                continue
            candidates = await self.db.select(
                "print_requests",
                "select=*,design:designs(*)&status=in.(pending,queued)&order=created_at.asc&limit=20")
            job = next((j for j in candidates if (j.get("design") or {}).get("printer_model") == row["model"]), None)
            if job is None:
                continue
            self._last_auto[pid] = time.monotonic()
            ref = self.reference_file(pid)
            checker = build_checker(cfg.auto_print.method, ref.read_bytes() if ref.exists() else None,
                                    cfg.auto_print, self.s.anthropic_api_key, self.s.vision_model)
            decision = await evaluate_auto_print(client=client, printer_cfg=cfg, printer_row=row, settings=settings,
                                                 design=job.get("design"), request_id=job["id"], checker=checker,
                                                 dry_run=self.s.dry_run)
            await self.record_auto_decision(pid, decision)
            if decision.allowed and not self.s.dry_run:
                rows = await self.db.update(
                    "print_requests", f"id=eq.{job['id']}&status=in.(pending,queued)",
                    {"status": "approved", "printer_id": pid, "approved_at": now_iso(), "approved_via": "auto",
                     "plate_confirmed": True, "reason": None})
                if rows:
                    await self.update_printer(pid, {"needs_plate_clear": False})
                    await self.audit("request.approve", f"request:{job['id']}",
                                     {"printer": pid, "via": "auto", "confidence": decision.confidence},
                                     actor="auto-print")
                    await self.notifier.send("🤖 Auto-print started",
                                             f"#{job['id']} {job['maker_name']} on {pid} "
                                             f"(plate clear, confidence {decision.confidence:.2f})")
                    self.wake.set()     # start it right away
            elif not decision.allowed:
                key = f"auto:{pid}:{decision.summary[:60]}"
                await self.notify_once(key, f"Auto-print waiting on {pid}",
                                       f"#{job['id']} needs manual approval: {decision.summary}")

    async def record_auto_decision(self, pid: str, decision) -> None:
        paths: list[str] = []
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S")
        for i, snap in enumerate(decision.snapshots):
            path = f"plate-checks/{pid}/{stamp}_{i + 1}.jpg"
            try:
                await self.db.upload("snapshots", path, snap)
                paths.append(path)
            except SupabaseError as e:
                log.warning("snapshot upload failed: %s", e)
        data = decision.to_json(paths)
        values: dict[str, Any] = {"last_plate_check": data}
        if paths:
            values.update(snapshot_path=paths[-1], snapshot_at=now_iso())
        await self.update_printer(pid, values)
        await self.audit("autoprint.decision", f"printer:{pid}", data, actor="auto-print")

    # ------------------------------------------------------------------ 7. notifications
    async def notify_new_requests(self) -> None:
        rows = await self.db.select(
            "print_requests",
            f"select=id,maker_name,status,design:designs(name,printer_model)&id=gt.{self._last_request_id or 0}"
            "&order=id.asc&limit=20")
        for r in rows:
            self._last_request_id = max(self._last_request_id or 0, r["id"])
            if r["status"] != "pending":
                continue
            d = r.get("design") or {}
            await self.notifier.send("🖨️ New print request",
                                     f"{r['maker_name']} wants \"{d.get('name')}\" ({d.get('printer_model')}). "
                                     "Open the dashboard to approve.", tags="printer")

    # ------------------------------------------------------------------ 8. heartbeat
    async def heartbeat(self, message: Optional[str] = None) -> None:
        t = time.monotonic()
        if message is None and t - self._last_heartbeat < self.s.heartbeat_interval_s:
            return
        self._last_heartbeat = t
        try:
            await self.db.upsert("bridge_status", {
                "id": 1, "last_seen": now_iso() if message != "stopped" else None,
                "version": __version__, "mode": getattr(self, "mode", "?"), "dry_run": self.s.dry_run,
                "message": message or ("realtime ok" if self.realtime and self.realtime.connected
                                       else "polling (realtime reconnecting)")})
        except SupabaseError as e:
            log.warning("heartbeat failed: %s", e)

    # ------------------------------------------------------------------ mock helper
    async def sync_mock_plates(self, printers: dict[str, dict]) -> None:
        """Mock only: when an admin marks the plate clear, 'remove' the part from the simulated plate."""
        for pid, client in self.clients.items():
            if not isinstance(client, MockPrinter) or pid not in printers:
                continue
            flag = bool(printers[pid].get("needs_plate_clear"))
            if self._plate_flag_seen.get(pid) and not flag:
                client.clear_plate()
            self._plate_flag_seen[pid] = flag


def cli() -> None:
    ap = argparse.ArgumentParser(description="Quick Print LAN print bridge")
    ap.add_argument("--mock", action="store_true", help="simulate every printer (no hardware)")
    ap.add_argument("--dry-run", action="store_true", help="evaluate and log, never send print commands")
    ap.add_argument("--env", default=".env", help="path to .env file (default ./.env)")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args()
    import os
    if Path(args.env).exists():
        for line in Path(args.env).read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    if args.mock:
        os.environ["MOCK"] = "1"
    if args.dry_run:
        os.environ["DRY_RUN"] = "1"
    logging.basicConfig(level=logging.DEBUG if args.verbose else os.environ.get("LOG_LEVEL", "INFO"),
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    bridge = Bridge(load_settings())

    async def main() -> None:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, lambda: (setattr(bridge, "stopping", True), bridge.wake.set()))
            except NotImplementedError:
                pass
        await bridge.run_forever()

    asyncio.run(main())
