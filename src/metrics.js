import { SYSTEM_ID } from './engine.js';

const CODE = { unknown: -1, ok: 0, info: 1, warn: 2, crit: 3 };
const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labels = (o) => `{${Object.entries(o).map(([k, v]) => `${k}="${esc(v)}"`).join(',')}}`;

/** Prometheus text exposition of the current state. */
export function renderMetrics({ store, engine, version }) {
  const out = [];
  const metric = (name, help, rows) => {
    if (!rows.length) return;
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const [l, v] of rows) if (Number.isFinite(v)) out.push(`${name}${l ? labels(l) : ''} ${v}`);
  };
  const rt = store.runtime;
  const base = (t) => ({ id: t.id, name: t.name, type: t.type, network: t.network || '' });
  const alerts = Object.values(store.alerts);
  metric('bdxmon_info', 'Monitor version', [[{ version }, 1]]);
  metric('bdxmon_last_cycle_timestamp_seconds', 'When the last check cycle started', rt.lastCycle ? [[null, rt.lastCycle.at / 1000]] : []);
  metric('bdxmon_cycle_duration_seconds', 'Duration of the last check cycle', rt.lastCycle ? [[null, rt.lastCycle.ms / 1000]] : []);
  metric('bdxmon_network_height', 'Reference chain height', Object.entries(rt.refs).map(([n, r]) => [{ network: n }, r.height ?? NaN]));
  metric('bdxmon_target_status', 'Status: -1 unknown, 0 ok, 1 info, 2 warning, 3 critical',
    store.targets.map((t) => [base(t), CODE[rt.results[t.id]?.status] ?? -1]));
  metric('bdxmon_target_uptime_ratio', 'Share of healthy checks in the last 24 hours',
    store.targets.map((t) => [base(t), engine.uptime(t.id, Date.now() - 86400000) ?? NaN]));
  metric('bdxmon_open_alerts', 'Open alerts by severity',
    ['info', 'warn', 'crit'].map((s) => [{ severity: s }, alerts.filter((a) => a.severity === s).length]));
  metric('bdxmon_monitor_status', 'Status of the monitor itself', [[null, CODE[rt.results[SYSTEM_ID]?.status] ?? -1]]);
  return `${out.join('\n')}\n`;
}
