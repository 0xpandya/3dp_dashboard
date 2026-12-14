"""
Bambuddy driver: print through a self-hosted Bambuddy server instead of talking
to the printers directly.

Bambuddy (https://github.com/maziggy/bambuddy) already holds the LAN connection
to every printer and runs a print queue. When the admin switches the print
backend to "bambuddy" in the dashboard, the bridge:

  * uploads the sliced file to Bambuddy's library   POST /api/v1/library/files
  * queues it on the linked Bambuddy printer         POST /api/v1/queue/
  * follows the queue item and the printer status    GET  /api/v1/queue/{id}
                                                     GET  /api/v1/printers/{id}/status
  * stops / pauses / resumes through Bambuddy         POST /api/v1/printers/{id}/print/...
  * takes camera snapshots through Bambuddy           GET  /api/v1/printers/{id}/camera/snapshot

Authentication is a Bambuddy API key (Settings -> API Keys in Bambuddy) sent as
the X-API-Key header. The key needs: read status, queue, control printer and
manage library. It lives only in Supabase's bridge_secrets table (service role)
and on this machine: the public web app never sees it.

The bridge sits on the LAN next to Bambuddy, so the HTTPS web app never calls
Bambuddy's plain-HTTP address directly (no mixed content, no CORS, no key in
the browser).

Endpoint shapes checked against Bambuddy's source (backend/app/api/routes,
main branch, 2026-12-11). TODO: verify on device with the Bambuddy version in use.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from pathlib import Path
from typing import Any, Optional

import httpx

from .config import PrintOptions
from .printer_base import PrinterClient, PrinterError, PrinterState, loaded_filaments

log = logging.getLogger("bridge.bambuddy")

POLL_S = 3.0
API = "/api/v1"
# Bambuddy queue item states: pending, printing, completed, failed, skipped, cancelled
QUEUE_ACTIVE = {"pending", "printing"}
QUEUE_DEAD = {"failed", "skipped", "cancelled"}


class BambuddyError(PrinterError):
    pass


def _detail(r: httpx.Response) -> str:
    try:
        d = r.json().get("detail")
        if isinstance(d, list):   # FastAPI validation errors
            d = "; ".join(str(x.get("msg", x)) for x in d)
        if d:
            return str(d)[:200]
    except Exception:  # noqa: BLE001
        pass
    return (r.text or r.reason_phrase or "")[:200]


class BambuddyApi:
    """Thin async client for the parts of the Bambuddy REST API the bridge uses."""

    def __init__(self, base_url: str, api_key: str, transport: Optional[httpx.AsyncBaseTransport] = None,
                 timeout: float = 20.0):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self._http = httpx.AsyncClient(base_url=self.base_url + API, timeout=timeout, transport=transport,
                                       headers={"X-API-Key": api_key, "User-Agent": "quickprint-bridge"})

    @property
    def key_fingerprint(self) -> str:
        return hashlib.sha256(f"{self.base_url}|{self.api_key}".encode()).hexdigest()[:16]

    async def close(self) -> None:
        await self._http.aclose()

    async def _req(self, method: str, path: str, **kw: Any) -> httpx.Response:
        try:
            r = await self._http.request(method, path, **kw)
        except httpx.HTTPError as e:
            raise BambuddyError(f"can't reach Bambuddy at {self.base_url}: {e.__class__.__name__}") from e
        if r.status_code == 401:
            raise BambuddyError("Bambuddy rejected the API key (401). Set a new key in Configuration.")
        if r.status_code == 403:
            raise BambuddyError(f"Bambuddy API key lacks a permission: {_detail(r)}")
        if r.status_code >= 400:
            raise BambuddyError(f"Bambuddy {method} {path} failed ({r.status_code}): {_detail(r)}")
        return r

    async def list_printers(self) -> list[dict]:
        rows = (await self._req("GET", "/printers/")).json()
        return [{"id": p.get("id"), "name": p.get("name"), "model": p.get("model"),
                 "serial": p.get("serial_number"), "active": p.get("is_active", True)} for p in rows]

    async def printer_status(self, bid: int) -> dict:
        return (await self._req("GET", f"/printers/{bid}/status")).json()

    async def upload(self, path: Path, filename: str) -> int:
        # big files over Wi-Fi take longer than the usual 20 s request timeout
        with path.open("rb") as f:
            r = await self._req("POST", "/library/files", params={"generate_stl_thumbnails": "false"},
                                files={"file": (filename, f, "application/octet-stream")},
                                timeout=httpx.Timeout(20.0, write=600.0, read=120.0))
        data = r.json()
        return int(data["id"])

    async def file_exists(self, file_id: int) -> bool:
        try:
            await self._req("GET", f"/library/files/{file_id}")
            return True
        except BambuddyError as e:
            if "(404)" in str(e):
                return False
            raise

    async def queue(self, file_id: int, bid: int, plate: int, label: str) -> dict:
        body = {"library_file_id": file_id, "printer_id": bid, "plate_id": plate,
                "label": label[:100], "manual_start": False}
        return (await self._req("POST", "/queue/", json=body)).json()

    async def queue_item(self, item_id: int) -> dict:
        return (await self._req("GET", f"/queue/{item_id}")).json()

    async def cancel_item(self, item_id: int) -> None:
        await self._req("POST", f"/queue/{item_id}/cancel")

    async def clear_plate(self, bid: int) -> None:
        await self._req("POST", f"/printers/{bid}/clear-plate")

    async def printer_action(self, bid: int, action: str) -> None:
        await self._req("POST", f"/printers/{bid}/print/{action}")

    async def snapshot(self, bid: int) -> bytes:
        r = await self._req("GET", f"/printers/{bid}/camera/snapshot")
        return r.content


def merge_state(status: Optional[dict], item: Optional[dict], err: Optional[str] = None) -> PrinterState:
    """Build the bridge's PrinterState from Bambuddy's printer status and our queue item.

    While Bambuddy still holds our job in its queue (uploading to the printer, or
    waiting on its own checks) the printer may still say IDLE/FINISH; we report
    PREPARE so the bridge doesn't mistake that for "stopped at the printer". If
    Bambuddy gives up on the item (failed / skipped / cancelled) before it printed
    we report FAILED.
    """
    st = PrinterState(connected=False)
    if status:
        temps = status.get("temperatures") or {}
        hms = [h for h in (status.get("hms_errors") or []) if int(h.get("severity", 1) or 1) in (1, 2)]
        rem = status.get("remaining_time")
        st = PrinterState(
            connected=bool(status.get("connected")),
            gcode_state=(status.get("state") or None),
            progress=int(round(float(status.get("progress") or 0))),
            remaining_seconds=int(rem) * 60 if rem is not None else None,
            nozzle_temp=temps.get("nozzle"),
            bed_temp=temps.get("bed"),
            hms_errors=[{"code": h.get("code"), "severity": h.get("severity")} for h in hms],
            door_open=status.get("door_open"),
            current_file=status.get("subtask_name") or status.get("current_print"),
            loaded_filaments=loaded_filaments(status.get("ams"), status.get("vt_tray")),
        )
    if err and not status:
        st.connected = False
    if item and st.connected:
        q = (item.get("status") or "").lower()
        gs = (st.gcode_state or "").upper()
        # pending = Bambuddy hasn't sent it yet; printing = sent, but the printer may
        # still report the previous job's IDLE/FINISH/FAILED for a moment
        if q in QUEUE_ACTIVE and gs in ("IDLE", "FINISH", "FAILED", ""):
            st.gcode_state = "PREPARE"
            st.progress = 0
        elif q in QUEUE_DEAD and gs not in ("RUNNING", "PREPARE", "SLICING", "PAUSE"):
            st.gcode_state = "FAILED"
            st.print_error = st.print_error or 1
    return st


class BambuddyPrinter(PrinterClient):
    """A printer managed by Bambuddy. One instance per Quick Print printer row."""

    def __init__(self, pid: str, model: str, bambuddy_id: int, api: BambuddyApi, data_dir: Path,
                 has_camera: bool = False, poll_s: float = POLL_S):
        self.id = pid
        self.model = model
        self.bambuddy_id = int(bambuddy_id)
        self.api = api
        self.has_camera = has_camera
        self.poll_s = poll_s
        self._cache_file = data_dir / "bambuddy_files.json"
        self._status: Optional[dict] = None
        self._status_at = 0.0
        self._error: Optional[str] = None
        self._item: Optional[dict] = None
        self._task: Optional[asyncio.Task] = None

    # ---------------------------------------------------------------- identity
    @property
    def signature(self) -> tuple:
        """Changes when the bridge must rebuild this client (config changed)."""
        return ("bambuddy", self.api.key_fingerprint, self.bambuddy_id, self.model, self.has_camera)

    @property
    def job_id(self) -> Optional[int]:
        """Bambuddy queue item id of the job this printer is running for us (None = none known)."""
        return int(self._item["id"]) if self._item and self._item.get("id") is not None else None

    async def adopt(self, item_id: int) -> None:
        """Follow an existing queue item again (the bridge restarted while it was queued or printing)."""
        self._item = await self.api.queue_item(int(item_id))

    @property
    def waiting_reason(self) -> Optional[str]:
        if self._item and (self._item.get("status") == "pending"):
            return self._item.get("waiting_reason") or None
        return None

    @property
    def failure_reason(self) -> Optional[str]:
        """Bambuddy's own explanation when it fails or skips our queue item."""
        if self._item and (self._item.get("status") or "").lower() in QUEUE_DEAD:
            msg = (self._item.get("error_message") or self._item.get("waiting_reason") or "").strip()
            return msg or None
        return None

    # ---------------------------------------------------------------- state
    @property
    def state(self) -> PrinterState:
        status = self._status if time.monotonic() - self._status_at < max(30.0, self.poll_s * 6) else None
        return merge_state(status, self._item, self._error)

    async def poll(self) -> None:
        try:
            self._status = await self.api.printer_status(self.bambuddy_id)
            self._status_at = time.monotonic()
            self._error = None
        except PrinterError as e:
            if self._error != str(e):
                log.warning("[%s] %s", self.id, e)
            self._error = str(e)
        if self._item and self._item.get("status") in QUEUE_ACTIVE:
            try:
                self._item = await self.api.queue_item(int(self._item["id"]))
            except PrinterError as e:
                log.warning("[%s] queue item %s: %s", self.id, self._item.get("id"), e)

    async def _loop(self) -> None:
        while True:
            await self.poll()
            await asyncio.sleep(self.poll_s)

    async def connect(self) -> None:
        await self.poll()
        if self._task is None:
            self._task = asyncio.create_task(self._loop())

    async def close(self) -> None:
        if self._task:
            self._task.cancel()
            self._task = None

    async def request_full_status(self) -> None:
        await self.poll()

    # ---------------------------------------------------------------- files
    def _cache(self) -> dict[str, int]:
        try:
            return json.loads(self._cache_file.read_text())
        except (OSError, ValueError):
            return {}

    def _remember(self, key: str, file_id: int) -> None:
        c = self._cache()
        c[key] = file_id
        self._cache_file.parent.mkdir(parents=True, exist_ok=True)
        self._cache_file.write_text(json.dumps(c))

    async def upload_file(self, local_path: Path, remote_name: str) -> None:
        if not local_path.exists():
            raise PrinterError(f"file not found on the bridge: {local_path}")
        digest = hashlib.sha256(local_path.read_bytes()).hexdigest()
        key = f"{self.api.base_url}|{digest}"
        file_id = self._cache().get(key)
        if file_id is None or not await self.api.file_exists(file_id):
            file_id = await self.api.upload(local_path, remote_name)
            self._remember(key, file_id)
            log.info("[%s] uploaded %s to Bambuddy library (file %s)", self.id, remote_name, file_id)
        self._file_id = file_id

    async def start_print(self, remote_name: str, plate: int, options: PrintOptions, job_name: str) -> None:
        file_id = getattr(self, "_file_id", None)
        if file_id is None:
            raise PrinterError("upload_file must run before start_print")
        # The admin confirmed the plate in Quick Print; tell Bambuddy so its own
        # plate-clear gate doesn't hold the job (best effort: older Bambuddy has no gate).
        try:
            await self.api.clear_plate(self.bambuddy_id)
        except PrinterError as e:
            log.info("[%s] clear-plate on Bambuddy skipped: %s", self.id, e)
        item = await self.api.queue(file_id, self.bambuddy_id, plate, job_name)
        if item.get("manual_start"):
            # Bambuddy holds jobs from this key for review: it would never start.
            try:
                await self.api.cancel_item(int(item["id"]))
            except PrinterError:
                pass
            raise PrinterError("Bambuddy holds this API key's jobs for review. In Bambuddy, let the key's "
                               "owner print without review, or use an admin's key")
        self._item = item
        log.info("[%s] queued Bambuddy item %s (file %s, plate %s)", self.id, item.get("id"), file_id, plate)
        await self.poll()

    # ---------------------------------------------------------------- control
    async def stop(self) -> None:
        if self._item and self._item.get("status") == "pending":
            await self.api.cancel_item(int(self._item["id"]))
            self._item = {**self._item, "status": "cancelled"}
            return
        await self.api.printer_action(self.bambuddy_id, "stop")

    async def pause(self) -> None:
        await self.api.printer_action(self.bambuddy_id, "pause")

    async def resume(self) -> None:
        await self.api.printer_action(self.bambuddy_id, "resume")

    async def get_snapshot(self) -> Optional[bytes]:
        if not self.has_camera:
            return None
        return await self.api.snapshot(self.bambuddy_id)


async def check_connection(api: BambuddyApi) -> dict[str, Any]:
    """Connection test + printer list for the admin Configuration page."""
    printers = await api.list_printers()
    out = []
    for p in printers:
        row = {**p, "connected": None, "state": None}
        try:
            st = await api.printer_status(int(p["id"]))
            row["connected"] = bool(st.get("connected"))
            row["state"] = st.get("state")
        except PrinterError:
            pass
        out.append(row)
    return {"ok": True, "error": None, "printers": out}
