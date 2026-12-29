/* Beldex Ops Monitor — monitoring views: dashboard, alerts, events, target detail, reports. */
import {
  el, $, put, morphChildren, badge, glyph, icon, orb, toast, act, confirmSheet, promptSheet, actionSheet, lazyTip,
  num, dur, ago, bytes, rate, millis, uptimePct, short, clock, when, dayLabel, isoTime, dateOnly, fixed, txt, toNum, arr, obj, plural, DASH,
} from './ui.js';
import { timeChart, dayStrip, ring, gauge, donut } from './charts.js';
import { NETWORKS } from './importer.js';
import {
  S, api, refresh, render, isAdmin, remember, pause, desktop, localOnly,
  NET_LABEL, netOf, RANK, TYPE_LABEL, GROUPS, groupOf, typeLine, statusOf, targetHref,
  pageHead, section, sectionWith, group, card, foot, seg, banner, emptyState, skeleton, copyBtn, toggle,
  alertRow, ackText, ackButtons, sevWord, installButton, isStandalone, enablePush,
} from './core.js';
import { agentSetupPanel, setupProgress } from './manage.js';

const narrow = window.matchMedia('(max-width: 640px)');
const onNarrow = () => { if (S.authed && S.data) render(); };
if (narrow.addEventListener) narrow.addEventListener('change', onNarrow); else narrow.addListener?.(onNarrow);

const healthy = (t) => ['ok', 'info'].includes(statusOf(t));
const STATE_WORD = { ok: 'healthy', warn: 'warning', crit: 'critical', unknown: 'no data', info: 'healthy' };

// ------------------------------------------------------------------ status strip

const CODE_LABEL = { '-1': 'Unknown', 0: 'OK', 1: 'OK (info)', 2: 'Warning', 3: 'Critical' };

const HALF_HOUR = 30 * 60000;

/** 288 five-minute buckets -> 48 half-hour cells showing the worst status. */
export function strip(timeline, big = false) {
  const cells = [];
  const tl = arr(timeline);
  let bad = 0; let warn = 0; let known = 0;
  for (let i = 0; i < 48; i++) {
    const slice = tl.slice(i * 6, i * 6 + 6).filter((c) => c > -2);
    const code = slice.length ? Math.max(...slice) : null;
    if (code != null) known++;
    if (code === 3) bad++; else if (code === 2) warn++;
    cells.push(el('span', { class: `cell${code == null ? '' : ` c${code}`}` }));
  }
  const label = !known ? 'Status over the last 24 hours: no data yet'
    : `Status over the last 24 hours: ${bad ? `${bad} half-hours critical` : 'no critical periods'}${warn ? `, ${warn} with warnings` : ''}`;
  // data-end: the time the last cell ends at; the cells' tooltips are worked out from it.
  return el('div', { class: `strip${big ? ' big' : ''}`, role: 'img', 'aria-label': label, 'data-end': Date.now() }, cells);
}
// A cell's time span is only put into words while the pointer is on it: with 48 cells a strip
// and a strip on every card, writing them all out on each redraw took most of the drawing time.
lazyTip('.strip > .cell', (cell) => {
  const row = cell.parentNode;
  const end = Number(row.dataset.end) - (row.children.length - 1 - Array.prototype.indexOf.call(row.children, cell)) * HALF_HOUR;
  const code = /(?:^|\s)c(-?\d+)(?:\s|$)/.exec(cell.className)?.[1];
  return `${clock(end - HALF_HOUR)}–${clock(end)} · ${code == null ? 'No data' : CODE_LABEL[code] || 'Unknown'}`;
});

// ------------------------------------------------------------------ resource gauges (server targets)

/** CPU, memory and disk facts of a server as gauge descriptions; bad values are left out. */
function serverGauges(d, th) {
  const out = [];
  const load = arr(d.load).map(toNum);
  const cpus = toNum(d.cpus);
  const l5 = load[1] ?? load[0] ?? null;
  if (l5 != null && cpus > 0) {
    const per = l5 / cpus;
    const st = toNum(th.loadWarnPerCpu) != null && per >= th.loadWarnPerCpu ? 'warn' : 'ok';
    out.push({ key: 'cpu', title: 'CPU load', value: Math.min(100, per * 100), status: st, detail: `${fixed(l5, 2)} on ${plural(cpus, 'CPU')}` });
  }
  const mem = toNum(d.memPct);
  if (mem != null) {
    const total = toNum(obj(d.mem).total);
    out.push({ key: 'mem', title: 'Memory', value: mem, status: toNum(th.memWarnPct) != null && mem >= th.memWarnPct ? 'warn' : 'ok', detail: total ? `${bytes((total * mem) / 100)} of ${bytes(total)}` : 'used' });
  }
  for (const x of arr(d.disks)) {
    const pct = toNum(obj(x).pct);
    if (pct == null) continue;
    const st = toNum(th.diskCritPct) != null && pct >= th.diskCritPct ? 'crit' : toNum(th.diskWarnPct) != null && pct >= th.diskWarnPct ? 'warn' : 'ok';
    out.push({ key: `disk:${txt(x.mount, '?')}`, disk: true, title: `Disk ${txt(x.mount, '?')}`, value: pct, status: st, detail: toNum(x.free) != null ? `${bytes(x.free)} free of ${bytes(x.total)}` : 'used' });
  }
  return out;
}
const gaugeLabel = (g) => `${g.title} ${Math.round(g.value)}% used, ${STATE_WORD[g.status]}`;
const worstGauge = (list) => list.reduce((w, g) => (!w || RANK[g.status] > RANK[w.status] || (g.status === w.status && g.value > w.value) ? g : w), null);
const gaugeNode = (g, size = 92) => gauge({
  title: g.title, detail: g.detail, value: g.value, status: g.status, size, center: g.center, sub: g.sub, label: g.label || gaugeLabel(g),
  extra: g.status === 'ok' ? null : badge(g.status, g.status === 'crit' ? 'Critical' : 'High'),
});

// ------------------------------------------------------------------ dashboard

const inNet = (t) => S.net === 'all' || netOf(t) === S.net || (netOf(t) === null && S.net === 'mainnet');
function visibleTargets() {
  const q = S.search.trim().toLowerCase();
  return S.data.targets
    .filter((t) => S.filter === 'all' || groupOf(t) === S.filter)
    .filter(inNet)
    .filter((t) => !S.problemsOnly || ['crit', 'warn', 'unknown'].includes(statusOf(t)))
    .filter((t) => !S.tag || arr(t.tags).includes(S.tag))
    .filter((t) => !q || [t.name, t.pubkey, t.url, t.host, ...arr(t.tags)].some((x) => String(x || '').toLowerCase().includes(q)));
}
const listMode = () => narrow.matches || S.layout === 'list' || (S.layout === 'auto' && S.data.targets.length > 60);

function setFilter(g) { S.filter = g; remember('filter', g); S.showAll = false; render(); }

export function chainLine() {
  const d = S.data;
  const nets = d.activeNetworks?.length ? d.activeNetworks : ['mainnet'];
  return nets.map((n) => el('span', {}, `${NET_LABEL[n] || n} `, el('b', {}, num(d.refs?.[n]?.height)),
    nets.length === 1 && d.networks?.[n] ? ` · ${num(d.networks[n].active)} active MNs` : null));
}

function summaryCard() {
  const d = S.data;
  const c = { crit: 0, warn: 0, unknown: 0, ok: 0 };
  for (const t of d.targets) c[healthy(t) ? 'ok' : statusOf(t)]++;
  const attention = c.crit + c.warn + c.unknown;
  const worst = c.crit ? 'crit' : c.warn ? 'warn' : c.unknown ? 'unknown' : 'ok';
  const urgent = d.alerts.filter((a) => !a.acked && (a.severity === 'crit' || a.severity === 'warn'))
    .sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.since - b.since);
  const line = urgent.length ? urgent.slice(0, 2).map((a) => `${a.targetName}: ${a.message}`).join(' · ') + (urgent.length > 2 ? ` · +${urgent.length - 2} more` : '')
    : attention ? (c.unknown === attention ? 'Waiting for data from some targets' : 'Problems are being confirmed by the next check')
      : `Every check passed${d.lastCycle?.at ? ` · last cycle ${ago(d.lastCycle.at)}` : ''}`;
  const headline = !attention ? 'All systems healthy' : `${num(attention)} ${attention === 1 ? 'needs' : 'need'} attention`;
  const parts = [['crit', 'critical'], ['warn', c.warn === 1 ? 'warning' : 'warnings'], ['unknown', 'no data'], ['ok', 'healthy']].filter(([k]) => c[k] || k === 'ok');
  const showProblems = () => { S.problemsOnly = true; remember('problemsOnly', '1'); S.filter = 'all'; remember('filter', 'all'); render(); };
  return el('div', { class: 'card summary', 'aria-label': 'Overall state' },
    donut({
      size: 64, center: d.targets.length, sub: d.targets.length === 1 ? 'target' : 'targets', segments: [{ value: c.ok, status: 'ok' }, { value: c.warn, status: 'warn' }, { value: c.crit, status: 'crit' }, { value: c.unknown, status: 'unknown' }],
      label: `${d.targets.length} targets: ${parts.map(([k, w]) => `${c[k]} ${w}`).join(', ')}`,
    }),
    el('div', { class: 'grow' },
      el('div', { class: 'headline' }, headline, worst === 'ok' ? null : el('span', { class: 'sr-only' }, ` (${sevWord(worst)})`)),
      el('div', { class: 'muted small worst' }, line),
      el('div', { class: 'muted small counts num' }, parts.map(([k, w]) => `${c[k]} ${w}`).join(' · '))),
    el('div', { class: 'pills' }, parts.map(([k, w]) => (k === 'ok' ? badge('ok', `${num(c.ok)} ${w}`, { large: true })
      : el('button', { type: 'button', class: `pill large s-${k}`, title: 'Show only problems', onclick: showProblems }, glyph(k, { size: 15 }), el('span', {}, `${num(c[k])} ${w}`))))));
}

export function dashboardView() {
  const d = S.data;
  const frag = el('div', { class: 'page' });
  const total = d.targets.length;

  const search = el('input', { type: 'search', id: 'search', placeholder: 'Search', value: S.search, 'aria-label': 'Search targets by name, tag, key or address', autocomplete: 'off', enterkeyhint: 'search' });
  search.addEventListener('input', () => { S.search = search.value; S.showAll = false; renderCards(); });
  frag.append(pageHead({
    title: 'Dashboard',
    sub: total ? `${plural(total, 'target')} · updated ${ago(S.lastOk)}` : 'Nothing monitored yet',
    actions: total ? [
      el('div', { class: 'search' }, icon('search', { size: 16 }), search, el('kbd', { 'aria-hidden': 'true' }, '/')),
      isAdmin() ? el('a', { class: 'btn primary desktop-only', href: '#/add' }, icon('plus', { size: 16, stroke: 2.4 }), 'Add') : null,
    ] : null,
  }));
  frag.append(...banners());

  if (!total) {
    frag.append(el('div', { class: 'card' }, emptyState({
      status: 'info', iconName: 'pulse', title: 'Nothing monitored yet',
      text: isAdmin() ? 'The setup guide finds your masternodes from your wallet address, adds your explorers and servers, and connects your phone. It takes a few minutes and every step can be skipped.'
        : 'Nothing has been added to this monitor yet.',
      actions: isAdmin() ? [
        el('a', { class: 'btn primary', href: '#/setup' }, 'Start setup'),
        el('a', { class: 'btn', href: '#/import' }, 'Restore a backup or import'),
        el('a', { class: 'btn', href: '#/add' }, 'Add one by one')] : null,
    })));
    return frag;
  }

  frag.append(summaryCard(), el('div', { class: 'chainline' }, chainLine()));
  if (isAdmin()) { const p = setupProgress(); if (p) frag.append(p); }

  const urgent = d.alerts.filter((a) => !a.acked && (a.severity === 'crit' || a.severity === 'warn'))
    .sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.since - b.since);
  if (urgent.length) {
    frag.append(sectionWith(`Open alerts · ${urgent.length}`,
      el('a', { class: 'btn small plain', href: '#/alerts' }, 'All alerts'),
      group(urgent.slice(0, 3).map((a) => alertRow(a)))));
  }

  // Group tiles double as the type filter.
  const tiles = el('div', { class: 'tiles groups' });
  for (const [g, label] of GROUPS) {
    const ts = d.targets.filter((t) => groupOf(t) === g && inNet(t));
    if (!ts.length) continue;
    const ok = ts.filter(healthy).length;
    const worst = ts.map(statusOf).sort((a, b) => RANK[b] - RANK[a])[0];
    const fine = ['ok', 'info'].includes(worst);
    tiles.append(el('button', {
      class: 'card tile', type: 'button', 'aria-pressed': String(S.filter === g), 'aria-label': `${label}: ${ok} of ${ts.length} healthy. Show only ${label.toLowerCase()}.`,
      onclick: () => setFilter(S.filter === g ? 'all' : g),
    },
    el('div', { class: 'muted small' }, label),
    el('div', { class: 'fig' }, num(ok), el('span', {}, ` / ${num(ts.length)}`)),
    badge(fine ? 'ok' : worst, fine ? 'All good' : null)));
  }
  frag.append(tiles);

  const present = GROUPS.filter(([g]) => d.targets.some((t) => groupOf(t) === g));
  if (S.filter !== 'all' && !present.some(([g]) => g === S.filter)) S.filter = 'all';
  const usedNets = NETWORKS.filter((n) => d.targets.some((t) => netOf(t) === n));
  if (S.net !== 'all' && !usedNets.includes(S.net)) S.net = 'all';
  const tags = [...new Set(d.targets.flatMap((t) => arr(t.tags)))].map(String).sort((a, b) => a.localeCompare(b));
  if (S.tag && !tags.includes(S.tag)) S.tag = '';
  const problemsOnly = toggle(S.problemsOnly, { 'aria-label': 'Show only targets with problems' });
  problemsOnly.addEventListener('change', () => { S.problemsOnly = problemsOnly.checked; remember('problemsOnly', S.problemsOnly ? '1' : '0'); S.showAll = false; renderCards(); });
  const asList = listMode();
  frag.append(el('div', { class: 'filters' },
    present.length > 1 ? seg([['all', 'All'], ...present], S.filter, setFilter, 'Type') : null,
    usedNets.length > 1 ? seg([['all', 'All networks'], ...usedNets.map((n) => [n, NET_LABEL[n]])], S.net, (v) => { S.net = v; remember('netFilter', v); render(); }, 'Network') : null,
    tags.length ? el('div', { class: 'chips', role: 'group', 'aria-label': 'Tag' }, tags.map((g) =>
      el('button', { type: 'button', class: 'chip', 'aria-pressed': String(S.tag === g), onclick: () => { S.tag = S.tag === g ? '' : g; remember('tagFilter', S.tag); S.showAll = false; render(); } }, g))) : null,
    el('div', { class: 'filters-end' },
      el('label', { class: 'check' }, 'Problems only', problemsOnly),
      el('div', { class: 'seg desktop-only', role: 'group', 'aria-label': 'Layout' }, [['grid', 'grid', 'Cards'], ['list', 'rows', 'List']].map(([v, ico, l]) =>
        el('button', { type: 'button', 'aria-pressed': String(asList ? v === 'list' : v === 'grid'), 'aria-label': l, title: l, onclick: () => { S.layout = v; remember('layout', v); render(); } }, icon(ico, { size: 16 })))),
      isAdmin() ? el('button', { type: 'button', class: `btn small${S.selecting ? ' primary' : ''}`, onclick: () => { S.selecting = !S.selecting; S.selected.clear(); render(); } }, S.selecting ? 'Done' : 'Select') : null)));

  const box = el('div', { id: 'cards' });
  fillCards(box);
  frag.append(box);
  if (S.selecting && isAdmin()) frag.append(bulkBar());
  return frag;
}

const PAGE = 120;
function sectionList() {
  const all = visibleTargets().sort((a, b) => RANK[statusOf(b)] - RANK[statusOf(a)] || String(a.name).localeCompare(String(b.name)));
  if (!all.length) {
    const calm = S.problemsOnly && !S.search;
    const filtered = S.search || S.problemsOnly || S.tag || S.filter !== 'all' || S.net !== 'all';
    return { total: 0, nodes: [el('div', { class: 'card empty compact' }, orb(calm ? 'ok' : 'unknown', { size: 40, name: calm ? 'check' : 'search' }),
      el('h3', {}, calm ? 'No problems right now' : 'No targets match'),
      filtered ? el('div', { class: 'inline' }, el('button', {
        type: 'button', class: 'btn small',
        onclick: () => {
          S.search = ''; S.problemsOnly = false; S.tag = ''; S.filter = 'all'; S.net = 'all';
          remember('problemsOnly', '0'); remember('tagFilter', ''); remember('filter', 'all'); remember('netFilter', 'all');
          render(true);
        },
      }, 'Clear filters')) : null)] };
  }
  const list = S.showAll ? all : all.slice(0, PAGE);
  const attn = list.filter((t) => !healthy(t));
  const rest = list.filter(healthy);
  const secs = [];
  if (attn.length) secs.push(['attn', 'Needs attention', attn]);
  for (const [g, label] of GROUPS) {
    const items = rest.filter((t) => groupOf(t) === g);
    if (items.length) secs.push([g, label, items]);
  }
  const rows = listMode();
  const nodes = secs.map(([key, label, items]) => el('section', { class: 'tsec', 'data-key': key },
    el('h2', { class: 'ghead' }, `${label} · ${items.length}`), el('div', { class: 'cards' }, items.map((t) => targetCard(t, rows)))));
  if (all.length > list.length) {
    nodes.push(el('div', { class: 'more' }, el('button', { type: 'button', class: 'btn', onclick: () => { S.showAll = true; renderCards(); } }, `Show all ${num(all.length)} targets`)));
  }
  return { total: all.length, nodes };
}
function fillCards(box) {
  const { total, nodes } = sectionList();
  const list = listMode();
  box.className = `sections${list ? ' as-list' : ''}${list || total > 24 ? ' headed' : ''}${S.selecting ? ' selecting' : ''}`;
  morphChildren(box, nodes);
}
function renderCards() { const box = $('#cards'); if (box) fillCards(box); }

/** One target as a card, or as a list row (`row`): a row shows no type line, ring or 24 h strip, so none is built. */
function targetCard(t, row = false) {
  const r = t.result;
  const st = statusOf(t);
  const problems = arr(r?.problems).filter((p) => p && p.severity !== 'ok').sort((a, b) => (RANK[b.severity] || 0) - (RANK[a.severity] || 0));
  const line = problems.length ? `${txt(problems[0].message, 'Problem')}${problems.length > 1 ? ` · +${problems.length - 1} more` : ''}`
    : r ? txt(r.summary, 'Checked') : 'Waiting for the first check…';
  const sel = S.selecting && S.selected.has(t.id);
  const toggleSel = (e) => {
    if (!S.selecting) return;
    e.preventDefault();
    if (!S.selected.delete(t.id)) S.selected.add(t.id);
    renderCards();
    const n = $('#selcount');
    if (n) n.textContent = `${S.selected.size} selected`;
  };
  // Selection mode: the card is a checkbox, and a checkbox is switched with Space (Enter works as on any link).
  const spaceToggles = (e) => { if (S.selecting && (e.key === ' ' || e.key === 'Spacebar')) toggleSel(e); };
  let mini = null;
  if (!row && t.type === 'server' && r?.data && typeof r.data === 'object' && !r.data.waiting) {
    const w = worstGauge(serverGauges(r.data, S.data.settings.thresholds));
    if (w) mini = ring({ value: w.value, status: w.status, size: 44, thickness: 4, center: String(Math.round(w.value)), label: gaugeLabel(w), animate: false });
  }
  const net = netOf(t);
  return el('a', {
    class: `card target${sel ? ' selected' : ''}`, href: targetHref(t.id), onclick: toggleSel, onkeydown: spaceToggles,
    role: S.selecting ? 'checkbox' : null, 'aria-checked': S.selecting ? String(sel) : null,
  },
  el('span', { class: 't-check', 'aria-hidden': 'true' }, icon(sel ? 'check-circle' : 'circle', { size: 22 })),
  el('div', { class: 't-head' },
    el('div', { class: 't-name' }, el('span', {}, txt(t.name, 'Unnamed')),
      net && net !== 'mainnet' ? el('span', { class: `tag net-${net}` }, NET_LABEL[net] || net) : null,
      t.maintenance ? icon('wrench', { size: 14, cls: 'muted', label: 'In maintenance' }) : null,
      t.muted ? icon('bell-off', { size: 14, cls: 'muted', label: 'Muted' }) : null),
    badge(st)),
  row ? null : el('div', { class: 't-type' }, [typeLine(t), ...arr(t.tags)].join(' · ')),
  el('div', { class: 't-mid' }, el('div', { class: 't-sum' }, line), mini),
  row ? null : el('div', { class: 't-strip' }, strip(t.timeline)),
  el('div', { class: 't-foot' },
    el('span', {}, `${uptimePct(t.uptime24h)} uptime · last 24 h`),
    el('span', {}, r ? `checked ${ago(r.checkedAt)}` : '')),
  icon('chevron-right', { size: 18, cls: 'chev' }));
}

function bulkBar() {
  const run = async (action, extra = {}) => {
    const ids = [...S.selected];
    if (!ids.length) { toast('Select at least one target'); return; }
    if (action === 'delete' && !await confirmSheet({
      title: `Delete ${plural(ids.length, 'target')}?`, message: 'Monitoring stops and their history, charts and alerts are removed. This cannot be undone.', confirm: 'Delete', destructive: true,
    })) return;
    try {
      const r = await api('/api/bulk', { method: 'POST', body: { ids, action, ...extra } });
      toast(`Changed ${plural(r.changed, 'target')}`, 'ok');
      if (action === 'delete') S.selected.clear();
      await refresh();
    } catch (e) { toast(e.message, 'error'); }
  };
  const askTag = async (action) => {
    const tag = await promptSheet({ title: action === 'tag' ? 'Add a tag' : 'Remove a tag', label: 'Tag', value: S.tag, placeholder: 'frankfurt', confirm: action === 'tag' ? 'Add tag' : 'Remove tag', maxlength: 30 });
    if (tag) run(action, { tag });
  };
  const maintOptions = [[30, '30 minutes'], [60, '1 hour'], [240, '4 hours'], [1440, '24 hours'], [0, 'End maintenance']];
  const maint = el('select', { class: 'btn small', 'aria-label': 'Maintenance for the selection' }, el('option', { value: '' }, 'Maintenance…'),
    maintOptions.map(([m, l]) => el('option', { value: m }, l)));
  maint.addEventListener('change', () => { if (maint.value !== '') run('maintenance', { minutes: Number(maint.value) }); maint.value = ''; });
  const ACTIONS = [
    ['Mute', 'bell-off', () => run('mute')], ['Unmute', 'bell', () => run('unmute')],
    ['Add tag', 'tag', () => askTag('tag')], ['Remove tag', 'tag', () => askTag('untag')],
    ['Show on status page', 'eye', () => run('publish')], ['Hide from status page', 'eye-off', () => run('unpublish')],
  ];
  const b = (label, fn, cls = '') => el('button', { type: 'button', class: `btn small ${cls}`, onclick: fn }, label);
  const openActions = async () => {
    const pick = await actionSheet({
      title: `${S.selected.size} selected`,
      actions: [
        ...maintOptions.map(([m, l]) => ({ label: m ? `Maintenance for ${l}` : l, icon: 'wrench', value: () => run('maintenance', { minutes: m }) })),
        ...ACTIONS.map(([label, ico, fn]) => ({ label, icon: ico, value: fn })),
        { label: 'Delete', icon: 'trash', destructive: true, value: () => run('delete') },
      ],
    });
    if (pick) pick();
  };
  return el('div', { class: 'card bulkbar', role: 'toolbar', 'aria-label': 'Actions for the selected targets' },
    el('b', { id: 'selcount', class: 'num' }, `${S.selected.size} selected`),
    b('All matching', () => { visibleTargets().forEach((t) => S.selected.add(t.id)); render(); }),
    b('None', () => { S.selected.clear(); render(); }),
    el('span', { class: 'grow' }),
    el('button', { type: 'button', class: 'btn small primary sheet-trigger', onclick: openActions }, 'Actions…'),
    el('div', { class: 'inline-actions' }, maint, ACTIONS.map(([label, , fn]) => b(label, fn)), b('Delete', () => run('delete'), 'danger')));
}

function banners() {
  const d = S.data;
  const out = [];
  const n = d.settings.notify;
  if (d.demo) out.push(banner('info', el('span', {}, el('b', {}, 'Demo. '), 'All nodes, numbers and events here are simulated. Nothing real is monitored.')));
  if (S.failures) {
    out.push(banner('crit', el('span', {}, el('b', {}, 'Offline. '), `Cannot reach the monitor — showing the state from ${when(S.lastOk)}. Retrying…`),
      el('button', { type: 'button', class: 'btn small', onclick: act(() => refresh()) }, 'Retry now')));
  }
  if (n.pausedUntil > Date.now()) {
    out.push(banner('info', `Notifications are paused until ${when(n.pausedUntil)}.`,
      isAdmin() ? el('button', { type: 'button', class: 'btn small', onclick: act(() => pause(0)) }, 'Resume') : null));
  }
  for (const p of arr(d.system?.problems)) out.push(banner(p.severity === 'crit' ? 'crit' : p.severity === 'info' ? 'info' : 'warn', txt(p.message, 'System problem')));
  if (isAdmin() && !d.demo && !desktop && localStorage.getItem('dismissPushHint') !== '1') {
    const dismiss = el('button', { type: 'button', class: 'btn small', onclick: () => { remember('dismissPushHint', '1'); render(); } }, 'Not now');
    if (S.push === 'off' && isStandalone()) {
      // Installed, but this device does not get alerts yet: one tap away.
      out.push(banner('info', el('span', {}, el('b', {}, 'Turn on notifications. '), 'Get critical alerts on this device even when the app is closed.'),
        el('button', {
          type: 'button', class: 'btn small primary',
          onclick: act(async () => { await enablePush(); toast('Notifications are on', 'ok'); await refresh(); }),
        }, 'Turn on'), dismiss));
    } else if (!arr(d.pushDevices).length) {
      out.push(banner('info', localOnly() ? 'No device receives push notifications yet. Set up this computer; your phone is reached through Slack, Telegram, ntfy or a webhook.'
        : 'No device receives push notifications yet. Set up your phone or this computer.',
        el('a', { class: 'btn small primary', href: '#/welcome' }, 'Set up'), installButton({ compact: true }), dismiss));
    }
  }
  return out;
}

// ------------------------------------------------------------------ alerts / events

export function alertsView() {
  const list = [...S.data.alerts].sort((a, b) => Number(a.acked) - Number(b.acked) || RANK[b.severity] - RANK[a.severity] || a.since - b.since);
  const open = list.filter((a) => !a.acked);
  const acked = list.filter((a) => a.acked);
  return el('div', { class: 'page' },
    pageHead({
      title: 'Alerts',
      sub: list.length ? `${open.length} open · ${acked.length} acknowledged` : 'Nothing needs you right now',
      actions: isAdmin() && open.length ? el('button', {
        type: 'button', class: 'btn', onclick: act(async () => { await api('/api/alerts/ack-all', { method: 'POST' }); await refresh(); toast('All alerts acknowledged', 'ok'); }),
      }, icon('check', { size: 16 }), 'Acknowledge all') : null,
    }),
    !list.length ? el('div', { class: 'card' }, emptyState({ status: 'ok', title: 'All clear', text: 'There are no open alerts. New problems show up here and on your devices.' })) : null,
    open.length ? section('Needs action', group(open.map((a) => alertRow(a)))) : null,
    acked.length ? section('Acknowledged — not resolved yet', group(acked.map((a) => alertRow(a)))) : null,
    list.length ? foot('Acknowledging stops the reminders for an alert. It closes by itself when the problem is gone.') : null);
}

const EVENT_LABEL = { fire: 'Alert', resolve: 'Recovered', escalate: 'Escalated', ack: 'Acknowledged', reward: 'Reward', restart: 'Restart', change: 'Change', system: 'System', event: 'Event' };

function eventRow(ev, showTarget = true) {
  const sev = ev.severity in RANK ? ev.severity : 'unknown';
  return el('div', { class: 'tl-row' },
    glyph(sev, { size: 18, label: sevWord(sev) }),
    el('div', { class: 'body' },
      el('div', {}, el('span', { class: 'kind' }, EVENT_LABEL[ev.type] || txt(ev.type, 'Event')), showTarget && ev.targetName ? [' · ', el('b', {}, ev.targetName)] : null),
      el('div', {}, txt(ev.message, ''))),
    el('time', { datetime: isoTime(ev.ts) }, showTarget ? clock(ev.ts) : when(ev.ts)));
}
/** Events under a heading per day. */
function timeline(list) {
  const out = [];
  let day = null; let rows = null;
  for (const ev of list) {
    const label = dayLabel(ev.ts);
    if (label !== day) { day = label; rows = el('div', { class: 'group' }); out.push(el('h2', { class: 'day' }, label), rows); }
    rows.append(eventRow(ev));
  }
  return out;
}

export function eventsView() {
  const f = localStorage.getItem('eventFilter') || 'all';
  const match = { all: () => true, problems: (e) => ['fire', 'escalate'].includes(e.type), recoveries: (e) => e.type === 'resolve', activity: (e) => ['reward', 'restart', 'change', 'ack', 'system'].includes(e.type) }[f] || (() => true);
  const list = S.data.events.filter(match);
  return el('div', { class: 'page' },
    pageHead({ title: 'Events', sub: 'What happened, newest first' }),
    el('div', { class: 'filters' }, seg([['all', 'All'], ['problems', 'Problems'], ['recoveries', 'Recoveries'], ['activity', 'Activity']], f, (v) => { remember('eventFilter', v); render(); }, 'Kind of event')),
    list.length ? timeline(list) : el('div', { class: 'card' }, emptyState({ status: 'unknown', iconName: 'list', title: 'No events yet', text: 'Alerts, recoveries, rewards and restarts are listed here as they happen.', compact: true })));
}

// ------------------------------------------------------------------ detail

export function kv(rows) {
  return el('dl', { class: 'kv group' }, rows.filter(Boolean).map(([k, v]) => el('div', {}, el('dt', {}, k), el('dd', {}, v == null || v === '' ? DASH : v))));
}
function reach(v) {
  if (v === true) return badge('ok', 'Reachable');
  if (v === false) return badge('crit', 'Failing tests');
  return el('span', { class: 'muted' }, 'Not reported');
}
function meter(pctVal, warnAt, critAt) {
  const p = toNum(pctVal) ?? 0;
  const cls = p >= critAt ? 'crit' : p >= warnAt ? 'warn' : '';
  return el('div', { class: `meter ${cls}` }, el('span', { style: { width: `${Math.min(100, Math.max(0, p))}%` } }));
}
/** A part of the page that cannot be drawn must not take the rest with it. */
function safely(title, fn) {
  try { return [].concat(fn()).filter(Boolean); } catch (e) {
    console.error(e);
    return [section(title, card(el('div', { class: 'inline' }, glyph('warn', { size: 18 }), el('span', { class: 'grow' }, 'This part could not be displayed: the data has an unexpected shape.')),
      el('p', { class: 'hint' }, String(e?.message || e))))];
  }
}
const uptimeStatus = (u) => (u == null ? 'unknown' : u >= 0.995 ? 'ok' : u >= 0.97 ? 'warn' : 'crit');

export function detailView(id) {
  const t = S.data.targets.find((x) => x.id === id);
  if (!t) {
    return el('div', { class: 'page' }, pageHead({ title: 'Not found', back: { href: '#/', label: 'Dashboard' } }),
      el('div', { class: 'card' }, emptyState({ status: 'unknown', iconName: 'search', title: 'This target does not exist', text: 'It may have been deleted.', actions: el('a', { class: 'btn primary', href: '#/' }, 'Back to dashboard') })));
  }
  const r = t.result;
  const th = S.data.settings.thresholds;
  const st = statusOf(t);
  const frag = el('div', { class: 'page' });
  const up = toNum(t.uptime24h);
  const net = netOf(t);

  frag.append(pageHead({
    title: txt(t.name, 'Unnamed'),
    back: { href: '#/', label: 'Dashboard' },
    lead: ring({
      value: up == null ? null : up * 100, status: uptimeStatus(up), size: 64, thickness: 6, center: up == null ? DASH : up >= 0.99995 ? '100%' : `${(up * 100).toFixed(1)}%`, sub: '24 h',
      label: `Uptime over the last 24 hours: ${uptimePct(up)}`,
    }),
    extra: [badge(st, null, { large: true }),
      net ? el('span', { class: `tag net-${net}` }, NET_LABEL[net] || net) : null,
      t.maintenance ? el('span', { class: 'tag' }, `Maintenance until ${when(t.maintenanceUntil)}`) : null,
      t.muted ? el('span', { class: 'tag' }, 'Muted') : null,
      t.public && S.data.settings.statusPage?.enabled ? el('span', { class: 'tag' }, 'On status page') : null,
      arr(t.tags).map((g) => el('span', { class: 'tag' }, g))],
    sub: [typeLine(t), r ? ` · checked ${ago(r.checkedAt)}` : ' · not checked yet', r?.error ? ` · ${txt(r.error, '')}` : ''].join(''),
  }));

  if (isAdmin()) {
    const maint = el('select', { 'aria-label': 'Maintenance window', class: 'btn' },
      el('option', { value: '' }, 'Maintenance…'),
      [[30, '30 minutes'], [60, '1 hour'], [240, '4 hours'], [1440, '24 hours']].map(([m, l]) => el('option', { value: m }, l)),
      t.maintenance ? el('option', { value: '0' }, 'End maintenance') : null);
    maint.addEventListener('change', async () => {
      if (maint.value === '') return;
      const minutes = Number(maint.value);
      try {
        await api(`/api/targets/${encodeURIComponent(t.id)}/maintenance`, { method: 'POST', body: { minutes } });
        toast(minutes ? 'Maintenance started — notifications are held' : 'Maintenance ended', 'ok');
        refresh();
      } catch (e) { toast(e.message, 'error'); }
    });
    frag.append(el('div', { class: 'detail-actions' },
      el('button', {
        type: 'button', class: 'btn primary',
        onclick: act(async () => { await api(`/api/targets/${encodeURIComponent(t.id)}/check`, { method: 'POST' }); await refresh(); toast('Checked', 'ok'); }),
      }, icon('refresh', { size: 16 }), 'Check now'),
      maint,
      el('button', {
        type: 'button', class: 'btn',
        onclick: act(async () => {
          await api(`/api/targets/${encodeURIComponent(t.id)}`, { method: 'PATCH', body: { muted: !t.muted } });
          await refresh();
          toast(t.muted ? 'Notifications are on for this target' : 'Muted — no notifications for this target', 'ok');
        }),
      }, icon(t.muted ? 'bell' : 'bell-off', { size: 16 }), t.muted ? 'Unmute' : 'Mute'),
      el('a', { class: 'btn', href: `#/edit/${encodeURIComponent(t.id)}` }, icon('edit', { size: 16 }), 'Edit'),
      el('button', {
        type: 'button', class: 'btn danger',
        onclick: act(async () => {
          if (!await confirmSheet({ title: `Delete “${txt(t.name, 'this target')}”?`, message: 'Its history, charts and alerts are removed. This cannot be undone.', confirm: 'Delete', destructive: true })) return;
          await api(`/api/targets/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
          location.hash = '#/';
          toast('Deleted', 'ok');
          refresh();
        }),
      }, icon('trash', { size: 16 }), 'Delete')));
  }

  const data = obj(r?.data);
  const renderer = { masternode: mnDetails, daemon: daemonDetails, explorer: httpDetails, http: httpDetails, tcp: tcpDetails, server: serverDetails }[t.type];
  const details = renderer && r ? safely('Details', () => renderer(t, data, th)) : [];
  frag.append(...details.filter((n) => n.classList?.contains('glance')));
  if (t.type === 'server' && r && !data.waiting) {
    frag.append(...safely('Resources', () => {
      const gs = serverGauges(data, th);
      if (!gs.length) return null;
      const disks = gs.filter((g) => g.disk).sort((a, b) => b.value - a.value);
      const shown = [...gs.filter((g) => !g.disk), ...disks.slice(0, 3)];
      return section('Resources', el('div', { class: `card gauges${shown.length === 3 ? ' cols3' : ''}` }, shown.map((g) => gaugeNode(g))),
        disks.length > 3 ? foot(`The three fullest of ${disks.length} disks. All of them are listed below.`) : null);
    }));
  }

  // Health: what is wrong right now
  const alerts = S.data.alerts.filter((a) => a.targetId === t.id);
  const problems = arr(r?.problems).filter(Boolean).sort((a, b) => (RANK[b.severity] || 0) - (RANK[a.severity] || 0));
  frag.append(section('Health', group(problems.length ? problems.map((p) => {
    const a = alerts.find((x) => x.key === p.key);
    return el('div', { class: 'problem', 'data-key': a?.id || String(p.key) }, glyph(p.severity, { size: 18, label: sevWord(p.severity) }),
      el('div', { class: 'body' }, txt(p.message, 'Problem'),
        el('div', { class: 'meta' }, a ? `Alerting since ${when(a.since)}${ackText(a)}` : 'Being confirmed by the next check')),
      a ? ackButtons(a) : null);
  }) : el('div', { class: 'row' }, r ? [glyph('ok', { size: 20 }), el('div', { class: 'grow' }, el('div', { class: 't' }, 'No problems detected'), el('div', { class: 's' }, txt(r.summary, '')))]
    : [glyph('unknown', { size: 20 }), el('div', { class: 'grow t' }, 'Waiting for the first check…')]))));

  frag.append(section('Last 24 hours', card(
    strip(t.timeline, true),
    el('div', { class: 'strip-axis' }, el('span', {}, '24 h ago'), el('span', {}, `Uptime ${uptimePct(t.uptime24h)} · 7 days ${uptimePct(t.uptime7d)}`), el('span', {}, 'now')),
    el('div', { class: 'legend', 'aria-hidden': 'true' }, [['c0', 'OK'], ['c2', 'Warning'], ['c3', 'Critical'], ['c-1', 'Unknown'], ['', 'No data']].map(([c, l]) => el('span', {}, el('i', { class: c }), l))))));

  frag.append(metricsPanel(t, th));

  frag.append(...details.filter((n) => !n.classList?.contains('glance')));
  if (t.type === 'server' && isAdmin()) frag.append(...safely('Agent', () => agentSetupPanel(t)));
  if (t.notes) frag.append(section('Notes', card(el('div', { class: 'notes' }, String(t.notes)))));

  const evs = S.data.events.filter((e) => e.targetId === t.id).slice(0, 40);
  frag.append(section('Recent events', evs.length ? group(evs.map((e) => eventRow(e, false))) : card(el('span', { class: 'muted' }, 'No events yet.'))));
  return frag;
}

/** Panels that load on their own keep their node between refreshes, so hover and open tables survive. */
export const panels = new Map();
const PANELS_KEPT = 4;
/**
 * Forgets panels that are no longer on the page, but for the few loaded last (going back to
 * the page just left shows its charts at once). Without this every target ever opened kept
 * its charts in memory until the app was reloaded.
 */
export function prunePanels() {
  const gone = [...panels].filter(([, p]) => !p.node.isConnected).sort((a, b) => b[1].at - a[1].at);
  for (const [key] of gone.slice(PANELS_KEPT)) panels.delete(key);
}
function loadedPanel(key, maxAgeMs, load, kind) {
  let p = panels.get(key);
  if (!p) { p = { node: el('div', { 'data-panel': key }, skeleton(kind)), at: 0, ok: false }; panels.set(key, p); }
  if (Date.now() - p.at > maxAgeMs) {
    p.at = Date.now();
    load(p.node).then(() => { p.ok = true; }).catch((e) => {
      if (p.ok) { p.at = 0; return; } // keep showing what loaded before; try again on the next redraw
      p.at = Date.now() - maxAgeMs + 15000; // try again in a while, not on every redraw
      put(p.node, card(el('div', { class: 'inline' }, glyph('warn', { size: 18 }), el('span', { class: 'grow' }, `Could not load: ${e.message}`),
        el('button', { type: 'button', class: 'btn small', onclick: () => { p.at = 0; put(p.node, skeleton(kind)); render(); } }, 'Retry'))));
    });
  }
  return p.node.isConnected ? el('div', { 'data-panel': key }) : p.node; // render() keeps the live node
}

function metricsPanel(t, th) {
  const range = Number(localStorage.getItem('metricRange')) === 7 ? 7 : 1;
  const netCfg = S.data.settings.networks?.[netOf(t)];
  const limits = {
    mem: [{ value: th.memWarnPct, label: 'Warning' }],
    disk: [{ value: th.diskWarnPct, label: 'Warning' }],
    lag: [{ value: t.type === 'explorer' ? th.explorerLagWarn : th.heightLagWarn, label: 'Warning' }],
    ms: ['explorer', 'http'].includes(t.type) ? [{ value: th.httpLatencyWarnMs, label: 'Warning' }] : [],
    proof: t.type === 'masternode' && netCfg ? [{ value: netCfg.proofWarnMin, label: 'Warning' }] : [],
  };
  const body = loadedPanel(`metrics:${t.id}:${range}`, 5 * 60000, async (node) => {
    const { series } = await api(`/api/targets/${encodeURIComponent(t.id)}/metrics`);
    const to = Date.now();
    put(node, arr(series).length ? el('div', { class: 'charts' }, series.map((s) => timeChart({
      ...s, from: to - range * 86400000, to, limits: (limits[s.key] || []).filter((l) => toNum(l.value) != null), fixedMax: s.unit === '%' ? 100 : null,
    }))) : card(el('span', { class: 'muted' }, 'Charts appear after the first checks.')));
  }, 'chart');
  return sectionWith('Metrics', seg([[1, '24 hours'], [7, '7 days']], range, (v) => { remember('metricRange', v); render(); }, 'Time range'), body);
}

// ------------------------------------------------------------------ reports

export function reportsView() {
  const days = [7, 30, 90].includes(Number(localStorage.getItem('reportDays'))) ? Number(localStorage.getItem('reportDays')) : 30;
  const body = loadedPanel(`report:${days}`, 60000, async (node) => { put(node, reportBody(await api(`/api/report?days=${days}`))); });
  return el('div', { class: 'page' },
    pageHead({
      title: 'Reports', sub: 'Uptime, incidents and rewards',
      actions: [
        el('a', { class: 'btn', href: `/api/report.csv?days=${days}`, download: '' }, icon('download', { size: 16 }), 'Uptime CSV'),
        el('a', { class: 'btn', href: `/api/report.csv?days=${days}&kind=incidents`, download: '' }, icon('download', { size: 16 }), 'Incidents CSV')],
    }),
    el('div', { class: 'filters' }, seg([7, 30, 90].map((d) => [d, `${d} days`]), days, (v) => { remember('reportDays', v); render(); }, 'Period')),
    body);
}

function reportBody(r) {
  const targets = arr(r.targets);
  const incidents = arr(r.incidents);
  if (!targets.length) return el('div', { class: 'card' }, emptyState({ status: 'unknown', iconName: 'chart', title: 'Nothing to report yet', text: 'Reports fill in once something is monitored.', compact: true }));
  const measured = targets.filter((t) => toNum(t.uptime) != null);
  const avgOf = (list) => (list.length ? list.reduce((s, t) => s + t.uptime, 0) / list.length : null);
  const mns = targets.filter((t) => t.rewards != null);
  const stat = (label, value) => el('div', { class: 'card stat' }, el('div', { class: 'muted small' }, label), el('div', { class: 'fig' }, value));
  const crit = incidents.filter((i) => i.severity === 'crit');
  const sum = (k) => targets.reduce((s, t) => s + (toNum(t[k]) || 0), 0);
  const live = new Map(S.data.targets.map((t) => [t.id, t]));
  const groupKey = (t) => groupOf(live.get(t.id) || t);
  const groups = GROUPS.map(([g, label]) => [label, measured.filter((t) => groupKey(t) === g)]).filter(([, list]) => list.length);
  return [
    el('div', { class: 'tiles' },
      stat('Average uptime', uptimePct(avgOf(measured))),
      stat('Critical incidents', num(sum('incidents'))),
      stat('Critical time, all targets', dur(sum('downtimeSec'))),
      mns.length ? stat('Block rewards received', num(sum('rewards'))) : null),
    groups.length > 1 ? section('Uptime by group', el('div', { class: 'card gauges' }, groups.map(([label, list]) => {
      const u = avgOf(list);
      return gauge({
        title: label, detail: plural(list.length, 'target'), value: u * 100, status: uptimeStatus(u), size: 84,
        center: u >= 0.99995 ? '100%' : `${(u * 100).toFixed(u >= 0.999 ? 2 : 1)}%`, label: `${label}: ${uptimePct(u)} average uptime over ${r.days} days`,
      });
    }))) : null,
    section('By target', el('div', { class: 'group' }, el('table', { class: 'list report' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Target'), el('th', { class: 'days-col' }, 'Daily uptime'),
        ['Uptime', 'Incidents', 'Critical time', 'Avg. recovery', ...(mns.length ? ['Rewards'] : [])].map((h) => el('th', { class: 'n' }, h)))),
      el('tbody', {}, [...targets].sort((a, b) => (toNum(a.uptime) ?? 2) - (toNum(b.uptime) ?? 2) || String(a.name).localeCompare(String(b.name))).map((t) => el('tr', {},
        el('td', {}, live.has(t.id) ? el('a', { href: targetHref(t.id) }, el('b', {}, t.name)) : el('b', {}, t.name), el('div', { class: 'muted' }, TYPE_LABEL[t.type] || '')),
        el('td', {}, dayStrip(arr(r.dates), arr(t.daily))),
        el('td', { class: 'n', 'data-label': 'Uptime' }, uptimePct(t.uptime)), el('td', { class: 'n', 'data-label': 'Incidents' }, num(t.incidents)),
        el('td', { class: 'n', 'data-label': 'Critical time' }, t.downtimeSec ? dur(t.downtimeSec) : DASH),
        el('td', { class: 'n', 'data-label': 'Avg. recovery' }, t.avgRecoverySec == null ? DASH : dur(t.avgRecoverySec)),
        mns.length ? el('td', { class: 'n', 'data-label': 'Rewards' }, num(t.rewards)) : null))))),
    foot('Uptime drops only while something is critical; warnings and maintenance windows do not count against it. Records are kept for 90 days and start when a target was added.')),
    section(`Incidents · ${incidents.length} (${crit.length} critical)`,
      incidents.length ? group(incidents.slice(0, 100).map((i) => el('div', { class: 'problem' }, glyph(i.severity, { size: 18, label: sevWord(i.severity) }),
        el('div', { class: 'body' }, el('b', {}, i.targetName), ' — ', i.message,
          el('div', { class: 'meta' }, `${when(i.start)} · ${i.end ? `lasted ${dur((i.end - i.start) / 1000)}` : `ongoing for ${dur((Date.now() - i.start) / 1000)}`}`)))))
        : card(el('div', { class: 'inline' }, glyph('ok', { size: 20 }), el('span', {}, 'No incidents in this period'))),
      incidents.length > 100 ? foot('Showing the latest 100. The CSV has more.') : null),
  ];
}

// ------------------------------------------------------------------ details per type

const copyable = (full, shown) => el('span', { class: 'inline' }, el('code', {}, shown), typeof full === 'string' && full ? copyBtn(full) : null);
const votes = (v, a, b, la, lb) => (v && typeof v === 'object' ? `${num(v[a])} ${la} · ${num(v[b])} ${lb}` : null);
const glance = (...gs) => {
  const list = gs.filter(Boolean);
  if (!list.length) return null;
  const sec = section('At a glance', el('div', { class: 'card gauges few' }, list.map((g) => gauge({ ...g, size: 84, horizontal: true }))));
  sec.classList.add('glance'); // shown at the top of the page, before the deep data
  return sec;
};

function mnDetails(t, d) {
  const net = S.data.networks?.[netOf(t)];
  const netCfg = S.data.settings.networks?.[netOf(t)];
  const explorerBase = typeof netCfg?.explorerUrl === 'string' ? netCfg.explorerUrl : '';
  const bt = toNum(S.data.settings.blockTimeSec) || 30;
  const blocksTime = (b) => (toNum(b) == null ? DASH : `${num(b)} blocks (~${dur(toNum(b) * bt)})`);
  if (d.missing) {
    return section('Chain state', card(
      el('p', {}, d.exited ? 'The stake was unlocked and this node has left the network.' : `This public key is not in the ${NET_LABEL[netOf(t)] || 'network'} master node list at height ${num(d.height)}. If you just registered it, wait for the registration transaction to confirm — or check the network is right.`)),
    kv([['Public key', copyable(t.pubkey, txt(t.pubkey))]]));
  }
  const ver = (k, label) => {
    const mine = obj(d.versions)[k];
    const maj = obj(net?.majority)[k];
    return [label, el('span', {}, txt(mine), maj ? el('span', { class: 'muted' }, ` (network ${maj})`) : null)];
  };
  const linked = S.data.targets.filter((x) => x.type === 'server' && arr(x.result?.data?.mnPubkeys).includes(t.pubkey));
  const state = !d.funded ? badge('info', 'Awaiting contributions') : !d.active ? badge('crit', 'Decommissioned') : badge('ok', 'Active');
  const lastProof = toNum(d.lastProof);
  const reasons = obj(d.lastDecommReasons);

  // At a glance: proof age against the limit, and how much of the stake is filled.
  const gs = [];
  const age = toNum(d.proofAgeSec) ?? (lastProof ? Date.now() / 1000 - lastProof : null);
  const critMin = toNum(netCfg?.proofCritMin); const warnMin = toNum(netCfg?.proofWarnMin);
  if (age != null && critMin > 0) {
    const stt = age >= critMin * 60 ? 'crit' : warnMin != null && age >= warnMin * 60 ? 'warn' : 'ok';
    gs.push({ title: 'Uptime proof', value: Math.min(100, (age / (critMin * 60)) * 100), status: stt, center: dur(age), sub: 'ago', detail: `critical after ${num(critMin)} min`, label: `Last uptime proof ${dur(age)} ago, ${STATE_WORD[stt]}; critical after ${critMin} minutes` });
  }
  const stake = d.stake && typeof d.stake === 'object' ? d.stake : null;
  const req = toNum(stake?.required); const got = toNum(stake?.contributed);
  if (req > 0 && got != null) {
    const p = Math.min(100, (100 * got) / req);
    gs.push({ title: 'Stake', value: p, status: p >= 100 ? 'ok' : 'info', center: `${Math.floor(p)}%`, detail: `${num(got)} of ${num(req)} BDX`, label: `Stake ${Math.floor(p)}% filled: ${num(got)} of ${num(req)} BDX` });
  }

  const out = [glance(...gs)];
  out.push(section('Chain state', kv([
    ['State', state],
    ['Public key', copyable(d.pubkey, short(d.pubkey, 12, 10))],
    ['Operator', el('code', {}, short(d.operator, 10, 8))],
    ['Public IP', txt(d.ip)],
    ['Last uptime proof', lastProof ? `${ago(lastProof * 1000)} (${when(lastProof * 1000)})` : DASH],
    ['Storage server', reach(d.storageReachable)],
    ['BelNet router', reach(d.belnetReachable)],
    ver('node', 'beldexd'),
    ver('storage', 'Storage server ver.'),
    ver('belnet', 'BelNet ver.'),
    d.checkpointVotes ? ['Checkpoint votes', votes(d.checkpointVotes, 'voted', 'missed', 'voted', 'missed')] : null,
    d.posVotes ? ['POS participation', votes(d.posVotes, 'voted', 'missed', 'voted', 'missed')] : null,
    d.quorumnetTests ? ['Quorumnet tests', votes(d.quorumnetTests, 'ok', 'fail', 'ok', 'failed')] : null,
    d.timesyncTests ? ['Timesync tests', votes(d.timesyncTests, 'ok', 'fail', 'ok', 'failed')] : null,
    ['Decommissions', num(d.decommissionCount)],
    [d.active ? 'Downtime credit' : 'Blocks until dereg.', blocksTime(d.earnedDowntimeBlocks)],
    d.lastDecommReasons ? ['Last decomm. reason', [...arr(reasons.all), ...arr(reasons.some)].join(', ') || DASH] : null,
    ['Last reward', d.lastRewardHeight ? `height ${num(d.lastRewardHeight)} · ${blocksTime(d.blocksSinceReward)} ago` : DASH],
    d.nextRewardBlocks ? ['Next reward (est.)', `in ${blocksTime(d.nextRewardBlocks)}`] : null,
    ['Registered at', d.registrationHeight ? `height ${num(d.registrationHeight)}` : DASH],
    d.unlockHeight ? ['Unlocks at', `height ${num(d.unlockHeight)} (in ${blocksTime(Math.max(0, (toNum(d.unlockHeight) ?? 0) - (toNum(d.height) ?? 0)))})`] : null,
    d.swarm ? ['Swarm', el('code', {}, txt(d.swarm))] : null,
    linked.length ? ['Server', el('span', { class: 'inline' }, linked.map((s) => el('a', { href: targetHref(s.id) }, s.name)))] : null,
  ]),
  d.storageReachable == null && d.belnetReachable == null
    ? foot('Reachability results are only returned by RPC nodes that run as master nodes themselves. Add your own MN daemon as an RPC endpoint in Settings → Networks to see them.') : null,
  /^https?:\/\//.test(explorerBase) && typeof d.pubkey === 'string' ? foot(el('a', { href: `${explorerBase.replace(/\/$/, '')}/mn/${encodeURIComponent(d.pubkey)}`, target: '_blank', rel: 'noopener noreferrer' },
    `View on ${explorerBase.replace(/^https?:\/\//, '').replace(/\/$/, '')} `, icon('external', { size: 13 }))) : null));

  const contributors = arr(stake?.contributors).filter((c) => c && typeof c === 'object');
  if (contributors.length) {
    out.push(section('Stake contributors', el('div', { class: 'group' }, el('table', { class: 'list' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Contributor'), el('th', { class: 'n' }, 'Amount (BDX)'))),
      el('tbody', {}, contributors.map((c) => el('tr', {},
        el('td', {}, el('code', {}, txt(c.short, short(c.address))), c.address === d.operator ? [' ', el('span', { class: 'tag' }, 'operator')] : null),
        el('td', { class: 'n' }, num(c.amount), toNum(c.reserved) > toNum(c.amount) ? el('span', { class: 'muted' }, ` (reserved ${num(c.reserved)})`) : null))))))));
  }
  const ports = arr(d.ports).filter((p) => p && typeof p === 'object');
  if (ports.length) {
    out.push(section('Port probes from this monitor', el('div', { class: 'group' }, ports.map((p) => el('div', { class: 'row' },
      el('div', { class: 'grow' }, el('div', { class: 't' }, txt(p.label, 'Port')), el('div', { class: 's' }, el('code', {}, `${txt(d.ip, '?')}:${txt(p.port, '?')}`))),
      p.ok ? badge('ok', `Open · ${millis(p.ms)}`) : badge('warn', 'No connection'))))));
  }
  return out;
}

const lagCell = (lag) => (toNum(lag) == null ? DASH : toNum(lag) === 0 ? badge('ok', 'Synced') : `${num(lag)} blocks`);
function daemonRows(d) {
  return [
    ['Height', num(d.height)],
    ['Behind network', lagCell(d.lag)],
    ['Network', txt(d.nettype)],
    ['Version', txt(d.version)],
    d.outgoing != null ? ['Peers', `${num(d.outgoing)} out · ${num(d.incoming ?? 0)} in`] : null,
    d.txPool != null ? ['Tx pool', num(d.txPool)] : null,
    d.freeSpace != null ? ['Free disk', bytes(d.freeSpace)] : null,
    d.dbSize != null ? ['Database', bytes(d.dbSize)] : null,
    toNum(d.startTime) ? ['Running since', `${when(d.startTime * 1000)} (${ago(d.startTime * 1000)})`] : null,
    d.masterNode ? ['Storage server ping', toNum(d.lastStoragePing) ? ago(d.lastStoragePing * 1000) : 'never'] : null,
    d.masterNode ? ['BelNet ping', toNum(d.lastBelnetPing) ? ago(d.lastBelnetPing * 1000) : 'never'] : null,
    d.ms != null ? ['RPC latency', millis(d.ms)] : null,
  ];
}

/** Blocks behind, against the critical limit. */
function syncGauge(lag, critAt, warnAt) {
  const l = toNum(lag); const c = toNum(critAt);
  if (l == null || !(c > 0)) return null;
  const stt = l >= c ? 'crit' : toNum(warnAt) != null && l >= warnAt ? 'warn' : 'ok';
  return { title: 'Sync', value: Math.min(100, (l / c) * 100), status: stt, center: num(l), sub: 'behind', detail: l === 0 ? 'In step with the network' : `critical at ${num(c)} blocks`, label: `${num(l)} blocks behind the network, ${STATE_WORD[stt]}; critical at ${c}` };
}
function latencyGauge(ms, warnAt) {
  const m = toNum(ms); const w = toNum(warnAt);
  if (m == null || !(w > 0)) return null;
  const stt = m >= w ? 'warn' : 'ok';
  return { title: 'Response time', value: Math.min(100, (m / w) * 100), status: stt, center: m >= 10000 ? `${(m / 1000).toFixed(0)}s` : num(Math.round(m)), sub: m >= 10000 ? null : 'ms', detail: `slow from ${num(w)} ms`, label: `Response time ${Math.round(m)} milliseconds, ${STATE_WORD[stt]}; slow from ${w}` };
}

function daemonDetails(t, d, th) {
  return [
    glance(syncGauge(d.lag, th.heightLagCrit, th.heightLagWarn)),
    section('Daemon', kv([['RPC', el('code', {}, txt(t.url))], ...daemonRows(d)]),
      d.outgoing == null ? foot('Peers, disk and companion-service pings are only exposed on the admin RPC (usually localhost). Install the agent on that server to see them.') : null)];
}

function httpDetails(t, d, th) {
  const url = typeof t.url === 'string' ? t.url : '';
  const cert = obj(d.cert);
  return [
    glance(t.type === 'explorer' ? syncGauge(d.lag, th.explorerLagCrit, th.explorerLagWarn) : null, latencyGauge(d.ms, th.httpLatencyWarnMs)),
    section(t.type === 'explorer' ? 'Explorer' : 'HTTP check', kv([
      ['URL', /^https?:\/\//.test(url) ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, url) : txt(url)],
      typeof d.finalUrl === 'string' && d.finalUrl && d.finalUrl.replace(/\/$/, '') !== url.replace(/\/$/, '')
        ? ['Redirects to', el('span', {}, `→ ${d.finalUrl}`, toNum(d.redirects) ? el('span', { class: 'muted' }, ` (${plural(toNum(d.redirects), 'redirect')})`) : null)] : null,
      ['Status', d.status ? `HTTP ${txt(d.status)}` : txt(d.error)],
      ['Response time', millis(d.ms)],
      t.type === 'explorer' ? ['Displayed height', num(d.height)] : null,
      t.type === 'explorer' ? ['Behind network', lagCell(d.lag)] : null,
      d.cert || d.certDaysLeft != null ? ['TLS certificate', `${num(d.certDaysLeft)} days left${cert.validTo ? ` (expires ${dateOnly(cert.validTo)})` : ''}`] : null,
      cert.issuer ? ['Issuer', txt(cert.issuer)] : null,
    ]))];
}

function tcpDetails(t, d) {
  return section('TCP port', kv([
    ['Address', el('code', {}, `${txt(t.host, '?')}:${txt(t.port, '?')}`)],
    ['Connect time', d.ms != null ? millis(d.ms) : txt(d.error)],
  ]));
}

function serverDetails(t, d, th) {
  if (d.waiting) return [];
  const out = [];
  const tracked = new Set(S.data.targets.filter((x) => x.type === 'masternode').map((x) => `${netOf(x)}:${x.pubkey}`));
  const load = arr(d.load).map((x) => fixed(x, 2));
  const skew = toNum(d.skewSec);
  const netIf = d.net && typeof d.net === 'object' ? d.net : null;
  const disks = arr(d.disks).filter((x) => x && typeof x === 'object');
  out.push(section('Host', kv([
    ['Hostname', txt(d.hostname)],
    ['OS', txt(d.os)],
    ['Kernel', txt(d.kernel)],
    ['Uptime', dur(d.uptimeSec)],
    ['Load (1/5/15 min)', load.length ? `${load.join(' / ')} on ${num(d.cpus)} CPUs` : DASH],
    ['Memory', toNum(d.memPct) != null ? `${fixed(d.memPct, 0, '%')} of ${bytes(obj(d.mem).total)}` : DASH],
    netIf ? ['Network', `${txt(netIf.iface, 'interface')}: ↓ ${rate(netIf.rxRate)} · ↑ ${rate(netIf.txRate)}`] : null,
    ['Clock', skew != null ? `${skew >= 0 ? '+' : ''}${skew.toFixed(1)}s vs monitor${d.ntpSynced === false ? ' · NTP not synced' : d.ntpSynced ? ' · NTP synced' : ''}` : DASH],
    ['Agent', `v${txt(d.agentVersion, '?')} · last report ${dur(toNum(d.lastReportAgeSec) ?? 0)} ago`],
  ])));
  if (disks.length > 3 || (disks.length && !disks.some((x) => toNum(x.pct) != null))) {
    out.push(section('Disks', el('div', { class: 'group' }, disks.map((x) => el('div', { class: 'meter-row' },
      el('div', { class: 'inline' }, el('b', {}, txt(x.mount, '?')), el('span', { class: 'muted small num' }, `${fixed(x.pct, 0, '%')} · ${bytes(x.free)} free of ${bytes(x.total)}`)),
      meter(x.pct, th.diskWarnPct, th.diskCritPct))))));
  }

  if (d.belnet && typeof d.belnet === 'object') {
    const b = d.belnet;
    out.push(section(b.exit ? 'BelNet exit node' : 'BelNet', kv([
      ['Router DNS', b.dns_ok ? badge('ok', `Answering · ${millis(b.dns_ms)}`) : badge('crit', txt(b.dns_error, 'Not answering'))],
      ['Address', typeof b.address === 'string' && b.address ? copyable(b.address, b.address) : DASH],
      b.iface ? ['Interface', b.iface_exists === false ? badge('crit', `${txt(b.iface)} missing`) : el('span', { class: 'inline' }, txt(b.iface), b.iface_up ? badge('ok', 'Up') : badge('crit', 'Down'))] : null,
      b.iface_exists ? ['Throughput', `↓ ${rate(b.rxRate)} · ↑ ${rate(b.txRate)}`] : null,
      b.exit ? ['IP forwarding', b.ip_forward ? badge('ok', 'Enabled') : badge('crit', 'Disabled')] : null,
    ])));
  }

  for (const dm of arr(d.daemons).filter((x) => x && typeof x === 'object')) {
    const mn = obj(dm.mn);
    const nettype = typeof dm.nettype === 'string' ? dm.nettype : 'mainnet';
    out.push(section(`Local beldexd (${txt(dm.rpc, 'RPC')})${nettype !== 'mainnet' ? ` · ${NET_LABEL[nettype] || nettype}` : ''}`,
      dm.error ? card(el('div', { class: 'inline' }, glyph('crit', { size: 18 }), el('span', { class: 'grow' }, txt(dm.error, 'Error')))) : kv([
        ...daemonRows(dm),
        typeof mn.pubkey === 'string' && mn.pubkey ? ['Master node', el('span', { class: 'inline' }, el('code', {}, short(mn.pubkey, 10, 8)),
          tracked.has(`${nettype}:${mn.pubkey}`) ? el('span', { class: 'tag' }, 'tracked')
            : !isAdmin() ? null : el('button', {
              type: 'button', class: 'btn small tint',
              onclick: act(async () => {
                await api('/api/targets', { method: 'POST', body: { type: 'masternode', name: `${t.name} MN`, pubkey: mn.pubkey, network: nettype } });
                toast('Masternode added', 'ok');
                await refresh();
              }),
            }, 'Track this masternode'))] : null,
      ])));
  }

  const services = arr(d.services).filter((x) => x && typeof x === 'object');
  const containers = arr(d.containers).filter((x) => x && typeof x === 'object');
  if (services.length || containers.length) {
    const restarts = (x) => (toNum(x.restarts) != null ? plural(toNum(x.restarts), 'restart') : null);
    out.push(section('Services', el('div', { class: 'group' },
      services.map((s) => el('div', { class: 'row' },
        el('div', { class: 'grow' }, el('div', { class: 't' }, el('code', {}, txt(s.name, '?'))), restarts(s) ? el('div', { class: 's' }, restarts(s)) : null),
        s.state === 'active' ? badge('ok', txt(s.sub, 'active')) : badge('crit', `${txt(s.state, 'unknown')}${s.sub ? ` (${txt(s.sub)})` : ''}`))),
      containers.map((c) => el('div', { class: 'row' },
        el('div', { class: 'grow' }, el('div', { class: 't' }, el('code', {}, `docker:${txt(c.name, '?')}`)), restarts(c) ? el('div', { class: 's' }, restarts(c)) : null),
        c.status === 'running' && c.health !== 'unhealthy' ? badge('ok', txt(c.health, 'running')) : badge('crit', c.health === 'unhealthy' ? 'unhealthy' : txt(c.status, 'missing')))))));
  }
  const http = arr(d.http).filter((x) => x && typeof x === 'object');
  if (http.length) {
    out.push(section('Local HTTP checks', el('div', { class: 'group' }, http.map((h) => el('div', { class: 'row' },
      el('div', { class: 'grow' }, el('div', { class: 't' }, txt(h.name, 'Check')), el('div', { class: 's num' }, millis(h.ms))),
      h.ok ? badge('ok', `HTTP ${txt(h.status, '')}`) : badge('crit', txt(h.error, `HTTP ${txt(h.status, 'error')}`)))))));
  }
  return out;
}
