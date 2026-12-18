# Running the bridge Pi on Tailscale (no open ports)

This is how to keep the Raspberry Pi that runs the print bridge off the internet and reach it only
through your [Tailscale](https://tailscale.com) tailnet.

## The short version

**The bridge never needs an open port.** It only makes outgoing connections:

```
 phone / laptop (HTTPS) ─► GitHub Pages app ─► Supabase  ◄──── bridge on the Pi (outgoing HTTPS + websocket)
                                                                   │ outgoing only
                                                                   ├─► printers on the LAN (MQTT 8883, FTPS 990, camera 6000/322)
                                                                   └─► Bambuddy (127.0.0.1, LAN or tailnet address)
 admins' devices ── Tailscale (WireGuard) ──► Pi: SSH, Bambuddy web UI
```

The web app and Supabase never connect to the bridge: the bridge pulls jobs from Supabase and
pushes status, snapshots and logs back. So there is nothing to forward on the router, no tunnel,
and **no Tailscale Funnel**. Tailscale is only for people (admins) reaching the Pi and Bambuddy,
and for the bridge reaching Bambuddy if Bambuddy runs on another machine.

Nothing changes in the web app or in Supabase.

## Serve, Funnel or nothing: what each one exposes

| Option | Who can reach it | Use it for | Verdict |
|---|---|---|---|
| Nothing (bridge as is) | Nobody. The bridge listens on no port. | The bridge itself | **Default.** |
| Tailscale address (`100.x.y.z`, `pi.<tailnet>.ts.net`) | Devices in your tailnet that your ACLs allow | SSH, Bambuddy UI | Recommended for admin access. |
| `tailscale serve` | Same as above, but adds an HTTPS certificate and proxies to a service bound to `127.0.0.1` | Bambuddy web UI with HTTPS, so its key/login never cross the network in clear | Recommended if Bambuddy runs on the Pi. |
| `tailscale funnel` | **Anyone on the internet** | Only something outside the tailnet that must call in. Nothing in Quick Print does. | **Don't.** It would put Bambuddy (which can start prints) on the public internet. |

## Steps on the Pi

Run these over SSH from a computer that is also on the tailnet.

### 1. Tailscale up, with a stable identity

```bash
sudo tailscale up --ssh          # --ssh: Tailscale SSH, logins checked by your tailnet, optional
tailscale ip -4                  # note the 100.x.y.z address
```

In the Tailscale admin console → **Machines** → the Pi → **Disable key expiry**, otherwise the
Pi drops off the tailnet every 180 days. Optionally give it a tag (e.g. `tag:quickprint`) for
the ACL in step 6.

### 2. Update the bridge and its autostart

```bash
cd ~/3dp_dashboard && git pull
cd bridge && sudo bash pi/install-bridge-autostart-linux.sh
```

The script re-installs requirements, makes `.env` and `printers.toml` readable only by the
bridge user, and starts the bridge after Tailscale on boot. It replaces the older
`install-bridge-autostart-linux.sh` from the project files.

### 3. Point the bridge at Bambuddy over localhost or the tailnet

The bridge now refuses to send the Bambuddy API key anywhere except this machine, private LAN
ranges and Tailscale addresses (security audit finding 8). Pick the case that matches you and add
the lines to `bridge/.env`, then `sudo systemctl restart quickprint-bridge`.

**Bambuddy runs on the same Pi** (strongest):

```bash
BAMBUDDY_URL=http://127.0.0.1:8000       # pinned: the admin setting in the web app is ignored
BAMBUDDY_ALLOWED_NETWORKS=127.0.0.1/32
```

Then keep Bambuddy itself off the LAN and give admins HTTPS over the tailnet:

* Docker: publish it on localhost only. In its compose file change `- "8000:8000"` to
  `- "127.0.0.1:8000:8000"` and `docker compose up -d`. (Docker-published ports skip the ufw
  firewall, so this matters. If Bambuddy uses `network_mode: host`, the firewall in step 4 keeps
  port 8000 off the LAN instead.)
* `sudo tailscale serve --bg 8000` → Bambuddy is at `https://<pi-name>.<tailnet>.ts.net/` for
  tailnet devices only. Check with `tailscale serve status`; undo with `sudo tailscale serve reset`.
  (MagicDNS and HTTPS certificates must be on in the admin console → DNS.)

**Bambuddy runs on another machine** (e.g. the current `192.168.68.144`): install Tailscale there
too and use its tailnet address, so the key travels inside WireGuard instead of plain HTTP:

```bash
BAMBUDDY_URL=http://100.x.y.z:8000       # or http://<bambuddy-machine>.<tailnet>.ts.net:8000
BAMBUDDY_ALLOWED_NETWORKS=tailscale
```

If you'd rather keep using the admin **Config** page to set the address, leave `BAMBUDDY_URL` out;
`BAMBUDDY_ALLOWED_NETWORKS` still limits where it can point. A refused address shows up on the
Config page's **Connection** box and in the audit log (`bambuddy.url_refused`).

You can also move the Bambuddy API key from Supabase into `.env` (`BAMBUDDY_API_KEY=`) and clear
it on the Config page, so it never leaves the Pi.

### 4. Firewall: only Tailscale gets in

```bash
sudo bash pi/secure-pi-tailscale.sh --dry-run       # see what it will do
sudo bash pi/secure-pi-tailscale.sh                 # SSH and everything else only via Tailscale
# or, to keep LAN SSH as a fallback if Tailscale is down:
sudo bash pi/secure-pi-tailscale.sh --keep-lan-ssh
```

It turns on `ufw`: deny all incoming, allow all outgoing, allow anything on `tailscale0`, allow
UDP 41641 (Tailscale's direct connections; WireGuard drops anything not from a tailnet device).
It refuses to run from a LAN SSH session without `--keep-lan-ssh`, so you don't lock yourself
out. Then it warns about Funnel, `cloudflared`/`ngrok` tunnels and Docker ports on all
interfaces. Undo with `sudo ufw disable`. With a keyboard and screen on the Pi you can always
get back in.

### 5. Close everything on the router

* Delete any **port forwarding** / virtual server rules to the Pi or Bambuddy (SSH 22, 8000, etc.).
* Turn **UPnP off** so nothing opens ports by itself.
* If a tunnel was set up earlier (`cloudflared`, `ngrok`), stop and remove it:
  `sudo systemctl disable --now cloudflared`.
* `sudo tailscale funnel status` should say no Funnel config.

### 6. Tailnet ACL (recommended)

By default every device in your tailnet can reach every other. Limit the Pi to admins, in the
admin console → **Access controls**, for example:

```json
{
  "tagOwners": { "tag:quickprint": ["autogroup:admin"] },
  "grants": [
    { "src": ["autogroup:admin"], "dst": ["tag:quickprint"], "ip": ["tcp:22", "tcp:443", "tcp:8000"] }
  ],
  "ssh": [
    { "action": "check", "src": ["autogroup:admin"], "dst": ["tag:quickprint"], "users": ["autogroup:nonroot", "root"] }
  ]
}
```

Merge this into your existing policy rather than replacing it if other devices share the tailnet.
If Bambuddy is on another machine, tag it too and add a grant from `tag:quickprint` to it on
`tcp:8000`.

### 7. Check it

* `journalctl -u quickprint-bridge -f` shows the printers / Bambuddy connected and no errors.
* The web app's Printers page shows **Ready** with fresh "Last report" times.
* `sudo ufw status verbose` shows `deny (incoming)` and the tailscale0 rule.
* From a phone **on mobile data with Tailscale off**, `ssh` to your router's public IP and opening
  `http://<public-ip>:8000` both fail. With Tailscale on, `ssh <user>@<pi-name>` works.

## The printers' network (security audit finding 1)

Tailscale protects the Pi, not the printers. Bambu printers in LAN mode accept MQTT (8883) and
FTPS (990) from anyone on the same network who knows the access code, and the A1 / A1 mini show
that code on their screen. Makers on the same Wi-Fi could start, stop or reheat a printer without
Quick Print. Fix it on the network, not in the app:

1. Put the **printers, the Pi and the Bambuddy machine** on a staff network: their own SSID or
   VLAN, with a password makers don't get. A cheap option is a separate travel router for the
   printers with the Pi plugged into it by Ethernet.
2. Give makers a **guest SSID with client isolation**. Quick Print only needs the internet, so
   makers lose nothing. The "venue Wi-Fi join" trust is by public IP, which still works.
3. If both share one router, block guest → staff traffic, at least ports 8883, 990, 6000, 322
   and 8000.
4. **Don't** make the Pi a Tailscale subnet router for the printer network or an exit node. That
   would let tailnet devices reach the printers directly. If you ever need it for remote
   troubleshooting, restrict it to admins in the ACL and switch it off afterwards.
5. After moving the printers, toggling LAN mode can change the access code: check
   `printers.toml` (and Bambuddy) still match.

Printers can't run Tailscale themselves, so they stay reachable only on their own LAN segment,
from the Pi.
