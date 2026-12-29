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
#   --force                            overwrite an existing /etc/beldex-agent.json
#   --allow-http                       accept a plain http:// monitor address for a new install (the token and
#                                      the agent download are then unencrypted; not needed for localhost)
#   --help                             show this text
#
# Run it again with a new --token or --url at any time: the rest of /etc/beldex-agent.json is kept.
# Remove: systemctl disable --now beldex-agent && rm -f /usr/local/bin/beldex-agent \
#           /etc/beldex-agent.json /etc/systemd/system/beldex-agent.service && userdel beldex-agent
set -euo pipefail
umask 077 # the config holds the agent token

URL="" TOKEN="" ROLE="server" SERVICES="" CONTAINERS="" INTERVAL="60" LOCAL=0 FORCE=0 ALLOW_HTTP=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url|--token|--role|--services|--containers|--interval)
      [[ $# -ge 2 ]] || { echo "$1 needs a value." >&2; exit 2; } ;;&
    --url) URL="${2%/}"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --role) ROLE="$2"; shift 2 ;;
    --services) SERVICES="$2"; shift 2 ;;
    --containers) CONTAINERS="$2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --local) LOCAL=1; shift ;;
    --force) FORCE=1; shift ;;
    --allow-http) ALLOW_HTTP=1; shift ;;
    --help|-h) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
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

tmp=""
trap '[[ -z "$tmp" ]] || rm -f "$tmp"' EXIT

if [[ $LOCAL -eq 1 ]]; then
  [[ -f "$HERE/beldex-agent.py" ]] || { echo "--local needs beldex-agent.py next to this script ($HERE)." >&2; exit 1; }
else
  command -v curl >/dev/null || { echo "curl is required. Install it: apt-get install -y curl   (or use --local)" >&2; exit 1; }
  # Before anything is changed: is there a monitor at that address?
  if ! curl -fsS --max-time 15 "$URL/api/session" 2>/dev/null | grep -q '"authenticated"'; then
    echo "Cannot reach a Beldex Ops Monitor at $URL from this server." >&2
    echo "Check the address, that the monitor is running, and that this server may connect out to it:" >&2
    echo "    curl -v $URL/api/session" >&2
    exit 1
  fi
fi

echo "==> Installing agent to $BIN"
if [[ $LOCAL -eq 1 ]]; then
  install -m 0755 "$HERE/beldex-agent.py" "$BIN"
else
  tmp="$(mktemp)"
  curl -fsSL "$URL/agent/beldex-agent.py" -o "$tmp"
  head -1 "$tmp" | grep -q python3 || { echo "Downloaded file does not look like the agent." >&2; exit 1; }
  # A cut-off download must not replace a working agent.
  python3 -c 'import ast, sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())' "$tmp" 2>/dev/null \
    || { echo "Downloaded agent is incomplete or not valid Python - nothing was installed." >&2; exit 1; }
  install -m 0755 "$tmp" "$BIN"
fi

echo "==> Creating service user"
id beldex-agent >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin beldex-agent
if [[ -n "$CONTAINERS" ]]; then
  if getent group docker >/dev/null; then
    usermod -aG docker beldex-agent
    echo "NOTICE: added user beldex-agent to the docker group so it can read container state - docker group membership is root-equivalent on this host."
  else
    echo "NOTICE: no docker group on this host - containers will be reported as 'docker unavailable' until the agent user can run 'docker inspect'." >&2
  fi
fi

to_json_list() {
  python3 -c 'import json,sys; print(json.dumps([x.strip() for x in sys.argv[1].split(",") if x.strip()]))' "$1"
}

if [[ -f "$CONF" && $FORCE -eq 0 ]]; then
  # A new token (or address) must take effect even when the rest of the config is kept.
  echo "==> Updating address and token in $CONF, keeping the rest (use --force to overwrite)"
  python3 - "$CONF" "$URL" "$TOKEN" <<'PY'
import json, os, sys
path, url, token = sys.argv[1:4]
with open(path) as f:
    cfg = json.load(f)
cfg.update(monitor_url=url, token=token)
tmp = path + ".tmp"
with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
    json.dump(cfg, f, indent=2)
os.replace(tmp, path)
PY
else
  echo "==> Writing $CONF"
  python3 - "$CONF" "$URL" "$TOKEN" "$ROLE" "$INTERVAL" "$(to_json_list "$SERVICES")" "$(to_json_list "$CONTAINERS")" <<'PY'
import json, sys
path, url, token, role, interval, services, containers = sys.argv[1:8]
cfg = {
    "monitor_url": url,
    "token": token,
    "role": role,
    "interval": int(interval),
    "services": "auto",
    "extra_services": json.loads(services),
    "containers": json.loads(containers),
    "disks": "auto",
    "beldexd_rpc": "auto",
    "belnet": "auto",
    "http_checks": [],
    "tls_verify": True,
}
with open(path, "w") as f:
    json.dump(cfg, f, indent=2)
PY
fi
chown root:beldex-agent "$CONF"
chmod 0640 "$CONF"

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
echo "==> Sending a test report"
# runuser is part of util-linux; sudo is missing on minimal installs when this runs from a root shell
if command -v runuser >/dev/null; then as_agent=(runuser -u beldex-agent --); else as_agent=(sudo -u beldex-agent); fi
if "${as_agent[@]}" "$BIN" --config "$CONF" --test; then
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
else
  cat >&2 <<EOF

The test report was not accepted, so the agent is installed but NOT started.
  - "HTTP 401": the token is wrong or was regenerated. Copy the command again from the server's page in the dashboard.
  - "could not reach monitor": this server cannot connect to $URL (firewall, DNS, wrong address).
Fix it and run this installer again, or start the service yourself: systemctl enable --now beldex-agent
EOF
  exit 1
fi
