# Changelog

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
