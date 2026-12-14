"""
P1S auto-print: approve the next queued request automatically when the build
plate is confirmed clean and empty by the camera.

ALL gate conditions must pass, otherwise nothing happens automatically: the
request stays in the normal manual admin queue and admins are notified why.

  1. Auto-print is on: global kill switch (settings.auto_print_global), the
     printer's own toggle (printers.auto_print_enabled), the printer supports it
     (camera configured), and the kiosk is not paused.
  2. Printer state is IDLE or FINISH, no HMS errors, door state acceptable
     (only if require_door_closed), bed temperature below max_bed_temp_c.
  3. Camera snapshot taken and the plate-clear checker reports "clear" with
     confidence >= confidence_threshold (default 0.90).
  4. The job is sliced for this printer model and is within the active
     print-time filter (and the design is enabled).
  5. A second snapshot ~confirm_delay_s later also passes (guards against a
     hand or object moving in between).
  6. The previous job on this printer did not fail and was not stopped: those
     always need a human to inspect (an admin's "Mark plate clear" resets it).

Fail-closed everywhere: camera unreachable, low light, low confidence or any
exception = no auto-print.

Every decision (snapshots, scores, verdict) is written to the audit log and to
printers.last_plate_check, which the admin dashboard shows.

Command line (no Supabase needed for --image mode):

  # evaluate two local images against a reference, print the verdict
  python -m quickprint_bridge.auto_print --reference ref.jpg --image now.jpg

  # evaluate the live printer from printers.toml, never print (dry run)
  python -m quickprint_bridge.auto_print --printer p1s --dry-run
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional

from .config import AutoPrintConfig, PrinterConfig
from .filters import design_visible
from .plate_check import PlateChecker, PlateVerdict, build_checker, fail_closed
from .printer_base import PrinterClient, PrinterError, PrinterState

log = logging.getLogger(__name__)


@dataclass
class GateCheck:
    name: str
    ok: bool
    detail: str = ""


@dataclass
class AutoPrintDecision:
    printer_id: str
    request_id: Optional[int]
    allowed: bool
    checks: list[GateCheck] = field(default_factory=list)
    verdicts: list[PlateVerdict] = field(default_factory=list)
    snapshots: list[bytes] = field(default_factory=list, repr=False)
    dry_run: bool = False
    at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())

    @property
    def failed(self) -> list[GateCheck]:
        return [c for c in self.checks if not c.ok]

    @property
    def summary(self) -> str:
        if self.allowed:
            return "plate clear, auto-print allowed" + (" (dry run, not started)" if self.dry_run else "")
        return "; ".join(f"{c.name}: {c.detail}" for c in self.failed) or "not allowed"

    @property
    def confidence(self) -> Optional[float]:
        return min((v.confidence for v in self.verdicts), default=None)

    def to_json(self, snapshot_paths: Optional[list[str]] = None) -> dict[str, Any]:
        return {
            "at": self.at, "request_id": self.request_id, "verdict": "clear" if self.allowed else "blocked",
            "allowed": self.allowed, "dry_run": self.dry_run, "summary": self.summary,
            "confidence": None if self.confidence is None else round(self.confidence, 3),
            "checks": [c.__dict__ for c in self.checks],
            "verdicts": [v.to_json() for v in self.verdicts],
            "snapshot_paths": snapshot_paths or [],
        }


# ---------------------------------------------------------------------------
# Pure gate logic (conditions 1, 2, 4, 6) - unit tested without hardware
# ---------------------------------------------------------------------------
def wish_type(wish: Optional[str]) -> Optional[str]:
    """The filament type a maker asked for ("PLA · #DDC8F2" -> "PLA"); None for "Any" or no wish."""
    text = (wish or "").strip()
    if not text or text.lower().startswith("any"):
        return None
    first = text.split("·")[0].strip()
    if not first or first.startswith("#"):
        return None
    return first.upper()


def filament_problem(wish: Optional[str], loaded: Optional[list]) -> Optional[str]:
    """Why the loaded filament doesn't match the maker's wish (None = fine or unknown)."""
    want = wish_type(wish)
    types = {str(f.get("type") or "").upper() for f in (loaded or []) if f.get("type")}
    if not want or not types:
        return None
    if want in types:
        return None
    return f"maker asked for {want}, printer has {', '.join(sorted(types))} loaded"


def auto_printable(design: Optional[dict]) -> bool:
    """Only catalog files the team sliced and checked may start without a person."""
    return bool(design) and (design.get("source") or "catalog") == "catalog" and not design.get("needs_slicing")


def static_gates(*, settings: dict, printer_row: dict, printer_cfg: PrinterConfig,
                 state: PrinterState, design: Optional[dict], wish: Optional[str] = None) -> list[GateCheck]:
    cfg = printer_cfg.auto_print
    checks: list[GateCheck] = []

    # 1. enabled
    if not settings.get("auto_print_global"):
        checks.append(GateCheck("enabled", False, "auto-print is switched off globally"))
    elif not printer_row.get("auto_print_enabled"):
        checks.append(GateCheck("enabled", False, "auto-print is off for this printer"))
    elif not (printer_row.get("auto_print_supported") and printer_cfg.has_camera):
        checks.append(GateCheck("enabled", False, "this printer has no camera configured"))
    elif settings.get("paused"):
        checks.append(GateCheck("enabled", False, "kiosk is paused"))
    else:
        checks.append(GateCheck("enabled", True, "on"))

    # 2. printer state
    problem = state.idle_problem()
    if not problem and (state.gcode_state or "").upper() == "FAILED":
        # manual starts may go from FAILED (a person checked the plate); auto-print may not
        problem = "printer reports its last print FAILED: a person must check it and start one job by hand"
    if problem:
        checks.append(GateCheck("printer_state", False, problem))
    elif cfg.require_door_closed and state.door_open is not False:
        checks.append(GateCheck("printer_state", False,
                                "door is open" if state.door_open else "door state unknown"))
    elif state.bed_temp is None:
        checks.append(GateCheck("printer_state", False, "bed temperature unknown"))
    elif state.bed_temp >= cfg.max_bed_temp_c:
        checks.append(GateCheck("printer_state", False,
                                f"bed is {state.bed_temp:.0f}°C (needs < {cfg.max_bed_temp_c:.0f}°C)"))
    else:
        checks.append(GateCheck("printer_state", True, f"{state.gcode_state}, bed {state.bed_temp:.0f}°C"))

    # 4. job compatibility + time filter
    if design is None:
        checks.append(GateCheck("job", False, "no queued job"))
    elif (design.get("source") or "catalog") != "catalog":
        checks.append(GateCheck("job", False, "maker's own file: a person must check and approve it"))
    elif design.get("needs_slicing"):
        checks.append(GateCheck("job", False, "file still needs slicing"))
    elif filament_problem(wish, printer_row.get("loaded_filaments")):
        checks.append(GateCheck("job", False, filament_problem(wish, printer_row.get("loaded_filaments")) or ""))
    elif design.get("printer_model") != printer_row.get("model"):
        checks.append(GateCheck("job", False, f"design is sliced for {design.get('printer_model')}"))
    elif not design_visible(design, settings):
        checks.append(GateCheck("job", False, "design is disabled or outside the print-time filter"))
    else:
        checks.append(GateCheck("job", True, design.get("name", "")))

    # 6. previous job outcome
    outcome = printer_row.get("last_job_outcome")
    if outcome in ("failed", "stopped"):
        checks.append(GateCheck("previous_job", False,
                                f"last job {outcome}: a person must inspect and tap 'Mark plate clear'"))
    else:
        checks.append(GateCheck("previous_job", True, outcome or "none"))
    return checks


def plate_gate(name: str, verdict: PlateVerdict, threshold: float) -> GateCheck:
    ok = verdict.confidence >= threshold
    detail = f"confidence {verdict.confidence:.2f} (needs ≥ {threshold:.2f}); " + "; ".join(verdict.reasons)
    return GateCheck(name, ok, detail[:300])


# ---------------------------------------------------------------------------
# Full evaluation (adds the camera conditions 3 and 5)
# ---------------------------------------------------------------------------
async def evaluate(*, client: PrinterClient, printer_cfg: PrinterConfig, printer_row: dict, settings: dict,
                   design: Optional[dict], request_id: Optional[int], checker: PlateChecker,
                   dry_run: bool = False, wish: Optional[str] = None,
                   sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep) -> AutoPrintDecision:
    cfg: AutoPrintConfig = printer_cfg.auto_print
    roi = printer_row.get("plate_roi") or cfg.roi
    decision = AutoPrintDecision(printer_cfg.id, request_id, allowed=False, dry_run=dry_run)
    try:
        decision.checks = static_gates(settings=settings, printer_row=printer_row, printer_cfg=printer_cfg,
                                       state=client.state, design=design, wish=wish)
        if decision.failed:
            return decision        # don't bother the camera if a static gate already failed

        for i, name in enumerate(("plate_check", "confirm_check")):
            if i == 1:
                await sleep(cfg.confirm_delay_s)
                # printer state may have changed during the wait
                recheck = static_gates(settings=settings, printer_row=printer_row, printer_cfg=printer_cfg,
                                       state=client.state, design=design, wish=wish)
                if any(not c.ok for c in recheck):
                    decision.checks += [GateCheck("confirm_state", False, "; ".join(
                        c.detail for c in recheck if not c.ok))]
                    return decision
            try:
                jpeg = await client.get_snapshot()
            except PrinterError as e:
                jpeg = None
                verdict = fail_closed("camera", str(e))
            else:
                verdict = (await checker.check(jpeg, roi)) if jpeg else fail_closed("camera", "no image")
            if jpeg:
                decision.snapshots.append(jpeg)
            decision.verdicts.append(verdict)
            decision.checks.append(plate_gate(name, verdict, cfg.confidence_threshold))
            if not decision.checks[-1].ok:
                return decision

        decision.allowed = all(c.ok for c in decision.checks)
        return decision
    except Exception as e:  # noqa: BLE001 - fail closed
        log.exception("auto-print evaluation crashed")
        decision.checks.append(GateCheck("error", False, f"{type(e).__name__}: {e}"))
        decision.allowed = False
        return decision


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
async def _cli_async(args: argparse.Namespace) -> int:
    from .config import AutoPrintConfig, load_printers

    if args.image:
        cfg = AutoPrintConfig(method="reference")
        if args.threshold:
            cfg.confidence_threshold = args.threshold
        ref = Path(args.reference).read_bytes() if args.reference else None
        roi = json.loads(args.roi) if args.roi else None
        checker = build_checker(args.method, ref, cfg, None if args.method == "reference" else
                                __import__("os").environ.get("ANTHROPIC_API_KEY"), args.vision_model)
        for img in args.image:
            v = await checker.check(Path(img).read_bytes(), roi)
            ok = v.confidence >= cfg.confidence_threshold
            print(json.dumps({"image": img, "would_auto_print": ok, **v.to_json()}, indent=2))
        return 0

    # live printer, dry run only from the CLI (the bridge service does real starts)
    printers = load_printers(Path(args.printers))
    pcfg = printers[args.printer]
    from .main import make_client
    client = make_client(pcfg, mock_speed=30)
    await client.connect()
    await asyncio.sleep(3)
    ref_path = Path(args.data_dir) / "reference" / f"{pcfg.id}.jpg"
    ref = ref_path.read_bytes() if ref_path.exists() else None
    import os
    checker = build_checker(pcfg.auto_print.method, ref, pcfg.auto_print,
                            os.environ.get("ANTHROPIC_API_KEY"), args.vision_model)
    row = {"model": pcfg.model, "auto_print_enabled": True, "auto_print_supported": True,
           "plate_roi": json.loads(args.roi) if args.roi else None}
    settings = {"auto_print_global": True}
    design = {"printer_model": pcfg.model, "name": "(dry-run test job)", "enabled": True}
    d = await evaluate(client=client, printer_cfg=pcfg, printer_row=row, settings=settings, design=design,
                       request_id=None, checker=checker, dry_run=True)
    print(json.dumps(d.to_json(), indent=2))
    for i, snap in enumerate(d.snapshots):
        out = Path(args.data_dir) / f"dryrun_{pcfg.id}_{i + 1}.jpg"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(snap)
        print(f"saved {out}")
    await client.close()
    return 0


def cli(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Evaluate the P1S plate-clear auto-print gate.")
    ap.add_argument("--dry-run", action="store_true", default=True,
                    help="evaluate and log only; never sends a print (always on for the CLI)")
    ap.add_argument("--printer", help="printer id from printers.toml (live mode)")
    ap.add_argument("--printers", default="printers.toml")
    ap.add_argument("--data-dir", default="./data")
    ap.add_argument("--image", nargs="+", help="evaluate local JPEG(s) instead of a live camera")
    ap.add_argument("--reference", help="empty-plate reference JPEG (with --image)")
    ap.add_argument("--roi", help='ROI JSON, e.g. \'{"x":0.1,"y":0.35,"w":0.8,"h":0.6}\'')
    ap.add_argument("--method", default="reference", choices=["reference", "vision", "reference+vision"])
    ap.add_argument("--threshold", type=float)
    ap.add_argument("--vision-model", default="claude-opus-5-5")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    if not args.image and not args.printer:
        ap.error("give --image (offline) or --printer (live dry run)")
    return asyncio.run(_cli_async(args))


if __name__ == "__main__":
    sys.exit(cli())
