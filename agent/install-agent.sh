#!/usr/bin/env bash
# Install the Beldex Ops Monitor agent as a systemd service.
#
#   curl -fsSL https://MONITOR/agent/install-agent.sh -o install-agent.sh
#   less install-agent.sh   # read it first
#   sudo bash install-agent.sh --url https://MONITOR --token TOKEN --role masternode
#
# Roles: masternode | exitnode | explorer | server
# Options:
#   --services "a.service,b.service"   extra systemd units to watch (beldex*/belnet* are auto-detected)
#   --containers "name1,name2"         docker containers to watch (e.g. a dockerised exit node);
#                                      adds the agent user to the docker group (root-equivalent on this host)
#   --interval 60                      seconds between reports
#   --local                            install beldex-agent.py from this directory instead of downloading
#   --force                            start from a new /etc/beldex-agent.json (the old one is kept as .bak)
#   --allow-http                       accept a plain http:// monitor address for a new install (the token and
#                                      the agent download are then unencrypted; not needed for localhost)
#   --help                             show this text
#
# Nothing on this server is replaced until the monitor has accepted a test report made with the
# new agent and the new settings: a wrong token or address leaves a working install as it was.
# Run it again at any time with a new --token or --url. Options given again (--role, --services,
# --containers, --interval) replace those settings; the rest of /etc/beldex-agent.json is kept.
# Remove: systemctl disable --now beldex-agent && rm -f /usr/local/bin/beldex-agent \
#           /etc/beldex-agent.json /etc/systemd/system/beldex-agent.service && userdel beldex-agent
set -euo pipefail
umask 077 # the config holds the agent token

URL="" TOKEN="" ROLE="server" SERVICES="" CONTAINERS="" INTERVAL="60" LOCAL=0 FORCE=0 ALLOW_HTTP=0
GIVEN="" # which of role, services, containers, interval were on the command line
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url|--token|--role|--services|--containers|--interval)
      [[ $# -ge 2 ]] || { echo "$1 needs a value." >&2; exit 2; } ;;&
    --url) URL="${2%/}"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --role) ROLE="$2"; GIVEN+=" role"; shift 2 ;;
    --services) SERVICES="$2"; GIVEN+=" services"; shift 2 ;;
    --containers) CONTAINERS="$2"; GIVEN+=" containers"; shift 2 ;;
    --interval) INTERVAL="$2"; GIVEN+=" interval"; shift 2 ;;
    --local) LOCAL=1; shift ;;
    --force) FORCE=1; shift ;;
    --allow-http) ALLOW_HTTP=1; shift ;;
    --help|-h) awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

[[ $EUID -eq 0 ]] || { echo "This installs a system service, so it needs root. Run it with sudo: sudo bash $0 ..." >&2; exit 1; }
[[ -n "$URL" && -n "$TOKEN" ]] || { echo "--url and --token are required. Copy the full command from the dashboard: + Add -> Server (agent)." >&2; exit 2; }
[[ "$URL" =~ ^[Hh][Tt][Tt][Pp][Ss]?://[^/[:space:]]+$ ]] || { echo "--url must be the monitor's address, e.g. https://monitor.example.com" >&2; exit 2; }
[[ "$TOKEN" =~ ^[^[:space:]]+$ ]] || { echo "--token must not contain spaces. Copy it again from the dashboard." >&2; exit 2; }
[[ "$ROLE" =~ ^(masternode|exitnode|explorer|server)$ ]] || { echo "--role must be one of: masternode, exitnode, explorer, server" >&2; exit 2; }
[[ "$INTERVAL" =~ ^[0-9]+$ && "$((10#$INTERVAL))" -ge 10 && "$((10#$INTERVAL))" -le 3600 ]] || { echo "--interval must be a number of seconds between 10 and 3600" >&2; exit 2; }
command -v python3 >/dev/null || { echo "python3 is required. Install it: apt-get install -y python3   (or: dnf install -y python3)" >&2; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 6) else 1)' || { echo "Python 3.6 or newer is required; this server has $(python3 -V 2>&1)." >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemd is required (this server has no systemctl)." >&2; exit 1; }

BIN=/usr/local/bin/beldex-agent
CONF=/etc/beldex-agent.json
UNIT=/etc/systemd/system/beldex-agent.service
HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"

# Plain http:// to anything but this machine: the token (and the agent download below, which
# then runs as a service on this server) can be read or replaced on the way.
url_is_plain_http() {
  python3 - "$1" <<'PY'
import ipaddress, sys
from urllib.parse import urlsplit
url = sys.argv[1]
if not url.lower().startswith("http://"):
    sys.exit(1)
try:
    host = (urlsplit(url).hostname or "").lower()
except ValueError:
    sys.exit(0)
if host == "localhost" or host.endswith(".localhost"):
    sys.exit(1)
try:
    sys.exit(1 if ipaddress.ip_address(host).is_loopback else 0)
except ValueError:
    sys.exit(0)
PY
}
if url_is_plain_http "$URL"; then
  echo "WARNING: $URL is plain http:// - the agent token and every report travel UNENCRYPTED" >&2
  echo "         and can be read or forged on the way. Use the monitor's https:// address." >&2
  if [[ ! -f "$CONF" || $FORCE -eq 1 ]] && [[ $ALLOW_HTTP -eq 0 ]]; then
    echo "Refusing a new install over plain http. Use https://, or add --allow-http if you accept the risk (e.g. inside a private VPN)." >&2
    exit 2
  fi
fi

# Nothing below replaces what is installed until the monitor has accepted a test report made
# with the new agent and the new settings. Until then both wait beside the real files as *.new.
NEW_BIN="$BIN.new"
NEW_CONF="$CONF.new"
tmp=""
INSTALLED=0 CREATED_USER=0 ADDED_DOCKER_GROUP=0
cleanup() {
  rm -f -- ${tmp:+"$tmp"} "$NEW_BIN" "$NEW_CONF"
  if [[ $INSTALLED -eq 0 ]]; then # stopped before anything was put in place: undo the preparations too
    [[ $ADDED_DOCKER_GROUP -eq 0 ]] || gpasswd -d beldex-agent docker >/dev/null 2>&1 \
      || echo "NOTE: user beldex-agent is still in the docker group. Take it out with: gpasswd -d beldex-agent docker" >&2
    [[ $CREATED_USER -eq 0 ]] || userdel beldex-agent >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# A cut-off download, or some other file, must never become the agent: it has to start like the
# agent, be complete Python, and end with the agent's last line.
looks_like_agent() {
  [[ "$(head -n 1 "$1" 2>/dev/null)" == *python3* ]] || return 1
  [[ "$(tail -n 1 "$1" 2>/dev/null)" == *'sys.exit(main())'* ]] || return 1
  python3 -c 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())' "$1" 2>/dev/null
}

if [[ $LOCAL -eq 1 ]]; then
  src="$HERE/beldex-agent.py"
  [[ -f "$src" ]] || { echo "--local needs beldex-agent.py next to this script ($HERE)." >&2; exit 1; }
  looks_like_agent "$src" || { echo "$src is incomplete or not the agent - nothing was changed." >&2; exit 1; }
else
  command -v curl >/dev/null || { echo "curl is required. Install it: apt-get install -y curl   (or use --local)" >&2; exit 1; }
  # Before anything is changed: is there a monitor at that address?
  session="$(curl -fsS --max-time 15 "$URL/api/session" 2>/dev/null || true)"
  if [[ "$session" != *'"authenticated"'* ]]; then
    echo "Cannot reach a Beldex Ops Monitor at $URL from this server." >&2
    echo "Check the address, that the monitor is running, and that this server may connect out to it:" >&2
    echo "    curl -v $URL/api/session" >&2
    exit 1
  fi
  echo "==> Downloading the agent from $URL"
  tmp="$(mktemp)"
  curl -fsSL "$URL/agent/beldex-agent.py" -o "$tmp" \
    || { echo "Could not download $URL/agent/beldex-agent.py - nothing was changed." >&2; exit 1; }
  looks_like_agent "$tmp" || { echo "The downloaded agent is incomplete or not the agent - nothing was changed." >&2; exit 1; }
  src="$tmp"
fi

if ! id beldex-agent >/dev/null 2>&1; then
  echo "==> Creating service user beldex-agent"
  useradd --system --no-create-home --shell /usr/sbin/nologin beldex-agent
  CREATED_USER=1
fi

# Settings. With an existing file (and no --force) only the address, the token and the options
# given on the command line change; whatever else was set in the file by hand stays.
UPDATE=0
if [[ -f "$CONF" && $FORCE -eq 0 ]]; then UPDATE=1; fi
if [[ $UPDATE -eq 1 ]]; then
  what="address, token"
  for g in $GIVEN; do what+=", $g"; done
  echo "==> Preparing settings: new $what; the rest of $CONF is kept (--force starts from a new file)"
  base="$CONF"
else
  echo "==> Preparing settings"
  base=""
fi
# The token is handed over in the environment: a command line can be read by every user of this server.
AGENT_URL="$URL" AGENT_TOKEN="$TOKEN" AGENT_ROLE="$ROLE" AGENT_INTERVAL="$INTERVAL" \
AGENT_SERVICES="$SERVICES" AGENT_CONTAINERS="$CONTAINERS" AGENT_GIVEN="$GIVEN" \
  python3 - "$NEW_CONF" "$base" <<'PY'
import json, os, sys

out, base = sys.argv[1], sys.argv[2]
env = os.environ
given = env.get("AGENT_GIVEN", "").split()


def names(key):
    return [x.strip() for x in env.get(key, "").split(",") if x.strip()]


if base:
    try:
        with open(base, encoding="utf-8-sig") as f:
            cfg = json.load(f)
        if not isinstance(cfg, dict):
            raise ValueError("it is not a JSON object")
    except (OSError, ValueError) as e:
        sys.stderr.write("%s cannot be used: %s\nFix that file, or run this again with --force to write a new one "
                         "(the old one is kept as .bak). Nothing was changed.\n" % (base, e))
        sys.exit(1)
else:
    cfg = {
        "monitor_url": "",
        "token": "",
        "role": "server",
        "interval": 60,
        "services": "auto",
        "extra_services": [],
        "containers": [],
        "disks": "auto",
        "beldexd_rpc": "auto",
        "belnet": "auto",
        "http_checks": [],
        "tls_verify": True,
    }
    given = ["role", "interval", "services", "containers"]
cfg["monitor_url"] = env["AGENT_URL"]
cfg["token"] = env["AGENT_TOKEN"]
if "role" in given:
    cfg["role"] = env["AGENT_ROLE"]
if "interval" in given:
    cfg["interval"] = int(env["AGENT_INTERVAL"])
if "services" in given:
    cfg["extra_services"] = names("AGENT_SERVICES")
if "containers" in given:
    cfg["containers"] = names("AGENT_CONTAINERS")
with open(os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
PY
chown root:beldex-agent "$NEW_CONF"
chmod 0640 "$NEW_CONF"
install -m 0755 "$src" "$NEW_BIN"

# Reading container state needs the docker group. Only when containers are set by this run; it is
# taken back (see cleanup) when the test report below is not accepted.
if [[ " $GIVEN " == *" containers "* && -n "$CONTAINERS" ]]; then
  if ! getent group docker >/dev/null; then
    echo "NOTICE: no docker group on this host - containers will be reported as 'docker unavailable' until the agent user can run 'docker inspect'." >&2
  elif [[ " $(id -nG beldex-agent 2>/dev/null || true) " != *" docker "* ]]; then
    usermod -aG docker beldex-agent
    ADDED_DOCKER_GROUP=1
    echo "NOTICE: added user beldex-agent to the docker group so it can read container state - docker group membership is root-equivalent on this host."
  fi
fi

echo "==> Sending a test report with the new agent and settings"
# runuser is part of util-linux; sudo is missing on minimal installs when this runs from a root shell
if command -v runuser >/dev/null; then as_agent=(runuser -u beldex-agent --); else as_agent=(sudo -u beldex-agent); fi
answer="$("${as_agent[@]}" "$NEW_BIN" --config "$NEW_CONF" --test || true)"
if [[ "$answer" != *'"ok": true'* ]]; then
  echo >&2
  if [[ -f "$CONF" ]]; then
    echo "The monitor did not accept the test report, so NOTHING WAS CHANGED: $CONF still holds the" >&2
    echo "address and token it had, the installed agent is the one from before, and the beldex-agent" >&2
    echo "service was not touched (if it was running, it still is, with its old settings)." >&2
  else
    echo "The monitor did not accept the test report, so NOTHING WAS INSTALLED: no agent, no settings" >&2
    echo "file and no service were put on this server." >&2
  fi
  cat >&2 <<EOF
  - "HTTP 401": the token is wrong or was regenerated. Copy the command again from the server's page in the dashboard.
  - "could not reach monitor": this server cannot connect to $URL (firewall, DNS, wrong address).
Fix it and run this installer again.
EOF
  exit 1
fi

echo "==> Installing $BIN and $CONF"
if [[ -f "$CONF" && $UPDATE -eq 0 ]]; then
  cp -p "$CONF" "$CONF.bak"
  chmod 0600 "$CONF.bak"
  echo "    --force: the previous settings were kept as $CONF.bak (readable by root only)"
fi
INSTALLED=1
mv -f "$NEW_BIN" "$BIN"
mv -f "$NEW_CONF" "$CONF"

echo "==> Writing $UNIT"
cat > "$UNIT" <<'UNITEOF'
[Unit]
Description=Beldex Ops Monitor agent
After=network-online.target
Wants=network-online.target

[Service]
User=beldex-agent
Group=beldex-agent
ExecStart=/usr/local/bin/beldex-agent --config /etc/beldex-agent.json
Restart=always
RestartSec=10
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes

[Install]
WantedBy=multi-user.target
UNITEOF
chmod 0644 "$UNIT"

systemctl daemon-reload
systemctl enable --now beldex-agent.service
systemctl restart beldex-agent.service
cat <<EOF

==> Done. This server now reports to $URL and shows up in the dashboard within a minute.

    Status:        systemctl status beldex-agent
    Logs:          journalctl -u beldex-agent -f
    Settings:      $CONF   (then: systemctl restart beldex-agent)
    What is sent:  sudo beldex-agent --print
    New token:     run this installer again with the new --token; everything else is kept
EOF
