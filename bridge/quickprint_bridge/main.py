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

Failover (docs/fallback.md): several bridges can share one Supabase project (the Pi
and a standby PC). Only the holder of the database lease (claim_bridge_lease) does
anything; the others wait without connecting to printers and take over once the
holder has missed renewals for BRIDGE_LEASE_TTL seconds. A holder that can't renew
in time, or finds someone else holding the lease, stops acting and exits so its
service manager restarts it as a standby.

Print backend (admin Configuration page, settings_private.print_backend):
  * 'lan'      - printers.toml clients (Bambu LAN MQTT/FTPS, or mock)
  * 'bambuddy' - printers linked to a Bambuddy printer go through the Bambuddy
                 server's API (bambuddy.py); unlinked ones keep their LAN client.
  The backend, Bambuddy URL/key and printer links are re-read every tick, so
  admins can change them on the fly. A printer's client is only swapped while it
  has no approved/printing job.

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
import os
import signal
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

from . import __version__
from .auto_print import auto_printable, evaluate as evaluate_auto_print
from .bambu_lan import BambuLanPrinter
from . import catalog_sync
from .bambuddy import BambuddyApi, BambuddyPrinter, check_connection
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
BAMBUDDY_CHECK_EVERY_S = 60  # refresh the Bambuddy connection test / printer list this often
BAMBUDDY_STUCK_S = 180       # tell admins when Bambuddy holds a started job this long
CATALOG_SETTLE_S = 120      # leave files younger than this alone
CATALOG_SYNC_S = 60          # look for new / removed files in the designs bucket this often
UPLOAD_SWEEP_S = 600         # look for makers' files no request uses this often
UPLOAD_ORPHAN_S = 3600       # ... and delete them once they are this old
SHUTDOWN_WAIT_S = 60         # on stop, let jobs being sent finish this long
LEASE_SAFETY = 2 / 3         # stop acting once this share of the lease TTL passed without a renewal


def file_ext(file_path: str) -> str:
    """The printable extension of a design file ('.gcode.3mf', '.gcode' or '.3mf')."""
    low = file_path.lower()
    for ext in (".gcode.3mf", ".gcode", ".3mf"):
        if low.endswith(ext):
            return ext
    return ".gcode.3mf"


def safe_name(name: str, limit: int = 40) -> str:
    out = "".join(c if c.isalnum() or c in "-_" else "_" for c in (name or "job")).strip("_")
    while "__" in out:
        out = out.replace("__", "_")
    return out[:limit] or "job"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def display_file(name: Optional[str]) -> Optional[str]:
    """'/data/Metadata/plate_1.gcode' or 'qp_12_keychain.gcode.3mf' -> a short name for the dashboard."""
    if not name:
        return None
    base = str(name).replace("\\", "/").rstrip("/").split("/")[-1]
    for ext in (".gcode.3mf", ".3mf", ".gcode"):
        if base.lower().endswith(ext):
            base = base[: -len(ext)]
            break
    return base[:200] or None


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
        self.toml_printers: dict[str, PrinterConfig] = dict(settings.printers)
        self.signatures: dict[str, tuple] = {pid: ("toml",) for pid in self.clients}
        self.bambuddy: Optional[BambuddyApi] = None
        self.bambuddy_factory = BambuddyApi      # tests swap in a fake transport
        self._retired: list[BambuddyApi] = []
        self._bambuddy_checked = 0.0
        self._bambuddy_check_req: Optional[str] = None
        self._pending_since: dict[int, float] = {}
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
        self._last_catalog_sync = -1e9
        self._catalog_skipped: dict[str, str] = {}    # bucket file -> etag/size we couldn't add
        self._catalog_disabled: set[int] = set()       # designs switched off this run (file missing)
        self.realtime: Optional[RealtimeListener] = None
        # Starts run as background tasks in the service (a slow upload must not hold up
        # stop/pause on other printers); tests call tick() and get them inline.
        self.inline_starts = True
        self._start_tasks: dict[int, asyncio.Task] = {}
        self._sent: set[int] = set()            # start sent, status not yet saved as printing
        self._last_upload_sweep = -1e9
        self._backend_ready = False             # first backend sync done since start
        # failover lease (see module docstring)
        self.lease_supported = True             # False: database has no claim_bridge_lease (old schema)
        self.lease_holder: Optional[str] = None
        self._lease_ok_at: Optional[float] = None   # monotonic time the last successful claim was SENT
        self.lease_lost = False
        self._lease_in_use = False              # set by run_forever; tick() alone (tests) skips the lease
        self._standby_seen_written = 0.0
        if settings.print_backend not in (None, "lan"):
            raise SystemExit("PRINT_BACKEND must be empty or 'lan'")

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

    # ------------------------------------------------------------------ failover lease
    async def claim_lease(self) -> Optional[bool]:
        """Claim or renew the lease. True: we hold it. False: another bridge does. None: unknown (error)."""
        if not self.lease_supported:
            return True
        sent = time.monotonic()
        try:
            res = await self.db.rpc("claim_bridge_lease", {"p_holder": self.s.bridge_id,
                                                           "p_ttl_s": int(self.s.lease_ttl_s)})
        except SupabaseError as e:
            if "claim_bridge_lease" in str(e) and (" 404 " in str(e) or "PGRST202" in str(e)):
                log.warning("failover: the database has no claim_bridge_lease() yet (run supabase/schema.sql). "
                            "Running as the only bridge: do NOT start a second bridge until you do.")
                self.lease_supported = False
                return True
            log.warning("failover: can't reach the lease: %s", e)
            return None
        res = res or {}
        self.lease_holder = res.get("holder")
        if res.get("held"):
            self._lease_ok_at = sent
            return True
        return False

    def lease_valid(self) -> bool:
        """Safe to command printers: we renewed recently enough that no standby can have taken over."""
        if not self.lease_supported or not self._lease_in_use:
            return not self.lease_lost
        if self.lease_lost or self._lease_ok_at is None:
            return False
        return time.monotonic() - self._lease_ok_at < self.s.lease_ttl_s * LEASE_SAFETY

    async def wait_for_lease(self) -> None:
        """Standby: wait (without touching any printer) until this bridge may be the active one."""
        announced = False
        was_standby = False
        while not self.stopping:
            held = await self.claim_lease()
            if held:
                if was_standby:
                    log.warning("failover: taking over as the active bridge")
                    try:
                        private = await self.db.select_one("settings_private", "select=ntfy_topic,ntfy_server&id=eq.1") or {}
                        self.notifier.configure(private.get("ntfy_topic"), private.get("ntfy_server"))
                    except SupabaseError:
                        pass
                    await self.notifier.send(
                        "🔁 Standby print bridge took over",
                        f"{self.s.bridge_id} is now driving the printers (the previous bridge stopped reporting).",
                        tags="repeat", priority="high")
                return
            if held is False:
                was_standby = True
                if not announced:
                    log.info("failover: %s is the active bridge; this one (%s) is on standby and takes over "
                             "if it stops for %.0f s", self.lease_holder, self.s.bridge_id, self.s.lease_ttl_s)
                    announced = True
                await self.standby_heartbeat()
            try:
                await asyncio.wait_for(self.wake.wait(), timeout=min(5.0, self.s.lease_ttl_s / 4))
            except asyncio.TimeoutError:
                pass
            self.wake.clear()

    async def standby_heartbeat(self) -> None:
        t = time.monotonic()
        if t - self._standby_seen_written < self.s.heartbeat_interval_s:
            return
        self._standby_seen_written = t
        try:
            await self.db.update("bridge_status", "id=eq.1",
                                 {"standby_host": self.s.bridge_id, "standby_seen": now_iso()})
        except SupabaseError as e:
            log.warning("standby heartbeat failed: %s", e)

    async def keep_lease(self) -> None:
        """Active bridge: renew the lease; give up (and exit) if it can't be kept."""
        every = self.s.lease_ttl_s / 4
        while not self.stopping and self.lease_supported:
            await asyncio.sleep(every)
            if self.stopping:
                return
            held = await self.claim_lease()
            if held:
                continue
            other = held is False and self.lease_holder not in (None, self.s.bridge_id)
            if other or not self.lease_valid():
                log.error("failover: lost the lease (%s); stopping so the standby can drive the printers",
                          f"held by {self.lease_holder}" if other else "couldn't renew in time")
                self.lease_lost = True
                self.stopping = True
                self.wake.set()
                return

    async def run_forever(self) -> None:
        self._lease_in_use = True
        await self.wait_for_lease()
        if self.stopping:
            await self.notifier.close()
            await self.db.close()
            return
        await self.start()
        self.inline_starts = False
        rt = asyncio.create_task(self.realtime.run_forever()) if self.realtime else None
        keeper = asyncio.create_task(self.keep_lease())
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
            keeper.cancel()
            if rt:
                rt.cancel()
            if self._start_tasks and self.lease_lost:
                # another bridge owns the printers now: don't finish sending anything
                for task in self._start_tasks.values():
                    task.cancel()
                await asyncio.wait(list(self._start_tasks.values()), timeout=10)
            elif self._start_tasks:
                log.info("waiting for %d job(s) being sent before stopping", len(self._start_tasks))
                await asyncio.wait(list(self._start_tasks.values()), timeout=SHUTDOWN_WAIT_S)
            if not self.lease_lost:
                await self.heartbeat(message="stopped")
                await self.release_lease()
            for c in self.clients.values():
                await c.close()
            for api in [self.bambuddy, *self._retired]:
                if api is not None:
                    await api.close()
            await self.notifier.close()
            await self.db.close()

    async def release_lease(self) -> None:
        """Clean stop: let a standby take over right away instead of after the TTL."""
        if not self.lease_supported:
            return
        try:
            await self.db.rpc("release_bridge_lease", {"p_holder": self.s.bridge_id})
        except SupabaseError as e:
            log.warning("failover: couldn't release the lease: %s", e)

    # ------------------------------------------------------------------ main tick
    async def tick(self) -> None:
        if self.lease_lost:
            return
        settings = await self.db.select_one("settings", "select=*&id=eq.1") or {}
        private = await self.db.select_one("settings_private", "select=*&id=eq.1") or {}
        self.notifier.configure(private.get("ntfy_topic"), private.get("ntfy_server"))
        printers = {p["id"]: p for p in await self.db.select("printers", "select=*")}
        active = await self.db.select(
            "print_requests",
            "select=*,design:designs(*)&status=in.(approved,printing)&order=approved_at.asc")

        await self.sync_backend(private, printers, active)

        await self.sync_mock_plates(printers)
        for job in [j for j in active if j["status"] == Status.PRINTING.value]:
            await self.restore_backend_job(job)
        await self.push_printer_status(printers, active)
        await self.handle_controls(active)
        for job in [j for j in active if j["status"] == Status.APPROVED.value]:
            if job["id"] in self._start_tasks:
                continue          # still being sent
            if self.inline_starts:
                await self.start_job(job, printers)
            else:
                self._start_tasks[job["id"]] = asyncio.create_task(self._start_in_background(job, printers))
        for job in [j for j in active if j["status"] == Status.PRINTING.value]:
            await self.follow_job(job, printers)
        await self.camera_tasks(printers)
        await self.auto_print_tasks(printers, settings)
        await self.notify_new_requests()
        await self.sync_catalog()
        await self.sweep_uploads()
        await self.heartbeat()

    async def _start_in_background(self, job: dict, printers: dict[str, dict]) -> None:
        try:
            await self.start_job(job, printers)
        except Exception:  # noqa: BLE001 - never retry a start on its own; next tick decides
            log.exception("starting request %s failed", job.get("id"))
        finally:
            self._start_tasks.pop(job["id"], None)
            self.wake.set()

    async def restore_backend_job(self, job: dict) -> None:
        """After a bridge restart, re-attach a printing job to its Bambuddy queue item."""
        client = self.clients.get(job.get("printer_id") or "")
        bid = job.get("backend_job_id")
        if not isinstance(client, BambuddyPrinter) or not bid or client.job_id is not None:
            return
        try:
            await client.adopt(int(bid))
            log.info("[%s] picked up Bambuddy item %s for request %s", job["printer_id"], bid, job["id"])
        except (PrinterError, ValueError) as e:
            log.warning("[%s] can't pick up Bambuddy item %s: %s", job["printer_id"], bid, e)

    # ------------------------------------------------------------------ makers' files nobody uses
    async def sweep_uploads(self) -> None:
        """Delete files in uploads/<user>/ that no design points to, once they are an hour old.

        Makers upload first and then create the request, so a file can be orphaned
        (closed tab, failed request). The storage policy allows 5 files per maker."""
        t = time.monotonic()
        if t - self._last_upload_sweep < UPLOAD_SWEEP_S:
            return
        self._last_upload_sweep = t
        try:
            folders = [o["name"] for o in await self.db.list_files("designs", "uploads/") if not o.get("id")]
            designs = await self.db.select("designs", "select=file_path&source=eq.upload")
        except SupabaseError as e:
            log.warning("upload sweep skipped: %s", e)
            return
        used = {d["file_path"][len("storage:"):] for d in designs if str(d.get("file_path", "")).startswith("storage:")}
        stale: list[str] = []
        now = datetime.now(timezone.utc)
        for folder in folders:
            try:
                files = await self.db.list_files("designs", f"uploads/{folder}/")
            except SupabaseError as e:
                log.warning("upload sweep: can't list %s: %s", folder, e)
                continue
            for o in files:
                if not o.get("id"):
                    continue
                path = f"uploads/{folder}/{o['name']}"
                created = parse_ts(o.get("created_at"))
                if path in used or not created or (now - created).total_seconds() < UPLOAD_ORPHAN_S:
                    continue
                stale.append(path)
        if not stale:
            return
        try:
            await self.db.remove_files("designs", stale)
        except SupabaseError as e:
            log.warning("upload sweep: delete failed: %s", e)
            return
        log.info("deleted %d unused upload(s)", len(stale))
        await self.audit("uploads.swept", "storage:designs/uploads", {"files": len(stale)})

    # ------------------------------------------------------------------ catalog <- designs bucket
    async def sync_catalog(self, force: bool = False) -> None:
        """Add sliced files dropped into the designs bucket; switch off designs whose file is gone."""
        t = time.monotonic()
        if not force and t - self._last_catalog_sync < CATALOG_SYNC_S:
            return
        self._last_catalog_sync = t
        try:
            objects = [o for o in await self.db.list_files("designs") if o.get("id")]
            designs = await self.db.select("designs", "select=id,slug,file_path,source,enabled,printer_model")
        except SupabaseError as e:
            log.warning("catalog sync skipped: %s", e)
            return
        in_bucket = {o["name"] for o in objects}
        used = {d["file_path"][len("storage:"):] for d in designs if d["file_path"].startswith("storage:")}
        slugs = {d["slug"] for d in designs}

        for o in objects:
            name = o["name"]
            if name in used or not name.lower().endswith(catalog_sync.SLICED_EXT):
                continue
            created = parse_ts(o.get("created_at"))
            if created and (datetime.now(timezone.utc) - created).total_seconds() < CATALOG_SETTLE_S:
                continue      # just uploaded: the Catalog page may still be adding it itself
            meta = o.get("metadata") or {}
            stamp = f"{meta.get('eTag')}:{meta.get('size')}"
            if self._catalog_skipped.get(name) == stamp:
                continue
            try:
                data = await self.db.download("designs", name)
            except SupabaseError as e:
                log.warning("catalog: can't download %s: %s", name, e)
                continue
            info = catalog_sync.read_sliced(data, name)
            if info.problems:
                self._catalog_skipped[name] = stamp
                why = "; ".join(info.problems)
                log.warning("catalog: %s not added: %s", name, why)
                await self.audit("catalog.file_skipped", f"storage:{name}", {"reason": why})
                await self.notify_once(f"catalog:{name}", "File not added to Designs", f"{name}: {why}")
                continue
            base = catalog_sync.slugify(catalog_sync.pretty_name(name))
            slug = catalog_sync.unique_slug(base, slugs)
            slugs.add(slug)
            thumb_url = None
            webp = catalog_sync.to_webp(info.thumbnail_png) if info.thumbnail_png else None
            if webp:
                try:
                    await self.db.upload("thumbnails", f"{slug}.webp", webp, content_type="image/webp")
                    thumb_url = self.db.public_url("thumbnails", f"{slug}.webp")
                except SupabaseError as e:
                    log.warning("catalog: thumbnail upload for %s failed: %s", name, e)
            row = {"slug": slug, "name": catalog_sync.pretty_name(name), "file_path": f"storage:{name}",
                   "file_sha256": catalog_sync.sha256(data), "thumbnail_url": thumb_url,
                   "print_seconds": info.print_seconds, "filament_grams": info.filament_grams,
                   "printer_model": info.printer_model, "plate": info.plate, "source": "catalog", "enabled": True,
                   "filament_type": info.filament_type, "filament_color": info.filament_color}
            try:
                await self.db.insert("designs", row)
            except SupabaseError as e:
                log.warning("catalog: couldn't add %s: %s", name, e)
                continue
            self._catalog_skipped.pop(name, None)
            log.info("catalog: added %s as %r (%s)", name, row["name"], info.printer_model)
            await self.audit("catalog.file_added", f"storage:{name}",
                             {"slug": slug, "printer_model": info.printer_model})

        for d in designs:
            if d.get("source") != "catalog" or not d.get("enabled") or d["id"] in self._catalog_disabled:
                continue
            fp = d["file_path"]
            if fp.startswith("storage:"):
                gone = "/" not in fp[len("storage:"):] and fp[len("storage:"):] not in in_bucket
            elif fp.startswith("local:"):
                try:
                    gone = not self.resolve_file(d).exists() and not self.mock_for(d.get("printer_model"))
                except PrinterError:
                    gone = True
            else:
                gone = False
            if not gone:
                continue
            self._catalog_disabled.add(d["id"])
            await self.db.update("designs", f"id=eq.{d['id']}&enabled=eq.true", {"enabled": False})
            log.info("catalog: switched off %s, its file %s is missing", d["slug"], fp)
            await self.audit("catalog.file_missing", f"design:{d['id']}", {"file_path": fp})

    # ------------------------------------------------------------------ 0. backend
    async def bambuddy_key(self) -> Optional[str]:
        import os
        try:
            row = await self.db.select_one("bridge_secrets", "select=bambuddy_api_key&id=eq.1") or {}
        except SupabaseError as e:
            log.debug("bridge_secrets not readable: %s", e)
            row = {}
        return row.get("bambuddy_api_key") or os.environ.get("BAMBUDDY_API_KEY") or None

    async def sync_backend(self, private: dict, printers: dict[str, dict], active: list[dict]) -> None:
        """Apply the admin's print backend settings: (re)build Bambuddy and per-printer clients."""
        want_bambuddy = (private.get("print_backend") == "bambuddy" and bool(private.get("bambuddy_url"))
                         and not self.s.force_mock and self.s.print_backend != "lan")
        key = await self.bambuddy_key() if want_bambuddy else None
        if want_bambuddy and key:
            url = str(private["bambuddy_url"]).rstrip("/")
            if self.bambuddy is None or (self.bambuddy.base_url, self.bambuddy.api_key) != (url, key):
                if self.bambuddy is not None:
                    self._retired.append(self.bambuddy)
                self.bambuddy = self.bambuddy_factory(url, key)
                self._bambuddy_checked = 0.0
                log.info("print backend: Bambuddy at %s", url)
            req = private.get("bambuddy_check_requested_at")
            if req != self._bambuddy_check_req or time.monotonic() - self._bambuddy_checked >= BAMBUDDY_CHECK_EVERY_S:
                self._bambuddy_check_req = req
                await self.check_bambuddy()
        else:
            if self.bambuddy is not None:
                self._retired.append(self.bambuddy)
                self.bambuddy = None
                log.info("print backend: LAN (printers.toml)")
            if want_bambuddy and not key:
                await self.write_bambuddy_status(False, "No Bambuddy API key set. Add one in Configuration.", None)
                self._bambuddy_check_req = private.get("bambuddy_check_requested_at")

        busy = {j["printer_id"] for j in active if j.get("printer_id")}
        wanted: dict[str, tuple] = {}
        for pid, row in printers.items():
            bid = row.get("bambuddy_printer_id")
            if self.bambuddy is not None and bid is not None:
                wanted[pid] = ("bambuddy", self.bambuddy.key_fingerprint, int(bid), row.get("model"),
                               bool(row.get("camera_available")))
            elif pid in self.toml_printers:
                wanted[pid] = ("toml",)
        for pid in self.toml_printers:
            wanted.setdefault(pid, ("toml",))   # TOML printers missing from the DB still get warned about
        for pid in set(self.clients) | set(wanted):
            cur, new = self.signatures.get(pid), wanted.get(pid)
            if cur == new:
                continue
            # A job in progress keeps its client, except on the first sync after a restart:
            # then the startup client (printers.toml) never ran it, and the job must be
            # followed through the backend that did (e.g. Bambuddy).
            if pid in busy and self._backend_ready:
                await self.notify_once(f"swap:{pid}", f"Printer {pid}: backend change waiting",
                                       "It switches once the current job is finished.")
                continue
            old = self.clients.pop(pid, None)
            self.signatures.pop(pid, None)
            if old is not None:
                await old.close()
            if new is None:
                self.s.printers.pop(pid, None)
                log.info("[%s] no client (not in printers.toml and not linked to Bambuddy)", pid)
                continue
            if new[0] == "bambuddy":
                row = printers[pid]
                cfg = PrinterConfig(id=pid, model=row["model"], driver="bambuddy",
                                    camera="bambuddy" if row.get("camera_available") else "none")
                if pid in self.toml_printers:   # keep auto-print tuning from printers.toml
                    cfg.auto_print = self.toml_printers[pid].auto_print
                    cfg.print_options = self.toml_printers[pid].print_options
                client: PrinterClient = BambuddyPrinter(pid, row["model"], new[2], self.bambuddy, self.s.data_dir,
                                                        has_camera=bool(row.get("camera_available")))
            else:
                cfg = self.toml_printers[pid]
                client = make_client(cfg, self.s.mock_speed)
            self.s.printers[pid] = cfg
            self.clients[pid] = client
            self.signatures[pid] = new
            try:
                await client.connect()
            except PrinterError as e:
                log.error("[%s] connect failed: %s", pid, e)
            log.info("[%s] now using %s", pid, "Bambuddy printer %s" % new[2] if new[0] == "bambuddy" else "printers.toml")
        self.mode = self.compute_mode()
        self._backend_ready = True
        # close old Bambuddy connections once no printer (still finishing a job) uses them
        in_use = {id(c.api) for c in self.clients.values() if isinstance(c, BambuddyPrinter)}
        for api in [a for a in self._retired if id(a) not in in_use]:
            self._retired.remove(api)
            await api.close()

    def compute_mode(self) -> str:
        kinds = {"bambuddy" if isinstance(c, BambuddyPrinter) else "mock" if isinstance(c, MockPrinter) else "live"
                 for c in self.clients.values()}
        if not kinds:
            return "none"
        return kinds.pop() if len(kinds) == 1 else "mixed"

    async def write_bambuddy_status(self, ok: bool, error: Optional[str], printers: Optional[list]) -> None:
        row: dict[str, Any] = {"id": 1, "checked_at": now_iso(), "ok": ok, "error": error}
        if printers is not None:
            row["printers"] = printers
        try:
            await self.db.upsert("bambuddy_status", row)
        except SupabaseError as e:
            log.warning("bambuddy_status update failed (run supabase/schema.sql?): %s", e)

    async def check_bambuddy(self) -> None:
        self._bambuddy_checked = time.monotonic()
        assert self.bambuddy is not None
        try:
            res = await check_connection(self.bambuddy)
            await self.write_bambuddy_status(True, None, res["printers"])
        except PrinterError as e:
            await self.write_bambuddy_status(False, str(e), None)
            await self.notify_once("bambuddy:down", "⚠️ Can't reach Bambuddy", str(e), priority="high")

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
        try:
            await self.db.update("printers", f"id=eq.{pid}", values)
        except SupabaseError as e:
            # database not upgraded yet (schema.sql): keep pushing everything else
            newer = [k for k in ("loaded_filaments", "current_file") if k in values and k in str(e)]
            if not newer:
                raise
            log.warning("printers.%s missing: run supabase/schema.sql", newer[0])
            await self.update_printer(pid, {k: v for k, v in values.items() if k != newer[0]})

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
                "loaded_filaments": st.loaded_filaments,
                "current_file": display_file(st.current_file) if st.status in ("printing", "paused") else None,
            }
            t = time.monotonic()
            keys = ("status", "gcode_state", "current_request_id", "loaded_filaments", "current_file")
            changed_state = {k: values[k] for k in keys} != {k: self._last_pushed.get(pid, {}).get(k) for k in keys}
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
            # keyed by the full storage path: two makers' "part.gcode.3mf" must not share a copy
            key = hashlib.sha256(fp.encode()).hexdigest()[:16]
            return self.s.data_dir / "cache" / f"{key}_{Path(fp[len('storage:'):]).name}"[:200]
        raise PrinterError(f"unsupported file_path {fp!r}")

    async def _download_to(self, fp: str, path: Path) -> None:
        """Download a storage file and swap it in atomically (two printers may fetch the same design)."""
        path.parent.mkdir(parents=True, exist_ok=True)
        data = await self.db.download("designs", fp[len("storage:"):])
        tmp = path.with_name(f".{path.name}.{os.getpid()}.{id(data)}.part")
        tmp.write_bytes(data)
        os.replace(tmp, path)

    async def fetch_file(self, design: dict) -> Path:
        path = self.resolve_file(design)
        fp: str = design["file_path"]
        # No checksum to tell a stale copy from the current file: always fetch it fresh.
        if fp.startswith("storage:") and (not path.exists() or not design.get("file_sha256")):
            await self._download_to(fp, path)
        if not path.exists():
            if self.mock_for(design.get("printer_model")):
                return path       # mock printers accept missing demo files
            raise PrinterError(f"design file not found on the bridge: {path}")
        if design.get("file_sha256"):
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            if digest != design["file_sha256"] and fp.startswith("storage:"):
                # the cached copy is stale (the file was replaced in Storage): fetch it again
                await self._download_to(fp, path)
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
                                     f"#{job['id']} on {job['printer_id']}: {reason}. "
                                     "It is back in the queue; approve again when the printer is ready.",
                                     priority="high", tags="warning")

    async def start_job(self, job: dict, printers: dict[str, dict]) -> None:
        pid = job.get("printer_id")
        design = job.get("design") or {}
        client = self.clients.get(pid or "")
        if job["id"] in self._sent and client is not None:
            # the start went out but saving "printing" failed (database blip): never send it twice
            await self.mark_started(job, pid, design, client)
            return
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
        if design.get("needs_slicing"):
            await self.requeue(job, "file still needs slicing: attach a sliced file")
            return
        try:
            ext = file_ext(str(design.get("file_path", "")))
            if isinstance(client, BambuddyPrinter):
                remote = f"qp_{safe_name(design.get('name') or design.get('slug'))}_{design.get('id')}{ext}"
            elif ext == ".gcode" and not isinstance(client, MockPrinter):
                raise PrinterError("plain .gcode files print through Bambuddy only; export a .gcode.3mf "
                                   "(Bambu Studio: Export plate sliced file) or switch the backend to Bambuddy")
            else:
                remote = f"qp_{design.get('slug', 'job')}.gcode.3mf"
            path = await self.fetch_file(design)
            await client.upload_file(path, remote)
            if isinstance(client, MockPrinter):
                client.next_duration = design.get("print_seconds")
            # last check: still approved? (stop pressed during upload)
            fresh = await self.db.select_one("print_requests", f"select=status&id=eq.{job['id']}")
            if not fresh or fresh["status"] != "approved":
                return
            if not self.lease_valid():
                # failover in progress: leave the job approved for whichever bridge holds the lease
                log.warning("[%s] not starting #%s: this bridge no longer holds the lease", pid, job["id"])
                return
            await client.start_print(remote, int(design.get("plate") or 1),
                                     self.s.printers[pid].print_options, f"{job['maker_name']} - {design.get('name')}")
        except (PrinterError, SupabaseError, OSError) as e:
            await self.requeue(job, f"couldn't start: {e}")
            return
        self._sent.add(job["id"])
        self._started_mono[job["id"]] = time.monotonic()
        await self.mark_started(job, pid, design, client)

    async def mark_started(self, job: dict, pid: str, design: dict, client: PrinterClient) -> None:
        """Save that a start was sent. If the request changed meanwhile (Stop pressed while it
        was being sent), stop the printer again: nothing may print untracked."""
        extra: dict[str, Any] = {"started_at": now_iso(), "progress": 0,
                                 "attempts": int(job.get("attempts") or 0) + 1}
        if isinstance(client, BambuddyPrinter) and client.job_id is not None:
            extra["backend_job_id"] = str(client.job_id)
        if await self.set_status(job, Status.PRINTING, **extra):
            self._sent.discard(job["id"])
            await self.update_printer(pid, {"current_request_id": job["id"], "needs_plate_clear": True,
                                            "last_job_outcome": None})
            await self.audit("printer.start_sent", f"request:{job['id']}",
                             {"printer": pid, "design": design.get("slug"), "via": job.get("approved_via")})
            log.info("started request %s on %s", job["id"], pid)
            return
        fresh = await self.db.select_one("print_requests", f"select=status&id=eq.{job['id']}")
        self._sent.discard(job["id"])
        status = (fresh or {}).get("status")
        log.warning("request %s became %s while it was being started on %s: stopping the printer",
                    job["id"], status, pid)
        try:
            await client.stop()
            stopped = True
        except PrinterError as e:
            stopped = False
            log.error("[%s] stop after cancelled start failed: %s", pid, e)
        await self.update_printer(pid, {"needs_plate_clear": True, "last_job_outcome": "stopped",
                                        "current_request_id": None})
        await self.audit("printer.start_cancelled", f"request:{job['id']}",
                         {"printer": pid, "status": status, "stop_sent": stopped})
        await self.notifier.send("⚠️ Print stopped right after starting" if stopped else "⚠️ STOP THE PRINTER",
                                 f"#{job['id']} on {pid} was {status} while it was being sent. "
                                 + ("The printer was told to stop; check the plate." if stopped else
                                    "The stop command failed: stop it on the printer screen now."),
                                 priority="high" if stopped else "urgent", tags="warning")

    # ------------------------------------------------------------------ 4. follow
    async def follow_job(self, job: dict, printers: dict[str, dict]) -> None:
        pid = job["printer_id"]
        client = self.clients.get(pid)
        if client is None:
            return
        st = client.state
        if not st.connected:
            await self.notify_once(f"lost:{pid}", f"⚠️ Lost connection to {pid}",
                                   f"Printing #{job['id']}. Check the printer; nothing will "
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

        if gs == "PREPARE" and isinstance(client, BambuddyPrinter) and client.waiting_reason:
            since = self._pending_since.setdefault(job["id"], time.monotonic())
            if time.monotonic() - since >= BAMBUDDY_STUCK_S:
                await self.notify_once(f"held:{job['id']}", f"Bambuddy is holding #{job['id']}",
                                       f"{pid}: {client.waiting_reason}. Check Bambuddy's queue.", priority="high")
        else:
            self._pending_since.pop(job["id"], None)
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
                await self.notifier.send("✅ Print done", f"#{job['id']} on {pid}. "
                                         "Collect it and clear the plate.", tags="white_check_mark")
        elif gs == "FAILED" or st.hms_errors or st.print_error:
            reason = "Printer reported an error"
            bb_reason = client.failure_reason if isinstance(client, BambuddyPrinter) else None
            if bb_reason:
                reason = f"Bambuddy: {bb_reason}"
            elif st.hms_errors:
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

    async def load_reference(self, pid: str, row: dict) -> Optional[bytes]:
        """The empty-plate reference image. Another bridge (failover) may have taken a newer one:
        the copy in the snapshots bucket wins over a missing or older local file."""
        f = self.reference_file(pid)
        ref_at = parse_ts(row.get("reference_at"))
        local_ok = f.exists() and (ref_at is None or
                                   datetime.fromtimestamp(f.stat().st_mtime, timezone.utc) >= ref_at)
        if not local_ok and row.get("reference_path"):
            try:
                data = await self.db.download("snapshots", row["reference_path"])
                f.parent.mkdir(parents=True, exist_ok=True)
                f.write_bytes(data)
                log.info("[%s] fetched the empty-plate reference from Supabase", pid)
                return data
            except (SupabaseError, KeyError, OSError) as e:
                log.warning("[%s] can't fetch the empty-plate reference: %s", pid, e)
        return f.read_bytes() if f.exists() else None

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
            # only catalog files the team sliced: makers' own files always need a person
            job = next((j for j in candidates if (j.get("design") or {}).get("printer_model") == row["model"]
                        and auto_printable(j.get("design"))), None)
            if job is None:
                continue
            self._last_auto[pid] = time.monotonic()
            checker = build_checker(cfg.auto_print.method, await self.load_reference(pid, row),
                                    cfg.auto_print, self.s.anthropic_api_key, self.s.vision_model)
            decision = await evaluate_auto_print(client=client, printer_cfg=cfg, printer_row=row, settings=settings,
                                                 design=job.get("design"), request_id=job["id"], checker=checker,
                                                 dry_run=self.s.dry_run, wish=job.get("filament_wish"))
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
                                             f"#{job['id']} on {pid} "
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
                                     f"#{r['id']}: \"{d.get('name')}\" ({d.get('printer_model')}). "
                                     "Open the dashboard to approve.", tags="printer")

    # ------------------------------------------------------------------ 8. heartbeat
    async def heartbeat(self, message: Optional[str] = None) -> None:
        t = time.monotonic()
        if message is None and t - self._last_heartbeat < self.s.heartbeat_interval_s:
            return
        self._last_heartbeat = t
        try:
            row = {
                "id": 1, "last_seen": now_iso() if message != "stopped" else None,
                "version": __version__, "mode": getattr(self, "mode", "?"), "dry_run": self.s.dry_run,
                "message": message or ("realtime ok" if self.realtime and self.realtime.connected
                                       else "polling (realtime reconnecting)")}
            if self.lease_supported:          # older databases don't have the failover columns
                row["host"] = self.s.bridge_id
                if self.s.print_backend == "lan":
                    row["message"] += " · LAN backend forced on this machine"
            await self.db.upsert("bridge_status", row)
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
