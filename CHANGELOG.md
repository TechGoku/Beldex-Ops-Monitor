# Changelog

## 1.3.0

Upgrading: replace the files and restart; data is migrated automatically. Two things to check first:
the bundled proxy now accepts TLS 1.3 only (agents on hosts with OpenSSL older than 1.1.1 can no longer
connect), and the agent installer refuses a new install against a plain `http://` monitor address unless
`--allow-http` is given.

### Security
- RPC endpoint passwords (`http://user:pass@host`) could reach read-only viewers and every notification channel through error messages when all endpoints failed, and through the network summary. They are now removed everywhere, including from messages saved by older versions.
- Signing out now ends that session on the server (before, the cookie kept working for up to 30 days) and closes its live stream at once.
- Agent reports are checked against the expected format before they are stored. A report with the wrong kind of value could break the dashboard page for that server.
- A request body of `null`, a number or a string caused a server error on every endpoint, including the sign-in page. It now gets a normal error.
- Text from monitored hosts can no longer ping `@everyone` on Discord or `<!channel>` on Slack.
- The agent no longer follows redirects when sending a report, so its token is never passed to another address.
- The agent, its installer and the desktop app warn before sending a token or password over plain `http://`; the desktop app asks for explicit confirmation.

### Fixed
- HTTP and explorer checks follow redirects (up to 5) and judge the final page. Before, a redirect counted as healthy without its content being checked, or raised a false alert when expected text was set.
- "Check now" waits for a check cycle that is already running instead of returning at once.
- An oversized request is answered with a readable error instead of a dropped connection.
- Telegram `/status` and `/alerts` stay within Telegram's message limit during a large outage.
- Agent: one unexpected value no longer drops a whole section of the report; a clock change cannot stall reports; containers show "docker unavailable" rather than "missing" when Docker cannot be reached.
- Agent installer: a failed download can no longer replace a working agent; works without `sudo`.
- Desktop app: an address that redirects is saved as the address that really answered (alerts and tray status were silently lost before); "start at login" on Linux survives paths with special characters and a moved AppImage; a "Can't reach your monitor" page replaces the blank window.

### Added
- **Slack bot**: alerts with Acknowledge and Snooze buttons, and a slash command (`status`, `alerts`, `ack`, `pause [min]`, `resume`, `check`, `help`), next to the existing Slack-format webhook.
- **Fingerprint and Face ID sign-in** (passkeys): Face ID, Touch ID, Android fingerprint or Windows Hello instead of typing the password, with an optional lock each time the app is opened. Needs the monitor on an `https://` address.
- **Encrypted full backup**: export and restore everything, including channel credentials and agent tokens, protected by a passphrase (AES-256-GCM with a scrypt-derived key). Sign-in passwords are not included. The plain export without secrets is unchanged.
- **Android app** (`android/`): asks for your monitor's address on first start, opens it as a full app with background notifications, and can lock with fingerprint or face.
- Ring gauges for CPU load, memory, disk and uptime, and a status overview on the dashboard.
- One-command server install with up-front checks, a non-interactive mode and a local trial mode; `deploy/update.sh` and `deploy/backup.sh`.
- macOS desktop app: optional "Require Touch ID to open".
- `/.well-known/assetlinks.json` for the Android app (`ANDROID_APP_PACKAGE`, `ANDROID_CERT_SHA256`).
- Releases: pushing a version tag builds the desktop apps and the Android APK and publishes them on GitHub.
- `LICENSE` (MIT).

### Changed
- New dashboard design: light and dark themes, larger titles, grouped lists on phones and in Settings, a bottom tab bar on phones, sheets instead of browser pop-ups.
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
