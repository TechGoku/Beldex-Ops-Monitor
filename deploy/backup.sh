#!/usr/bin/env bash
# Back up the data of a Docker install of Beldex Ops Monitor into one timestamped archive.
#
#   sudo ./deploy/backup.sh              # writes ./backups/beldex-ops-monitor-YYYYmmdd-HHMMSS.tar.gz
#   sudo ./deploy/backup.sh /mnt/safe    # writes it into that directory instead
#
# The archive holds everything in the monitor's data volume: config.json (targets, settings,
# password hash, push keys, channel tokens), state, history, records and chart data.
# IT CONTAINS SECRETS. It is written readable by its owner only (mode 0600); keep it that way,
# and encrypt it before it leaves the server, e.g.:  gpg -c backups/beldex-ops-monitor-....tar.gz
# Your .env (domain, initial admin password) is not in the archive - keep a copy of it as well.
#
# The monitor keeps running while the backup is taken.
#
# Restore (replaces the current data):
#   docker compose stop monitor
#   docker compose run --rm --no-deps -T --entrypoint tar monitor -C /data -xzf - < backups/<file>.tar.gz
#   docker compose start monitor
set -euo pipefail
umask 077

case "${1:-}" in
  --help|-h) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  -*) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
esac

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
cd "$(dirname "$0")/.."
REPO="$(pwd)"
[[ -f docker-compose.yml ]] || die "$REPO has no docker-compose.yml - run this from the repository."
[[ -f .env ]] || die "No .env here, so nothing is installed yet. Run: sudo ./deploy/install.sh"
docker compose version >/dev/null 2>&1 || die "Docker with the compose plugin is not available. Run this with sudo, on the server where the monitor is installed."
docker info >/dev/null 2>&1 || die "Cannot talk to Docker. Run this with sudo, and check: systemctl status docker"

DEST="${1:-$REPO/backups}"
mkdir -p "$DEST"
chmod 700 "$DEST" 2>/dev/null || true
DEST="$(cd "$DEST" && pwd)"
FILE="$DEST/beldex-ops-monitor-$(date +%Y%m%d-%H%M%S).tar.gz"
PART="$FILE.part"
trap 'rm -f "$PART"' EXIT

echo "==> Saving the monitor's data to $FILE"
if [[ -n "$(docker compose ps -q --status running monitor 2>/dev/null || true)" ]]; then
  docker compose exec -T monitor tar -C /data -czf - . > "$PART"
else
  # The monitor is stopped: read its data volume with a short-lived container of the same image.
  docker compose run --rm --no-deps -T --entrypoint tar monitor -C /data -czf - . > "$PART"
fi

# Only keep an archive that can be read back and has the one file that matters.
tar -tzf "$PART" > /dev/null 2>&1 || die "The archive is damaged - nothing was kept. Is the disk full?  (df -h $DEST)"
tar -tzf "$PART" | grep -Ex '(\./)?config\.json' > /dev/null || die "The archive has no config.json - nothing was kept. Has the monitor been started at least once?"
mv "$PART" "$FILE"
chmod 600 "$FILE"
trap - EXIT

echo "    $(du -h "$FILE" | cut -f1)  $FILE"
echo
echo "This file contains secrets (password hash, push keys, channel tokens). It is readable by root only."
echo "Copy it off this server over an encrypted channel, and keep a copy of $REPO/.env next to it."
echo "Restore: see the top of deploy/backup.sh."
