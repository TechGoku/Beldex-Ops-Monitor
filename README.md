# Beldex Ops Monitor

One self-hosted monitor for everything you run on Beldex — **masternodes, beldexd daemons, explorers, BelNet exit nodes and the servers under them — on mainnet, testnet and devnet at the same time**, with push notifications on your phone and desktop and controls in your hand (acknowledge, mute, maintenance windows, pause — from the dashboard, the notification itself, the tray icon, Slack or Telegram).

- **Web** — the dashboard, from any browser.
- **Mobile (Android, iOS)** — install the dashboard as an app (home screen icon, full screen, real push notifications even when closed), or build the Android app in `android/`. Pair a phone by scanning a QR code; sign in with Face ID or fingerprint.
- **Desktop (Windows, macOS, Linux)** — a native app with a tray icon that turns orange/red, native notifications, start at login. It can run the monitor itself, with nothing to host, or connect to one you host. Or install the web app from Chrome/Edge.
- **Easy setup** — one-command server install, a setup guide that finds all your masternodes from your wallet address, bulk import (CSV / JSON / plain lists), export, and a passphrase-encrypted full backup for moving to another server.

No third-party SaaS. One small Node service (one dependency, `web-push`), a Python agent that needs nothing but the standard library, the web app, an optional Electron desktop app and an optional Android app.

| Dashboard | Server page |
|---|---|
| ![Dashboard with the status overview, group tiles and target cards](docs/screenshots/dashboard-light.jpg) | ![Server page with ring gauges for CPU load, memory and disk](docs/screenshots/server-detail.jpg) |

![The same dashboard on a phone: overview, server page, settings and the dark theme](docs/screenshots/phone.jpg)

Light and dark themes follow the system (or pick one in Settings). The pictures show the built-in demo: `npm install && npm run demo`.

```
                ┌──────────────── your phone / desktop (installed PWA) ───────────────┐
                │   dashboard · Web Push · Acknowledge from the notification          │
                └───────────────▲──────────────────────────────────────▲──────────────┘
                                │ HTTPS                                │ push (VAPID, E2E encrypted)
 ┌──────────────────────────────┴──────────────────────────┐           │
 │ Beldex Ops Monitor  (Docker + Caddy, or systemd)        ├───────────┘  + ntfy / Telegram / Slack / Discord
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

HTTP and explorer checks follow up to five redirects and judge the page they end on. A redirect that leads from a public site into a private or loopback address is not followed and is reported as critical ("Redirects to a private address"); monitor the internal address directly, or set the expected status to the 3xx code, if that is what the site is meant to do.

Protocol numbers come from `Beldex-Coin/beldex` (`cryptonote_config.h`: 30 s blocks; uptime proofs hourly with 2h05m validity on mainnet, every 10 min with 21 min validity on testnet/devnet; RPC ports 19091 / 29091 / 39091). Default public RPC nodes are the ones the official apps ship with (mainnet: Master Node Monitor; testnet: the Flutter wallet).

## Networks: mainnet, testnet, devnet together

Every masternode, daemon and explorer has a network. Each network has its own RPC endpoints, reference height, network snapshot (size, majority versions, reward queue) and uptime-proof limits, so a testnet node is judged by testnet rules on the same dashboard. A network is polled when you enable it or when anything you monitor is on it; agents report which network their local `beldexd` is on and are compared against that network automatically. The top bar shows each network's height, and the dashboard gets a network filter as soon as you use more than one. Configure under **Settings → Networks** (devnet has no public node — add your own).

## Quick start

Run it on a **separate small VPS** from the nodes it watches — if it lives on a masternode and that box dies, nothing tells you. Point a domain at the VPS, then:

```bash
sudo ./deploy/install.sh      # asks for the domain, installs Docker if needed, starts it with HTTPS
```

It checks the server first (ports 80/443 free, Docker running, the domain's DNS pointing here), then prints the address and a generated admin password. Open it and follow **Setup guide**: pick networks → paste your wallet address to add all your masternodes → add the explorers with one click → add exit nodes/servers → scan the QR code with your phone. Moving from another monitor? Start with **Restore from a backup** instead.

| | |
|---|---|
| `sudo ./deploy/install.sh --domain monitor.example.com --email you@example.com --yes` | no questions asked (for automation); `--heartbeat URL` sets the dead-man's switch. Without a terminal (cron, cloud-init, `ssh` without `-t`) `--yes` is required: the installer stops rather than guess an answer |
| `sudo ./deploy/install.sh --local` | trial without a domain: no HTTPS proxy, dashboard on `127.0.0.1:8787` only (reach it through an SSH tunnel). Phone push and fingerprint sign-in need HTTPS, so they are off in this mode Agents on other servers cannot report to it; only an agent on the same server can, with `--url http://127.0.0.1:8787` |
| `sudo ./deploy/update.sh` | pull, rebuild, restart and wait until it reports healthy |
| `sudo ./deploy/backup.sh [DIR]` | copy the data volume to `./backups/` or `DIR` (contains secrets; mode 600). A directory that already exists keeps its permissions; a relative `DIR` is taken from where you run the command |

Running the installer again keeps your `.env` and password. Give `--email` or `--heartbeat` again to change just those. An empty `ADMIN_PASSWORD` in `.env` is left empty: the monitor keeps the password it has.

- If Docker is installed without `docker compose`, the installer names the package to add (`docker-compose-v2` for Ubuntu/Debian's `docker.io`, `docker-compose-plugin` for Docker's own packages) and stops. It never reinstalls an existing Docker.
- The DNS check asks this server's own resolver, so a line for the domain in `/etc/hosts` (common when the hostname is the domain) makes it report that address, such as 127.0.1.1. If in doubt: `dig +short monitor.example.com` from another machine.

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

Imported servers get fresh agent tokens, shown once with their install commands. **Export** (Settings or Import page) offers two files:

- **Targets list** — targets and non-secret settings as plain JSON. Passwords, bot tokens, webhook URLs and ntfy topics are not in it, and a password written into an address (`http://user:password@host`) is removed. The file still imports, into the same monitor without duplicates.
- **Full encrypted backup** — everything needed to rebuild the monitor elsewhere: targets with their agent tokens (agents reconnect without reinstalling), all settings, notification channel credentials and the push keys. It is encrypted with a passphrase you choose (at least 12 characters; AES-256-GCM with a key derived by scrypt). The sign-in passwords, passkeys and history are not included. Without the passphrase the file cannot be read by anyone, including you.

Importing an encrypted backup asks for the passphrase and whether to **merge** it into this monitor or **replace** this monitor's setup with it.

### One at a time

**Dashboard → + Add**

- **Masternodes** — choose the network, paste one or many pubkeys (one per line, optional name after the key). On the node: `beldexd print_mn_key`.
- **Explorer** — its URL (e.g. `https://explorer.beldex.io`). Height parsing works with the live theme and the repo template; a custom regex is available for other themes.
- **Exit node / MN host / explorer host** — add a **Server (agent)** with its role. You get a token and two commands to run on that server:

  ```bash
  curl -fsSL https://MONITOR/agent/install-agent.sh -o install-agent.sh   # read it first
  sudo bash install-agent.sh --url https://MONITOR --token <TOKEN> --role exitnode
  ```

  The installer checks that it can reach the monitor, puts `beldex-agent` in `/usr/local/bin`, runs it as an **unprivileged** `beldex-agent` user under a sandboxed systemd unit, sends a test report, and enables it. A new install against a plain `http://` address is refused unless you add `--allow-http`, because the token would travel unencrypted. It auto-detects `beldex*`, `belnet*` and `*storage-server*` units (including `beldex-node@N` multi-MN templates). Options: `--services "nginx.service"`, `--containers "belnet-exit"` (dockerised exit nodes; this adds the agent user to the `docker` group, which is root-equivalent on that host), `--interval 60` (10–3600). Config lives in `/etc/beldex-agent.json` (see `agent/agent.conf.example.json`); `beldex-agent --print` shows exactly what would be sent.

  Nothing on the server is replaced until the monitor has accepted a test report made with the new agent and settings; a wrong token leaves a working agent as it was. Run the installer again with a new `--token` or `--url` at any time. `--role`, `--services`, `--containers` and `--interval` given again replace those settings; the rest of `/etc/beldex-agent.json` is kept. `--force` starts from a new file and keeps the old one as `/etc/beldex-agent.json.bak`.

  - The token is part of the command you paste, so it is visible in the process list while the installer runs and stays in shell history and sudo's log. Regenerate it on the server's page if that matters.
  - With `"beldexd_rpc": "auto"` the agent reports every beldexd that answers on 127.0.0.1:19091 (mainnet), 29091 (testnet) or 39091 (devnet). To be alerted when one of several stops, list them: `"beldexd_rpc": ["http://127.0.0.1:19091", "http://127.0.0.1:29091"]`.
  - The agent's service runs with `ProtectHome=yes`, so a file system mounted under `/home` or `/root` is hidden from it and is not in the disk check. If your chain data is on its own disk there: `systemctl edit beldex-agent`, add `[Service]` and `ProtectHome=read-only`, then restart.

  If the agent finds a registered master node on its local beldexd, the server page offers **Track this masternode**.

- **Better reachability data:** public RPC nodes don't return storage-server / BelNet reachability for other nodes. Put one of *your own* masternode daemons first under **Settings → Chain data sources** (expose its RPC to the monitor's IP only) and those results appear.

## Apps

### Mobile (Android, iOS) — the installed web app

The dashboard is a Progressive Web App: installed, it gets its own icon in the app drawer / home screen, opens full screen, and receives **real push notifications while closed** (Android installs it as a WebAPK; iOS 16.4+ as a Home Screen app). To set up a phone without typing passwords: **Settings → Your devices → Show pairing QR code** on your computer, scan it with the phone, and the welcome screen walks it through *Install* and *Enable notifications*. Codes work once and expire after 10 minutes.

### Android app

`android/` is an Android app that wraps the same dashboard (a Trusted Web Activity, so Chrome's background push keeps working). It asks for your monitor's address on first start, and can lock with fingerprint or face. Build it yourself, or take the debug APK attached to a release for a quick try:

```bash
cd android && ./gradlew assembleDebug        # JDK 17+ and the Android SDK; see android/README.md
```

Two things depend on your own domain and signing key, and are explained in `android/README.md`: the app shows the browser's address bar until the monitor vouches for it (`ANDROID_CERT_SHA256`, served at `/.well-known/assetlinks.json`), and notifications appear under the app's name only in a build made for your domain (`-PmonitorHost=`). There is no iOS app; on iPhone and iPad use the installed web app above.

### Desktop (Windows, macOS, Linux)

`desktop/` is an Electron app that shows a monitor's dashboard in a window that lives in the tray — icon green / orange / red / grey by overall status, the latest alerts and *Pause / Resume / Check now / Start at login* in its menu, native notifications (critical ones stay on screen) that open the right node when clicked, close-to-tray. On first start it asks where the monitor runs; change it later with **Monitor location…** in the tray menu.

**On this computer (standalone).** The app runs the monitor itself: nothing to install or host, and no password. Add your nodes and you are done.

- Checks run while the app is running. Closing the window keeps it going in the tray; **Quit** stops monitoring. Turn on **Start at login** so it comes back after a restart.
- While it monitors, the app asks the system not to go to sleep on its own (the screen may still turn off). A computer that is suspended, shut down or has its lid closed checks nothing.
- The monitor listens on this computer only (`127.0.0.1` and `::1`, port 8787 or another free one) and answers only when it is addressed as `localhost`. Servers elsewhere cannot send agent reports to it, and a phone cannot open it, be paired with it or get its Web Push. For alerts on your phone use Slack, Telegram, ntfy or a webhook.
- Its data is in the app's data folder, under `monitor/`: `~/.config/Beldex Ops Monitor/monitor` on Linux, `~/Library/Application Support/Beldex Ops Monitor/monitor` on macOS, `%APPDATA%\Beldex Ops Monitor\monitor` on Windows. Uninstalling the app leaves it there.
- If the app is killed or the computer loses power, the last moments are not saved (up to 10 s of alert state, 5 min of history, 10 min of charts). Settings and targets are saved at once.

**On a server I host.** Enter the address of a monitor that runs around the clock and sign in. Agents, Web Push and phone pairing work there. It receives alerts over the monitor's live stream, so it needs no push service; **Settings → Desktop app** toggles it and sends a test. A plain `http://` address needs an explicit confirmation, and a "Can't reach your monitor" page retries by itself.

**Moving between the two.** Switching keeps the monitor on this computer on disk; it continues if you switch back. To take your setup along, save a backup under **Settings → Backup and restore** before switching and restore it on the other side.

**Window lock.** **Require Touch ID to open** (macOS) or **Require fingerprint to open** (Linux, with `fprintd` and at least one enrolled finger) keeps the window closed until the check succeeds; alerts keep arriving. Turn it on from the tray menu or under Settings → Sign-in and security → Desktop app lock; turning it on or off needs a successful check. It is a privacy screen, not encryption. If the reader breaks: quit the app, open `config.json` in the app's data folder (`~/.config/Beldex Ops Monitor/config.json` on Linux), remove the line with `"requireFingerprint"` (`"requireTouchID"` on macOS) and start the app again. The app shows these steps whenever it cannot ask the reader. Windows has no window lock; use the passkey sign-in there.

**Linux packages.** `sudo apt install ./Beldex-Ops-Monitor-<version>-linux-amd64.deb` installs to `/opt/Beldex Ops Monitor` with a menu entry and the command `beldex-ops-desktop`; remove with `sudo apt remove beldex-ops-desktop`. The AppImage needs FUSE 2 (`libfuse2t64` on Ubuntu 24.04) or `./Beldex-Ops-Monitor-*.AppImage --appimage-extract-and-run`.

Builds: push a tag (`v1.3.0`) and the **build** workflow (`.github/workflows/build.yml`) publishes a GitHub release with the Windows installer, the macOS `.dmg` (Intel and Apple silicon), the Linux `AppImage` and `.deb`, the Android APK and their SHA-256 sums (a tag with a hyphen, such as `v1.3.0-rc.1`, becomes a pre-release). Running the workflow by hand gives the same files as artifacts. Locally (Node 22+): `npm install` in the repository root, then `cd desktop && npm install && npm run dist:linux` (or `dist:win` / `dist:mac` on those systems). The builds are unsigned — Windows SmartScreen and macOS Gatekeeper will ask once; add signing secrets to the workflow to sign them.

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
- **Slack bot** — alerts as messages with **Acknowledge** and **Snooze 1 h** buttons, plus a slash command: `status`, `alerts`, `ack`, `pause 60`, `resume`, `check`, `help` (only obeyed in the configured channel). Setup: create a Slack app, add the `chat:write` scope, install it, invite it to your channel, and paste the bot token (`xoxb-…`) and the channel ID in Settings. For the buttons and the command, also paste the app's signing secret and set the slash command's Request URL to `https://MONITOR/api/slack/commands` and the Interactivity Request URL to `https://MONITOR/api/slack/actions`.
- **Telegram** — alerts plus commands from the chat: `/status` `/alerts` `/ack` `/pause 60` `/resume` `/check` (only answered in the configured chat id).
- **Webhook** — Discord, Slack/Mattermost or generic JSON.

### How alerting behaves

- Checks run **every 5 minutes** on a new install (Settings → Thresholds → Check interval; an install upgraded from 1.2 keeps its saved interval, which was 60 seconds). Servers with an agent are judged as each report arrives, every minute, whatever the interval. A shorter interval finds chain and website problems sooner and contacts other people's servers more often.
- A master node's storage and quorumnet ports are tested at most once every 5 minutes, 8 nodes at a time, however short the interval; **Check now** on a node tests it at once.
- A problem must show on **2 consecutive checks** before it alerts (configurable) — one-off network blips don't page you. With the 5-minute interval that means roughly 5 to 10 minutes after a problem starts; set it to 1 for the next check. Chain facts (decommissioned, unlocking) and silence detection alert at the next check without waiting for a second one.
- One notification when it starts, one if it **escalates** (warning → critical), one when it **recovers** (optional).
- Unacknowledged **critical** alerts repeat every 60 min (configurable).
- More than 5 messages at once (an outage) are combined into **one digest**, worst first, so chat rate limits don't swallow alerts. ntfy, Telegram and webhook deliveries are retried once after network errors, 5xx and rate limits.
- Time when the monitor itself was down doesn't count as agent silence, so restarting it doesn't raise false "server down" alerts.
- **Maintenance** (per target, 30 min – 24 h) and **Mute** hold notifications; **Pause all** for 1–24 h; **quiet hours** with "critical still comes through". Anything held is delivered when the hold ends if it is still a problem.
- An alert counts as notified only once a channel actually delivered it (a subscribed device, a running desktop app, ntfy, Telegram or a webhook), so problems raised before you set up a phone are delivered when you do.
- `HEARTBEAT_URL` pings a dead-man's switch after every check cycle, so you hear about it if the monitor itself dies. Give the switch a period longer than your check interval (with the default, expect a ping every 5 minutes).

## Charts, reports and sharing

- **Ring gauges** for CPU load, memory, disk and uptime on servers, and a status overview on the dashboard.
- **Metric charts** on every target's page, 24 hours or 7 days: response time, blocks behind, peers, uptime proof age, memory, disk, load, network traffic (30-minute averages).
- **Reports** (7, 30 or 90 days): uptime per day and target, critical incidents, critical time, average recovery time and block rewards received, with CSV downloads for uptime and incidents. Maintenance doesn't count against uptime. Rewards are counted, not summed in BDX.
- **Daily summary** (Settings → Daily summary): one message a day on every enabled channel, at the time you choose. It is skipped, not sent late, if the monitor was off for more than an hour after that time.
- **Public status page** at `/status` (off by default): only the names, type, state and 90-day uptime of targets you mark for it. No addresses, keys or alert details.
- **Read-only access** (Settings → Read-only access): a second password for people who may look but not change anything. Passwords inside addresses, the networks' RPC endpoints, notes, devices and channel settings are hidden from them; a daemon target's own address is shown without its password.
- **Weekly maintenance windows** (a target's Edit form): days, start time and length. Notifications are held during the window.
- **Tags** to filter the dashboard, and **Select** to change many targets at once: maintenance, mute, tags, status page, delete.
- **Snooze** an alert for 1 hour to 7 days. It comes back if it is still a problem, or at once if it gets worse.

Try it all with simulated data: `npm install && npm run demo`, then open the link it prints (http://127.0.0.1:8788).

## Security

- Single admin password (scrypt), 30-day `HttpOnly; SameSite=Strict` session cookie (`Secure` whenever `PUBLIC_URL` is https); login rate-limited per IP; signing out ends that session on the server, and "sign out all devices" rotates the session key.
- **Fingerprint / Face ID sign-in** (Settings → Sign-in and security): passkeys for Face ID, Touch ID, Android fingerprint or Windows Hello. The biometric never leaves the device; the monitor stores a public key. It needs the monitor on an `https://` address (or `localhost`), and the password remains as a fallback. An optional per-device lock asks for it each time the app is opened.
- State-changing API calls require a custom header (CSRF protection); strict CSP, no inline scripts; everything rendered from node/RPC data is inserted as text.
- Agents authenticate with per-server random tokens (only a SHA-256 hash is stored; regenerate any time). Agents only *send* data; the monitor never runs commands on your servers.
- Secrets (Slack and Telegram bot tokens, the Slack signing secret, ntfy token, webhook URL) are never sent back to the browser, and RPC endpoint passwords are removed from every message, alert and log line. Slack's requests to the monitor are verified by their signature.
- Data files are mode 0600, see **Operations** for backups.
- Reset the password: stop the monitor, `npm run set-password -- 'new long password'`, start it.

### Post-quantum

What is protected against an attacker who records traffic today and gets a quantum computer later, and what is not:

| | |
|---|---|
| **Dashboard, API, agent reports** | The bundled proxy accepts TLS 1.3 only, and Caddy 2.10 and later offer the hybrid post-quantum key exchange (X25519MLKEM768) by default. A connection uses it when the client supports it too: current Chrome, Edge, Firefox and Safari, the desktop app, and agents whose system has OpenSSL 3.5 or newer (the agent logs its TLS library at start). Older clients still connect, with classical key exchange. Check your server: `openssl s_client -connect MONITOR:443 -groups X25519MLKEM768` (OpenSSL 3.5+) should print `Negotiated TLS1.3 group: X25519MLKEM768`. |
| **Encrypted backup** | AES-256-GCM with a scrypt-derived key. No known quantum attack breaks this kind of encryption; its strength is the strength of your passphrase. |
| **Stored secrets, sessions, tokens** | Password hashes (scrypt), session signatures (HMAC-SHA-256) and random tokens use symmetric cryptography only, which quantum computers do not break. Secrets in `DATA_DIR` are stored in files readable only by the service user, not encrypted. |
| **Web Push** | Not post-quantum: browsers fix its encryption to P-256. Pushes carry the alert title and text, nothing else. |
| **Fingerprint / Face ID sign-in** | Not post-quantum: no phone or computer offers a post-quantum passkey yet. This concerns signing in, not the secrecy of recorded data. |
| **Public RPC nodes** | The default Beldex RPC nodes are plain `http://`: chain data from them is neither encrypted nor authenticated. Use your own node over https or a private network for data you rely on. |
| **Slack, Telegram, ntfy, webhooks** | Protected by whatever those services negotiate with the monitor's outgoing connections (Node 24 offers the hybrid key exchange). |

## Operations

- **Health:** `GET /healthz` (no login) answers 200 while check cycles complete on time and data can be saved, otherwise 503. The Docker health check uses it.
- **Metrics:** set `METRICS_TOKEN`, then scrape `/metrics` with `Authorization: Bearer <token>`: status and uptime per target, open alerts, chain heights, cycle duration. The bundled Caddy config blocks it from the internet.
- **Data** in `DATA_DIR`: `config.json` (targets, settings, password hash, push keys; the previous version is kept as `config.json.bak` and used if the file is ever unreadable), `state.json` (alerts, events, last results), `history.json` (7-day history, saved every 5 minutes), `records.json` (90 days of daily uptime and rewards, incidents) and `metrics.json` (chart data, saved every 10 minutes). Everything is also saved on shutdown.
- **Backup:** `config.json` is the one you need. Without its VAPID keys every device has to enable push again. `docker compose cp monitor:/data ./backup` copies everything; it contains secrets, so store it safely.
- **Update:** `sudo ./deploy/update.sh`, or by hand `git pull && docker compose pull caddy && docker compose up -d --build`. Data is migrated automatically.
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
| `HEARTBEAT_URL` | — | dead-man's switch pinged after every check cycle (every 5 minutes by default) |
| `TZ` | system (UTC in Docker) | time zone, e.g. `Europe/Berlin`, for quiet hours, daily summary, weekly maintenance and where a day starts in reports |
| `METRICS_TOKEN` | — | enables Prometheus metrics on `/metrics` with this bearer token |
| `COOKIE_SECURE` | on when `PUBLIC_URL` is https | force the `Secure` flag on the session cookie |
| `ANDROID_APP_PACKAGE` | `io.beldex.opsmonitor` | package name of your Android app build |
| `ANDROID_CERT_SHA256` | — | SHA-256 fingerprint(s) of the key your Android app is signed with; enables `/.well-known/assetlinks.json` |

Networks (RPC endpoints, uptime-proof limits, explorer per mainnet/testnet/devnet), thresholds, intervals and channels are set in the dashboard. Settings saved by v1.0 (single network) are migrated automatically.

## Development

```bash
npm install
npm test                 # checks, alert engine, failure modes, Slack, backup, passkeys, import parser, QR encoder and a full end-to-end run
ADMIN_PASSWORD=dev-password-1 npm start   # http://localhost:8787 (localhost counts as secure for push)
```

The end-to-end test starts fake mainnet and testnet beldexd nodes, an explorer, a BelNet DNS server, a webhook receiver and an HTTPS push endpoint, runs the real Python agent against the real server, decrypts the Web Push payloads with the device keys, and covers discovery, import/export, phone pairing and the desktop live-stream channel. The QR encoder is checked module-for-module against the `qrcode` package (dev dependency only).

Desktop app: `npm install` in the repository root (the built-in monitor loads `web-push` from there in a checkout), then `cd desktop && npm install && npm start` (Node 22+). `npm run smoke:local` tests standalone mode, `npm test` the fingerprint and monitor-host code. `BDX_SERVER=… BDX_PASSWORD=… npm run smoke` signs in headlessly, waits for a tray status update and a test notification through the desktop channel, and exits 0.

Layout: `src/checks/*` (one file per target type, pure evaluation functions), `src/engine.js` (per-network scheduler, alert state machine, history, discovery), `src/notify/` (channels, Slack and Telegram commands), `src/server.js` (API, static, SSE, import/export, pairing, Slack endpoints, passkey routes), `src/backup.js` (encrypted backup), `src/webauthn.js` (passkey verification, no dependencies), `src/delta.js` (incremental dashboard state), `src/metrics.js` (Prometheus), `src/records.js` (chart data, daily uptime, incidents, reports), `public/` (the web app, no build step: `app.js` shell, router and app lock, `core.js` state and API, `views.js`, `manage.js`, `settings.js`, `ui.js` DOM helpers and sheets, `passkeys.js`, `charts.js`; `importer.js` and `qr.js` are dependency-free modules; the look follows `docs/design-reference.html`), `agent/` (agent + installer), `desktop/` (Electron app), `android/` (Android app), `deploy/` (installer, update and backup scripts, Caddy, systemd).

### Notes and limits

- **Next reward** is an estimate from the node's position in the reward queue (refreshed every 10 min).
- Exit-node health is checked locally by the agent (BelNet's own RPC is ZMQ on 127.0.0.1:1190 and would need native libraries); the DNS answer for `localhost.bdx` proves the router is up and has its identity.
- History: 7 days at 5-minute resolution per target.
