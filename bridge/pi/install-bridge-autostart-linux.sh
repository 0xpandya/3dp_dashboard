#!/usr/bin/env bash
# Quick Print bridge: start automatically on boot (Linux / Raspberry Pi, systemd).
#
# Usage, from the bridge folder:
#   cd ~/3dp_dashboard/bridge
#   sudo bash pi/install-bridge-autostart-linux.sh
# Logs:    journalctl -u quickprint-bridge -f
# Stop:    sudo systemctl stop quickprint-bridge
# Remove:  sudo systemctl disable --now quickprint-bridge && sudo rm /etc/systemd/system/quickprint-bridge.service
#
# The bridge opens no ports: it only makes outgoing connections (Supabase over the
# internet, printers / Bambuddy on the LAN or the tailnet). Nothing needs port
# forwarding. See docs/tailscale.md, and pi/secure-pi-tailscale.sh to firewall the Pi.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo: sudo bash $0"; exit 1; }
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DEFAULT_DIR="$SCRIPT_DIR"; [ -d "$SCRIPT_DIR/../quickprint_bridge" ] && DEFAULT_DIR="$SCRIPT_DIR/.."
BRIDGE_DIR="$(cd "${1:-$DEFAULT_DIR}" && pwd)"
RUN_AS="${SUDO_USER:-root}"
[ -d "$BRIDGE_DIR/quickprint_bridge" ] || { echo "$BRIDGE_DIR is not the bridge folder"; exit 1; }
[ -f "$BRIDGE_DIR/.env" ] || { echo "No .env in $BRIDGE_DIR: copy .env.example to .env and fill it in first"; exit 1; }

# the .env holds the Supabase service-role key: only the bridge user may read it
chown "$RUN_AS" "$BRIDGE_DIR/.env"; chmod 600 "$BRIDGE_DIR/.env"
[ -f "$BRIDGE_DIR/printers.toml" ] && { chown "$RUN_AS" "$BRIDGE_DIR/printers.toml"; chmod 600 "$BRIDGE_DIR/printers.toml"; }

if [ ! -x "$BRIDGE_DIR/.venv/bin/python" ]; then
  sudo -u "$RUN_AS" python3 -m venv "$BRIDGE_DIR/.venv"
fi
sudo -u "$RUN_AS" "$BRIDGE_DIR/.venv/bin/pip" install --quiet -r "$BRIDGE_DIR/requirements.txt"
sudo -u "$RUN_AS" mkdir -p "$BRIDGE_DIR/data"

if command -v tailscale >/dev/null 2>&1; then
  TS_IP="$(tailscale ip -4 2>/dev/null | head -n1 || true)"
  if [ -n "$TS_IP" ]; then echo "Tailscale is up on this Pi ($TS_IP)."
  else echo "Note: Tailscale is installed but not logged in. Run: sudo tailscale up"; fi
fi

cat > /etc/systemd/system/quickprint-bridge.service <<UNIT
[Unit]
Description=Quick Print bridge (Supabase <-> printers / Bambuddy)
Wants=network-online.target tailscaled.service
After=network-online.target tailscaled.service

[Service]
Type=simple
User=$RUN_AS
WorkingDirectory=$BRIDGE_DIR
ExecStart=$BRIDGE_DIR/.venv/bin/python -m quickprint_bridge --env $BRIDGE_DIR/.env
Restart=always
RestartSec=10
TimeoutStopSec=90
# hardening: the bridge needs outgoing network and its own folder, nothing else
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
LockPersonality=true

[Install]
WantedBy=multi-user.target
UNIT

# stop a bridge started by hand so two don't run at once
pkill -f "python.* -m quickprint_bridge" 2>/dev/null || true
systemctl daemon-reload
systemctl enable --now quickprint-bridge
echo "Done. The bridge starts on every boot. Logs: journalctl -u quickprint-bridge -f"
