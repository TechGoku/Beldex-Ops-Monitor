/**
 * Long-term records: metric series (charts), daily uptime and rewards (90 days) and
 * closed incidents. The data lives on the store; these functions keep it bounded.
 */
import { dayKey } from './util.js';

const METRIC_BUCKET_MS = 30 * 60000;
const METRIC_BUCKETS = 7 * 48;
export const DAYS_KEPT = 90;
const INCIDENTS_KEPT = 2000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const maxDisk = (d) => (d.disks?.length ? Math.max(...d.disks.map((x) => num(x.pct) ?? 0)) : null);

/** Metrics per target type: [key, label, unit, read(data)]. Appending is safe; reordering is not. */
const METRICS = {
  masternode: [['proof', 'Uptime proof age', 'min', (d) => (num(d.proofAgeSec) == null ? null : d.proofAgeSec / 60)]],
  daemon: [['ms', 'Response time', 'ms', (d) => num(d.ms)], ['lag', 'Blocks behind', 'blocks', (d) => num(d.lag)],
    ['peers', 'Peers', '', (d) => (num(d.outgoing) == null ? null : d.outgoing + (num(d.incoming) ?? 0))]],
  explorer: [['ms', 'Response time', 'ms', (d) => num(d.ms)], ['lag', 'Blocks behind', 'blocks', (d) => num(d.lag)]],
  http: [['ms', 'Response time', 'ms', (d) => num(d.ms)]],
  tcp: [['ms', 'Connect time', 'ms', (d) => num(d.ms)]],
  server: [['mem', 'Memory used', '%', (d) => num(d.memPct)], ['disk', 'Fullest disk', '%', maxDisk],
    ['load', 'Load (5 min)', '', (d) => num(d.load?.[1])],
    ['net', 'Network traffic', 'MB/s', (d) => (num(d.net?.rxRate) == null ? null : (d.net.rxRate + (num(d.net.txRate) ?? 0)) / 1e6)]],
};

/** Rows are [bucketStart, samples, value, value, …]; values are running averages. */
export function recordMetrics(store, target, data, now) {
  const defs = METRICS[target.type];
  if (!defs) return;
  const values = defs.map(([, , , read]) => read(data || {}));
  if (values.every((v) => v == null)) return;
  const start = Math.floor(now / METRIC_BUCKET_MS) * METRIC_BUCKET_MS;
  const rows = (store.metrics[target.id] ||= []);
  let row = rows.at(-1);
  if (!row || row[0] !== start) {
    row = [start, 0, ...values.map(() => null)];
    rows.push(row);
    if (rows.length > METRIC_BUCKETS) rows.splice(0, rows.length - METRIC_BUCKETS);
  }
  row[1]++;
  values.forEach((v, i) => {
    if (v == null) return;
    const cur = row[i + 2];
    row[i + 2] = Math.round((cur == null ? v : cur + (v - cur) / row[1]) * 1000) / 1000;
  });
}

export function metricSeries(store, target) {
  const rows = store.metrics[target.id] || [];
  return (METRICS[target.type] || []).map(([key, label, unit], i) => ({
    key, label, unit, points: rows.map((r) => [r[0], r[i + 2] ?? null]),
  })).filter((s) => s.points.some(([, v]) => v != null));
}

function dayEntry(store, id, ts) {
  const days = (store.daily[id] ||= {});
  const key = dayKey(ts);
  if (!days[key]) {
    days[key] = [0, 0, 0]; // healthy checks, checks, rewards
    const keys = Object.keys(days).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - DAYS_KEPT))) delete days[k];
  }
  return days[key];
}

export function recordDay(store, id, healthy, now) {
  const d = dayEntry(store, id, now);
  if (healthy) d[0]++;
  d[1]++;
}

export function recordReward(store, id, now) { dayEntry(store, id, now)[2]++; }

/** First start with this version: derive daily uptime from the 7-day history. */
export function backfillDaily(store) {
  for (const [id, rows] of Object.entries(store.history)) {
    for (const [ts, worst, ok, total] of rows) {
      if (!total) continue;
      const d = dayEntry(store, id, ts);
      d[0] += worst < 3 ? total : ok; // older versions counted warnings as downtime
      d[1] += total;
    }
  }
}

export function recordIncident(store, alert, now) {
  if (alert.severity !== 'crit' && alert.severity !== 'warn') return;
  store.incidents.unshift({
    targetId: alert.targetId, targetName: alert.targetName, severity: alert.severity, message: alert.message, start: alert.since, end: now,
  });
  if (store.incidents.length > INCIDENTS_KEPT) store.incidents.length = INCIDENTS_KEPT;
}

/** Total length of possibly overlapping [start, end] intervals. */
export function coveredMs(intervals) {
  let total = 0;
  let until = -Infinity;
  for (const [a, b] of [...intervals].sort((x, y) => x[0] - y[0])) {
    if (b <= until) continue;
    total += b - Math.max(a, until);
    until = b;
  }
  return total;
}

/** The last `n` local calendar days, oldest first. */
export function lastDays(n, now) {
  const d = new Date(now);
  return Array.from({ length: n }, (_, i) => dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - (n - 1 - i), 12).getTime()));
}

export function buildReport(store, days, now) {
  const keys = lastDays(days, now);
  const d = new Date(now);
  const from = new Date(d.getFullYear(), d.getMonth(), d.getDate() - (days - 1)).getTime();
  const open = Object.values(store.alerts).filter((a) => ['crit', 'warn'].includes(a.severity)).map((a) => ({
    targetId: a.targetId, targetName: a.targetName, severity: a.severity, message: a.message, start: a.since, end: null,
  }));
  const incidents = [...open, ...store.incidents.filter((i) => i.end >= from)].sort((a, b) => b.start - a.start);
  const targets = store.targets.map((t) => {
    const rec = store.daily[t.id] || {};
    let ok = 0; let total = 0; let rewards = 0;
    const daily = keys.map((k) => {
      const [o, n, r] = rec[k] || [0, 0, 0];
      ok += o; total += n; rewards += r;
      return n ? Math.round((o / n) * 1e5) / 1e5 : null;
    });
    const crit = incidents.filter((i) => i.targetId === t.id && i.severity === 'crit');
    const closed = crit.filter((i) => i.end);
    return {
      id: t.id, name: t.name, type: t.type, network: t.network || null, tags: t.tags || [],
      uptime: total ? ok / total : null, daily, rewards: t.type === 'masternode' ? rewards : null,
      incidents: crit.length,
      downtimeSec: Math.round(coveredMs(crit.map((i) => [Math.max(i.start, from), i.end ?? now])) / 1000),
      avgRecoverySec: closed.length ? Math.round(closed.reduce((s, i) => s + i.end - i.start, 0) / closed.length / 1000) : null,
    };
  });
  return { days, from, dates: keys, targets, incidents: incidents.slice(0, 500) };
}

/** CSV cell; text that a spreadsheet would run as a formula is defused. */
function cell(v) {
  if (v == null) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function reportCsv(report, kind) {
  const iso = (ts) => (ts ? new Date(ts).toISOString() : '');
  const rows = kind === 'incidents'
    ? [['target', 'severity', 'message', 'start', 'end', 'duration_sec'],
      ...report.incidents.map((i) => [i.targetName, i.severity, i.message, iso(i.start), iso(i.end), i.end ? Math.round((i.end - i.start) / 1000) : ''])]
    : [['name', 'type', 'network', 'tags', 'uptime_pct', 'critical_incidents', 'downtime_sec', 'avg_recovery_sec', 'rewards', ...report.dates],
      ...report.targets.map((t) => [t.name, t.type, t.network, t.tags.join(';'), t.uptime == null ? '' : +(t.uptime * 100).toFixed(3),
        t.incidents, t.downtimeSec, t.avgRecoverySec, t.rewards, ...t.daily.map((x) => (x == null ? '' : +(x * 100).toFixed(2)))])];
  return `${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

const PUBLIC_STATE = { ok: 'operational', info: 'operational', warn: 'degraded', crit: 'down' };

/** What an anonymous visitor of the status page may see: chosen names and states, nothing else. */
export function publicStatus(store, now, inMaintenance) {
  const keys = lastDays(DAYS_KEPT, now);
  return {
    title: store.settings.statusPage.title || 'Service status',
    updatedAt: store.runtime.lastCycle?.at || now,
    dates: keys,
    items: store.targets.filter((t) => t.public).map((t) => {
      const rec = store.daily[t.id] || {};
      const daily = keys.map((k) => (rec[k]?.[1] ? Math.round((rec[k][0] / rec[k][1]) * 1e4) / 1e4 : null));
      const sum = keys.reduce((a, k) => [a[0] + (rec[k]?.[0] || 0), a[1] + (rec[k]?.[1] || 0)], [0, 0]);
      return {
        name: t.name, type: t.type,
        state: inMaintenance(t, now) ? 'maintenance' : PUBLIC_STATE[store.runtime.results[t.id]?.status] || 'unknown',
        uptime: sum[1] ? sum[0] / sum[1] : null, daily,
      };
    }),
  };
}
