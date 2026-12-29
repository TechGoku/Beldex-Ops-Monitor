#!/usr/bin/env bash
# Update a Docker install of Beldex Ops Monitor: fetch the new version, rebuild, restart, show health.
#
#   sudo ./deploy/update.sh            # git pull, rebuild, restart, wait until healthy
#   sudo ./deploy/update.sh --no-pull  # rebuild and restart what is already in this directory
#
# Your settings (.env) and data (the monitor-data volume) are kept; data is migrated automatically.
# Take a backup first if you like: sudo ./deploy/backup.sh
# The monitor is away for a few seconds while it restarts; that time does not count as agent silence.
set -euo pipefail

PULL=1
for arg in "$@"; do
  case "$arg" in
    --no-pull) PULL=0 ;;
    --help|-h) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (see --help)" >&2; exit 2 ;;
  esac
done

die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
cd "$(dirname "$0")/.."
[[ -f docker-compose.yml ]] || die "$(pwd) has no docker-compose.yml - run this from the repository."
[[ -f .env ]] || die "No .env here, so nothing is installed yet. Run: sudo ./deploy/install.sh"
docker compose version >/dev/null 2>&1 || die "Docker with the compose plugin is not available. Run this with sudo, on the server where the monitor is installed."
docker info >/dev/null 2>&1 || die "Cannot talk to Docker. Run this with sudo, and check: systemctl status docker"

if [[ $PULL -eq 1 ]]; then
  if [[ -d .git ]] && command -v git >/dev/null; then
    echo "==> Fetching the new version"
    owner="$(stat -c %U .)"
    # git refuses to work in a directory that belongs to someone else, so pull as its owner
    if [[ $EUID -eq 0 && "$owner" != root && "$owner" != UNKNOWN ]] && command -v runuser >/dev/null; then
      runuser -u "$owner" -- git pull --ff-only
    else
      git pull --ff-only
    fi || die "git pull did not work (local changes or no network?). Fix that, or use --no-pull to rebuild what is here."
  else
    echo "==> Not a git checkout: rebuilding the files that are here (copy the new version over them first)"
  fi
fi

echo "==> Rebuilding and restarting"
if [[ -n "$(docker compose config --services 2>/dev/null | grep -x caddy || true)" ]]; then
  # The HTTPS proxy must be Caddy 2.10 or newer (post-quantum key exchange): fetch the current image.
  docker compose pull --quiet caddy || echo "WARNING: could not download the current Caddy image; keeping the one on this server." >&2
fi
docker compose up -d --build --remove-orphans

echo "==> Waiting for the monitor to report healthy"
healthy=0
for _ in $(seq 1 45); do
  if docker compose exec -T monitor wget -qO- http://127.0.0.1:8787/healthz >/dev/null 2>&1; then healthy=1; break; fi
  sleep 2
done

echo
docker compose ps || true
echo
if [[ -n "$(docker compose ps -q caddy 2>/dev/null || true)" ]]; then
  echo "Proxy:   $(docker compose exec -T caddy caddy version 2>/dev/null | awk '{print $1}' || echo unknown)  (needs v2.10 or newer)"
fi
if [[ $healthy -eq 1 ]]; then
  echo "Health:  OK - the monitor answers on /healthz"
  domain="$(sed -n 's/^PUBLIC_URL=//p' .env | tail -n 1)"
  echo "Open:    ${domain:-http://127.0.0.1:8787 (local mode, through your SSH tunnel)}"
else
  echo "Health:  NOT healthy after 90 seconds. Look at the log:" >&2
  echo "         docker compose logs --tail 50 monitor" >&2
  exit 1
fi
