"""
PrinterClient abstraction shared by the real Bambu LAN client and the MockPrinter.

Everything the bridge loop and auto-print logic need from a printer goes
through this interface, so the whole system can run (and be tested) without
hardware.
"""
from __future__ import annotations

import abc
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from .config import PrintOptions

# gcode_state values reported by Bambu printers (community-documented; see
# docs/bambu-lan.md). TODO: verify on device - firmware can add states.
RUNNING_STATES = {"RUNNING", "PREPARE", "SLICING"}
# FAILED counts as idle for starting: Bambu printers keep reporting FAILED after a
# failed or cancelled print until the next job starts (Bambuddy starts from it too).
# A real fault still blocks the start through hms_errors / print_error, and the
# admin always confirms the plate when approving.
IDLE_STATES = {"IDLE", "FINISH", "FAILED"}


@dataclass
class PrinterState:
    connected: bool = False
    gcode_state: Optional[str] = None      # IDLE | PREPARE | RUNNING | PAUSE | FINISH | FAILED | ...
    progress: int = 0                      # 0..100
    remaining_seconds: Optional[int] = None
    nozzle_temp: Optional[float] = None
    bed_temp: Optional[float] = None
    hms_errors: list[dict] = field(default_factory=list)
    print_error: int = 0
    door_open: Optional[bool] = None       # None = printer doesn't report it
    current_file: Optional[str] = None
    # [{"slot": "Ext" | "A1".., "type": "PLA", "color": "#DDC8F2"}]; empty = unknown
    loaded_filaments: list[dict] = field(default_factory=list)
    updated_at: float = field(default_factory=time.monotonic)

    @property
    def status(self) -> str:
        """Map raw printer state to the `printers.status` column values."""
        if not self.connected:
            return "offline"
        gs = (self.gcode_state or "").upper()
        if gs in RUNNING_STATES:
            return "printing"
        if gs == "PAUSE":
            return "paused"
        if gs == "FAILED" or self.hms_errors or self.print_error:
            return "error"
        if gs == "FINISH":
            return "finished"
        if gs == "IDLE":
            return "idle"
        return "busy"

    def idle_problem(self) -> Optional[str]:
        """None if the printer can accept a new job, else a human-readable reason."""
        if not self.connected:
            return "printer is offline"
        gs = (self.gcode_state or "").upper()
        if gs not in IDLE_STATES:
            return f"printer state is {gs or 'unknown'} (needs IDLE, FINISH or FAILED)"
        if self.hms_errors:
            return f"printer reports {len(self.hms_errors)} HMS error(s)"
        if self.print_error:
            return f"printer reports error code {self.print_error}"
        return None


def _hex_color(raw) -> Optional[str]:
    """'DDC8F2FF' / '#ddc8f2' -> '#DDC8F2'; None when missing or fully transparent."""
    s = str(raw or "").strip().lstrip("#").upper()
    if len(s) == 8:
        if s.endswith("00"):
            return None
        s = s[:6]
    return f"#{s}" if len(s) == 6 and all(c in "0123456789ABCDEF" for c in s) else None


def loaded_filaments(ams, vt_tray) -> list[dict]:
    """Loaded filament from a Bambu report (or Bambuddy status, same field names).

    ams: [{"id": 0, "tray": [{"id": 0, "tray_type": "PLA", "tray_color": "FFFFFFFF"}]}]
         (the printer nests it as {"ams": [...]}); vt_tray: the external spool, a dict
         or a list of dicts. Empty slots are left out. TODO: verify on device.
    """
    out: list[dict] = []
    if isinstance(ams, dict):
        ams = ams.get("ams")
    for unit in ams or []:
        if not isinstance(unit, dict):
            continue
        try:
            letter = "ABCDEFGH"[int(unit.get("id", 0)) % 8]
        except (TypeError, ValueError):
            letter = "A"
        for tray in unit.get("tray") or []:
            if not isinstance(tray, dict) or not tray.get("tray_type"):
                continue
            try:
                n = int(tray.get("id", 0)) + 1
            except (TypeError, ValueError):
                n = 1
            out.append({"slot": f"{letter}{n}", "type": str(tray["tray_type"])[:40],
                        "color": _hex_color(tray.get("tray_color"))})
    ext = vt_tray if isinstance(vt_tray, list) else [vt_tray] if isinstance(vt_tray, dict) else []
    ext = [t for t in ext if isinstance(t, dict) and t.get("tray_type")]
    for i, t in enumerate(ext):
        out.append({"slot": "Ext" if len(ext) == 1 else f"Ext{i + 1}", "type": str(t["tray_type"])[:40],
                    "color": _hex_color(t.get("tray_color"))})
    return out


class PrinterError(RuntimeError):
    """Any failure talking to a printer. The bridge never retries starts automatically."""


class PrinterClient(abc.ABC):
    """Interface implemented by BambuLanPrinter and MockPrinter."""

    id: str
    model: str
    has_camera: bool = False

    @property
    @abc.abstractmethod
    def state(self) -> PrinterState: ...

    @abc.abstractmethod
    async def connect(self) -> None: ...

    @abc.abstractmethod
    async def close(self) -> None: ...

    @abc.abstractmethod
    async def upload_file(self, local_path: Path, remote_name: str) -> None:
        """Copy a sliced .gcode.3mf to the printer's storage card."""

    @abc.abstractmethod
    async def start_print(self, remote_name: str, plate: int, options: PrintOptions, job_name: str) -> None:
        """Start printing a file previously uploaded with upload_file()."""

    @abc.abstractmethod
    async def stop(self) -> None: ...

    @abc.abstractmethod
    async def pause(self) -> None: ...

    @abc.abstractmethod
    async def resume(self) -> None: ...

    async def get_snapshot(self) -> Optional[bytes]:
        """Return a JPEG frame from the printer camera, or None if there is no camera."""
        return None

    async def request_full_status(self) -> None:
        """Ask the printer to push a full status report (no-op by default)."""
        return None
