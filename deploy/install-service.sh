#!/usr/bin/env bash
# Installs the monitor as a systemd service for the current user and this checkout. Run: bash deploy/install-service.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "node not found on PATH"; exit 1; }
[ -f "$DIR/.env" ] || { echo "no .env in $DIR (copy .env.example and fill it in first)"; exit 1; }
RUN_AS="${SUDO_USER:-$USER}"
TMP="$(mktemp)"
sed -e "s|@USER@|$RUN_AS|" -e "s|@DIR@|$DIR|" -e "s|@NODE@|$NODE|" "$DIR/deploy/information-arbitrage.service" > "$TMP"
echo "Installing for user $RUN_AS, dir $DIR, node $NODE"
sudo install -m 644 "$TMP" /etc/systemd/system/information-arbitrage.service
rm -f "$TMP"
sudo systemctl daemon-reload
sudo systemctl enable --now information-arbitrage
systemctl --no-pager status information-arbitrage | head -5
