#!/usr/bin/env bash
# Lock the Quick Print Pi down so it is only reachable over Tailscale.
#
#   sudo bash pi/secure-pi-tailscale.sh                 # SSH and everything else only via Tailscale
#   sudo bash pi/secure-pi-tailscale.sh --keep-lan-ssh  # also allow SSH from the local LAN (fallback)
#   sudo bash pi/secure-pi-tailscale.sh --dry-run       # show what it would do
#
# What it does (ufw firewall):
#   * blocks every incoming connection by default, allows all outgoing
#     (the bridge only connects out: Supabase, printers, Bambuddy, ntfy)
#   * allows anything that arrives on the tailscale0 interface (your tailnet;
#     narrow it further with Tailscale ACLs, see docs/tailscale.md)
#   * allows UDP 41641 so Tailscale can make direct (faster) connections.
#     WireGuard ignores anything not signed by a tailnet device, so this exposes nothing.
#   * optionally keeps SSH open from the LAN
# Then it checks for things that would still expose the Pi: Tailscale Funnel,
# cloudflared / ngrok tunnels, and services listening on all interfaces.
#
# Undo: sudo ufw disable
set -euo pipefail

KEEP_LAN_SSH=0; DRY=0
for a in "$@"; do
  case "$a" in
    --keep-lan-ssh) KEEP_LAN_SSH=1 ;;
    --dry-run) DRY=1 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "Unknown option $a (try --help)"; exit 1 ;;
  esac
done
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo: sudo bash $0"; exit 1; }
run() { if [ "$DRY" -eq 1 ]; then echo "+ $*"; else "$@"; fi; }

command -v tailscale >/dev/null 2>&1 || { echo "Tailscale is not installed. See docs/tailscale.md step 1."; exit 1; }
TS_IP="$(tailscale ip -4 2>/dev/null | head -n1 || true)"
[ -n "$TS_IP" ] || { echo "Tailscale is not up. Run: sudo tailscale up   then run this again."; exit 1; }
ip link show tailscale0 >/dev/null 2>&1 || { echo "No tailscale0 interface (userspace networking?). See docs/tailscale.md."; exit 1; }
echo "Tailscale address of this Pi: $TS_IP"

# Don't cut off the SSH session we're running in.
if [ -n "${SSH_CONNECTION:-}" ] && [ "$KEEP_LAN_SSH" -eq 0 ]; then
  SERVER_IP="$(echo "$SSH_CONNECTION" | awk '{print $3}')"
  case "$SERVER_IP" in
    100.*|fd7a:115c:a1e0:*) ;;   # already over Tailscale
    *) echo "You're connected over the LAN ($SERVER_IP). This would cut you off."
       echo "Reconnect with: ssh $(logname 2>/dev/null || echo pi)@$TS_IP   (or pass --keep-lan-ssh)"; exit 1 ;;
  esac
fi

if ! command -v ufw >/dev/null 2>&1; then
  run apt-get update -qq
  run apt-get install -y -qq ufw
fi

run ufw default deny incoming
run ufw default allow outgoing
run ufw allow in on tailscale0 comment 'tailnet'
run ufw allow 41641/udp comment 'tailscale direct connections'
if [ "$KEEP_LAN_SSH" -eq 1 ]; then
  for net in $(ip -o -4 route show scope link | awk '$1 !~ /^100\./ {print $1}' | sort -u); do
    run ufw allow from "$net" to any port 22 proto tcp comment 'LAN ssh fallback'
  done
fi
run ufw --force enable
[ "$DRY" -eq 1 ] || ufw status verbose

echo
echo "== Checks =="
if tailscale funnel status 2>/dev/null | grep -qi "funnel on\|(Funnel on)"; then
  echo "WARNING: Tailscale Funnel is ON: something on this Pi is public on the internet."
  echo "         Turn it off with: sudo tailscale funnel reset"
else
  echo "OK: Tailscale Funnel is off."
fi
for svc in cloudflared ngrok frpc; do
  if systemctl is-active --quiet "$svc" 2>/dev/null || pgrep -x "$svc" >/dev/null 2>&1; then
    echo "WARNING: $svc is running. It can publish ports to the internet. Stop it if Quick Print set it up:"
    echo "         sudo systemctl disable --now $svc"
  fi
done
echo "Services listening on all interfaces (now reachable only via Tailscale$( [ "$KEEP_LAN_SSH" -eq 1 ] && echo ', plus LAN SSH')):"
ss -H -tulpn 2>/dev/null | awk '$5 ~ /^(0\.0\.0\.0|\*|\[::\]):/ {print "  " $1, $5, $7}' || true
if ss -H -tlnp 2>/dev/null | grep -q 'docker-proxy' && ss -H -tlnp 2>/dev/null | grep 'docker-proxy' | awk '{print $4}' | grep -qE '^(0\.0\.0\.0|\*|\[::\]):'; then
  echo "WARNING: a Docker container publishes a port on all interfaces. Docker bypasses ufw, so it is"
  echo "         still open to the LAN. Publish it on 127.0.0.1 only (e.g. -p 127.0.0.1:8000:8000) and"
  echo "         reach it with 'tailscale serve' (docs/tailscale.md step 3)."
fi
echo
echo "Also remove any port forwarding to this Pi on the router (see docs/tailscale.md step 5)."
