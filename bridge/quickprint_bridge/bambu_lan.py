"""
Bambu Lab LAN-mode printer client (A1, A1 mini, P1S; should also work for P1P/X1).

Protocol summary (community-documented; references in docs/bambu-lan.md):
  * MQTT over TLS, port 8883, username 'bblp', password = LAN access code.
      - subscribe  device/<serial>/report   (status JSON; P1/A1 send partial
        updates, so we merge them into one dict)
      - publish    device/<serial>/request  (commands)
  * FTPS (implicit TLS), port 990, same credentials: upload the .gcode.3mf to
    the storage card, then publish a `project_file` print command.
  * Camera:
      - 'jpeg6000': JPEG frames over TLS on port 6000 (A1 / A1 mini / P1 series)
      - 'rtsps'   : rtsps://bblp:<code>@<ip>:322/streaming/live/1 (X1 / newer);
                    needs ffmpeg installed.
    NOTE: the task spec says P1S uses RTSPS, but the OpenBambuAPI docs list the
    P1 series under the port-6000 JPEG stream. printers.example.toml defaults the
    P1S to 'jpeg6000'; switch to 'rtsps' if your firmware exposes it.
    TODO: verify on device.

Printer-side prerequisites (LAN mode, Developer Mode on newer firmware, SD card,
static IP) are in the README. Firmware updates have changed authorization rules
before (Jan 2025 "Authorization Control"), and may again.

The printers use a self-signed certificate, so TLS verification is disabled.
Only run the bridge on a trusted LAN segment.
"""
from __future__ import annotations

import asyncio
import ftplib
import json
import logging
import ssl
import struct
import threading
import time
from pathlib import Path
from typing import Any, Optional

from .config import PrinterConfig, PrintOptions
from .printer_base import PrinterClient, PrinterError, PrinterState, loaded_filaments

log = logging.getLogger(__name__)

MQTT_PORT = 8883
FTPS_PORT = 990
CAMERA_JPEG_PORT = 6000
CAMERA_RTSPS_PORT = 322
USERNAME = "bblp"


def _insecure_tls_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE   # printers present a self-signed Bambu certificate
    return ctx


# ---------------------------------------------------------------------------
# FTPS with implicit TLS (port 990). ftplib only does explicit TLS out of the box.
# ---------------------------------------------------------------------------
class ImplicitFTPS(ftplib.FTP_TLS):
    def __init__(self, *args: Any, **kwargs: Any):
        super().__init__(*args, **kwargs)
        self._sock: Optional[ssl.SSLSocket] = None

    @property
    def sock(self):  # type: ignore[override]
        return self._sock

    @sock.setter
    def sock(self, value):  # wrap the control connection in TLS as soon as it's set
        if value is not None and not isinstance(value, ssl.SSLSocket):
            value = self.context.wrap_socket(value, server_hostname=self.host)
        self._sock = value

    def ntransfercmd(self, cmd, rest=None):
        # Reuse the control connection's TLS session for the data channel;
        # Bambu printers (like many FTPS servers) require it.
        conn, size = ftplib.FTP.ntransfercmd(self, cmd, rest)
        if self._prot_p:
            conn = self.context.wrap_socket(conn, server_hostname=self.host, session=self.sock.session)
        return conn, size


def _ftps_upload(host: str, access_code: str, local_path: Path, remote_name: str, timeout: float = 60) -> None:
    ftp = ImplicitFTPS(context=_insecure_tls_context(), timeout=timeout)
    try:
        ftp.connect(host, FTPS_PORT)
        ftp.login(USERNAME, access_code)
        ftp.prot_p()
        with local_path.open("rb") as f:
            ftp.storbinary(f"STOR {remote_name}", f)
        # TODO: verify on device - some firmware wants files under /cache/ or the SD root.
    finally:
        try:
            ftp.quit()
        except Exception:  # noqa: BLE001
            ftp.close()


# ---------------------------------------------------------------------------
# Camera helpers
# ---------------------------------------------------------------------------
async def _snapshot_jpeg6000(host: str, access_code: str, timeout: float = 8.0) -> bytes:
    """Grab one frame from the port-6000 JPEG-over-TLS stream (A1 / P1 series)."""
    async def grab() -> bytes:
        reader, writer = await asyncio.open_connection(host, CAMERA_JPEG_PORT, ssl=_insecure_tls_context(),
                                                       server_hostname=host)
        try:
            # 80-byte auth packet: 16-byte header + 32-byte user + 32-byte password, little-endian
            auth = struct.pack("<IIII", 0x40, 0x3000, 0, 0)
            auth += USERNAME.encode().ljust(32, b"\0") + access_code.encode().ljust(32, b"\0")
            writer.write(auth)
            await writer.drain()
            header = await reader.readexactly(16)
            size = struct.unpack("<I", header[:4])[0]
            if not 0 < size < 10_000_000:
                raise PrinterError(f"camera sent implausible frame size {size}")
            data = await reader.readexactly(size)
            if not (data.startswith(b"\xff\xd8") and data.endswith(b"\xff\xd9")):
                raise PrinterError("camera frame is not a JPEG")
            return data
        finally:
            writer.close()
    try:
        return await asyncio.wait_for(grab(), timeout)
    except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError) as e:
        raise PrinterError(f"camera unreachable: {e}") from e


async def _snapshot_rtsps(host: str, access_code: str, timeout: float = 15.0) -> bytes:
    """Grab one frame from the RTSPS stream using ffmpeg."""
    url = f"rtsps://{USERNAME}:{access_code}@{host}:{CAMERA_RTSPS_PORT}/streaming/live/1"
    try:
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp",
            "-tls_verify", "0", "-i", url, "-frames:v", "1", "-q:v", "3", "-f", "image2", "-",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    except FileNotFoundError as e:
        raise PrinterError("ffmpeg is not installed (needed for RTSPS cameras)") from e
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError as e:
        proc.kill()
        raise PrinterError("camera timed out") from e
    if proc.returncode != 0 or not out.startswith(b"\xff\xd8"):
        msg = err.decode(errors="replace").replace(access_code, "***")[:200]
        raise PrinterError(f"camera snapshot failed: {msg}")
    return out


# ---------------------------------------------------------------------------
# The client
# ---------------------------------------------------------------------------
class BambuLanPrinter(PrinterClient):
    def __init__(self, cfg: PrinterConfig):
        self.id = cfg.id
        self.model = cfg.model
        self.cfg = cfg
        self.has_camera = cfg.has_camera
        self._report: dict[str, Any] = {}
        self._lock = threading.Lock()
        self._connected = threading.Event()
        self._last_msg = 0.0
        self._seq = 0
        self._client = None   # paho.mqtt.client.Client

    # --- MQTT -----------------------------------------------------------------
    async def connect(self) -> None:
        import paho.mqtt.client as mqtt

        c = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"quickprint-{self.id}-{int(time.time())}")
        c.username_pw_set(USERNAME, self.cfg.access_code)
        c.tls_set_context(_insecure_tls_context())
        c.tls_insecure_set(True)
        c.reconnect_delay_set(min_delay=2, max_delay=30)
        c.on_connect = self._on_connect
        c.on_disconnect = self._on_disconnect
        c.on_message = self._on_message
        self._client = c
        try:
            c.connect_async(self.cfg.host, MQTT_PORT, keepalive=30)
            c.loop_start()     # paho runs its own network thread and reconnects automatically
        except OSError as e:
            raise PrinterError(f"MQTT connect to {self.id} failed: {e}") from e
        # wait briefly for the first connection; the bridge keeps going either way
        for _ in range(50):
            if self._connected.is_set():
                break
            await asyncio.sleep(0.1)

    def _on_connect(self, client, userdata, flags, reason_code, properties=None):
        if getattr(reason_code, "is_failure", False):
            log.error("[%s] MQTT refused: %s (check access code / LAN mode / Developer Mode)", self.id, reason_code)
            return
        log.info("[%s] MQTT connected", self.id)
        client.subscribe(f"device/{self.cfg.serial}/report", qos=0)
        self._connected.set()
        self._publish({"pushing": {"sequence_id": self._next_seq(), "command": "pushall",
                                   "version": 1, "push_target": 1}})

    def _on_disconnect(self, client, userdata, flags, reason_code, properties=None):
        if self._connected.is_set():
            log.warning("[%s] MQTT disconnected: %s", self.id, reason_code)
        self._connected.clear()

    def _on_message(self, client, userdata, msg):
        try:
            payload = json.loads(msg.payload)
        except (ValueError, UnicodeDecodeError):
            return
        p = payload.get("print")
        if isinstance(p, dict):
            with self._lock:
                self._report.update(p)    # P1/A1 send deltas: merge
                self._last_msg = time.monotonic()

    def _next_seq(self) -> str:
        self._seq += 1
        return str(self._seq)

    def _publish(self, payload: dict) -> None:
        if not self._client or not self._connected.is_set():
            raise PrinterError(f"{self.id} is not connected")
        info = self._client.publish(f"device/{self.cfg.serial}/request", json.dumps(payload), qos=1)
        if info.rc != 0:
            raise PrinterError(f"MQTT publish failed rc={info.rc}")

    async def close(self) -> None:
        if self._client:
            self._client.loop_stop()
            self._client.disconnect()

    # --- state ------------------------------------------------------------------
    @property
    def state(self) -> PrinterState:
        with self._lock:
            r = dict(self._report)
            fresh = (time.monotonic() - self._last_msg) < 60 if self._last_msg else False
        hms = r.get("hms") or []
        remaining_min = r.get("mc_remaining_time")
        door_open = None
        if self.cfg.auto_print.require_door_closed and "home_flag" in r:
            # Bit 23 of home_flag = door open on X1 (community docs). TODO: verify on device for P1S.
            try:
                door_open = bool(int(r["home_flag"]) & (1 << 23))
            except (TypeError, ValueError):
                door_open = None
        return PrinterState(
            connected=self._connected.is_set() and fresh,
            gcode_state=r.get("gcode_state"),
            progress=int(r.get("mc_percent") or 0),
            remaining_seconds=int(remaining_min) * 60 if remaining_min is not None else None,  # minutes on the wire
            nozzle_temp=_f(r.get("nozzle_temper")),
            bed_temp=_f(r.get("bed_temper")),
            hms_errors=[h for h in hms if isinstance(h, dict)],
            print_error=int(r.get("print_error") or 0),
            door_open=door_open,
            current_file=r.get("subtask_name") or r.get("gcode_file"),
            loaded_filaments=loaded_filaments(r.get("ams"), r.get("vt_tray")),
        )

    async def request_full_status(self) -> None:
        # Don't spam: OpenBambuAPI warns against frequent pushall on P1P.
        self._publish({"pushing": {"sequence_id": self._next_seq(), "command": "pushall",
                                   "version": 1, "push_target": 1}})

    # --- files & printing -------------------------------------------------------
    async def upload_file(self, local_path: Path, remote_name: str) -> None:
        if not local_path.exists():
            raise PrinterError(f"file not found on bridge: {local_path}")
        try:
            await asyncio.to_thread(_ftps_upload, self.cfg.host, self.cfg.access_code, local_path, remote_name)
        except (OSError, ftplib.Error) as e:
            raise PrinterError(f"FTPS upload to {self.id} failed: {e}") from e
        log.info("[%s] uploaded %s", self.id, remote_name)

    async def start_print(self, remote_name: str, plate: int, options: PrintOptions, job_name: str) -> None:
        url = self.cfg.sd_url_template.format(filename=remote_name)
        cmd = {
            "print": {
                "sequence_id": self._next_seq(),
                "command": "project_file",
                "param": f"Metadata/plate_{plate}.gcode",
                "project_id": "0", "profile_id": "0", "task_id": "0", "subtask_id": "0",
                "subtask_name": job_name[:64],
                "url": url,
                "file": "",
                "md5": "",
                "bed_type": "auto",
                "timelapse": options.timelapse,
                # OpenBambuAPI documents 'bed_levelling'; other clients send 'bed_leveling'.
                # Send both. TODO: verify on device.
                "bed_levelling": options.bed_leveling,
                "bed_leveling": options.bed_leveling,
                "flow_cali": options.flow_cali,
                "vibration_cali": options.vibration_cali,
                "layer_inspect": options.layer_inspect,
                "use_ams": options.use_ams,
                "ams_mapping": options.ams_mapping if options.use_ams else [],
            }
        }
        self._publish(cmd)
        log.info("[%s] project_file sent: %s plate %d", self.id, url, plate)

    async def stop(self) -> None:
        self._publish({"print": {"sequence_id": self._next_seq(), "command": "stop", "param": ""}})

    async def pause(self) -> None:
        self._publish({"print": {"sequence_id": self._next_seq(), "command": "pause", "param": ""}})

    async def resume(self) -> None:
        self._publish({"print": {"sequence_id": self._next_seq(), "command": "resume", "param": ""}})

    async def get_snapshot(self) -> Optional[bytes]:
        if self.cfg.camera == "jpeg6000":
            return await _snapshot_jpeg6000(self.cfg.host, self.cfg.access_code)
        if self.cfg.camera == "rtsps":
            return await _snapshot_rtsps(self.cfg.host, self.cfg.access_code)
        return None


def _f(v: Any) -> Optional[float]:
    try:
        return round(float(v), 1)
    except (TypeError, ValueError):
        return None

