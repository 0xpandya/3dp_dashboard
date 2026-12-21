"""
Bridge configuration.

Two sources:
  * environment variables (.env) - Supabase credentials, notification settings,
    timings, optional vision API key. See bridge/.env.example.
  * printers.toml - one [printers.<id>] table per printer: model, driver,
    LAN address, serial, access code, camera type, print options and
    auto-print tuning. See bridge/printers.example.toml.

The printer id (the <id> in [printers.<id>]) must match `printers.id` in Supabase.
Access codes can be kept out of the TOML file with env vars named
PRINTER_<ID>_ACCESS_CODE (id upper-cased, '-' -> '_').
"""
from __future__ import annotations

import os
import socket
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional


def _env_bool(name: str, default: bool = False) -> bool:
    v = os.environ.get(name)
    if v is None or v == "":
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


def _env_float(name: str, default: float) -> float:
    v = os.environ.get(name)
    return float(v) if v not in (None, "") else default


@dataclass
class PrintOptions:
    """Options sent with the Bambu `project_file` command."""
    bed_leveling: bool = True
    flow_cali: bool = False
    vibration_cali: bool = False
    layer_inspect: bool = False
    timelapse: bool = False
    use_ams: bool = False
    ams_mapping: list[int] = field(default_factory=lambda: [0])


@dataclass
class AutoPrintConfig:
    """Tuning for the P1S plate-clear auto-print gate (bridge/quickprint_bridge/auto_print.py)."""
    method: str = "reference"              # 'reference' | 'vision' | 'reference+vision'
    confidence_threshold: float = 0.90
    max_bed_temp_c: float = 35.0
    confirm_delay_s: float = 5.0
    require_door_closed: bool = False      # P1S door sensor reporting: TODO verify on device
    min_brightness: float = 40.0           # mean 0-255 inside ROI; darker -> "too dark", fail closed
    # Method A thresholds (see plate_check.ReferenceDiffChecker for meaning)
    diff_threshold: float = 0.004          # changed-area fraction (0.4% of ROI) that maps to confidence 0.5
    ssim_threshold: float = 0.85           # worst-block SSIM that maps to confidence 0.5
    roi: Optional[dict[str, float]] = None # default ROI if the admin hasn't drawn one in the UI


@dataclass
class PrinterConfig:
    id: str
    model: str
    driver: str = "mock"                   # 'bambu' | 'mock' ('bambuddy' is set from the dashboard, not here)
    host: str = ""
    serial: str = ""
    access_code: str = ""
    camera: str = "none"                   # 'none' | 'jpeg6000' | 'rtsps' | 'bambuddy' (set by the bridge)
    sd_url_template: str = "file:///sdcard/{filename}"   # TODO: verify on device per model/firmware
    print_options: PrintOptions = field(default_factory=PrintOptions)
    auto_print: AutoPrintConfig = field(default_factory=AutoPrintConfig)
    mock_fail_rate: float = 0.0            # mock only: chance a print fails, to exercise error paths

    @property
    def has_camera(self) -> bool:
        return self.camera != "none"


@dataclass
class PowerConfig:
    """A smart plug or relay that powers a printer ([printers.<id>.power] in printers.toml)."""
    type: str                              # 'shelly' (Gen2/Gen3 RPC) | 'shelly1' (Gen1) | 'tasmota' | 'tapo'
    host: str
    channel: int = 0                       # relay/switch number on multi-channel devices
    username: str = ""                     # tapo: TP-Link account e-mail (or PLUG_TAPO_USERNAME)
    password: str = ""                     # shelly with auth / tasmota web password / tapo (or env)


@dataclass
class Settings:
    supabase_url: str
    supabase_key: str                      # service-role key (LAN machine only!)
    printers: dict[str, PrinterConfig]
    catalog_dir: Path
    data_dir: Path
    force_mock: bool = False
    dry_run: bool = False
    progress_interval_s: float = 10.0
    heartbeat_interval_s: float = 10.0
    poll_interval_s: float = 5.0
    snapshot_interval_s: float = 30.0
    mock_speed: float = 30.0               # mock printers run this many times faster than real time
    ntfy_server: str = "https://ntfy.sh"
    ntfy_topic: Optional[str] = None       # fallback if not set in settings_private
    telegram_bot_token: Optional[str] = None
    telegram_chat_id: Optional[str] = None
    anthropic_api_key: Optional[str] = None
    vision_model: str = "claude-opus-5-5"
    public_app_url: Optional[str] = None   # link added to notifications
    # Failover (docs/fallback.md): every bridge sharing one Supabase project needs its own id.
    bridge_id: str = "bridge"              # BRIDGE_ID, default: this machine's host name
    lease_ttl_s: float = 30.0              # a standby takes over this long after the active bridge stops
    print_backend: Optional[str] = None    # PRINT_BACKEND=lan: ignore the admins' Bambuddy setting here


def _build_printer(pid: str, raw: dict[str, Any], force_mock: bool) -> PrinterConfig:
    po = PrintOptions(**raw.get("print_options", {}))
    ap = AutoPrintConfig(**raw.get("auto_print", {}))
    env_code = os.environ.get(f"PRINTER_{pid.upper().replace('-', '_')}_ACCESS_CODE")
    cfg = PrinterConfig(
        id=pid,
        model=str(raw["model"]),
        driver="mock" if force_mock else str(raw.get("driver", "mock")),
        host=str(raw.get("host", "")),
        serial=str(raw.get("serial", "")),
        access_code=env_code or str(raw.get("access_code", "")),
        camera=str(raw.get("camera", "none")),
        sd_url_template=str(raw.get("sd_url_template", "file:///sdcard/{filename}")),
        print_options=po,
        auto_print=ap,
        mock_fail_rate=float(raw.get("mock_fail_rate", 0.0)),
    )
    if cfg.driver == "bambu" and not (cfg.host and cfg.serial and cfg.access_code):
        raise ValueError(f"printer {pid}: driver 'bambu' needs host, serial and access_code")
    if cfg.camera not in ("none", "jpeg6000", "rtsps"):
        raise ValueError(f"printer {pid}: camera must be none | jpeg6000 | rtsps")
    return cfg


POWER_TYPES = ("shelly", "shelly1", "tasmota", "tapo")


def load_power(path: Path) -> dict[str, PowerConfig]:
    """Smart plugs per printer id. Passwords can stay in env: PLUG_<ID>_PASSWORD,
    or PLUG_TAPO_USERNAME / PLUG_TAPO_PASSWORD for all Tapo plugs."""
    with path.open("rb") as f:
        data = tomllib.load(f)
    out: dict[str, PowerConfig] = {}
    for pid, raw in data.get("printers", {}).items():
        p = raw.get("power")
        if not p:
            continue
        kind = str(p.get("type", "")).lower()
        if kind not in POWER_TYPES:
            raise ValueError(f"printer {pid}: power.type must be one of {', '.join(POWER_TYPES)}")
        if not p.get("host"):
            raise ValueError(f"printer {pid}: power.host is required")
        env = pid.upper().replace("-", "_")
        user = os.environ.get(f"PLUG_{env}_USERNAME") or str(p.get("username", ""))
        pw = os.environ.get(f"PLUG_{env}_PASSWORD") or str(p.get("password", ""))
        if kind == "tapo":
            user = user or os.environ.get("PLUG_TAPO_USERNAME", "")
            pw = pw or os.environ.get("PLUG_TAPO_PASSWORD", "")
            if not (user and pw):
                raise ValueError(f"printer {pid}: Tapo plugs need the TP-Link account e-mail and password "
                                 "(PLUG_TAPO_USERNAME / PLUG_TAPO_PASSWORD in .env)")
        out[pid] = PowerConfig(type=kind, host=str(p["host"]), channel=int(p.get("channel", 0)),
                               username=user, password=pw)
    return out


def load_printers(path: Path, force_mock: bool = False) -> dict[str, PrinterConfig]:
    with path.open("rb") as f:
        data = tomllib.load(f)
    printers = {pid: _build_printer(pid, raw, force_mock) for pid, raw in data.get("printers", {}).items()}
    if not printers:
        raise ValueError(f"{path}: no [printers.<id>] tables found")
    return printers


def load_settings() -> Settings:
    force_mock = _env_bool("MOCK")
    printers_file = Path(os.environ.get("PRINTERS_FILE", "printers.toml"))
    if not printers_file.exists():
        example = Path(__file__).resolve().parent.parent / "printers.example.toml"
        if force_mock and example.exists():
            printers_file = example
        else:
            raise SystemExit(f"printers file {printers_file} not found (copy printers.example.toml)")
    url = os.environ.get("SUPABASE_URL", "")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not url or not key:
        raise SystemExit("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set (see .env.example)")
    data_dir = Path(os.environ.get("DATA_DIR", "./data"))
    data_dir.mkdir(parents=True, exist_ok=True)
    return Settings(
        supabase_url=url.rstrip("/"),
        supabase_key=key,
        printers=load_printers(printers_file, force_mock),
        catalog_dir=Path(os.environ.get("CATALOG_DIR", "./catalog")),
        data_dir=data_dir,
        force_mock=force_mock,
        dry_run=_env_bool("DRY_RUN"),
        progress_interval_s=_env_float("PROGRESS_INTERVAL", 10.0),
        heartbeat_interval_s=_env_float("HEARTBEAT_INTERVAL", 10.0),
        poll_interval_s=_env_float("POLL_INTERVAL", 5.0),
        snapshot_interval_s=_env_float("SNAPSHOT_INTERVAL", 30.0),
        mock_speed=_env_float("MOCK_SPEED", 30.0),
        ntfy_server=os.environ.get("NTFY_SERVER", "https://ntfy.sh"),
        ntfy_topic=os.environ.get("NTFY_TOPIC") or None,
        telegram_bot_token=os.environ.get("TELEGRAM_BOT_TOKEN") or None,
        telegram_chat_id=os.environ.get("TELEGRAM_CHAT_ID") or None,
        anthropic_api_key=os.environ.get("ANTHROPIC_API_KEY") or None,
        vision_model=os.environ.get("VISION_MODEL", "claude-opus-5-5"),
        public_app_url=os.environ.get("PUBLIC_APP_URL") or None,
        bridge_id=(os.environ.get("BRIDGE_ID") or socket.gethostname() or "bridge").strip()[:60],
        lease_ttl_s=max(10.0, _env_float("BRIDGE_LEASE_TTL", 30.0)),
        print_backend=(os.environ.get("PRINT_BACKEND") or "").strip().lower() or None,
    )
