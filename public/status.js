/* Public status page. Reads one anonymous endpoint and refreshes every minute. */
import { dayStrip } from './charts.js';
import { el, put, badge, orb, glyph } from './ui.js';

const STATE = {
  operational: ['ok', 'Operational'], degraded: ['warn', 'Degraded'], down: ['crit', 'Down'],
  maintenance: ['info', 'Maintenance'], unknown: ['unknown', 'No data'],
};
const root = document.getElementById('status');
const stateBadge = (state) => { const [cls, text] = STATE[state] || STATE.unknown; return badge(cls, text); };
const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(v >= 0.99995 ? 0 : 2)}% uptime` : '');
let loaded = false;

async function load() {
  try {
    const res = await fetch('/api/public/status');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    const items = Array.isArray(d.items) ? d.items : [];
    const title = typeof d.title === 'string' && d.title ? d.title : 'Service status';
    document.title = title;
    const has = (s) => items.some((i) => i.state === s);
    const count = (s) => items.filter((i) => i.state === s).length;
    const [state, line] = has('down') ? ['down', 'Some services are down'] : has('degraded') ? ['degraded', 'Some services are degraded']
      : has('unknown') ? ['unknown', 'Some services have no recent data'] : has('maintenance') ? ['maintenance', 'Planned maintenance in progress'] : ['operational', 'All services operational'];
    const days = Array.isArray(d.dates) ? d.dates.length : 90;
    put(root,
      el('header', {}, el('img', { src: '/icons/icon.svg', alt: '', width: 40, height: 40 }), el('h1', {}, title)),
      items.length ? el('div', { class: 'card summary', role: 'status' }, orb((STATE[state] || STATE.unknown)[0], { size: 44 }),
        el('div', { class: 'grow' }, el('div', { class: 'headline' }, line),
          el('div', { class: 'muted small num' }, `${count('operational')} of ${items.length} operational`)))
        : el('div', { class: 'card empty' }, orb('unknown', { size: 56, name: 'eye-off' }), el('h2', {}, 'Nothing is published here yet')),
      items.length ? el('section', { class: 'sec' }, el('h2', { class: 'ghead' }, 'Services'), el('div', { class: 'group' }, items.map((i) => el('div', { class: 'svc' },
        el('div', { class: 'inline' }, el('span', { class: 'name' }, String(i.name ?? '')), stateBadge(i.state)),
        dayStrip(Array.isArray(d.dates) ? d.dates : [], Array.isArray(i.daily) ? i.daily : []),
        el('div', { class: 'strip-axis' }, el('span', {}, `${days} days ago`), el('span', {}, pct(i.uptime)), el('span', {}, 'today')))))) : null,
      el('p', { class: 'status-foot' }, `Updated ${new Date(d.updatedAt || Date.now()).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · refreshes every minute`));
    loaded = true;
  } catch {
    if (!loaded) {
      put(root, el('div', { class: 'card empty', role: 'alert' }, orb('unknown', { size: 56, name: 'wifi-off' }), el('h2', {}, 'Status is not available right now'), el('p', {}, 'This page keeps trying.')));
    } else if (!root.querySelector('.stale')) {
      root.prepend(el('div', { class: 'banner s-warn stale', role: 'status' }, glyph('warn', { size: 18 }), el('div', { class: 'grow msg' }, 'Could not refresh — the information below may be out of date.')));
    }
  }
}
load();
setInterval(load, 60000);
