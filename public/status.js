/* Public status page. Reads one anonymous endpoint and refreshes every minute. */
import { dayStrip } from './charts.js';

const STATE = {
  operational: ['ok', '✓', 'Operational'], degraded: ['warn', '!', 'Degraded'], down: ['crit', '✕', 'Down'],
  maintenance: ['info', 'i', 'Maintenance'], unknown: ['unknown', '?', 'No data'],
};
const root = document.getElementById('status');
const h = (tag, cls, ...kids) => { const e = document.createElement(tag); if (cls) e.className = cls; e.append(...kids); return e; };
function badge(state, label) {
  const [cls, icon, text] = STATE[state] || STATE.unknown;
  return h('span', `status s-${cls}`, h('span', 'dot', icon), label || text);
}

async function load() {
  try {
    const res = await fetch('/api/public/status');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    document.title = d.title;
    const has = (s) => d.items.some((i) => i.state === s);
    const [state, line] = has('down') ? ['down', 'Some services are down'] : has('degraded') ? ['degraded', 'Some services are degraded']
      : has('unknown') ? ['unknown', 'Some services have no recent data'] : has('maintenance') ? ['maintenance', 'Planned maintenance in progress'] : ['operational', 'All services operational'];
    root.replaceChildren(h('h1', '', d.title),
      h('div', 'panel', d.items.length ? badge(state, line) : 'Nothing is published here yet.'),
      ...d.items.map((i) => h('div', 'panel',
        h('div', 'inline', h('b', 'grow', i.name), badge(i.state)),
        dayStrip(d.dates, i.daily),
        h('div', 'strip-axis', h('span', '', '90 days ago'), h('span', '', i.uptime == null ? '' : `${(i.uptime * 100).toFixed(2)}% uptime`), h('span', '', 'today')))),
      h('p', 'muted small', `Updated ${new Date(d.updatedAt).toLocaleString()}`));
  } catch {
    if (!root.querySelector('h1')) root.replaceChildren(h('div', 'empty', 'Status is not available right now. Retrying…'));
    else if (!root.querySelector('.stale')) root.prepend(h('div', 'banner warn stale', 'Could not refresh — the information below may be out of date.'));
  }
}
load();
setInterval(load, 60000);
