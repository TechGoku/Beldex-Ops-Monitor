# Changelog

## 1.3.0

Upgrading: replace the files and restart; data is migrated automatically. Things to know first:

- The bundled proxy now accepts TLS 1.3 only. Agents on hosts with OpenSSL older than 1.1.1 can no longer connect through it.
- New installs check every 5 minutes instead of every minute. An install upgraded from 1.2 keeps its saved interval (60 seconds); change it under Settings → Thresholds.
- The agent installer refuses a new install against a plain `http://` monitor address unless `--allow-http` is given.
- After the agent is updated, a testnet or devnet daemon running next to mainnet is reported too, so its health checks appear.
- An HTTP or explorer target on a public address that redirects to a private one is now reported as critical instead of followed.

### Security
- RPC endpoint passwords (`http://user:pass@host`) could reach read-only users and every notification channel through error messages and the network summary. They are removed everywhere, including from data saved by older versions.
- A read-only user could stop the monitor: signing out while a live-update connection had stopped reading made the next update end the whole process.
- The plain "Targets list" export contained the passwords of RPC endpoints, of the explorer address and of targets written as `http://user:password@host`. It no longer does, and it still imports. Use the encrypted backup to move credentials.
- Signing out now ends that session on the server (before, the cookie kept working for up to 30 days), closes its live stream at once, and turns off push notifications in that browser.
- A monitored site could redirect an HTTP or explorer check to an address inside the monitor's own network. Such a redirect is now reported as critical and not followed, unless the target itself is on a private address.
- A page built for it could keep the explorer check, and with it the whole monitor, busy for hours. Only the first 512 KB of a page are searched for the height.
- Agent reports are checked against the expected format before they are stored, and addresses inside them lose their `user:password@` part. A report with the wrong kind of value could break the dashboard page for that server.
- Read-only users no longer receive the explorer address with its credentials, nor the RPC node the network figures came from.
- The admin password can no longer be set to the read-only password, which made every read-only user an admin.
- A request body of `null`, a number or a string caused a server error on every endpoint, including the sign-in page.
- Text from monitored hosts can no longer ping `@everyone` on Discord or `<!channel>` on Slack.
- The agent no longer follows redirects when sending a report, so its token is never passed to another address.
- The agent, its installer and the desktop app warn before sending a token or password over plain `http://`; the desktop app asks for explicit confirmation.
- Agent installer: the token is no longer on the command line of its helper processes.
- Locking the app or signing out closes any open dialog and cancels what it was asking.

### Fixed
- HTTP and explorer checks follow redirects (up to 5) and judge the final page. Before, a redirect counted as healthy without its content being checked, or raised a false alert when expected text was set.
- "Check now" waits for a check cycle that is already running instead of returning at once.
- Telegram `/status` and `/alerts` stay within Telegram's message limit during a large outage.
- A target can no longer be renamed or re-addressed onto another one; two servers with one name were treated as one in export and restore.
- The dashboard no longer sends more and more requests to a monitor that is down: one retry, backing off to once a minute.
- The dashboard stays fast with hundreds of targets: a 500-target list redraws in about 60 ms instead of 2 s.
- Long disk, service and error names reported by agents no longer break the server page.
- A pairing link now works in a tab that already shows the sign-in page.
- Backup script: an existing destination directory keeps its permissions (it was made root-only, which broke shared directories such as `/tmp`).
- Installer: running it again never replaces the admin password; without a terminal it stops with a clear message instead of answering its own questions with yes; `--email` and `--heartbeat` given on a later run are applied; an installed Docker is never reinstalled; a failed switch to local mode puts the previous setup back.
- Agent installer: the new agent and settings are tested first and put in place only when the monitor accepts the test report, so a mistyped token no longer overwrites a working one.
- Agent: local daemons are found on the testnet (29091) and devnet (39091) RPC ports as well as mainnet, so a testnet-only masternode host no longer raises a false "Local beldexd not responding"; one unexpected value no longer drops a whole section of the report; a clock change cannot stall reports.
- Desktop app: a monitor address that redirects to another site opens in the browser instead of inside the app window; on macOS a start at login stays in the tray.
- Desktop app: an address that redirects is saved as the address that really answered (alerts and tray status were silently lost before); "start at login" on Linux survives paths with special characters; a "Can't reach your monitor" page replaces the blank window.
- The container check in the build workflow used a container name Docker refuses, so it had never run.

### Added
- **Slack bot**: alerts with Acknowledge and Snooze buttons, and a slash command (`status`, `alerts`, `ack`, `pause [min]`, `resume`, `check`, `help`), next to the existing Slack-format webhook. A signed request is accepted once.
- **Fingerprint and Face ID sign-in** (passkeys): Face ID, Touch ID, Android fingerprint or Windows Hello instead of typing the password, with an optional lock each time the app is opened. Needs the monitor on an `https://` address (or `localhost`).
- **Encrypted full backup**: export and restore everything, including channel credentials and agent tokens, protected by a passphrase (AES-256-GCM with a scrypt-derived key). Sign-in passwords are not included. Restore can merge into a monitor or replace its setup.
- **Standalone desktop mode**: the desktop app can run the monitor itself ("On this computer"), with nothing to host and no password, or connect to a monitor you host as before. Choose on first start or under **Monitor location…** in the tray menu. A standalone monitor answers its own computer only, so agents on other servers, phone pairing and Web Push need a hosted monitor.
- **Linux `.deb`** next to the AppImage: needs no FUSE and adds a menu entry.
- **Window lock on Linux**: "Require fingerprint to open" (with `fprintd`), from the tray menu or Settings → Sign-in and security, next to Touch ID on macOS.
- **Android app** (`android/`): asks for your monitor's address on first start, opens it as an app with background notifications, and can lock with fingerprint or face. The published APK is a debug build for trying it; see `android/README.md` for a signed build.
- Ring gauges for CPU load, memory, disk and uptime, and a status overview on the dashboard.
- One-command server install with up-front checks, a non-interactive mode and a local trial mode; `deploy/update.sh` and `deploy/backup.sh`.
- `/.well-known/assetlinks.json` for the Android app (`ANDROID_APP_PACKAGE`, `ANDROID_CERT_SHA256`).
- Releases: pushing a version tag builds the desktop apps and the Android APK and publishes them on GitHub with SHA-256 sums. The build also runs on `release/` branches, and shows failing tests where they can be read without signing in.
- `LICENSE` (MIT).

### Changed
- New dashboard design: light and dark themes, larger titles, grouped lists on phones and in Settings, a bottom tab bar on phones, sheets instead of browser pop-ups.
- New installs check every 5 minutes. Servers with an agent are still judged as each report arrives.
- Master node port tests are gentler: each node's storage and quorumnet ports are tested at most once every 5 minutes (`portProbeMin`), 8 nodes at a time. In between, the last result stands. "Check now" on a node tests it at once.
- The bundled proxy accepts TLS 1.3 only, so every connection can use the hybrid post-quantum key exchange that Caddy 2.10 and later offer. See "Post-quantum" in the README for what this does and does not cover.
- The agent reports the same version as the monitor and requires TLS 1.2 or newer.
- The monitor identifies itself to checked sites as `beldex-ops-monitor/<version>`.

## 1.2.0

Upgrading: replace the files and restart; data is migrated automatically. If `ADMIN_PASSWORD` is set, it applies once more on the first start; after that, a password changed in Settings is kept.

### Fixed
- A malformed URL such as `/%` stopped the whole monitor, without signing in.
- A full disk stopped the monitor. It now keeps alerting, says it cannot save, and retries.
- Restarting the monitor after more than 3 minutes raised false "server down" alerts for every agent.
- Deleting a target during its check could leave an alert that never cleared.
- With many agents reporting, saving and live updates could be postponed indefinitely.
- An alert could be sent twice when a channel was slow.
- A password changed in Settings was undone by `ADMIN_PASSWORD` at the next restart.
- One RPC endpoint reporting a wrong height made everything look behind. Endpoints that are down, on another network or lagging are now asked last.
- Dashboard and desktop app lost live updates for good if the proxy returned an error while the monitor restarted.
- The desktop tray icon stayed green when the monitor was unreachable.
- Agents with an interval over 3 minutes were reported as silent between reports.
- Re-running the agent installer with a new token kept the old one.
- Typing in the dashboard search lost focus on every update.
- A warning (such as a disk filling up) was counted as downtime. Uptime now drops only for critical problems; the 7-day figure adjusts as old records expire.

### Added
- Metric charts per target (24 hours / 7 days).
- Reports for 7, 30 or 90 days: daily uptime, incidents, recovery time, block rewards; CSV export.
- Daily summary notification, public status page, read-only access with its own password.
- Weekly maintenance windows, alert snooze, tags, and changes to many targets at once.
- `npm run demo`: the whole app with simulated data.
- `TZ` setting; the installer fills in the server's time zone.
- Digest notifications for outages; retries for ntfy, Telegram and webhooks.
- `/healthz`, optional Prometheus `/metrics`, "offline" banner in the dashboard.
- Automatic fallback to the previous `config.json` if it is unreadable.

### Changed
- The dashboard downloads only what changed instead of the full state.
- History is stored in its own file and written every 5 minutes instead of on every change.
- Behind a proxy, the client address is taken from the last `X-Forwarded-For` entry, which clients cannot forge.
- Containers run read-only without capabilities, with log rotation. The image uses Node 24.
