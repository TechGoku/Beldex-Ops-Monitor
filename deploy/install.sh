#!/usr/bin/env bash
# One-command setup of the monitor on an Ubuntu/Debian VPS: Docker + automatic HTTPS (Caddy).
#
#   git clone <this repo> beldex-ops-monitor && cd beldex-ops-monitor
#   sudo ./deploy/install.sh
#
# Asks for your domain (its DNS A record must already point at this server, ports 80/443 open),
# generates an admin password, starts everything and prints the URL.
set -euo pipefail
cd "$(dirname "$0")/.."

[[ $EUID -eq 0 ]] || { echo "Run with sudo: sudo ./deploy/install.sh" >&2; exit 1; }

if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  read -rp "Docker (with compose) is not installed. Install it now from get.docker.com? [y/N] " yn
  [[ "$yn" =~ ^[Yy]$ ]] || { echo "Install Docker first: https://docs.docker.com/engine/install/" >&2; exit 1; }
  curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
  sh /tmp/get-docker.sh
fi

if [[ -f .env ]]; then
  read -rp ".env already exists. Keep it and just (re)start? [Y/n] " keep
  if [[ ! "$keep" =~ ^[Nn]$ ]]; then
    docker compose up -d --build
    echo "Restarted. Your settings are in $(pwd)/.env"
    exit 0
  fi
fi

while :; do
  read -rp "Domain for the monitor (e.g. monitor.example.com): " DOMAIN
  [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] && break
  echo "That does not look like a domain name."
done
read -rp "Contact email for push services (optional): " EMAIL
read -rp "Dead-man's switch URL, pinged every minute (optional, e.g. healthchecks.io): " HEARTBEAT

PASS="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 20)"
ZONE="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
umask 077
cat > .env <<EOF
MONITOR_DOMAIN=$DOMAIN
PUBLIC_URL=https://$DOMAIN
ADMIN_PASSWORD=$PASS
VAPID_SUBJECT=mailto:${EMAIL:-admin@$DOMAIN}
HEARTBEAT_URL=$HEARTBEAT
TZ=${ZONE:-UTC}
EOF

docker compose up -d --build

cat <<EOF

  Beldex Ops Monitor is starting (the HTTPS certificate takes ~30 s on first start).

    Open:      https://$DOMAIN
    Password:  $PASS      (also in $(pwd)/.env — change it in Settings)

  Next: Setup guide → find your masternodes by wallet address, add explorers,
        pair your phone with the QR code, install the desktop app.
EOF
