# Beldex Ops Monitor

One self-hosted monitor for everything you run on Beldex — **masternodes, beldexd daemons, explorers, BelNet exit nodes and the servers under them — on mainnet, testnet and devnet at the same time**, with push notifications on your phone and desktop and controls in your hand (acknowledge, mute, maintenance windows, pause — from the dashboard, the notification itself, the tray icon, or Telegram).

- **Web** — the dashboard, from any browser.
- **Mobile (Android, iOS)** — install the dashboard as an app (home screen icon, full screen, real push notifications even when closed). Pair a phone by scanning a QR code; no password typing.
- **Desktop (Windows, macOS, Linux)** — a native app with a tray icon that turns orange/red, native notifications, start at login. Or install the web app from Chrome/Edge.
- **Easy setup** — one-command server install, a setup guide that finds all your masternodes from your wallet address, bulk import (CSV / JSON / plain lists) and export.

No third-party SaaS. One small Node service (one dependency, `web-push`), a Python agent that needs nothing but the standard library, the web app, and an optional Electron desktop app.

```
                ┌──────────────── your phone / desktop (installed PWA) ───────────────┐
                │   dashboard · Web Push · Acknowledge from the notification          │
                └───────────────▲──────────────────────────────────────▲──────────────┘
                                │ HTTPS                                │ push (VAPID, E2E encrypted)
 ┌──────────────────────────────┴──────────────────────────┐           │
 │ Beldex Ops Monitor  (Docker + Caddy, or systemd)        ├───────────┘  + ntfy / Telegram / Discord / Slack
 │  • polls Beldex RPC: MN chain state, network majority   │
 │  • HTTP/TCP checks: explorer height + TLS expiry, ports │
 │  • receives agent reports, debounces, alerts            │
 └──────▲──────────────────────▲───────────────────────────┘
        │ agent report (token) │ JSON-RPC
 ┌──────┴───────┐ ┌────────────┴───┐  ┌──────────────┐
 │ exit node    │ │ masternode host│  │ explorer host│   ← beldex-agent (python3, systemd, unprivileged)
 │ belnet, NAT  │ │ beldexd, SS,   │  │ uwsgi, nginx │
 └──────────────┘ │ belnet-router  │  └──────────────┘
                  └────────────────┘
```

## What it checks

| Target | How | Alerts on |
|---|---|---|
| **Masternode** (by pubkey + network) | `get_master_nodes` on public or your own RPC nodes of that network | not registered / deregistered · **decommissioned** (with the chain's reasons and blocks left until dereg) · uptime proof late or stale (mainnet: >75 / >125 min — the network treats a node as down at 2h05m; testnet/devnet: >15 / >21 min, proofs every 10 min) · storage server / BelNet failing reachability tests · missed checkpoint or POS votes · quorumnet / timesync test failures · beldexd / SS / BelNet version behind the network majority · storage + quorumnet ports closed from the monitor · awaiting contributions · unlock requested. Shows stake & contributors, last reward and an **estimated next reward** (reward-queue position). |
| **Daemon RPC** | `get_info` | unreachable · offline · wrong network · behind the network · height stalled · low peers · low disk; on admin RPC also storage-server / BelNet not pinging beldexd |
| **Explorer** | HTTP + scrapes the displayed height | down / HTTP errors · slow · **height lagging the chain** · TLS certificate expiring |
| **Server (agent)** | agent report every 60 s | **agent silent** (server down) · systemd unit not active · docker container down/unhealthy · disk / memory / load · **clock skew & NTP** (MN timesync tests) · local beldexd (admin RPC, all fields above) · **BelNet**: DNS on 127.3.2.1 answers with the `.bdx` address, tunnel interface up, IP forwarding on (exit nodes), throughput |
| **HTTP check / TCP port** | generic | anything else (storage server port, websites, APIs) |

Plus edge events in the log (optionally pushed): block reward received, IP change, version upgrades, service restarts, BelNet address change.

Protocol numbers come from `Beldex-Coin/beldex` (`cryptonote_config.h`: 30 s blocks; uptime proofs hourly with 2h05m validity on mainnet, every 10 min with 21 min validity on testnet/devnet; RPC ports 19091 / 29091 / 39091). Default public RPC nodes are the ones the official apps ship with (mainnet: Master Node Monitor; testnet: the Flutter wallet).

## Networks: mainnet, testnet, devnet together

Every masternode, daemon and explorer has a network. Each network has its own RPC endpoints, reference height, network snapshot (size, majority versions, reward queue) and uptime-proof limits, so a testnet node is judged by testnet rules on the same dashboard. A network is polled when you enable it or when anything you monitor is on it; agents report which network their local `beldexd` is on and are compared against that network automatically. The top bar shows each network's height, and the dashboard gets a network filter as soon as you use more than one. Configure under **Settings → Networks** (devnet has no public node — add your own).

## Quick start

Run it on a **separate small VPS** from the nodes it watches — if it lives on a masternode and that box dies, nothing tells you. Point a domain at the VPS, then:

```bash
sudo ./deploy/install.sh      # asks for the domain, installs Docker if needed, starts it with HTTPS
```

It prints the address and a generated admin password. Open it and follow **Setup guide**: pick networks → paste your wallet address to add all your masternodes → add the explorers with one click → add exit nodes/servers → scan the QR code with your phone.

Manual Docker equivalent:

```bash
cp .env.example .env          # set MONITOR_DOMAIN, PUBLIC_URL, ADMIN_PASSWORD
docker compose up -d --build  # Caddy fetches a Let's Encrypt cert for MONITOR_DOMAIN
```

Open `https://MONITOR_DOMAIN`, sign in. If you left `ADMIN_PASSWORD` empty, a generated one is printed once: `docker compose logs monitor`.

HTTPS is required: browsers only allow Web Push and app install on secure origins.

### Without Docker

Node 18+ (Node 24 LTS recommended) behind any HTTPS reverse proxy (keep `/api/stream` unbuffered — it is a live-update stream). See `deploy/beldex-ops-monitor.service` for a hardened systemd unit.

```bash
npm ci --omit=dev
PUBLIC_URL=https://monitor.example.com ADMIN_PASSWORD='…' DATA_DIR=/var/lib/beldex-ops-monitor node src/server.js
```

## Adding what you run

The fastest way is **Import → Find my masternodes**: enter a wallet address (operator or contributor; `bx…` mainnet, `9…`/`A…` testnet, `dV…` devnet) or a server IP, tick the nodes and add them — every configured network is searched.

### Import a list

**Import → Paste or upload a list** accepts, with a preview that marks new / already-monitored / unrecognised lines before anything is added:

- **Plain lines** — `pubkey [name] [testnet]`, `explorer https://… [name]`, `https://…` (explorer or HTTP check), `203.0.113.5:19091` (daemon — 19091/29091/39091/29095 are RPC ports), `203.0.113.5:22021` (TCP port), `exitnode Exit-01`, `server Host-02 masternode`. `#` starts a comment; lines without a network use the default you pick.
- **CSV** with a header row — `type,name,network,pubkey,url,host,port,role,notes`, plus optional `tags` (separated by `;`) and `public` (`true` = on the status page) (the page has an example button).
- **JSON** — an export from another Beldex Ops Monitor (optionally applying its settings too).

Imported servers get fresh agent tokens, shown once with their install commands. **Export** (Settings or Import page) downloads targets + non-secret settings; passwords, bot tokens, webhook URLs and ntfy topics never leave the server.

### One at a time

**Dashboard → + Add**

- **Masternodes** — choose the network, paste one or many pubkeys (one per line, optional name after the key). On the node: `beldexd print_mn_key`.
- **Explorer** — its URL (e.g. `https://explorer.beldex.io`). Height parsing works with the live theme and the repo template; a custom regex is available for other themes.
- **Exit node / MN host / explorer host** — add a **Server (agent)** with its role. You get a token and two commands to run on that server:

  ```bash
  curl -fsSL https://MONITOR/agent/install-agent.sh -o install-agent.sh   # read it first
  sudo bash install-agent.sh --url https://MONITOR --token <TOKEN> --role exitnode
  ```

  The installer puts `beldex-agent` in `/usr/local/bin`, runs it as an **unprivileged** `beldex-agent` user under a sandboxed systemd unit, sends a test report, and enables it. It auto-detects `beldex*`, `belnet*` and `*storage-server*` units (including `beldex-node@N` multi-MN templates). Options: `--services "nginx.service"`, `--containers "belnet-exit"` (dockerised exit nodes), `--interval 60`. Config lives in `/etc/beldex-agent.json` (see `agent/agent.conf.example.json`); `beldex-agent --print` shows exactly what would be sent.

  If the agent finds a registered master node on its local beldexd, the server page offers **Track this masternode**.

- **Better reachability data:** public RPC nodes don't return storage-server / BelNet reachability for other nodes. Put one of *your own* masternode daemons first under **Settings → Chain data sources** (expose its RPC to the monitor's IP only) and those results appear.

## Apps

### Mobile (Android, iOS) — the installed web app

The dashboard is a Progressive Web App: installed, it gets its own icon in the app drawer / home screen, opens full screen, and receives **real push notifications while closed** (Android installs it as a WebAPK; iOS 16.4+ as a Home Screen app). To set up a phone without typing passwords: **Settings → Your devices → Show pairing QR code** on your computer, scan it with the phone, and the welcome screen walks it through *Install* and *Enable notifications*. Codes work once and expire after 10 minutes.

Native App Store / Play Store builds would need your own Firebase project and an Apple developer account for push, so they are not included; the installed app gives the same notifications without them.

### Desktop (Windows, macOS, Linux)

`desktop/` is an Electron app: enter your monitor's address once, sign in, and it lives in the tray — icon green / orange / red / grey by overall status, the latest alerts and *Pause / Resume / Check now / Start at login* in its menu, native notifications (critical ones stay on screen) that open the right node when clicked, close-to-tray. It receives alerts over the monitor's live stream, so it needs no push service; **Settings → Desktop app** toggles it and sends a test.

Builds: push a tag (`v1.2.0`) or run the **build** workflow (`.github/workflows/build.yml`) to get a Windows installer, macOS `.dmg` and Linux `AppImage` as artifacts. Locally (Node 22+): `cd desktop && npm install && npm run dist:linux` (or `dist:win` / `dist:mac` on those systems). The builds are unsigned — Windows SmartScreen and macOS Gatekeeper will ask once; add signing secrets to the workflow to sign them. On Linux, `./Beldex-Ops-Monitor-*.AppImage` (needs FUSE 2, or add `--appimage-extract-and-run`).

Alternatively, Chrome/Edge can install the web app on the desktop (address bar → install icon) — that uses Web Push instead of the tray app.

## Notifications

**Settings → Push notifications** on each device:

| Device | Steps |
|---|---|
| Android (Chrome/Edge/Firefox) | open the monitor → menu → *Install app* → open it → **Enable push on this device** |
| iPhone / iPad (iOS 16.4+) | Safari → Share → **Add to Home Screen** → open from the home screen → **Enable push** (Apple only allows push for home-screen apps) |
| Desktop (Chrome/Edge/Firefox/Safari) | open the monitor → install icon in the address bar (optional) → **Enable push** |

Critical alerts are sent with high urgency, vibrate, stay on screen until dismissed (desktop), and carry an **Acknowledge** button (stops repeat reminders without opening the app; not shown on iOS, which has no notification buttons).

Extra channels (all optional, test buttons in Settings):

- **ntfy** — native Android/iOS app, self-hostable; a good backup to Web Push on phones that kill background browsers.
- **Telegram** — alerts plus commands from the chat: `/status` `/alerts` `/ack` `/pause 60` `/resume` `/check` (only answered in the configured chat id).
- **Webhook** — Discord, Slack/Mattermost or generic JSON.

### How alerting behaves

- A problem must show on **2 consecutive checks** before it alerts (configurable) — one-off network blips don't page you. Chain facts (decommissioned, unlocking) and silence detection alert immediately.
- One notification when it starts, one if it **escalates** (warning → critical), one when it **recovers** (optional).
- Unacknowledged **critical** alerts repeat every 60 min (configurable).
- More than 5 messages at once (an outage) are combined into **one digest**, worst first, so chat rate limits don't swallow alerts. ntfy, Telegram and webhook deliveries are retried once after network errors, 5xx and rate limits.
- Time when the monitor itself was down doesn't count as agent silence, so restarting it doesn't raise false "server down" alerts.
- **Maintenance** (per target, 30 min – 24 h) and **Mute** hold notifications; **Pause all** for 1–24 h; **quiet hours** with "critical still comes through". Anything held is delivered when the hold ends if it is still a problem.
- An alert counts as notified only once a channel actually delivered it (a subscribed device, a running desktop app, ntfy, Telegram or a webhook), so problems raised before you set up a phone are delivered when you do.
- `HEARTBEAT_URL` pings a dead-man's switch after every cycle, so you hear about it if the monitor itself dies.

## Charts, reports and sharing

- **Metric charts** on every target's page, 24 hours or 7 days: response time, blocks behind, peers, uptime proof age, memory, disk, load, network traffic (30-minute averages).
- **Reports** (7, 30 or 90 days): uptime per day and target, critical incidents, critical time, average recovery time and block rewards received, with CSV downloads for uptime and incidents. Maintenance doesn't count against uptime. Rewards are counted, not summed in BDX.
- **Daily summary** (Settings → Daily summary): one message a day on every enabled channel, at the time you choose. It is skipped, not sent late, if the monitor was off for more than an hour after that time.
- **Public status page** at `/status` (off by default): only the names, type, state and 90-day uptime of targets you mark for it. No addresses, keys or alert details.
- **Read-only access** (Settings → Read-only access): a second password for people who may look but not change anything. RPC addresses, notes, devices and channel settings are hidden from them.
- **Weekly maintenance windows** (a target's Edit form): days, start time and length. Notifications are held during the window.
- **Tags** to filter the dashboard, and **Select** to change many targets at once: maintenance, mute, tags, status page, delete.
- **Snooze** an alert for 1 hour to 7 days. It comes back if it is still a problem, or at once if it gets worse.

Try it all with simulated data: `npm install && npm run demo`, then open the link it prints (http://127.0.0.1:8788).

## Security

- Single admin password (scrypt), 30-day `HttpOnly; SameSite=Strict; Secure` session cookie; login rate-limited per IP; "sign out all devices" rotates the session key.
- State-changing API calls require a custom header (CSRF protection); strict CSP, no inline scripts; everything rendered from node/RPC data is inserted as text.
- Agents authenticate with per-server random tokens (only a SHA-256 hash is stored; regenerate any time). Agents only *send* data; the monitor never runs commands on your servers.
- Secrets (Telegram bot token, ntfy token, webhook URL) are never sent back to the browser.
- Data files are mode 0600, see **Operations** for backups.
- Reset the password: stop the monitor, `npm run set-password -- 'new long password'`, start it.

## Operations

- **Health:** `GET /healthz` (no login) answers 200 while check cycles complete on time and data can be saved, otherwise 503. The Docker health check uses it.
- **Metrics:** set `METRICS_TOKEN`, then scrape `/metrics` with `Authorization: Bearer <token>`: status and uptime per target, open alerts, chain heights, cycle duration. The bundled Caddy config blocks it from the internet.
- **Data** in `DATA_DIR`: `config.json` (targets, settings, password hash, push keys; the previous version is kept as `config.json.bak` and used if the file is ever unreadable), `state.json` (alerts, events, last results), `history.json` (7-day history, saved every 5 minutes), `records.json` (90 days of daily uptime and rewards, incidents) and `metrics.json` (chart data, saved every 10 minutes). Everything is also saved on shutdown.
- **Backup:** `config.json` is the one you need. Without its VAPID keys every device has to enable push again. `docker compose cp monitor:/data ./backup` copies everything; it contains secrets, so store it safely.
- **Update:** `git pull && docker compose up -d --build`. Data is migrated automatically.
- **Disk full:** the monitor keeps running and alerting, raises "cannot save its data", and retries until it can.

## Configuration

| Env var | Default | |
|---|---|---|
| `PUBLIC_URL` | — | `https://…` address of the dashboard (notification links, Secure cookies) |
| `ADMIN_PASSWORD` | generated | initial password. A password changed in Settings stays in force until this value is changed, which then replaces it and signs out every device |
| `PORT` / `HOST` | `8787` / `0.0.0.0` | |
| `DATA_DIR` | `./data` | |
| `TRUST_PROXY` | `0` | set `1` behind a reverse proxy (client IP for rate limiting) |
| `VAPID_SUBJECT` | `mailto:admin@localhost` | contact for push services |
| `HEARTBEAT_URL` | — | dead-man's switch pinged every cycle |
| `TZ` | system (UTC in Docker) | time zone, e.g. `Europe/Berlin`, for quiet hours, daily summary, weekly maintenance and where a day starts in reports |
| `METRICS_TOKEN` | — | enables Prometheus metrics on `/metrics` with this bearer token |

Networks (RPC endpoints, uptime-proof limits, explorer per mainnet/testnet/devnet), thresholds, intervals and channels are set in the dashboard. Settings saved by v1.0 (single network) are migrated automatically.

## Development

```bash
npm install
npm test                 # checks, alert engine, failure modes, import parser, QR encoder and a full end-to-end run
ADMIN_PASSWORD=dev-password-1 npm start   # http://localhost:8787 (localhost counts as secure for push)
```

The end-to-end test starts fake mainnet and testnet beldexd nodes, an explorer, a BelNet DNS server, a webhook receiver and an HTTPS push endpoint, runs the real Python agent against the real server, decrypts the Web Push payloads with the device keys, and covers discovery, import/export, phone pairing and the desktop live-stream channel. The QR encoder is checked module-for-module against the `qrcode` package (dev dependency only).

Desktop app: `cd desktop && npm install && npm start` (Node 22+). `BDX_SERVER=… BDX_PASSWORD=… npm run smoke` signs in headlessly, waits for a tray status update and a test notification through the desktop channel, and exits 0.

Layout: `src/checks/*` (one file per target type, pure evaluation functions), `src/engine.js` (per-network scheduler, alert state machine, history, discovery), `src/notify/` (channels + Telegram commands), `src/server.js` (API, static, SSE, import/export, pairing), `src/delta.js` (incremental dashboard state), `src/metrics.js` (Prometheus), `src/records.js` (chart data, daily uptime, incidents, reports), `public/` (PWA; `importer.js` and `qr.js` are dependency-free modules), `agent/` (agent + installer), `desktop/` (Electron app), `deploy/` (installer, Caddy, systemd).

### Notes and limits

- **Next reward** is an estimate from the node's position in the reward queue (refreshed every 10 min).
- Exit-node health is checked locally by the agent (BelNet's own RPC is ZMQ on 127.0.0.1:1190 and would need native libraries); the DNS answer for `localhost.bdx` proves the router is up and has its identity.
- History: 7 days at 5-minute resolution per target.
