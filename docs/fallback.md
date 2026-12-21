# When the Pi is down: printer fallback

The Raspberry Pi runs the print bridge (and maybe Bambuddy). If it dies, loses power or
loses its SD card, Quick Print can't start or follow prints. This page sets up four layers
of fallback, from fully automatic to fully manual:

| Layer | What it gives you | Needs |
|---|---|---|
| 1. **Standby bridge** on a second machine | Quick Print keeps working: the standby takes over by itself about 30 s after the Pi stops, and tells admins | A PC that stays on at the venue (Windows or Linux) on the printers' network |
| 2. **Smart plugs** on the printers | Staff can power printers on (and off) remotely, without the Pi | One smart plug or relay per printer |
| 3. **Bambu Studio over LAN** | Staff print directly from a laptop, no Pi, no bridge, no internet | Printers in LAN Only mode (already required), a laptop on the printers' network |
| 4. **SD card** | Print from the printer's own screen | A microSD card |

Layers 3 and 4 work today with no extra hardware. Layer 1 needs only a spare PC.
Layer 2 is a purchase (see [Choosing plugs](#choosing-smart-plugs)).

---

## 1. Standby bridge (automatic failover)

### How it works

Run a second copy of the bridge on another machine with the same `.env` and `printers.toml`.
Both bridges talk to the same Supabase project, but only one **drives the printers**: the one
holding a lease in the database (`bridge_lease`, claimed with `claim_bridge_lease()`).

* The active bridge renews the lease every few seconds.
* The standby checks the lease every 5 s, **without connecting to any printer** (Bambu printers
  accept only a few LAN connections, and a printer must only ever get commands from one bridge).
* If the active bridge stops renewing for `BRIDGE_LEASE_TTL` seconds (default 30: Pi off,
  crashed, SD card dead, network cable out), the standby takes the lease, connects to the
  printers, picks up the jobs that are printing and sends a 🔁 notification to admins.
* A bridge that can't renew its lease in time (e.g. the Pi lost the internet) **stops sending
  commands at 2/3 of the TTL** and exits, before the standby is allowed to take over, so two
  bridges never drive the printers at once. Its service manager restarts it and it waits as the
  new standby.
* A clean stop (`systemctl stop`, a reboot, an update) hands the lease over at once.
* Times come from the database clock, so the two machines' clocks don't matter.

What carries over: approved and printing jobs, stop/pause/resume requests, plate-clear flags,
notifications, the catalog sync and the P1S empty-plate reference (the standby downloads it
from Supabase). A job that was half-sent at the moment of failover goes back to **queued** with
its reason, like any other failed start: tap **Send again**.

The **Printers** page shows `Print bridge: pi · standby pc ready`. When the Pi goes quiet the
banner says the standby is taking over.

### Set it up

**Before anything else, update the database:** run `supabase/schema.sql`, then
`supabase/policies.sql` in the Supabase SQL editor. Without it, bridges run the old way (one
bridge only) and log a warning: **never start a second bridge on an old database**, both would
drive the printers.

Then update the Pi's bridge (`git pull`, restart it) so it holds the lease. The log says
`failover: ...` lines only when something changes.

On the standby machine (example: the Windows PC at the venue):

1. Put it on the **same network as the printers** (the staff network, see
   [docs/tailscale.md](tailscale.md#the-printers-network-security-audit-finding-1)), wired if
   you can. Give it a DHCP reservation. It must not sleep.
2. Install Python 3.11+ (python.org, tick *Add to PATH*) and Git, then
   `git clone https://github.com/0xpandya/3dp_dashboard` (or download the ZIP).
3. Copy the Pi's `bridge/.env` and `bridge/printers.toml` into `3dp_dashboard\bridge\`.
   They contain the Supabase **service-role key** and the printers' access codes: copy them over
   Tailscale (`scp pi@<pi-name>:/opt/quickprint/bridge/.env .`) or a USB stick, never by chat or
   e-mail.
4. Edit the copy of `.env`:
   * `BRIDGE_ID=venue-pc` (any name; the installer adds the computer's name if you don't).
     The Pi keeps its own (`BRIDGE_ID=pi` is a good idea there too).
   * **If Bambuddy runs on the Pi**, add `PRINT_BACKEND=lan`. When the Pi is down, Bambuddy is
     down too, so this bridge talks to the printers directly instead (LAN Only + Developer Mode,
     which Bambuddy already needs). In `printers.toml` every printer needs `driver = "bambu"`,
     `host`, `serial` and `access_code`. Plain `.gcode` uploads print through Bambuddy only, so
     they wait for the Pi; `.gcode.3mf` files print fine.
   * If Bambuddy runs on another machine that stays up, leave it out: the standby uses Bambuddy
     like the Pi does.
5. PowerShell **as administrator**:
   ```powershell
   cd C:\path\to\3dp_dashboard\bridge
   powershell -ExecutionPolicy Bypass -File .\windows\install-bridge-autostart-windows.ps1
   ```
   It makes the virtual environment, starts the bridge at every boot (before anyone logs in),
   restarts it if it stops, logs to `bridge\data\bridge.log` and turns sleep off on mains power.
   On Linux use `bridge/quickprint-bridge.service` (or `bridge/pi/install-bridge-autostart-linux.sh`).
6. Check: `Get-Content .\data\bridge.log -Tail 20` says `... is the active bridge; this one
   (venue-pc) is on standby`, and the **Printers** page shows `standby venue-pc ready`.

### Test it (do this once before an event)

1. With nothing printing, on the Pi: `sudo systemctl stop quickprint-bridge`.
   Within ~5 s the PC log says `taking over`, admins get *🔁 Standby print bridge took over*,
   the Printers page shows `Print bridge: venue-pc`. Request and approve a small print: it starts.
2. `sudo systemctl start quickprint-bridge` on the Pi: it waits as the standby (the PC keeps
   driving; there is no automatic hand-back, so nothing flips mid-event).
3. Hard test: pull the Pi's power plug. The PC takes over within about 30 s.
4. To give control back to the Pi, restart the bridge on the PC
   (`Stop-ScheduledTask QuickPrintBridge; Start-ScheduledTask QuickPrintBridge`): it hands the
   lease over on the way down and comes back as the standby.

`BRIDGE_LEASE_TTL` (seconds, default 30, minimum 10) trades takeover speed against false
takeovers on a flaky connection. Use the same value on both machines.

---

## 2. Powering the printers on and off

Bambu printers have **no wake-on-LAN and no "power on" command**. The rocker switch is a plain
mains switch: leave it **ON**, and the printer boots by itself whenever its socket gets power.
So "boot the printers remotely" means a smart plug (or a relay) per printer.

Each plug is switched over the local network by its own app, by its own web page, or by the
bridge's power tool, which works on any machine with the bridge folder: the Pi, the standby PC
or a laptop. It needs no bridge running, no Supabase and no internet.

### Configure

In `printers.toml`, one block per printer (see `printers.example.toml`):

```toml
[printers.p1s.power]
type = "shelly"          # shelly (Gen2/Gen3/Plus) | shelly1 (Gen1) | tasmota | tapo
host = "192.168.1.63"    # DHCP reservation for the plug too
```

Passwords go in `.env`: `PLUG_P1S_PASSWORD=...` for a Shelly/Tasmota with a login,
`PLUG_TAPO_USERNAME` / `PLUG_TAPO_PASSWORD` (the TP-Link account) for Tapo plugs, which also
need `pip install python-kasa` in the bridge's virtual environment.

### Use

```bash
cd bridge
.venv/bin/python -m quickprint_bridge.power status            # plug on/off, watts, does the printer answer
.venv/bin/python -m quickprint_bridge.power on all --wait     # power on, wait until each printer has booted
.venv/bin/python -m quickprint_bridge.power on p1s
.venv/bin/python -m quickprint_bridge.power off a1 --force    # see the warning below
```

On the Windows PC, staff can just double-click `bridge\windows\printers-on.cmd` (or
`printers-status.cmd`). A printer takes about a minute to boot; `--wait` watches until it
answers on the LAN (MQTT port 8883). LAN Only mode, Developer Mode and the access code survive
a power cycle (TODO: verify on device after the plugs are installed).

**Turning a printer off with the plug** is a power cut. Only do it when no print is running and
the nozzle has cooled below 50 °C (the hotend fan stops with the power, which can clog the
heat break). `off` refuses without `--force`. If power is cut mid-print, the printer offers
power-loss recovery on its screen at the next boot; that is a rescue, not a way to pause.

### Choosing smart plugs

This is a purchase only you can decide. What matters:

* **Local control** on the LAN, working with the internet down.
* **At least 10 A** (2,300 W at 230 V): the printers draw up to about 1 kW while heating the bed.
* **Indian sockets** (or a proper adapter), and a plug that **comes back in the state it was in**
  after a power cut (set "power-on behaviour: restore last state" or "on").

| Option | Local control | Notes |
|---|---|---|
| **Shelly** (Plus/Gen3 plug, or a Shelly 1PM relay fitted in an enclosure by an electrician) | Simple local HTTP API, works with no account | Most robust choice. Plugs are sold with EU/US pins: check an Indian-socket version or use the relay |
| **TP-Link Tapo P110** | Via python-kasa, needs the TP-Link account login | Easy to buy in India. Firmware updates have broken local control before: test after updates |
| **Tasmota** (e.g. Sonoff S31/S26 flashed, or sold pre-flashed) | Local HTTP, no cloud at all | Most tinkering; good if a maker on staff likes flashing firmware |

Put the plugs on the staff network, not the makers' Wi-Fi: anyone who can reach a plug can cut a
printer's power.

---

## 3. Printing from Bambu Studio without the Pi

The printers are in **LAN Only mode** (with Developer Mode) for the bridge and Bambuddy. Bambu
Studio talks to them the same way, directly over the LAN, with no Pi and no internet.

### One-time setup on each staff laptop

1. Install Bambu Studio and keep it reasonably up to date (old versions can't talk to newer
   printer firmware).
2. Join the **same network and subnet as the printers** (the staff Wi-Fi). Studio finds LAN
   printers by a local broadcast (SSDP) that does not cross VLANs, routers or Tailscale.
3. Studio → **Device** tab (or the printer list on the Prepare tab): the printers show up under
   LAN. Pick one and enter its **access code**:
   * A1 / A1 mini: printer screen → Settings → WLAN (shows IP and access code)
   * P1S: printer screen → Settings → Network
4. If a printer doesn't show up (different subnet, Windows firewall), allow Bambu Studio through
   the Windows firewall (private networks) and check the laptop really is on the printers'
   subnet. Recent Studio versions can also add a LAN printer by IP address with its access code
   and serial number (TODO: verify in your Studio version); without discovery you may have to
   re-add it after restarting Studio.

### Printing

Slice, **Print plate**, choose the printer, untick *Timelapse* / *Flow calibration* if you want a
fast start, **Send**. The printer screen and Studio's Device tab show progress; stop or pause
from either.

### When the Quick Print bridge is also running

Both can be connected at once. A job sent from Studio bypasses the Quick Print queue: the bridge
sees the printer busy, shows the file name on the Printers page, and Quick Print requests for
that printer wait as **queued** until it's free. After a Studio print, clear the plate and tap
**mark plate clear** as usual.

### Cloud mode (Bambu Handy, printing from anywhere)

Only if nobody can be at the venue. It means switching **LAN Only off** on each printer screen
and binding it to the makerspace's Bambu account. In cloud mode the bridge and Bambuddy can't
control the printers (Developer Mode needs LAN Only), so Quick Print stops starting prints until
you switch back. Turning LAN Only back on can change the access code: update `printers.toml`
(on both bridges) and Bambuddy. Prefer layer 1 plus remote access below.

### From outside the venue, without the Pi

Install Tailscale on the standby PC too, then either:

* **Remote desktop** into the PC and use Bambu Studio there (simplest; the PC is on the printers'
  network, discovery works), or
* make the PC a Tailscale **subnet router** for the printers' subnet only
  (`tailscale up --advertise-routes=192.168.1.0/24`, approve it in the admin console) and add the
  printers in Studio by IP. Limit it to admins in the tailnet ACL and switch it off when not
  needed: it lets tailnet devices reach the printers directly (see [tailscale.md](tailscale.md)).

---

## 4. Last resort: SD card

All three printers (A1, A1 mini, P1S) print from a microSD card. In Bambu Studio: slice,
**Export plate sliced file** (`.gcode.3mf`), copy it to the card, insert it, and on the printer
screen open the file list and print. Keep a card with a few tested event designs next to each
printer.

---

## Event-day checklist (fallback)

- [ ] Printers page shows `standby <pc> ready` (layer 1).
- [ ] `printers-status.cmd` (or `python -m quickprint_bridge.power status`) shows every plug ON
      and every printer answering (layer 2).
- [ ] One staff laptop has Bambu Studio connected to all three printers over LAN (layer 3).
- [ ] A microSD card with tested designs at each printer (layer 4).
- [ ] Access codes written down somewhere staff can find them (not on the makers' Wi-Fi notice).
