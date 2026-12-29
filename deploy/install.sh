#!/usr/bin/env bash
# One-command setup of the monitor on an Ubuntu/Debian server: Docker + automatic HTTPS (Caddy).
#
#   git clone <this repo> beldex-ops-monitor && cd beldex-ops-monitor
#   sudo ./deploy/install.sh
#
# It checks the server first (Docker, ports 80/443, the domain's DNS), asks for your domain,
# generates an admin password, starts everything and prints the address.
# Run it again at any time: it keeps your settings and offers to update and restart.
# Run it again with --email or --heartbeat to change just those; the rest of .env stays as it is.
#
# Options (all optional; without them the script asks):
#   --domain NAME     domain for the dashboard, e.g. monitor.example.com (its DNS must point here)
#   --email ADDRESS   contact address given to the push services (never shown publicly)
#   --heartbeat URL   dead-man's switch URL pinged after every check cycle (healthchecks.io, ...)
#   --local           no domain: the dashboard listens on http://127.0.0.1:8787 of this server only.
#                     For a trial or use through an SSH tunnel. Phone push and app install need
#                     HTTPS, so they do not work in this mode, and agents on other servers
#                     cannot report to it.
#   --yes, -y         never ask: install Docker if it is missing, keep an existing .env,
#                     continue past warnings. Needs --domain or --local on a first install.
#                     Without a terminal (cron, ssh without -t) nothing can be asked, so --yes
#                     is required there; the script stops rather than guess an answer.
#   --help, -h        show this text
#
# Examples:
#   sudo ./deploy/install.sh --domain monitor.example.com --email you@example.com --yes
#   sudo ./deploy/install.sh --local --yes
#
# Related: deploy/update.sh (update + restart + health), deploy/backup.sh (save the data).
set -euo pipefail

DOMAIN="" EMAIL="" HEARTBEAT="" LOCAL=0 YES=0
usage() { awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain|--email|--heartbeat)
      [[ $# -ge 2 ]] || { echo "$1 needs a value." >&2; exit 2; } ;;&
    --domain) DOMAIN="$2"; shift 2 ;;
    --email) EMAIL="$2"; shift 2 ;;
    --heartbeat) HEARTBEAT="$2"; shift 2 ;;
    --local) LOCAL=1; shift ;;
    --yes|-y) YES=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

say()  { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
# Nobody answered (no terminal, or the input ended): stop. Silence is never taken as a yes.
no_terminal() { die "No terminal: run again with --yes and --domain or --local (an existing install only needs --yes)."; }
# ask "question" default(y|n): true for yes. With --yes the default answer is taken.
ask() {
  local reply="" hint="[y/N]"
  if [[ $YES -eq 1 ]]; then [[ "$2" == y ]]; return; fi
  if [[ "$2" == y ]]; then hint="[Y/n]"; fi
  read -rp "$1 $hint " reply || [[ -n "$reply" ]] || no_terminal
  if [[ "$2" == y ]]; then [[ ! "$reply" =~ ^[Nn] ]]; else [[ "$reply" =~ ^[Yy] ]]; fi
}
valid_domain() { [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]]; }
# value of KEY in the existing .env (empty if none)
env_get() { [[ -f .env ]] && sed -n "s/^$1=//p" .env | tail -n 1 || true; }
# env_set KEY VALUE: replace that line of .env (or add it). Every other line stays as it is.
env_set() {
  local key="$1" value="$2" line found=0 tmp
  tmp="$(mktemp .env.new.XXXXXX)"
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == "$key="* ]]; then
      [[ $found -eq 1 ]] || printf '%s=%s\n' "$key" "$value"
      found=1
    else
      printf '%s\n' "$line"
    fi
  done < .env > "$tmp"
  [[ $found -eq 1 ]] || printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv "$tmp" .env
  chmod 600 .env
}
# A private copy of .env, taken right before this run changes it.
keep=""
save_env() {
  keep="$(pwd)/.env.bak-$(date +%Y%m%d-%H%M%S)"
  ( umask 077; cp .env "$keep" )
}

cd "$(dirname "$0")/.."
[[ -f docker-compose.yml && -f Dockerfile ]] || die "Run this from a copy of the repository: $(pwd) has no docker-compose.yml."

# ------------------------------------------------------------------ checks before anything changes

[[ $EUID -eq 0 ]] || die "This needs root to install and start Docker. Run it as: sudo ./deploy/install.sh"
[[ "$(uname -s)" == Linux ]] || die "This installer is for Linux servers. On other systems use Docker Desktop: cp .env.example .env && docker compose up -d --build"
[[ $LOCAL -eq 0 || -z "$DOMAIN" ]] || die "Use either --domain or --local, not both."
if [[ -n "$DOMAIN" ]]; then
  DOMAIN="${DOMAIN,,}"
  valid_domain "$DOMAIN" || die "--domain '$DOMAIN' does not look like a domain name (example: monitor.example.com, without https://)."
fi
[[ -z "$EMAIL" || "$EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+$ ]] || die "--email '$EMAIL' does not look like an email address."
[[ -z "$HEARTBEAT" || "$HEARTBEAT" =~ ^https?://[^[:space:]]+$ ]] || die "--heartbeat must be an http(s) URL."
# With --yes nobody can be asked later where the dashboard should live. Say so now, before Docker
# or anything else is installed.
[[ $YES -eq 0 || $LOCAL -eq 1 || -n "$DOMAIN" || -f .env ]] \
  || die "With --yes, say where the dashboard should live: --domain monitor.example.com, or --local."

OS_ID="" OS_LIKE="" OS_NAME="this system"
if [[ -r /etc/os-release ]]; then
  OS_ID="$(. /etc/os-release && echo "${ID:-}")"
  OS_LIKE="$(. /etc/os-release && echo "${ID_LIKE:-}")"
  OS_NAME="$(. /etc/os-release && echo "${PRETTY_NAME:-$OS_ID}")"
fi
case " $OS_ID $OS_LIKE " in
  *" debian "*|*" ubuntu "*) ;;
  *) warn "$OS_NAME is not Ubuntu or Debian. The steps below are only tested there; they need Docker with the compose plugin." ;;
esac

pkg_installed() { command -v dpkg-query >/dev/null && [[ "$(dpkg-query -W -f='${Status}' "$1" 2>/dev/null || true)" == *"ok installed"* ]]; }

if command -v docker >/dev/null && ! docker compose version >/dev/null 2>&1; then
  # Docker is here, only "docker compose" is not. The get.docker.com script would put another
  # Docker over the existing one (and restart every container on this server), so it is not run:
  # the one missing package is named instead.
  if pkg_installed docker-ce; then
    how="    apt-get install -y docker-compose-plugin     (this server has Docker's own package, docker-ce)"
  elif pkg_installed docker.io; then
    how="    apt-get install -y docker-compose-v2         (this server has the docker.io package of Ubuntu/Debian)"
  else
    how="    Docker from Ubuntu or Debian (docker.io):  apt-get install -y docker-compose-v2
    Docker from docker.com (docker-ce):        apt-get install -y docker-compose-plugin   (or: dnf install -y docker-compose-plugin)"
  fi
  die "Docker is installed, but 'docker compose' (its compose plugin) is not.
This installer does not replace or reinstall a Docker that is already there. Install the plugin, then run this again:
$how
No such package on your system? See https://docs.docker.com/compose/install/linux/"
fi
if ! command -v docker >/dev/null; then
  say "Docker is not installed."
  command -v curl >/dev/null || die "curl is needed to install Docker. Install it first: apt-get install -y curl"
  ask "Install Docker now with the official script from get.docker.com?" y \
    || die "Install Docker first (https://docs.docker.com/engine/install/), then run this again."
  step "Installing Docker"
  installer="$(mktemp)"
  trap 'rm -f "$installer"' EXIT
  curl -fsSL https://get.docker.com -o "$installer"
  sh "$installer"
  rm -f "$installer"
  trap - EXIT
  docker compose version >/dev/null 2>&1 || die "Docker was installed but 'docker compose' is still missing. See https://docs.docker.com/compose/install/linux/"
fi
if ! docker info >/dev/null 2>&1; then
  command -v systemctl >/dev/null && systemctl start docker >/dev/null 2>&1 || true
  docker info >/dev/null 2>&1 || die "Docker is installed but not running. Start it: systemctl enable --now docker"
fi

# In local mode a second compose file removes Caddy and publishes the port on 127.0.0.1 only.
compose() {
  if [[ "$MODE" == local ]]; then docker compose -f docker-compose.yml -f deploy/docker-compose.local.yml "$@"
  else docker compose "$@"; fi
}

# ------------------------------------------------------------------ an existing install

MODE=""
FRESH=1
HAD_ENV=0                         # there was a .env when this run started
new_subject="" new_heartbeat=""   # --email / --heartbeat to put into an install that is otherwise kept
if [[ -f .env ]]; then
  HAD_ENV=1
  OLD_DOMAIN="$(env_get MONITOR_DOMAIN)"
  if [[ "$(env_get COMPOSE_FILE)" == *docker-compose.local.yml* ]]; then OLD_MODE=local; else OLD_MODE=domain; fi
  WANT_CHANGE=0
  [[ $LOCAL -eq 1 && "$OLD_MODE" != local ]] && WANT_CHANGE=1
  [[ -n "$DOMAIN" && ( "$OLD_MODE" == local || "$DOMAIN" != "$OLD_DOMAIN" ) ]] && WANT_CHANGE=1
  if [[ $WANT_CHANGE -eq 0 ]]; then
    # --email / --heartbeat given for an install that exists: they are applied, the rest is kept.
    question="Keep its settings and update/restart it?"
    [[ -z "$EMAIL" || "mailto:$EMAIL" == "$(env_get VAPID_SUBJECT)" ]] || new_subject="mailto:$EMAIL"
    [[ -z "$HEARTBEAT" || "$HEARTBEAT" == "$(env_get HEARTBEAT_URL)" ]] || new_heartbeat="$HEARTBEAT"
    [[ -z "$new_subject$new_heartbeat" ]] \
      || question="Keep its settings, apply the new ${new_subject:+--email }${new_heartbeat:+--heartbeat }and update/restart it?"
    if [[ "$OLD_MODE" == local ]]; then say "Found an existing install (local mode, http://127.0.0.1:8787)."
    else say "Found an existing install for ${OLD_DOMAIN:-an unknown domain}."; fi
    if ask "$question" y; then
      [[ "$OLD_MODE" == local || -n "$OLD_DOMAIN" ]] \
        || die "$(pwd)/.env has no MONITOR_DOMAIN. Add it there, or run this again with --domain monitor.example.com"
      MODE="$OLD_MODE"; DOMAIN="$OLD_DOMAIN"; FRESH=0
    else
      new_subject="" new_heartbeat=""   # answered no: everything is asked and written again below
    fi
  fi
fi

# ------------------------------------------------------------------ questions (first install or changed settings)

if [[ $FRESH -eq 1 ]]; then
  if [[ $LOCAL -eq 0 && -z "$DOMAIN" ]]; then
    [[ $YES -eq 0 ]] || die "With --yes, say where the dashboard should live: --domain monitor.example.com, or --local."
    say
    say "The monitor needs a domain name for HTTPS (browsers only allow phone push and app install over HTTPS)."
    say "Create a DNS A record for it that points at this server, then enter it here."
    say "No domain yet? Press Enter for a local trial on http://127.0.0.1:8787 (no phone push)."
    while :; do
      read -rp "Domain for the monitor (e.g. monitor.example.com): " DOMAIN || [[ -n "$DOMAIN" ]] || no_terminal
      DOMAIN="${DOMAIN,,}"
      [[ -z "$DOMAIN" ]] && { LOCAL=1; break; }
      valid_domain "$DOMAIN" && break
      say "That does not look like a domain name. Enter it without https:// - for example monitor.example.com"
    done
  fi
  if [[ $LOCAL -eq 1 ]]; then MODE=local; DOMAIN=""; else MODE=domain; fi
  if [[ $YES -eq 0 ]]; then
    [[ -n "$EMAIL" ]] || read -rp "Contact email for push services (optional, Enter to skip): " EMAIL \
      || [[ -n "$EMAIL" ]] || no_terminal
    [[ -n "$HEARTBEAT" ]] || read -rp "Dead-man's switch URL pinged every cycle (optional, e.g. from healthchecks.io): " HEARTBEAT \
      || [[ -n "$HEARTBEAT" ]] || no_terminal
    [[ -z "$EMAIL" || "$EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+$ ]] || { warn "'$EMAIL' is not an email address - left empty."; EMAIL=""; }
    [[ -z "$HEARTBEAT" || "$HEARTBEAT" =~ ^https?://[^[:space:]]+$ ]] || { warn "'$HEARTBEAT' is not an http(s) URL - left empty."; HEARTBEAT=""; }
  fi
fi

# ------------------------------------------------------------------ ports and DNS

our_proxy_running() { [[ -n "$(docker compose ps -q caddy 2>/dev/null || true)" ]]; }
# True when it is this install's own monitor that holds host port 8787 (local mode, already running).
# A monitor behind the HTTPS proxy runs too but publishes nothing: "docker compose port" then says ":0".
our_monitor_on_8787() { [[ "$(compose port monitor 8787 2>/dev/null || true)" == *:8787 ]]; }
port_user() { # who listens on TCP port $1 (empty if nobody, or if it cannot be checked)
  command -v ss >/dev/null || return 0
  { ss -H -ltnp "sport = :$1" 2>/dev/null || true; } | head -n 1 | sed -n 's/.*users:(("\([^"]*\)".*/\1/p;t;s/.\+/another program/p' || true
}

if [[ "$MODE" == domain ]]; then
  if ! our_proxy_running; then
    for port in 80 443; do
      who="$(port_user "$port")"
      [[ -z "$who" ]] || die "Port $port is already used by $who. The monitor's HTTPS proxy needs ports 80 and 443.
       Stop that program first (for a web server: systemctl disable --now nginx apache2), or use --local and put your own proxy in front."
    done
  fi

  step "Checking that $DOMAIN points at this server"
  dns_ips="$(getent ahosts "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u || true)"
  my_ips="$(ip -o addr show scope global 2>/dev/null | awk '{sub(/\/.*/, "", $4); print $4}' | sort -u || true)"
  matched=0
  for a in $dns_ips; do grep -qxF "$a" <<<"$my_ips" && matched=1; done
  if [[ $matched -eq 0 && -n "$dns_ips" ]] && command -v curl >/dev/null; then
    # Behind NAT (most clouds) the public address is not on an interface: ask a what-is-my-IP service.
    public_ip="$(curl -4 -fsS --max-time 6 https://api.ipify.org 2>/dev/null || curl -4 -fsS --max-time 6 https://ifconfig.me/ip 2>/dev/null || true)"
    [[ "$public_ip" =~ ^[0-9.]+$ ]] || public_ip=""
    [[ -n "$public_ip" ]] && my_ips="$my_ips"$'\n'"$public_ip"
    for a in $dns_ips; do grep -qxF "$a" <<<"$my_ips" && matched=1; done
  fi
  if [[ -z "$dns_ips" ]]; then
    warn "$DOMAIN has no DNS record yet. Create an A record that points at this server's public IP.
         Until it exists, the HTTPS certificate cannot be issued and the dashboard will not open."
    ask "Continue anyway (Caddy keeps retrying until the record exists)?" y || die "Stopped. Nothing was changed."
  elif [[ $matched -eq 0 ]]; then
    warn "$DOMAIN points at $(echo $dns_ips), but this server's addresses are $(echo ${my_ips:-unknown}).
         If that is not this server, the HTTPS certificate cannot be issued. (Behind a load balancer or CDN this can be fine.)"
    ask "Continue anyway?" y || die "Stopped. Nothing was changed."
  else
    say "    $DOMAIN -> $(echo $dns_ips)  (this server)"
  fi

  # Its answer is read once into a variable: "ufw status | grep -q" fails under pipefail when grep
  # stops reading early, and the warning was then lost on servers with many rules.
  ufw_rules=""
  if command -v ufw >/dev/null; then ufw_rules="$(ufw status 2>/dev/null || true)"; fi
  if grep -q '^Status: active' <<<"$ufw_rules"; then
    grep -Eq '^(80|80/tcp|Nginx Full|WWW Full)\b.*ALLOW' <<<"$ufw_rules" && grep -Eq '^(443|443/tcp|Nginx Full|WWW Full)\b.*ALLOW' <<<"$ufw_rules" \
      || warn "The firewall (ufw) is active and may block the dashboard. Open it: ufw allow 80/tcp && ufw allow 443"
  fi
else
  if ! our_monitor_on_8787; then
    who="$(port_user 8787)"
    [[ -z "$who" ]] || die "Port 8787 is already used by $who. Stop it first, then run this again."
  fi
fi

# ------------------------------------------------------------------ settings

NEW_PASSWORD=0
if [[ $FRESH -eq 1 ]]; then
  PASS="$(env_get ADMIN_PASSWORD)"
  # A password is generated for a first install only. An existing .env keeps its value, also when
  # that is empty: the monitor then keeps the password it already has (a new value here would
  # replace it and sign every device out).
  if [[ -z "$PASS" && $HAD_ENV -eq 0 ]]; then
    PASS="$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 20)"
    NEW_PASSWORD=1
  fi
  ZONE="$(env_get TZ)"
  [[ -n "$ZONE" ]] || ZONE="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
  if [[ -z "$EMAIL" ]]; then
    EMAIL="$(env_get VAPID_SUBJECT | sed 's/^mailto://')"
    # the placeholder written for the previous domain is not a real address: derive it again
    [[ "$EMAIL" != admin@* ]] || EMAIL=""
  fi
  [[ -n "$HEARTBEAT" ]] || HEARTBEAT="$(env_get HEARTBEAT_URL)"
  # settings this script does not manage (METRICS_TOKEN, ...) are carried over as they are
  extra="$(grep -Ev '^(MONITOR_DOMAIN|PUBLIC_URL|ADMIN_PASSWORD|VAPID_SUBJECT|HEARTBEAT_URL|TZ|COMPOSE_FILE)=|^[[:space:]]*(#|$)' .env 2>/dev/null || true)"
  if [[ $HAD_ENV -eq 1 ]]; then
    save_env
    say "The current settings were saved as $keep. The admin password stays the same."
  fi
  step "Writing $(pwd)/.env"
  umask 077
  tmp_env="$(mktemp .env.new.XXXXXX)"
  {
    if [[ "$MODE" == local ]]; then
      echo "# Local mode: no domain, no HTTPS proxy. Dashboard on http://127.0.0.1:8787 of this server only."
      echo "COMPOSE_FILE=docker-compose.yml:deploy/docker-compose.local.yml"
      echo "MONITOR_DOMAIN=localhost"
      echo "PUBLIC_URL="
      echo "VAPID_SUBJECT=mailto:${EMAIL:-admin@localhost}"
    else
      echo "MONITOR_DOMAIN=$DOMAIN"
      echo "PUBLIC_URL=https://$DOMAIN"
      echo "VAPID_SUBJECT=mailto:${EMAIL:-admin@$DOMAIN}"
    fi
    echo "ADMIN_PASSWORD=$PASS"
    echo "HEARTBEAT_URL=$HEARTBEAT"
    echo "TZ=${ZONE:-UTC}"
    [[ -z "$extra" ]] || echo "$extra"
  } > "$tmp_env"
  mv "$tmp_env" .env
  chmod 600 .env
elif [[ -n "$new_subject$new_heartbeat" ]]; then
  # Only these lines change; domain, password and everything else in .env stay as they are.
  save_env
  changed=""
  if [[ -n "$new_subject" ]]; then env_set VAPID_SUBJECT "$new_subject"; changed="the contact email"; fi
  if [[ -n "$new_heartbeat" ]]; then env_set HEARTBEAT_URL "$new_heartbeat"; changed="${changed:+$changed and }the dead-man's switch URL"; fi
  step "Changed $changed in $(pwd)/.env"
  say "    The previous file was saved as $keep. The admin password stays the same."
fi
# What the summary may point at: empty when .env leaves the password to the monitor.
PASS_IN_ENV="$(env_get ADMIN_PASSWORD)"

# ------------------------------------------------------------------ start

step "Building and starting (the first build takes a few minutes)"
if [[ "$MODE" == domain ]]; then
  # The proxy image must be Caddy 2.10 or newer (post-quantum key exchange); fetch the current one.
  docker compose pull --quiet caddy || warn "Could not download the current Caddy image; using the one already on this server."
fi
# Switching to local mode: the HTTPS proxy of the previous setup must let go of ports 80/443.
[[ "$MODE" != local ]] || docker compose -f docker-compose.yml rm -sf caddy >/dev/null 2>&1 || true
if ! compose up -d --build --remove-orphans; then
  if [[ -n "$keep" ]]; then
    # This run changed .env and the result does not start: the previous settings go back, and what
    # ran before is started again (the HTTPS proxy may have been stopped for a switch to local mode).
    cp -p "$keep" .env
    warn "Starting with the new settings failed (see the messages above)."
    warn "The previous settings were put back from $keep."
    if docker compose up -d >/dev/null 2>&1; then warn "The monitor runs with the previous settings again."
    else warn "It could not be started with the previous settings either. Look at: docker compose ps   and   docker compose logs --tail 50"; fi
    die "The settings were not changed. Fix what the messages above say, then run this again."
  fi
  die "The monitor could not be started (see the messages above). Your settings are in $(pwd)/.env - fix the cause, then run this again."
fi

step "Waiting for the monitor to report healthy"
healthy=0
for _ in $(seq 1 45); do
  if compose exec -T monitor wget -qO- http://127.0.0.1:8787/healthz >/dev/null 2>&1; then healthy=1; break; fi
  sleep 2
done
https_ok=""
if [[ $healthy -eq 1 && "$MODE" == domain ]] && command -v curl >/dev/null; then
  say "    Monitor is healthy. Waiting for the HTTPS certificate (up to a minute on first start)..."
  https_ok=0
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 5 -o /dev/null "https://$DOMAIN/healthz" 2>/dev/null; then https_ok=1; break; fi
    sleep 2
  done
fi

# ------------------------------------------------------------------ summary

if [[ "$MODE" == local ]]; then URL="http://127.0.0.1:8787"; else URL="https://$DOMAIN"; fi
say
say "------------------------------------------------------------------"
if [[ $healthy -eq 1 ]]; then say "  Beldex Ops Monitor is running."
else say "  Beldex Ops Monitor was started but does not answer yet."; say "  Look at its log:  docker compose logs --tail 50 monitor"; fi
say
say "    Open:      $URL"
if [[ $NEW_PASSWORD -eq 1 && $YES -eq 0 ]]; then
  say "    Password:  $PASS"
  say "               (also stored as ADMIN_PASSWORD in $(pwd)/.env - change it in Settings)"
elif [[ -n "$PASS_IN_ENV" ]]; then
  say "    Password:  ADMIN_PASSWORD in $(pwd)/.env   (sudo grep ADMIN_PASSWORD $(pwd)/.env)"
  [[ $NEW_PASSWORD -eq 1 ]] || say "               unless you changed it in Settings since."
else
  say "    Password:  the one you already use. ADMIN_PASSWORD is empty in $(pwd)/.env,"
  say "               so this installer did not set or change it. If the monitor has just started for"
  say "               the very first time, it made one up and printed it once in its log:"
  say "                   docker compose logs monitor | grep 'Generated admin password'"
  say "               To set a new one, write ADMIN_PASSWORD=... into that .env and run this again."
fi
if [[ "$MODE" == local ]]; then
  say
  say "  Local mode: the dashboard only answers on this server. From your computer, open a tunnel:"
  say "      ssh -L 8787:127.0.0.1:8787 <user>@<this server>      then open http://localhost:8787"
  say "  Phone push notifications and installing the app need HTTPS. When you have a domain:"
  say "      sudo ./deploy/install.sh --domain monitor.example.com"
elif [[ "$https_ok" == 0 ]]; then
  say
  say "  HTTPS does not answer yet. Usual causes: the DNS record is new (wait a few minutes), or ports"
  say "  80/443 are closed in a firewall. Progress:  docker compose logs --tail 30 caddy"
fi
say
say "  Next:"
say "    1. Open the address above, sign in, and follow the Setup guide"
say "       (find your masternodes by wallet address, add explorers and servers)."
if [[ "$MODE" == local ]]; then
  say "    2. Servers with the agent: in local mode only an agent on this same server can report"
  say "       (--url http://127.0.0.1:8787); the monitor listens on 127.0.0.1 only. To watch other"
  say "       servers with the agent, run this installer with a domain."
else say "    2. Pair your phone: Settings -> Your devices -> Show pairing QR code, then enable notifications."; fi
say "    3. Keep it safe and current:  sudo ./deploy/backup.sh   and   sudo ./deploy/update.sh"
say "------------------------------------------------------------------"
[[ $healthy -eq 1 ]] || exit 1
