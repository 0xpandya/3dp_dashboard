"""
Printer power through smart plugs, without the dashboard and without Bambu's cloud.

Bambu printers have no wake-on-LAN and no "power on" command: with the rocker switch
left ON, a printer boots as soon as its socket gets power. So the way to "boot the
printers" remotely is a smart plug (or relay) per printer that this module switches
over the local network. It works from any machine on the printers' network (the Pi,
the standby PC, a laptop) and needs no bridge, no Supabase and no internet.

Supported plugs (local HTTP, no cloud):
  shelly    Shelly Gen2 / Gen3 / Plus / Pro (RPC: /rpc/Switch.Set)
  shelly1   Shelly Gen1 (/relay/<n>)
  tasmota   anything flashed with Tasmota (/cm?cmnd=Power<n>)
  tapo      TP-Link Tapo P100 / P110 (needs `pip install python-kasa` and the TP-Link account login)

printers.toml:
  [printers.p1s.power]
  type = "shelly"
  host = "192.168.1.61"

Usage (from the bridge folder):
  python -m quickprint_bridge.power status
  python -m quickprint_bridge.power on all --wait        # power on, wait until each printer answers
  python -m quickprint_bridge.power off p1s --force      # off: only once the print is done and the nozzle is cool

Turning a plug off cuts the printer like a power cut. Never do it mid-print or while
the nozzle is still hot (the hotend fan stops); `off` refuses without --force.
"""
from __future__ import annotations

import argparse
import asyncio
import os
import socket
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import httpx

from .config import PowerConfig, load_power

BAMBU_MQTT_PORT = 8883
HTTP_TIMEOUT = 6.0


class PowerError(RuntimeError):
    pass


@dataclass
class PlugState:
    on: Optional[bool]
    watts: Optional[float] = None


class Plug:
    def __init__(self, cfg: PowerConfig, transport: Optional[httpx.AsyncBaseTransport] = None):
        self.cfg = cfg
        auth: Optional[httpx.Auth] = None
        if cfg.password and cfg.type == "shelly":
            auth = httpx.DigestAuth(cfg.username or "admin", cfg.password)
        elif cfg.password and cfg.type == "shelly1":
            auth = httpx.BasicAuth(cfg.username or "admin", cfg.password)
        self.http = httpx.AsyncClient(base_url=f"http://{cfg.host}", timeout=HTTP_TIMEOUT, auth=auth,
                                      transport=transport)

    async def close(self) -> None:
        await self.http.aclose()

    async def _get(self, path: str, params: Optional[dict] = None) -> dict:
        try:
            r = await self.http.get(path, params=params)
        except httpx.HTTPError as e:
            raise PowerError(f"plug {self.cfg.host} not reachable: {e.__class__.__name__}") from e
        if r.status_code in (401, 403):
            raise PowerError(f"plug {self.cfg.host} refused the login (check its password)")
        if r.status_code >= 400:
            raise PowerError(f"plug {self.cfg.host}: HTTP {r.status_code} {r.text[:120]}")
        try:
            return r.json()
        except ValueError as e:
            raise PowerError(f"plug {self.cfg.host}: unexpected answer {r.text[:120]!r}") from e

    def _tasmota(self, cmnd: str) -> dict:
        p = {"cmnd": cmnd}
        if self.cfg.password:
            p.update(user=self.cfg.username or "admin", password=self.cfg.password)
        return p

    async def state(self) -> PlugState:
        t, ch = self.cfg.type, self.cfg.channel
        if t == "shelly":
            d = await self._get("/rpc/Switch.GetStatus", {"id": ch})
            return PlugState(bool(d.get("output")), d.get("apower"))
        if t == "shelly1":
            d = await self._get(f"/relay/{ch}")
            meter = None
            try:
                meter = (await self._get(f"/meter/{ch}")).get("power")
            except PowerError:
                pass
            return PlugState(bool(d.get("ison")), meter)
        if t == "tasmota":
            d = await self._get("/cm", self._tasmota(f"Power{ch + 1}"))
            v = d.get(f"POWER{ch + 1}", d.get("POWER"))
            return PlugState(None if v is None else str(v).upper() == "ON")
        if t == "tapo":
            dev = await self._tapo()
            try:
                watts = None
                energy = getattr(dev, "modules", {}).get("Energy") if hasattr(dev, "modules") else None
                if energy is not None:
                    watts = getattr(energy, "current_consumption", None)
                return PlugState(bool(dev.is_on), watts)
            finally:
                await _tapo_close(dev)
        raise PowerError(f"unknown plug type {t}")

    async def switch(self, on: bool) -> None:
        t, ch = self.cfg.type, self.cfg.channel
        if t == "shelly":
            await self._get("/rpc/Switch.Set", {"id": ch, "on": "true" if on else "false"})
        elif t == "shelly1":
            await self._get(f"/relay/{ch}", {"turn": "on" if on else "off"})
        elif t == "tasmota":
            await self._get("/cm", self._tasmota(f"Power{ch + 1} {'On' if on else 'Off'}"))
        elif t == "tapo":
            dev = await self._tapo()
            try:
                await (dev.turn_on() if on else dev.turn_off())
            finally:
                await _tapo_close(dev)
        else:
            raise PowerError(f"unknown plug type {t}")

    async def _tapo(self):
        try:
            from kasa import Discover  # type: ignore
        except ImportError as e:
            raise PowerError("Tapo plugs need python-kasa: pip install python-kasa") from e
        try:
            dev = await Discover.discover_single(self.cfg.host, username=self.cfg.username,
                                                 password=self.cfg.password)
            if dev is None:
                raise PowerError(f"Tapo plug {self.cfg.host} did not answer")
            await dev.update()
            return dev
        except PowerError:
            raise
        except Exception as e:  # noqa: BLE001 - python-kasa raises its own error types
            raise PowerError(f"Tapo plug {self.cfg.host}: {e}") from e


async def _tapo_close(dev) -> None:
    close = getattr(dev, "disconnect", None)
    if close:
        try:
            await close()
        except Exception:  # noqa: BLE001
            pass


def printer_answers(host: str, port: int = BAMBU_MQTT_PORT, timeout: float = 2.0) -> bool:
    """True once the printer's LAN service (MQTT 8883) accepts connections: it has booted."""
    if not host:
        return False
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _printer_hosts(printers_file: Path) -> dict[str, str]:
    try:
        import tomllib
        with printers_file.open("rb") as f:
            data = tomllib.load(f)
        return {pid: str(raw.get("host", "")) for pid, raw in data.get("printers", {}).items()}
    except (OSError, ValueError):
        return {}


def _load_env(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


async def run(action: str, targets: list[str], printers_file: Path, force: bool, wait_s: float) -> int:
    plugs = load_power(printers_file)
    hosts = _printer_hosts(printers_file)
    if not plugs:
        print(f"No [printers.<id>.power] plugs in {printers_file}. See docs/fallback.md.")
        return 2
    ids = list(plugs) if not targets or targets == ["all"] else targets
    unknown = [i for i in ids if i not in plugs]
    if unknown:
        print(f"No plug configured for: {', '.join(unknown)} (have: {', '.join(plugs)})")
        return 2
    if action == "off" and not force:
        print("Refusing to cut power without --force.\n"
              "Only turn a printer off when no print is running AND the nozzle has cooled below 50 °C\n"
              "(check the printer screen or Bambu Studio). Cutting power while hot stops the hotend fan.")
        return 2

    rc = 0
    for pid in ids:
        plug = Plug(plugs[pid])
        try:
            if action in ("on", "off"):
                await plug.switch(action == "on")
            st = await plug.state()
            onoff = "unknown" if st.on is None else ("ON" if st.on else "off")
            watts = f", {st.watts:.0f} W" if isinstance(st.watts, (int, float)) else ""
            reach = ""
            if hosts.get(pid):
                reach = ", printer answering on the LAN" if printer_answers(hosts[pid], timeout=1.0) else \
                        ", printer not answering (yet)"
            print(f"{pid}: plug {onoff}{watts}{reach}")
        except PowerError as e:
            print(f"{pid}: {e}")
            rc = 1
        finally:
            await plug.close()

    if action == "on" and wait_s > 0 and rc == 0:
        waiting = {pid: hosts.get(pid, "") for pid in ids if hosts.get(pid)}
        deadline = time.monotonic() + wait_s
        print(f"Waiting up to {wait_s:.0f} s for {', '.join(waiting) or 'the printers'} to boot...")
        while waiting and time.monotonic() < deadline:
            for pid, host in list(waiting.items()):
                if printer_answers(host):
                    print(f"{pid}: booted ({host} answers on port {BAMBU_MQTT_PORT})")
                    waiting.pop(pid)
            if waiting:
                await asyncio.sleep(3)
        for pid in waiting:
            print(f"{pid}: still not answering. Check the printer's rocker switch is ON and its screen.")
            rc = 1
    return rc


def cli(argv: Optional[list[str]] = None) -> None:
    ap = argparse.ArgumentParser(prog="python -m quickprint_bridge.power",
                                 description="Switch the printers' smart plugs (works without the bridge).")
    ap.add_argument("action", choices=["status", "on", "off"])
    ap.add_argument("printers", nargs="*", help="printer ids from printers.toml, or 'all' (default)")
    ap.add_argument("--printers-file", default=None, help="default: PRINTERS_FILE from .env, else printers.toml")
    ap.add_argument("--env", default=".env", help="path to .env (plug passwords), default ./.env")
    ap.add_argument("--force", action="store_true", help="needed for 'off'")
    ap.add_argument("--wait", nargs="?", type=float, const=180.0, default=0.0, metavar="SECONDS",
                    help="after 'on', wait until each printer answers on the LAN (default 180 s)")
    a = ap.parse_args(argv)
    _load_env(Path(a.env))
    pf = Path(a.printers_file or os.environ.get("PRINTERS_FILE", "printers.toml"))
    if not pf.exists():
        sys.exit(f"{pf} not found (run this from the bridge folder, or pass --printers-file)")
    try:
        rc = asyncio.run(run(a.action, a.printers, pf, a.force, a.wait))
    except ValueError as e:
        sys.exit(str(e))
    sys.exit(rc)


if __name__ == "__main__":
    cli()
