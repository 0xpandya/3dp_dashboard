"""
MockPrinter: a simulated Bambu printer so the whole system runs with zero hardware.

Time runs `speed` times faster than real life (MOCK_SPEED, default 30x, so a
30-minute print finishes in a minute). It goes PREPARE -> RUNNING -> FINISH,
reports temperatures, honours stop/pause/resume and can randomly fail
(mock_fail_rate in printers.toml) to exercise the error paths.

If the printer has a camera configured, get_snapshot() renders a synthetic
image of the build plate. A finished print leaves an object on the plate until
`clear_plate()` is called (the bridge calls it when an admin marks the plate
clear), which lets you try the P1S auto-print flow end to end.
"""
from __future__ import annotations

import asyncio
import io
import logging
import random
import time
from pathlib import Path
from typing import Optional

from .config import PrinterConfig, PrintOptions
from .printer_base import PrinterClient, PrinterError, PrinterState

log = logging.getLogger(__name__)

PREPARE_SIM_SECONDS = 120     # simulated heating + levelling time


class MockPrinter(PrinterClient):
    def __init__(self, cfg: PrinterConfig, speed: float = 30.0, seed: Optional[int] = None):
        self.id = cfg.id
        self.model = cfg.model
        self.has_camera = cfg.has_camera
        self.cfg = cfg
        self.speed = max(speed, 0.01)
        self.rng = random.Random(seed)
        self._connected = False
        self._files: set[str] = set()
        self._gcode_state = "IDLE"
        self._job_name: Optional[str] = None
        self._job_total = 0.0          # simulated seconds
        self._job_elapsed = 0.0
        self._last_tick = time.monotonic()
        self._paused = False
        self._will_fail_at: Optional[float] = None
        self._bed = 25.0
        self._nozzle = 25.0
        self.plate_has_object = False
        self.next_duration: Optional[int] = None   # bridge sets this from the design's print_seconds
        self.hms_errors: list[dict] = []

    # --- simulation -----------------------------------------------------------
    def _tick(self) -> None:
        now = time.monotonic()
        dt = (now - self._last_tick) * self.speed
        self._last_tick = now
        heating = self._gcode_state in ("PREPARE", "RUNNING") and not self._paused
        target_bed, target_noz = (60.0, 220.0) if heating else (25.0, 25.0)
        k = min(1.0, dt / 90.0)
        self._bed += (target_bed - self._bed) * k
        self._nozzle += (target_noz - self._nozzle) * k
        if self._gcode_state not in ("PREPARE", "RUNNING") or self._paused:
            return
        self._job_elapsed += dt
        if self._gcode_state == "PREPARE" and self._job_elapsed >= PREPARE_SIM_SECONDS:
            self._gcode_state = "RUNNING"
        if self._will_fail_at is not None and self._job_elapsed >= self._will_fail_at:
            self._gcode_state = "FAILED"
            self.plate_has_object = True
            log.info("[mock %s] simulated print failure", self.id)
            return
        if self._job_elapsed >= self._job_total + PREPARE_SIM_SECONDS:
            self._gcode_state = "FINISH"
            self.plate_has_object = True

    @property
    def state(self) -> PrinterState:
        self._tick()
        running = self._gcode_state in ("RUNNING", "PAUSE") or (self._paused and self._job_name)
        printed = max(0.0, self._job_elapsed - PREPARE_SIM_SECONDS)
        progress = 0
        remaining = None
        if self._job_name and self._job_total > 0:
            progress = 100 if self._gcode_state == "FINISH" else int(min(99, printed / self._job_total * 100))
            remaining = 0 if self._gcode_state == "FINISH" else int(max(0.0, self._job_total - printed))
        return PrinterState(
            connected=self._connected,
            gcode_state="PAUSE" if (self._paused and running) else self._gcode_state,
            progress=progress,
            remaining_seconds=remaining,
            nozzle_temp=round(self._nozzle, 1),
            bed_temp=round(self._bed, 1),
            hms_errors=list(self.hms_errors),
            current_file=self._job_name,
        )

    # --- PrinterClient --------------------------------------------------------
    async def connect(self) -> None:
        await asyncio.sleep(0.05)
        self._connected = True
        log.info("[mock %s] connected (%s, speed x%s)", self.id, self.model, self.speed)

    async def close(self) -> None:
        self._connected = False

    async def upload_file(self, local_path: Path, remote_name: str) -> None:
        if not self._connected:
            raise PrinterError("mock printer offline")
        await asyncio.sleep(0.2)
        self._files.add(remote_name)

    async def start_print(self, remote_name: str, plate: int, options: PrintOptions, job_name: str) -> None:
        st = self.state
        if problem := st.idle_problem():
            raise PrinterError(problem)
        if remote_name not in self._files:
            raise PrinterError(f"file {remote_name} not on printer")
        self._job_name = job_name
        self._job_total = float(self.next_duration or 1200)
        self.next_duration = None
        self._job_elapsed = 0.0
        self._paused = False
        self._gcode_state = "PREPARE"
        self._will_fail_at = None
        if self.cfg.mock_fail_rate and self.rng.random() < self.cfg.mock_fail_rate:
            self._will_fail_at = PREPARE_SIM_SECONDS + self._job_total * self.rng.uniform(0.1, 0.7)
        log.info("[mock %s] printing %s (plate %d, %ds simulated)", self.id, job_name, plate, self._job_total)

    async def stop(self) -> None:
        self._tick()
        if self._gcode_state in ("PREPARE", "RUNNING") or self._paused:
            self._gcode_state = "IDLE"       # real printers report FAILED/IDLE after stop
            self._paused = False
            self.plate_has_object = self._job_elapsed > PREPARE_SIM_SECONDS
            log.info("[mock %s] stopped", self.id)

    async def pause(self) -> None:
        self._tick()
        if self._gcode_state in ("PREPARE", "RUNNING"):
            self._paused = True

    async def resume(self) -> None:
        self._tick()
        self._paused = False

    async def get_snapshot(self) -> Optional[bytes]:
        if not self.has_camera:
            return None
        if not self._connected:
            raise PrinterError("camera unreachable (mock offline)")
        return render_plate_image(self.plate_has_object, seed=self.rng.randint(0, 1 << 30))

    # --- mock-only helpers ------------------------------------------------------
    def clear_plate(self) -> None:
        """Simulate a human removing the finished part."""
        self.plate_has_object = False
        if self._gcode_state in ("FINISH", "FAILED"):
            self._gcode_state = "IDLE"
            self._job_name = None


def render_plate_image(has_object: bool, seed: int = 0, size: tuple[int, int] = (640, 480),
                       brightness: float = 1.0, hand: bool = False) -> bytes:
    """Draw a synthetic camera view of a textured PEI plate (used by the mock and the tests)."""
    from PIL import Image, ImageDraw, ImageFilter
    import numpy as np

    rng = np.random.default_rng(seed)
    w, h = size
    img = Image.new("RGB", size, (30, 30, 34))
    d = ImageDraw.Draw(img)
    # plate in perspective-ish trapezoid
    plate = [(int(w * 0.12), int(h * 0.30)), (int(w * 0.88), int(h * 0.30)),
             (int(w * 0.96), int(h * 0.95)), (int(w * 0.04), int(h * 0.95))]
    d.polygon(plate, fill=(150, 140, 120))
    if has_object:
        cx, cy = int(w * 0.5 + rng.integers(-60, 60)), int(h * 0.62 + rng.integers(-30, 30))
        d.ellipse([cx - 55, cy - 40, cx + 55, cy + 40], fill=(220, 60, 50))
        d.rectangle([cx - 20, cy - 70, cx + 20, cy], fill=(200, 50, 45))
    if hand:
        d.ellipse([int(w * 0.6), int(h * 0.5), int(w * 0.95), int(h * 1.1)], fill=(205, 160, 130))
    arr = np.asarray(img).astype(np.float32)
    arr += rng.normal(0, 4, arr.shape)              # sensor noise
    arr *= brightness
    img = Image.fromarray(np.clip(arr, 0, 255).astype("uint8")).filter(ImageFilter.GaussianBlur(0.6))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=85)
    return buf.getvalue()
