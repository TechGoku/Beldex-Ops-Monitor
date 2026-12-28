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
#   --containers "name1,name2"         docker containers to watch (e.g. a dockerised exit node)
#   --interval 60                      seconds between reports
#   --local                            install beldex-agent.py from this directory instead of downloading
#   --force                            overwrite an existing /etc/beldex-agent.json
set -euo pipefail
umask 077 # the config holds the agent token

URL="" TOKEN="" ROLE="server" SERVICES="" CONTAINERS="" INTERVAL="60" LOCAL=0 FORCE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL="${2%/}"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --role) ROLE="$2"; shift 2 ;;
    --services) SERVICES="$2"; shift 2 ;;
    --containers) CONTAINERS="$2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --local) LOCAL=1; shift ;;
    --force) FORCE=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

[[ $EUID -eq 0 ]] || { echo "Run as root (sudo)." >&2; exit 1; }
[[ -n "$URL" && -n "$TOKEN" ]] || { echo "--url and --token are required." >&2; exit 2; }
[[ "$ROLE" =~ ^(masternode|exitnode|explorer|server)$ ]] || { echo "Invalid --role" >&2; exit 2; }
[[ "$INTERVAL" =~ ^[0-9]+$ ]] || { echo "Invalid --interval" >&2; exit 2; }
command -v python3 >/dev/null || { echo "python3 is required (apt install python3)." >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemd is required." >&2; exit 1; }

BIN=/usr/local/bin/beldex-agent
CONF=/etc/beldex-agent.json
UNIT=/etc/systemd/system/beldex-agent.service
HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"

echo "==> Installing agent to $BIN"
if [[ $LOCAL -eq 1 ]]; then
  install -m 0755 "$HERE/beldex-agent.py" "$BIN"
else
  tmp="$(mktemp)"
  curl -fsSL "$URL/agent/beldex-agent.py" -o "$tmp"
  head -1 "$tmp" | grep -q python3 || { echo "Downloaded file does not look like the agent." >&2; exit 1; }
  install -m 0755 "$tmp" "$BIN"
  rm -f "$tmp"
fi

echo "==> Creating service user"
id beldex-agent >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin beldex-agent
if [[ -n "$CONTAINERS" ]] && getent group docker >/dev/null; then
  usermod -aG docker beldex-agent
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
if sudo -u beldex-agent "$BIN" --config "$CONF" --test; then
  systemctl enable --now beldex-agent.service
  systemctl restart beldex-agent.service
  echo "==> Done. Status: systemctl status beldex-agent  |  Logs: journalctl -u beldex-agent -f"
else
  echo "Test report failed — check the URL/token, then: systemctl enable --now beldex-agent" >&2
  exit 1
fi
