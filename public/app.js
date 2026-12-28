/* Beldex Ops Monitor — dashboard (no build step, no framework). */
import { qrSvg } from './qr.js';
import { timeChart, dayStrip } from './charts.js';
import { NETWORKS, HAS_NETWORK, parseImport, keyOf, CSV_TEMPLATE } from './importer.js';

const NET_LABEL = { mainnet: 'Mainnet', testnet: 'Testnet', devnet: 'Devnet' };
const NET_SHORT = { mainnet: 'Main', testnet: 'Test', devnet: 'Dev' };
const netOf = (t) => (HAS_NETWORK.has(t.type) ? t.network || 'mainnet' : null);
// Desktop app bridge (set by the Electron preload); null in browsers.
const desktop = window.bdxDesktop || null;

// ------------------------------------------------------------------ helpers

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
    else if (k === 'value') e.value = v;
    else if (k === 'checked') e.checked = !!v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return e;
}

const $ = (sel, root = document) => root.querySelector(sel);
/** replaceChildren that skips null/false (the DOM would render them as text). */
const put = (node, ...kids) => node.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));

/**
 * Update `old` to look like `next` without rebuilding it, so live updates don't flicker,
 * lose the scroll position or close an open menu. Rows whose controls act on one item
 * carry data-key (cards: href): a different key is a different item and is replaced whole.
 */
const CONTROLS = new Set(['BUTTON', 'SELECT', 'INPUT', 'TEXTAREA', 'FORM', 'svg']);
function morph(old, next) {
  if (old === next) return;
  if (old.nodeType === 3 && next.nodeType === 3) { if (old.data !== next.data) old.data = next.data; return; }
  if (old.nodeType !== 1 || next.nodeType !== 1 || old.tagName !== next.tagName
    || old.dataset.key !== next.dataset.key || old.getAttribute('href') !== next.getAttribute('href')) { old.replaceWith(next); return; }
  if (old.dataset.panel || next.dataset.panel) { if (old.dataset.panel !== next.dataset.panel) old.replaceWith(next); return; }
  if (CONTROLS.has(old.tagName)) {
    // Fresh handlers come with the new control; one in use stays as it is.
    const busy = old === document.activeElement || old.matches(':hover, :active');
    if (!(busy && (old.id === 'search' || old.isEqualNode(next)))) old.replaceWith(next);
    return;
  }
  for (const { name } of [...old.attributes]) if (!next.hasAttribute(name)) old.removeAttribute(name);
  for (const { name, value } of [...next.attributes]) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  morphChildren(old, [...next.childNodes]);
}
function morphChildren(parent, next) {
  const old = [...parent.childNodes];
  next.forEach((n, i) => { if (old[i]) morph(old[i], n); else parent.append(n); });
  old.slice(next.length).forEach((n) => n.remove());
}

function dur(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
const ago = (ts) => (!ts ? '—' : (Date.now() - ts) < 5000 ? 'just now' : `${dur((Date.now() - ts) / 1000)} ago`);
const num = (n) => (n == null ? '—' : Number(n).toLocaleString());
function bytes(n) {
  if (n == null) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
}
const rate = (bps) => (bps == null ? '—' : `${bytes(bps)}/s`);
function uptimePct(x) {
  if (x == null) return '—';
  if (x >= 0.99995) return '100%';
  return `${(x * 100).toFixed(2)}%`;
}
const short = (s, a = 8, b = 6) => (s && s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s || '—');
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function when(ts) {
  const d = new Date(ts);
  const today = new Date();
  return d.toDateString() === today.toDateString() ? clock(ts) : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${clock(ts)}`;
}

const STATUS = {
  ok: { label: 'OK', icon: '✓' },
  info: { label: 'Info', icon: 'i' },
  warn: { label: 'Warning', icon: '!' },
  crit: { label: 'Critical', icon: '✕' },
  unknown: { label: 'Unknown', icon: '?' },
};
const RANK = { crit: 4, warn: 3, unknown: 2, info: 1, ok: 0 };

function badge(status, label) {
  const m = STATUS[status] || STATUS.unknown;
  return el('span', { class: `status s-${status in STATUS ? status : 'unknown'}` },
    el('span', { class: 'dot', 'aria-hidden': 'true' }, m.icon), label || m.label);
}

const TYPE_LABEL = { masternode: 'Masternode', daemon: 'Daemon RPC', explorer: 'Explorer', http: 'HTTP check', tcp: 'TCP port', server: 'Server agent' };
const ROLE_LABEL = { masternode: 'Masternode host', exitnode: 'BelNet exit node', explorer: 'Explorer host', server: 'Server' };
const GROUPS = [['mn', 'Masternodes'], ['exit', 'Exit nodes'], ['explorer', 'Explorers'], ['daemon', 'Daemons'], ['server', 'Servers'], ['check', 'Checks']];
function groupOf(t) {
  if (t.type === 'masternode') return 'mn';
  if (t.type === 'daemon') return 'daemon';
  if (t.type === 'explorer') return 'explorer';
  if (t.type === 'server') return t.role === 'exitnode' ? 'exit' : t.role === 'explorer' ? 'explorer' : 'server';
  return 'check';
}
const typeLine = (t) => (t.type === 'server' ? `${ROLE_LABEL[t.role] || 'Server'} · agent` : TYPE_LABEL[t.type] || t.type);
const statusOf = (t) => t.result?.status || 'unknown';

let toastTimer;
function toast(msg) {
  let t = $('.toast');
  if (!t) { t = el('div', { class: 'toast', role: 'status' }); document.body.append(t); }
  t.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 3500);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied');
  } catch {
    window.prompt('Copy this:', text);
  }
}

// ------------------------------------------------------------------ api

class AuthError extends Error {}

async function api(path, { method = 'GET', body, signal } = {}) {
  const res = await fetch(path, {
    method,
    signal,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-bdxmon': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = {};
  try { json = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && path !== '/api/login' && path !== '/api/password') throw new AuthError(json.error || 'Not logged in');
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

// ------------------------------------------------------------------ state

const S = {
  data: null,
  authed: false,
  filter: localStorage.getItem('filter') || 'all',
  net: localStorage.getItem('netFilter') || 'all',
  problemsOnly: localStorage.getItem('problemsOnly') === '1',
  search: '',
  es: null,
  lastToken: null,
  tag: localStorage.getItem('tagFilter') || '',
  selecting: false,
  selected: new Set(),
  cursor: '', // position in the server's change log, for incremental refreshes
  failures: 0, // refreshes that failed in a row
  lastOk: 0,
};

/** False for read-only sessions; the server enforces it, this only hides the controls. */
const isAdmin = () => S.data?.role !== 'viewer';

function applyTheme() {
  const t = localStorage.getItem('theme') || 'auto';
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
}
applyTheme();

/** Apply an incremental answer from /api/state?since=… to S.data. */
function mergeState(d) {
  const byId = new Map(d.full ? [] : S.data.targets.map((t) => [t.id, t]));
  for (const [id, t] of Object.entries(d.targets)) byId.set(id, t);
  S.data = { ...(d.full ? {} : S.data), ...d.sections, now: d.now, targets: d.order.map((id) => byId.get(id)).filter(Boolean) };
  S.cursor = d.cursor;
}

let refreshing = null;
let refreshAgain = false;
/** Concurrent calls share one request; a call during it triggers one more afterwards. */
function refresh() {
  if (refreshing) { refreshAgain = true; return refreshing; }
  refreshing = (async () => {
    do { refreshAgain = false; await refreshOnce(); } while (refreshAgain);
  })().finally(() => { refreshing = null; });
  return refreshing;
}

async function refreshOnce() {
  try {
    const signal = AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined;
    mergeState(await api(`/api/state?since=${encodeURIComponent(S.data ? S.cursor : '')}`, { signal }));
    S.authed = true;
    S.failures = 0;
    S.lastOk = Date.now();
    render();
    if (desktop) desktop.status(overallSummary());
  } catch (e) {
    if (e instanceof AuthError) {
      S.authed = false; S.data = null; S.cursor = '';
      render();
      if (desktop) desktop.status({ worst: 'unknown', problem: 'Signed out — open the dashboard to sign in' });
      return;
    }
    S.failures++;
    if (S.data && S.failures === 1) render(); // show the "connection lost" banner
    if (!S.data) toast(`Refresh failed: ${e.message}`);
    // Never leave a green tray icon when the monitor itself is gone.
    if (desktop && S.failures >= 2) {
      desktop.status({ worst: 'unknown', problem: 'Cannot reach the monitor' });
      if (S.failures === 4) desktop.notify({ title: '🔴 Monitor unreachable', body: `No connection to ${location.host} — alerts cannot reach this computer.`, severity: 'crit', url: '#/' });
    }
    setTimeout(() => { if (S.authed && S.failures) refresh(); }, Math.min(60000, 5000 * S.failures));
  }
}

let refreshTimer;
function scheduleRefresh() {
  // Hidden tabs catch up when they are shown again; the desktop app always needs its tray status.
  if (!desktop && document.visibilityState === 'hidden') return;
  refreshTimer ??= setTimeout(() => { refreshTimer = null; refresh(); }, 300);
}

function connectStream() {
  if (S.es || !window.EventSource) return;
  S.es = new EventSource(desktop ? '/api/stream?notify=1' : '/api/stream');
  S.es.addEventListener('update', scheduleRefresh);
  if (desktop) S.es.addEventListener('notify', (e) => { try { desktop.notify(JSON.parse(e.data)); } catch { /* ignore */ } });
  S.es.onerror = () => {
    scheduleRefresh(); // notices a lost connection or an ended session right away
    // EventSource retries dropped connections, but gives up for good on an HTTP error
    // (e.g. 502 from the proxy while the monitor restarts).
    if (S.es?.readyState !== EventSource.CLOSED) return;
    S.es = null;
    setTimeout(() => { if (S.authed) connectStream(); }, 5000);
  };
}

// Fallback poll (also catches session expiry).
setInterval(() => { if (S.authed && (desktop || document.visibilityState === 'visible')) refresh(); }, 60000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.authed) refresh(); });

// ------------------------------------------------------------------ routing

function route() {
  const h = location.hash.replace(/^#\/?/, '');
  const [name, arg] = h.split('/');
  return { name: name || 'home', arg: arg ? decodeURIComponent(arg) : null };
}
const FORM_ROUTES = new Set(['settings', 'add', 'edit', 'import', 'setup', 'welcome']);
const ADMIN_ROUTES = new Set(['add', 'edit', 'import', 'setup']);
let lastRouteKey = null;

window.addEventListener('hashchange', () => render(true));

// ------------------------------------------------------------------ shell

function render(navigated = false) {
  const app = $('#app');
  if (!S.authed) {
    if (S.es) { S.es.close(); S.es = null; }
    put(app, loginView());
    return;
  }
  connectStream();
  const r = route();
  const key = `${r.name}/${r.arg || ''}`;
  // Don't wipe a form the user is typing in because of a background update.
  const keepMain = !navigated && FORM_ROUTES.has(r.name) && lastRouteKey === key && $('main');
  if (!$('.topbar')) {
    put(app, el('header', { class: 'topbar' }), el('main'), el('nav', { class: 'bottomnav', 'aria-label': 'Main' }));
  }
  renderTopbar(r);
  renderBottomNav(r);
  if (!keepMain) {
    const main = $('main');
    const y = navigated ? 0 : window.scrollY;
    const typing = !navigated && document.activeElement?.id === 'search' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    const view = viewFor(r);
    if (navigated || lastRouteKey !== key || !main.firstChild) {
      put(main, view);
      view.classList?.add('enter');
    } else morph(main.firstChild, view);
    for (const p of main.querySelectorAll('[data-panel]')) {
      const live = panels.get(p.dataset.panel)?.node;
      if (live && live !== p) p.replaceWith(live);
    }
    if (typing) { const q = $('#search'); if (q) { q.focus({ preventScroll: true }); q.setSelectionRange(...typing); } }
    if (navigated) window.scrollTo(0, y);
  }
  lastRouteKey = key;
}

function navLinks(r) {
  const open = S.data.alerts.filter((a) => !a.acked && a.severity !== 'info').length;
  return [
    ['home', '#/', 'Dashboard', '▦'],
    ['alerts', '#/alerts', 'Alerts', '⚑', open],
    ['reports', '#/reports', 'Reports', '▤'],
    ['events', '#/events', 'Events', '☰'],
    ['settings', '#/settings', 'Settings', '⚙'],
  ].map(([name, href, label, ico, count]) => {
    const active = r.name === name || (name === 'home' && ['t', 'add', 'edit', 'import', 'setup'].includes(r.name)) || (name === 'settings' && r.name === 'welcome');
    return { href, label, ico, count, active };
  });
}

function renderTopbar(r) {
  const d = S.data;
  const nets = d.activeNetworks?.length ? d.activeNetworks : ['mainnet'];
  const paused = d.settings.notify.pausedUntil > Date.now();
  morphChildren($('.topbar'), [
    el('a', { class: 'brand', href: '#/' }, el('img', { src: '/icons/icon-192.png', alt: '' }), 'Beldex Ops'),
    el('div', { class: 'chain' },
      nets.length === 1
        ? [el('span', {}, 'Height ', el('b', {}, num(d.refs?.[nets[0]]?.height))),
          d.networks?.[nets[0]] ? el('span', {}, 'Active MNs ', el('b', {}, num(d.networks[nets[0]].active))) : null]
        : nets.map((n) => el('span', { title: `${NET_LABEL[n]} height` }, `${NET_SHORT[n]} `, el('b', {}, num(d.refs?.[n]?.height)))),
      paused ? el('span', {}, el('b', {}, '⏸ Paused')) : null),
    el('div', { class: 'spacer' }),
    installButton(true) || el('span'),
    el('nav', { class: 'topnav', 'aria-label': 'Main' }, navLinks(r).map((l) => el('a', { href: l.href, class: l.active ? 'active' : null },
      l.label, l.count ? el('span', { class: 'count-badge' }, l.count) : null))),
  ].filter(Boolean));
}

function renderBottomNav(r) {
  morphChildren($('.bottomnav'), navLinks(r).map((l) => el('a', { href: l.href, class: l.active ? 'active' : null },
    el('span', { class: 'ico', 'aria-hidden': 'true' }, l.ico),
    el('span', {}, l.label, l.count ? el('span', { class: 'count-badge' }, l.count) : null))));
}

function viewFor(r) {
  if (!isAdmin() && ADMIN_ROUTES.has(r.name)) return el('div', { class: 'empty' }, 'You are signed in read-only. ', el('a', { href: '#/' }, 'Back to dashboard'));
  switch (r.name) {
    case 't': return detailView(r.arg);
    case 'alerts': return alertsView();
    case 'events': return eventsView();
    case 'reports': return reportsView();
    case 'settings': return isAdmin() ? settingsView() : viewerSettingsView();
    case 'add': return addView(r.arg);
    case 'edit': return editView(r.arg);
    case 'import': return importView();
    case 'setup': return setupView();
    case 'welcome': return welcomeView();
    case 'pair': location.hash = '#/welcome'; return el('div');
    default: return dashboardView();
  }
}

// ------------------------------------------------------------------ login

function loginView() {
  const err = el('div', { class: 'error', role: 'alert' }, S.pairError || '');
  S.pairError = null;
  const pw = el('input', { type: 'password', id: 'pw', autocomplete: 'current-password', required: true, autofocus: true });
  const form = el('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      try {
        await api('/api/login', { method: 'POST', body: { password: pw.value } });
        await refresh();
      } catch (x) {
        err.textContent = x.message;
      }
    },
  },
  el('div', { class: 'row' }, el('label', { class: 'lbl', for: 'pw' }, 'Password'), pw),
  el('button', { class: 'btn primary', type: 'submit', style: { width: '100%' } }, 'Sign in'), err);
  return el('div', { class: 'login' },
    el('img', { src: '/icons/icon-192.png', alt: '' }),
    el('h1', {}, 'Beldex Ops Monitor'),
    el('p', { class: 'muted small' }, 'Masternodes · Daemons · Explorers · Exit nodes · Servers'),
    form);
}

// ------------------------------------------------------------------ status strip + tooltip

let tipEl;
function showTip(e, text) {
  if (!tipEl) { tipEl = el('div', { class: 'tooltip', role: 'tooltip' }); document.body.append(tipEl); }
  tipEl.textContent = text;
  tipEl.style.display = 'block';
  const x = Math.min(e.clientX + 12, window.innerWidth - tipEl.offsetWidth - 8);
  const y = e.clientY - tipEl.offsetHeight - 12;
  tipEl.style.left = `${Math.max(8, x)}px`;
  tipEl.style.top = `${y < 8 ? e.clientY + 16 : y}px`;
}
function hideTip() { if (tipEl) tipEl.style.display = 'none'; }
document.addEventListener('scroll', hideTip, { passive: true });

const CODE_LABEL = { '-1': 'Unknown', 0: 'OK', 1: 'OK (info)', 2: 'Warning', 3: 'Critical' };

/** 288 five-minute buckets -> 48 half-hour cells showing the worst status. */
function strip(timeline, big = false) {
  const now = Date.now();
  const cells = [];
  for (let i = 0; i < 48; i++) {
    const slice = (timeline || []).slice(i * 6, i * 6 + 6).filter((c) => c > -2);
    const code = slice.length ? Math.max(...slice) : null;
    const end = now - (47 - i) * 30 * 60000;
    const start = end - 30 * 60000;
    const tip = `${clock(start)}–${clock(end)} · ${code == null ? 'No data' : CODE_LABEL[code]}`;
    cells.push(el('span', {
      class: `cell${code == null ? '' : ` c${code}`}`,
      'data-tip': tip,
      onpointerenter: (e) => showTip(e, e.currentTarget.dataset.tip),
      onpointermove: (e) => showTip(e, e.currentTarget.dataset.tip),
      onpointerleave: hideTip,
    }));
  }
  return el('div', {},
    el('div', { class: `strip${big ? ' big' : ''}`, role: 'img', 'aria-label': 'Status over the last 24 hours' }, cells),
    el('div', { class: 'strip-axis' }, el('span', {}, '24h ago'), el('span', {}, 'now')));
}

// ------------------------------------------------------------------ dashboard

function dashboardView() {
  const d = S.data;
  const frag = el('div');
  frag.append(...banners());

  const urgent = d.alerts.filter((a) => !a.acked && (a.severity === 'crit' || a.severity === 'warn'))
    .sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.since - b.since);
  if (urgent.length) {
    frag.append(el('div', { class: 'panel' },
      el('div', { class: 'inline' }, el('h2', { style: { margin: 0, flex: 1 } }, `Open alerts (${urgent.length})`),
        el('a', { class: 'btn small', href: '#/alerts' }, 'All alerts')),
      urgent.slice(0, 5).map(alertRow)));
  }

  if (!d.targets.length) {
    frag.append(el('div', { class: 'panel empty' },
      el('h2', {}, 'Nothing monitored yet'),
      el('p', {}, 'The setup guide finds your masternodes from your wallet address (mainnet, testnet, devnet), adds your explorers and connects your phone. Or import a list you already have.'),
      el('div', { class: 'inline', style: { justifyContent: 'center' } },
        el('a', { class: 'btn primary', href: '#/setup' }, 'Start setup'),
        el('a', { class: 'btn', href: '#/import' }, 'Import a list'),
        el('a', { class: 'btn', href: '#/add' }, 'Add one by one'))));
    return frag;
  }

  // Summary tiles
  const tiles = el('div', { class: 'tiles' });
  const inNet = (t) => S.net === 'all' || netOf(t) === S.net || (netOf(t) === null && S.net === 'mainnet');
  for (const [g, label] of GROUPS) {
    const ts = d.targets.filter((t) => groupOf(t) === g && inNet(t));
    if (!ts.length) continue;
    const healthy = ts.filter((t) => ['ok', 'info'].includes(statusOf(t))).length;
    const worst = ts.map(statusOf).sort((a, b) => RANK[b] - RANK[a])[0];
    tiles.append(el('button', {
      class: `tile${S.filter === g ? ' active' : ''}`, type: 'button',
      onclick: () => setFilter(S.filter === g ? 'all' : g),
    },
    el('div', { class: 'label' }, label),
    el('div', { class: 'value' }, healthy, el('small', {}, ` / ${ts.length} healthy`)),
    badge(worst, worst === 'ok' ? 'All good' : null)));
  }
  frag.append(tiles);

  // Network filter (only when more than one network is in use)
  const usedNets = NETWORKS.filter((n) => d.targets.some((t) => netOf(t) === n));
  if (usedNets.length > 1) {
    frag.insertBefore(el('div', { class: 'toolbar' }, el('span', { class: 'small muted' }, 'Network'),
      [['all', 'All networks'], ...usedNets.map((n) => [n, NET_LABEL[n]])].map(([v, l]) =>
        el('button', { class: `chip${S.net === v ? ' active' : ''}`, onclick: () => { S.net = v; localStorage.setItem('netFilter', v); render(); } }, l))), tiles);
  }

  // Toolbar
  const search = el('input', { type: 'text', id: 'search', placeholder: 'Search…', value: S.search, 'aria-label': 'Search targets', style: { maxWidth: '220px' } });
  search.addEventListener('input', () => { S.search = search.value; renderCards(); });
  frag.append(el('div', { class: 'toolbar' },
    el('button', { class: `chip${S.filter === 'all' ? ' active' : ''}`, onclick: () => setFilter('all') }, 'All'),
    GROUPS.filter(([g]) => d.targets.some((t) => groupOf(t) === g)).map(([g, label]) =>
      el('button', { class: `chip${S.filter === g ? ' active' : ''}`, onclick: () => setFilter(g) }, label)),
    el('label', { class: 'check small' }, el('input', {
      type: 'checkbox', checked: S.problemsOnly,
      onchange: (e) => { S.problemsOnly = e.target.checked; localStorage.setItem('problemsOnly', S.problemsOnly ? '1' : '0'); renderCards(); },
    }), 'Problems only'),
    el('span', { class: 'grow' }),
    search,
    isAdmin() ? [
      el('button', { class: 'btn', onclick: () => { S.selecting = !S.selecting; S.selected.clear(); render(); } }, S.selecting ? 'Done' : 'Select'),
      el('a', { class: 'btn', href: '#/import' }, 'Import'),
      el('a', { class: 'btn primary', href: '#/add' }, '+ Add')] : null));
  const tags = [...new Set(d.targets.flatMap((t) => t.tags || []))].sort((a, b) => a.localeCompare(b));
  if (S.tag && !tags.includes(S.tag)) S.tag = '';
  if (tags.length) {
    frag.append(el('div', { class: 'toolbar' }, el('span', { class: 'small muted' }, 'Tags'), ['', ...tags].map((g) =>
      el('button', { class: `chip${S.tag === g ? ' active' : ''}`, onclick: () => { S.tag = g; localStorage.setItem('tagFilter', g); render(); } }, g || 'Any'))));
  }
  if (S.selecting) frag.append(bulkBar());

  frag.append(el('div', { class: 'cards', id: 'cards' }, cardList()));
  return frag;
}

const visibleTargets = () => {
  const q = S.search.trim().toLowerCase();
  return S.data.targets
    .filter((t) => S.filter === 'all' || groupOf(t) === S.filter)
    .filter((t) => S.net === 'all' || netOf(t) === S.net || (netOf(t) === null && S.net === 'mainnet'))
    .filter((t) => !S.problemsOnly || ['crit', 'warn', 'unknown'].includes(statusOf(t)))
    .filter((t) => !S.tag || (t.tags || []).includes(S.tag))
    .filter((t) => !q || [t.name, t.pubkey, t.url, t.host, ...(t.tags || [])].some((x) => (x || '').toLowerCase().includes(q)));
};

function bulkBar() {
  const run = async (action, extra = {}) => {
    const ids = [...S.selected];
    if (!ids.length) { toast('Select at least one target'); return; }
    if (action === 'delete' && !window.confirm(`Stop monitoring ${ids.length} target(s)? Their history will be deleted.`)) return;
    try {
      const r = await api('/api/bulk', { method: 'POST', body: { ids, action, ...extra } });
      toast(`Changed ${r.changed} target(s)`);
      if (action === 'delete') S.selected.clear();
      await refresh();
    } catch (e) { toast(e.message); }
  };
  const maint = el('select', { 'aria-label': 'Maintenance for the selection' }, el('option', { value: '' }, 'Maintenance…'),
    [[30, '30 minutes'], [60, '1 hour'], [240, '4 hours'], [1440, '24 hours'], [0, 'End maintenance']].map(([m, l]) => el('option', { value: m }, l)));
  maint.addEventListener('change', () => { if (maint.value !== '') run('maintenance', { minutes: Number(maint.value) }); maint.value = ''; });
  const askTag = (action) => { const tag = window.prompt(action === 'tag' ? 'Tag to add' : 'Tag to remove', S.tag); if (tag) run(action, { tag }); };
  const b = (label, fn, cls = '') => el('button', { class: `btn small ${cls}`, onclick: fn }, label);
  return el('div', { class: 'panel bulkbar toolbar' },
    el('b', { id: 'selcount' }, `${S.selected.size} selected`),
    b('All shown', () => { visibleTargets().forEach((t) => S.selected.add(t.id)); render(); }),
    b('None', () => { S.selected.clear(); render(); }),
    maint, b('Mute', () => run('mute')), b('Unmute', () => run('unmute')),
    b('Add tag', () => askTag('tag')), b('Remove tag', () => askTag('untag')),
    b('Show on status page', () => run('publish')), b('Hide from status page', () => run('unpublish')),
    b('Delete', () => run('delete'), 'danger'));
}

function setFilter(g) {
  S.filter = g;
  localStorage.setItem('filter', g);
  render();
}

function cardList() {
  const list = visibleTargets().sort((a, b) => RANK[statusOf(b)] - RANK[statusOf(a)] || a.name.localeCompare(b.name));
  return list.length ? list.map(card) : [el('div', { class: 'empty' }, 'No targets match.')];
}
function renderCards() {
  const box = $('#cards');
  if (box) morphChildren(box, cardList());
}

function card(t) {
  const r = t.result;
  const problems = (r?.problems || []).filter((p) => p.severity !== 'ok')
    .sort((a, b) => RANK[b.severity] - RANK[a.severity]).slice(0, 2);
  const sel = S.selecting && S.selected.has(t.id);
  const toggle = (e) => {
    if (!S.selecting) return;
    e.preventDefault();
    if (!S.selected.delete(t.id)) S.selected.add(t.id);
    renderCards();
    $('#selcount').textContent = `${S.selected.size} selected`;
  };
  return el('a', { class: `card${sel ? ' selected' : ''}`, href: `#/t/${encodeURIComponent(t.id)}`, onclick: toggle },
    el('div', { class: 'card-head' },
      el('div', { style: { minWidth: 0 } },
        el('div', { class: 'card-title' }, S.selecting ? (sel ? '☑ ' : '☐ ') : null, t.name,
          netOf(t) && netOf(t) !== 'mainnet' ? el('span', { class: `tag net-${netOf(t)}` }, NET_LABEL[netOf(t)]) : null,
          t.maintenance ? el('span', { class: 'tag' }, 'Maintenance') : null,
          t.muted ? el('span', { class: 'tag' }, 'Muted') : null),
        el('div', { class: 'card-type' }, typeLine(t), (t.tags || []).map((g) => el('span', { class: 'tag' }, g)))),
      badge(statusOf(t))),
    el('div', { class: 'card-summary' }, r ? r.summary : 'Waiting for first check…'),
    problems.length ? el('ul', { class: 'card-problems' }, problems.map((p) => el('li', {}, badge(p.severity, ' '), el('span', {}, p.message)))) : null,
    strip(t.timeline),
    el('div', { class: 'strip-axis' },
      el('span', {}, `Uptime 24h ${uptimePct(t.uptime24h)}`),
      el('span', {}, r ? `checked ${ago(r.checkedAt)}` : '')));
}

function banners() {
  const d = S.data;
  const out = [];
  const n = d.settings.notify;
  if (d.demo) out.push(el('div', { class: 'banner info' }, badge('info', 'Demo'), el('span', { class: 'grow' }, 'All nodes, numbers and events here are simulated. Nothing real is monitored.')));
  if (S.failures) {
    out.push(el('div', { class: 'banner crit', role: 'alert' }, badge('crit', 'Offline'),
      el('span', { class: 'grow' }, `Cannot reach the monitor — showing the state from ${when(S.lastOk)}. Retrying…`)));
  }
  if (n.pausedUntil > Date.now()) {
    out.push(el('div', { class: 'banner info' },
      el('span', { class: 'grow' }, `Notifications paused until ${when(n.pausedUntil)}`),
      isAdmin() ? el('button', { class: 'btn small', onclick: () => pause(0) }, 'Resume') : null));
  }
  for (const p of d.system?.problems || []) {
    out.push(el('div', { class: `banner ${p.severity}` }, badge(p.severity), el('span', { class: 'grow' }, p.message)));
  }
  if (isAdmin() && !d.demo && !d.pushDevices.length && !localStorage.getItem('dismissPushHint')) {
    out.push(el('div', { class: 'banner info' },
      el('span', { class: 'grow' }, 'No device receives push notifications yet. Enable them on your phone and desktop.'),
      el('a', { class: 'btn small primary', href: '#/settings' }, 'Set up'),
      el('button', { class: 'btn small', onclick: () => { localStorage.setItem('dismissPushHint', '1'); render(); } }, 'Dismiss')));
  }
  return out;
}

function alertRow(a) {
  const t = S.data.targets.find((x) => x.id === a.targetId);
  return el('div', { class: 'problem', 'data-key': a.id },
    badge(a.severity),
    el('div', { class: 'grow' },
      el('div', {}, t ? el('a', { href: `#/t/${encodeURIComponent(t.id)}` }, el('b', {}, a.targetName)) : el('b', {}, a.targetName), ' — ', a.message),
      el('div', { class: 'small muted' }, `since ${when(a.since)} (${dur((Date.now() - a.since) / 1000)})`,
        ackText(a), a.notifiedAt ? ' · notified' : '')),
    ackButtons(a));
}

const ackText = (a) => (a.snoozedUntil > Date.now() ? ` · snoozed until ${when(a.snoozedUntil)}` : a.acked ? ' · acknowledged' : '');
function ackButtons(a) {
  if (a.acked || !isAdmin()) return null;
  const snooze = el('select', { 'aria-label': 'Snooze this alert' }, el('option', { value: '' }, 'Snooze…'),
    [[60, '1 hour'], [240, '4 hours'], [1440, '24 hours'], [10080, '7 days']].map(([m, l]) => el('option', { value: m }, l)));
  snooze.addEventListener('change', () => { if (snooze.value) ack(a.id, Number(snooze.value)); });
  return el('div', { class: 'inline' }, el('button', { class: 'btn small', onclick: () => ack(a.id) }, 'Ack'), snooze);
}

async function ack(id, snoozeMin = 0) {
  try { await api(`/api/alerts/${encodeURIComponent(id)}/ack`, { method: 'POST', body: { snoozeMin } }); await refresh(); } catch (e) { toast(e.message); }
}
async function pause(minutes) {
  try { await api('/api/pause', { method: 'POST', body: { minutes } }); await refresh(); toast(minutes ? `Paused for ${dur(minutes * 60)}` : 'Notifications resumed'); } catch (e) { toast(e.message); }
}

// ------------------------------------------------------------------ alerts / events

function alertsView() {
  const list = [...S.data.alerts].sort((a, b) => Number(a.acked) - Number(b.acked) || RANK[b.severity] - RANK[a.severity] || a.since - b.since);
  return el('div', {},
    el('div', { class: 'inline' }, el('h1', { style: { flex: 1 } }, 'Alerts'),
      isAdmin() && list.some((a) => !a.acked) ? el('button', {
        class: 'btn', onclick: async () => { await api('/api/alerts/ack-all', { method: 'POST' }); refresh(); },
      }, 'Acknowledge all') : null),
    el('div', { class: 'panel' }, list.length ? list.map(alertRow) : el('div', { class: 'empty' }, badge('ok', 'All clear — no open alerts'))));
}

const EVENT_LABEL = { fire: 'Alert', resolve: 'Recovered', escalate: 'Escalated', ack: 'Acknowledged', reward: 'Reward', restart: 'Restart', change: 'Change', system: 'System', event: 'Event' };

function eventRow(ev, showTarget = true) {
  return el('div', { class: 'event' },
    el('time', { datetime: new Date(ev.ts).toISOString() }, when(ev.ts)),
    el('div', {},
      badge(ev.severity === 'ok' ? 'ok' : ev.severity, EVENT_LABEL[ev.type] || ev.type), ' ',
      showTarget ? el('b', {}, ev.targetName, ': ') : null, ev.message));
}

function eventsView() {
  const f = localStorage.getItem('eventFilter') || 'all';
  const match = { all: () => true, problems: (e) => ['fire', 'escalate'].includes(e.type), recoveries: (e) => e.type === 'resolve', activity: (e) => ['reward', 'restart', 'change', 'ack', 'system'].includes(e.type) }[f] || (() => true);
  const set = (v) => { localStorage.setItem('eventFilter', v); render(); };
  const list = S.data.events.filter(match);
  return el('div', {},
    el('h1', {}, 'Events'),
    el('div', { class: 'toolbar' }, [['all', 'All'], ['problems', 'Problems'], ['recoveries', 'Recoveries'], ['activity', 'Activity']].map(([v, l]) =>
      el('button', { class: `chip${f === v ? ' active' : ''}`, onclick: () => set(v) }, l))),
    el('div', { class: 'panel' }, list.length ? list.map((e) => eventRow(e)) : el('div', { class: 'empty' }, 'No events yet.')));
}

// ------------------------------------------------------------------ detail

function kv(rows) {
  return el('dl', { class: 'kv' }, rows.filter(Boolean).flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v ?? '—')]));
}

function yesNo(v, unknownText = 'Not reported') {
  if (v === true) return badge('ok', 'Reachable');
  if (v === false) return badge('crit', 'Failing tests');
  return el('span', { class: 'muted' }, unknownText);
}

function meter(pctVal, warnAt, critAt) {
  const cls = pctVal >= critAt ? 'crit' : pctVal >= warnAt ? 'warn' : '';
  return el('div', { class: `meter ${cls}` }, el('span', { style: { width: `${Math.min(100, Math.max(0, pctVal))}%` } }));
}

function detailView(id) {
  const t = S.data.targets.find((x) => x.id === id);
  if (!t) return el('div', { class: 'empty' }, 'Target not found. ', el('a', { href: '#/' }, 'Back to dashboard'));
  const r = t.result;
  const th = S.data.settings.thresholds;
  const frag = el('div');

  frag.append(el('a', { href: '#/', class: 'small muted' }, '← Dashboard'));
  frag.append(el('div', { class: 'detail-head' },
    el('h1', {}, t.name), badge(statusOf(t)),
    netOf(t) ? el('span', { class: `tag net-${netOf(t)}` }, NET_LABEL[netOf(t)]) : null,
    t.maintenance ? el('span', { class: 'tag' }, `Maintenance until ${when(t.maintenanceUntil)}`) : null,
    t.muted ? el('span', { class: 'tag' }, 'Muted') : null,
    t.public && S.data.settings.statusPage?.enabled ? el('span', { class: 'tag' }, 'On status page') : null,
    (t.tags || []).map((g) => el('span', { class: 'tag' }, g))));
  frag.append(el('div', { class: 'muted small' }, typeLine(t), r ? ` · checked ${ago(r.checkedAt)}` : '', r?.error ? ` · ${r.error}` : ''));

  const maint = el('select', { 'aria-label': 'Maintenance window', class: 'btn' },
    el('option', { value: '' }, t.maintenance ? 'Maintenance…' : 'Maintenance…'),
    [[30, '30 minutes'], [60, '1 hour'], [240, '4 hours'], [1440, '24 hours']].map(([m, l]) => el('option', { value: m }, l)),
    t.maintenance ? el('option', { value: '0' }, 'End maintenance') : null);
  maint.addEventListener('change', async () => {
    if (maint.value === '') return;
    await api(`/api/targets/${encodeURIComponent(t.id)}/maintenance`, { method: 'POST', body: { minutes: Number(maint.value) } });
    toast(Number(maint.value) ? 'Maintenance started — notifications held' : 'Maintenance ended');
    refresh();
  });
  if (isAdmin()) frag.append(el('div', { class: 'actions' },
    el('button', {
      class: 'btn primary',
      onclick: async (e) => {
        e.target.disabled = true;
        try { await api(`/api/targets/${encodeURIComponent(t.id)}/check`, { method: 'POST' }); await refresh(); toast('Checked'); } catch (x) { toast(x.message); } finally { e.target.disabled = false; }
      },
    }, 'Check now'),
    maint,
    el('button', {
      class: 'btn',
      onclick: async () => { await api(`/api/targets/${encodeURIComponent(t.id)}`, { method: 'PATCH', body: { muted: !t.muted } }); refresh(); },
    }, t.muted ? 'Unmute' : 'Mute'),
    el('a', { class: 'btn', href: `#/edit/${encodeURIComponent(t.id)}` }, 'Edit'),
    el('button', {
      class: 'btn danger',
      onclick: async () => {
        if (!window.confirm(`Stop monitoring "${t.name}"? Its history will be deleted.`)) return;
        await api(`/api/targets/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
        location.hash = '#/';
        refresh();
      },
    }, 'Delete')));

  // Problems
  const alerts = S.data.alerts.filter((a) => a.targetId === t.id);
  const problems = r?.problems || [];
  frag.append(el('div', { class: 'panel' },
    el('h2', {}, 'Health'),
    problems.length ? problems.sort((a, b) => RANK[b.severity] - RANK[a.severity]).map((p) => {
      const a = alerts.find((x) => x.key === p.key);
      return el('div', { class: 'problem', 'data-key': a?.id || p.key }, badge(p.severity),
        el('div', { class: 'grow' }, p.message,
          el('div', { class: 'small muted' }, a ? `alerting since ${when(a.since)}${ackText(a)}` : 'pending confirmation (next check)')),
        a ? ackButtons(a) : null);
    }) : el('div', {}, r ? badge('ok', 'No problems detected') : el('span', { class: 'muted' }, 'Waiting for the first check…'))));

  frag.append(el('div', { class: 'panel' },
    el('h2', {}, 'Last 24 hours'),
    strip(t.timeline, true),
    el('div', { class: 'inline small', style: { marginTop: '8px' } },
      el('span', {}, `Uptime 24h: `, el('b', {}, uptimePct(t.uptime24h))),
      el('span', {}, ` · 7 days: `, el('b', {}, uptimePct(t.uptime7d))))));

  frag.append(metricsPanel(t, th));

  const renderer = { masternode: mnDetails, daemon: daemonDetails, explorer: httpDetails, http: httpDetails, tcp: tcpDetails, server: serverDetails }[t.type];
  if (renderer && r) frag.append(...[].concat(renderer(t, r.data || {}, th)));
  if (t.type === 'server' && isAdmin()) frag.append(agentSetupPanel(t));
  if (t.notes) frag.append(el('div', { class: 'panel' }, el('h3', {}, 'Notes'), el('div', { style: { whiteSpace: 'pre-wrap' } }, t.notes)));

  const evs = S.data.events.filter((e) => e.targetId === t.id).slice(0, 40);
  frag.append(el('div', { class: 'panel' }, el('h2', {}, 'Recent events'),
    evs.length ? evs.map((e) => eventRow(e, false)) : el('div', { class: 'muted' }, 'No events yet.')));
  return frag;
}

/** Panels that load on their own keep their node between refreshes, so hover and open tables survive. */
const panels = new Map();
function loadedPanel(key, maxAgeMs, load) {
  let p = panels.get(key);
  if (!p) { p = { node: el('div', { 'data-panel': key }, el('div', { class: 'muted small loading' }, 'Loading…')), at: 0 }; panels.set(key, p); }
  if (Date.now() - p.at > maxAgeMs) {
    p.at = Date.now();
    load(p.node).catch((e) => { p.at = 0; if (!p.node.querySelector('.panel, .charts')) put(p.node, el('div', { class: 'muted small' }, `Could not load: ${e.message}`)); });
  }
  return p.node.isConnected ? el('div', { 'data-panel': key }) : p.node; // render() keeps the live node
}

function metricsPanel(t, th) {
  const range = Number(localStorage.getItem('metricRange')) === 7 ? 7 : 1;
  const limits = {
    mem: [{ value: th.memWarnPct, label: 'Warning' }],
    disk: [{ value: th.diskWarnPct, label: 'Warning' }],
    lag: [{ value: t.type === 'explorer' ? th.explorerLagWarn : th.heightLagWarn, label: 'Warning' }],
    ms: ['explorer', 'http'].includes(t.type) ? [{ value: th.httpLatencyWarnMs, label: 'Warning' }] : [],
    proof: t.type === 'masternode' && S.data.settings.networks[netOf(t)] ? [{ value: S.data.settings.networks[netOf(t)].proofWarnMin, label: 'Warning' }] : [],
  };
  const body = loadedPanel(`metrics:${t.id}:${range}`, 5 * 60000, async (node) => {
    const { series } = await api(`/api/targets/${encodeURIComponent(t.id)}/metrics`);
    const to = Date.now();
    put(node, series.length ? el('div', { class: 'charts' }, series.map((s) => timeChart({
      ...s, from: to - range * 86400000, to, limits: limits[s.key] || [], fixedMax: s.unit === '%' ? 100 : null,
    }))) : el('div', { class: 'muted small' }, 'Charts appear after the first checks.'));
  });
  return el('div', { class: 'panel' },
    el('div', { class: 'inline' }, el('h2', { style: { margin: '0 0 8px', flex: 1 } }, 'Metrics'),
      [[1, '24 hours'], [7, '7 days']].map(([d, l]) => el('button', { class: `chip${range === d ? ' active' : ''}`, onclick: () => { localStorage.setItem('metricRange', d); render(); } }, l))),
    body);
}

// ------------------------------------------------------------------ reports

function reportsView() {
  const days = [7, 30, 90].includes(Number(localStorage.getItem('reportDays'))) ? Number(localStorage.getItem('reportDays')) : 30;
  const body = loadedPanel(`report:${days}`, 60000, async (node) => { put(node, reportBody(await api(`/api/report?days=${days}`))); });
  return el('div', {},
    el('h1', {}, 'Reports'),
    el('div', { class: 'toolbar' },
      [7, 30, 90].map((d) => el('button', { class: `chip${days === d ? ' active' : ''}`, onclick: () => { localStorage.setItem('reportDays', d); render(); } }, `Last ${d} days`)),
      el('span', { class: 'grow' }),
      el('a', { class: 'btn small', href: `/api/report.csv?days=${days}`, download: '' }, 'Uptime CSV'),
      el('a', { class: 'btn small', href: `/api/report.csv?days=${days}&kind=incidents`, download: '' }, 'Incidents CSV')),
    body);
}

function reportBody(r) {
  if (!r.targets.length) return el('div', { class: 'panel empty' }, 'Nothing monitored yet.');
  const measured = r.targets.filter((t) => t.uptime != null);
  const avg = measured.length ? measured.reduce((s, t) => s + t.uptime, 0) / measured.length : null;
  const mns = r.targets.filter((t) => t.rewards != null);
  const stat = (label, value) => el('div', { class: 'stat' }, el('div', { class: 'label' }, label), el('div', { class: 'value' }, value));
  const crit = r.incidents.filter((i) => i.severity === 'crit');
  return [
    el('div', { class: 'tiles' },
      stat('Average uptime', uptimePct(avg)),
      stat('Critical incidents', num(r.targets.reduce((s, t) => s + t.incidents, 0))),
      stat('Critical time, all targets', dur(r.targets.reduce((s, t) => s + t.downtimeSec, 0))),
      mns.length ? stat('Block rewards received', num(mns.reduce((s, t) => s + t.rewards, 0))) : null),
    el('div', { class: 'panel' }, el('h2', {}, 'By target'), el('div', { class: 'table-wrap' }, el('table', { class: 'list' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Target'), el('th', { class: 'report-days' }, 'Daily uptime'),
        ['Uptime', 'Incidents', 'Critical time', 'Avg. recovery', ...(mns.length ? ['Rewards'] : [])].map((h) => el('th', { class: 'n' }, h)))),
      el('tbody', {}, [...r.targets].sort((a, b) => (a.uptime ?? 2) - (b.uptime ?? 2) || a.name.localeCompare(b.name)).map((t) => el('tr', {},
        el('td', {}, el('a', { href: `#/t/${encodeURIComponent(t.id)}` }, el('b', {}, t.name)), el('div', { class: 'muted' }, TYPE_LABEL[t.type])),
        el('td', {}, dayStrip(r.dates, t.daily)),
        el('td', { class: 'n' }, uptimePct(t.uptime)), el('td', { class: 'n' }, num(t.incidents)),
        el('td', { class: 'n' }, t.downtimeSec ? dur(t.downtimeSec) : '—'), el('td', { class: 'n' }, t.avgRecoverySec == null ? '—' : dur(t.avgRecoverySec)),
        mns.length ? el('td', { class: 'n' }, num(t.rewards)) : null))))),
    el('p', { class: 'hint' }, 'Uptime drops only while something is critical; warnings and maintenance windows do not count against it. Records are kept for 90 days and start when a target was added (or when this version was installed).')),
    el('div', { class: 'panel' }, el('h2', {}, `Incidents (${r.incidents.length}, ${crit.length} critical)`),
      r.incidents.length ? r.incidents.slice(0, 100).map((i) => el('div', { class: 'problem' }, badge(i.severity),
        el('div', { class: 'grow' }, el('b', {}, i.targetName), ' — ', i.message,
          el('div', { class: 'small muted' }, `${when(i.start)} · ${i.end ? `lasted ${dur((i.end - i.start) / 1000)}` : `ongoing for ${dur((Date.now() - i.start) / 1000)}`}`)))) : badge('ok', 'No incidents in this period'),
      r.incidents.length > 100 ? el('p', { class: 'hint' }, 'Showing the latest 100. The CSV has more.') : null),
  ];
}

function mnDetails(t, d) {
  const net = S.data.networks?.[netOf(t)];
  const explorerBase = S.data.settings.networks?.[netOf(t)]?.explorerUrl;
  const bt = S.data.settings.blockTimeSec || 30;
  const blocksTime = (b) => (b == null ? '—' : `${num(b)} blocks (~${dur(b * bt)})`);
  if (d.missing) {
    return el('div', { class: 'panel' }, el('h2', {}, 'Chain state'),
      el('p', {}, d.exited ? 'The stake was unlocked and this node has left the network.' : `This public key is not in the ${NET_LABEL[netOf(t)]} master node list at height ${num(d.height)}. If you just registered it, wait for the registration transaction to confirm — or check the network is right.`),
      kv([['Public key', el('code', {}, t.pubkey)]]));
  }
  const ver = (k, label) => {
    const mine = d.versions?.[k];
    const maj = net?.majority?.[k];
    return [label, el('span', {}, mine || '—', maj ? el('span', { class: 'muted' }, ` (network ${maj})`) : null)];
  };
  const linked = S.data.targets.filter((x) => x.type === 'server' && (x.result?.data?.mnPubkeys || []).includes(t.pubkey));
  const state = !d.funded ? badge('info', 'Awaiting contributions') : !d.active ? badge('crit', 'Decommissioned') : badge('ok', 'Active');
  const reach = d.storageReachable == null && d.belnetReachable == null
    ? el('div', { class: 'hint' }, 'Reachability results are only returned by RPC nodes that run as master nodes themselves. Add your own MN daemon as an RPC endpoint in Settings to see them.') : null;

  const chain = el('div', { class: 'panel' }, el('h2', {}, 'Chain state'), kv([
    ['State', state],
    ['Public key', el('span', { class: 'inline' }, el('code', {}, short(d.pubkey, 12, 10)), el('button', { class: 'btn small', onclick: () => copy(d.pubkey) }, 'Copy'))],
    ['Operator', el('code', {}, short(d.operator, 10, 8))],
    ['Public IP', d.ip],
    ['Last uptime proof', d.lastProof ? `${ago(d.lastProof * 1000)} (${when(d.lastProof * 1000)})` : '—'],
    ['Storage server', yesNo(d.storageReachable)],
    ['BelNet router', yesNo(d.belnetReachable)],
    ver('node', 'beldexd'),
    ver('storage', 'Storage server ver.'),
    ver('belnet', 'BelNet ver.'),
    d.checkpointVotes ? ['Checkpoint votes', `${d.checkpointVotes.voted} voted · ${d.checkpointVotes.missed} missed`] : null,
    d.posVotes ? ['POS participation', `${d.posVotes.voted} voted · ${d.posVotes.missed} missed`] : null,
    d.quorumnetTests ? ['Quorumnet tests', `${d.quorumnetTests.ok} ok · ${d.quorumnetTests.fail} failed`] : null,
    d.timesyncTests ? ['Timesync tests', `${d.timesyncTests.ok} ok · ${d.timesyncTests.fail} failed`] : null,
    ['Decommissions', num(d.decommissionCount)],
    [d.active ? 'Downtime credit' : 'Blocks until dereg.', blocksTime(d.earnedDowntimeBlocks)],
    d.lastDecommReasons ? ['Last decomm. reason', [...(d.lastDecommReasons.all || []), ...(d.lastDecommReasons.some || [])].join(', ') || '—'] : null,
    ['Last reward', d.lastRewardHeight ? `height ${num(d.lastRewardHeight)} · ${blocksTime(d.blocksSinceReward)} ago` : '—'],
    d.nextRewardBlocks ? ['Next reward (est.)', `in ${blocksTime(d.nextRewardBlocks)}`] : null,
    ['Registered at', d.registrationHeight ? `height ${num(d.registrationHeight)}` : '—'],
    d.unlockHeight ? ['Unlocks at', `height ${num(d.unlockHeight)} (in ${blocksTime(Math.max(0, d.unlockHeight - d.height))})`] : null,
    d.swarm ? ['Swarm', el('code', {}, d.swarm)] : null,
    linked.length ? ['Server', linked.map((s) => el('a', { href: `#/t/${encodeURIComponent(s.id)}` }, s.name, ' '))] : null,
  ]), reach, explorerBase ? el('p', { class: 'small' }, el('a', { href: `${explorerBase.replace(/\/$/, '')}/mn/${d.pubkey}`, target: '_blank', rel: 'noopener noreferrer' }, `View on ${explorerBase.replace(/^https?:\/\//, '').replace(/\/$/, '')} ↗`)) : null);

  const stake = d.stake;
  const out = [chain];
  if (stake) {
    const p = stake.required ? (100 * stake.contributed) / stake.required : 0;
    out.push(el('div', { class: 'panel' }, el('h2', {}, 'Stake'),
      el('div', {}, `${num(stake.contributed)} / ${num(stake.required)} BDX`),
      meter(p, 101, 101),
      el('table', { class: 'list', style: { marginTop: '10px' } },
        el('thead', {}, el('tr', {}, el('th', {}, 'Contributor'), el('th', {}, 'Amount (BDX)'))),
        el('tbody', {}, stake.contributors.map((c) => el('tr', {},
          el('td', {}, el('code', {}, c.short), c.address === d.operator ? el('span', { class: 'tag' }, 'operator') : null),
          el('td', {}, num(c.amount), c.reserved > c.amount ? el('span', { class: 'muted' }, ` (reserved ${num(c.reserved)})`) : null)))))));
  }
  if (d.ports && d.ports.length) {
    out.push(el('div', { class: 'panel' }, el('h2', {}, 'Port probes from this monitor'),
      el('table', { class: 'list' }, el('tbody', {}, d.ports.map((p) => el('tr', {},
        el('td', {}, p.label), el('td', {}, el('code', {}, `${d.ip}:${p.port}`)),
        el('td', {}, p.ok ? badge('ok', `Open · ${p.ms} ms`) : badge('warn', 'No connection'))))))));
  }
  return out;
}

function daemonRows(d) {
  return [
    ['Height', num(d.height)],
    ['Behind network', d.lag == null ? '—' : d.lag === 0 ? badge('ok', 'Synced') : `${num(d.lag)} blocks`],
    ['Network', d.nettype],
    ['Version', d.version],
    d.outgoing != null ? ['Peers', `${d.outgoing} out · ${d.incoming ?? 0} in`] : null,
    d.txPool != null ? ['Tx pool', num(d.txPool)] : null,
    d.freeSpace != null ? ['Free disk', bytes(d.freeSpace)] : null,
    d.dbSize != null ? ['Database', bytes(d.dbSize)] : null,
    d.startTime ? ['Running since', `${when(d.startTime * 1000)} (${ago(d.startTime * 1000)})`] : null,
    d.masterNode ? ['Storage server ping', d.lastStoragePing ? ago(d.lastStoragePing * 1000) : 'never'] : null,
    d.masterNode ? ['BelNet ping', d.lastBelnetPing ? ago(d.lastBelnetPing * 1000) : 'never'] : null,
    d.ms != null ? ['RPC latency', `${d.ms} ms`] : null,
  ];
}

function daemonDetails(t, d) {
  return el('div', { class: 'panel' }, el('h2', {}, 'Daemon'), kv([['RPC', el('code', {}, t.url)], ...daemonRows(d)]),
    d.outgoing == null ? el('div', { class: 'hint' }, 'Peers, disk and companion-service pings are only exposed on the admin RPC (usually localhost). Install the agent on that server to see them.') : null);
}

function httpDetails(t, d) {
  return el('div', { class: 'panel' }, el('h2', {}, t.type === 'explorer' ? 'Explorer' : 'HTTP'), kv([
    ['URL', el('a', { href: t.url, target: '_blank', rel: 'noopener noreferrer' }, t.url)],
    ['Status', d.status ? `HTTP ${d.status}` : d.error],
    ['Response time', d.ms != null ? `${d.ms} ms` : '—'],
    t.type === 'explorer' ? ['Displayed height', num(d.height)] : null,
    t.type === 'explorer' ? ['Behind network', d.lag == null ? '—' : d.lag === 0 ? badge('ok', 'Synced') : `${num(d.lag)} blocks`] : null,
    d.cert ? ['TLS certificate', `${d.certDaysLeft} days left (expires ${new Date(d.cert.validTo).toLocaleDateString()})`] : null,
    d.cert?.issuer ? ['Issuer', d.cert.issuer] : null,
  ]));
}

function tcpDetails(t, d) {
  return el('div', { class: 'panel' }, el('h2', {}, 'TCP'), kv([
    ['Address', el('code', {}, `${t.host}:${t.port}`)],
    ['Connect time', d.ms != null ? `${d.ms} ms` : d.error],
  ]));
}

function serverDetails(t, d, th) {
  if (d.waiting) return [];
  const out = [];
  const tracked = new Set(S.data.targets.filter((x) => x.type === 'masternode').map((x) => `${netOf(x)}:${x.pubkey}`));
  out.push(el('div', { class: 'grid2' },
    el('div', { class: 'panel' }, el('h2', {}, 'Host'), kv([
      ['Hostname', d.hostname],
      ['OS', d.os],
      ['Kernel', d.kernel],
      ['Uptime', d.uptimeSec != null ? dur(d.uptimeSec) : '—'],
      ['Load (1/5/15m)', d.load ? `${d.load.join(' / ')} on ${d.cpus} CPUs` : '—'],
      ['Memory', d.memPct != null ? el('div', {}, `${d.memPct.toFixed(0)}% of ${bytes(d.mem.total)}`, meter(d.memPct, th.memWarnPct, 101)) : '—'],
      d.net ? ['Network', `${d.net.iface}: ↓ ${rate(d.net.rxRate)} · ↑ ${rate(d.net.txRate)}`] : null,
      ['Clock', d.skewSec != null ? `${d.skewSec >= 0 ? '+' : ''}${d.skewSec.toFixed(1)}s vs monitor${d.ntpSynced === false ? ' · NTP not synced' : d.ntpSynced ? ' · NTP synced' : ''}` : '—'],
      ['Agent', `v${d.agentVersion || '?'} · last report ${dur(d.lastReportAgeSec || 0)} ago`],
    ])),
    el('div', { class: 'panel' }, el('h2', {}, 'Disks'),
      d.disks?.length ? d.disks.map((x) => el('div', { style: { marginBottom: '10px' } },
        el('div', { class: 'inline small' }, el('b', {}, x.mount), el('span', { class: 'muted' }, `${x.pct.toFixed(0)}% · ${bytes(x.free)} free of ${bytes(x.total)}`)),
        meter(x.pct, th.diskWarnPct, th.diskCritPct))) : el('div', { class: 'muted' }, 'No disks reported'))));

  if (d.belnet) {
    const b = d.belnet;
    out.push(el('div', { class: 'panel' }, el('h2', {}, b.exit ? 'BelNet exit node' : 'BelNet'), kv([
      ['Router DNS', b.dns_ok ? badge('ok', `Answering · ${b.dns_ms} ms`) : badge('crit', b.dns_error || 'Not answering')],
      ['Address', b.address ? el('span', { class: 'inline' }, el('code', {}, b.address), el('button', { class: 'btn small', onclick: () => copy(b.address) }, 'Copy')) : '—'],
      b.iface ? ['Interface', b.iface_exists === false ? badge('crit', `${b.iface} missing`) : el('span', {}, b.iface, ' ', b.iface_up ? badge('ok', 'Up') : badge('crit', 'Down'))] : null,
      b.iface_exists ? ['Throughput', `↓ ${rate(b.rxRate)} · ↑ ${rate(b.txRate)}`] : null,
      b.exit ? ['IP forwarding', b.ip_forward ? badge('ok', 'Enabled') : badge('crit', 'Disabled')] : null,
    ])));
  }

  for (const dm of d.daemons || []) {
    const mn = dm.mn;
    out.push(el('div', { class: 'panel' }, el('h2', {}, `Local beldexd (${dm.rpc})`, dm.nettype && dm.nettype !== 'mainnet' ? el('span', { class: `tag net-${dm.nettype}` }, NET_LABEL[dm.nettype] || dm.nettype) : null),
      dm.error ? badge('crit', dm.error) : kv([
        ...daemonRows(dm),
        mn?.pubkey ? ['Master node', el('span', { class: 'inline' }, el('code', {}, short(mn.pubkey, 10, 8)),
          tracked.has(`${dm.nettype || 'mainnet'}:${mn.pubkey}`) ? el('span', { class: 'tag' }, 'tracked')
            : !isAdmin() ? null : el('button', {
              class: 'btn small primary',
              onclick: async () => {
                try {
                  await api('/api/targets', { method: 'POST', body: { type: 'masternode', name: `${t.name} MN`, pubkey: mn.pubkey, network: dm.nettype || 'mainnet' } });
                  toast('Masternode added'); refresh();
                } catch (e) { toast(e.message); }
              },
            }, 'Track this masternode'))] : null,
      ])));
  }

  if (d.services?.length || d.containers?.length) {
    out.push(el('div', { class: 'panel' }, el('h2', {}, 'Services'),
      el('table', { class: 'list' }, el('tbody', {},
        (d.services || []).map((s) => el('tr', {}, el('td', {}, el('code', {}, s.name)),
          el('td', {}, s.state === 'active' ? badge('ok', s.sub || 'active') : badge('crit', `${s.state}${s.sub ? ` (${s.sub})` : ''}`)),
          el('td', { class: 'muted' }, s.restarts != null ? `${s.restarts} restarts` : ''))),
        (d.containers || []).map((c) => el('tr', {}, el('td', {}, el('code', {}, `docker:${c.name}`)),
          el('td', {}, c.status === 'running' && c.health !== 'unhealthy' ? badge('ok', c.health || 'running') : badge('crit', c.health === 'unhealthy' ? 'unhealthy' : c.status || 'missing')),
          el('td', { class: 'muted' }, c.restarts != null ? `${c.restarts} restarts` : '')))))));
  }
  if (d.http?.length) {
    out.push(el('div', { class: 'panel' }, el('h2', {}, 'Local HTTP checks'),
      el('table', { class: 'list' }, el('tbody', {}, d.http.map((h) => el('tr', {},
        el('td', {}, h.name), el('td', {}, h.ok ? badge('ok', `HTTP ${h.status}`) : badge('crit', h.error || `HTTP ${h.status}`)), el('td', { class: 'muted' }, `${h.ms} ms`)))))));
  }
  return out;
}

function installCommands(t, token) {
  const base = S.data.publicUrl || location.origin;
  return `curl -fsSL ${base}/agent/install-agent.sh -o install-agent.sh\nsudo bash install-agent.sh --url ${base} --token ${token} --role ${t.role || 'server'}`;
}

function agentSetupPanel(t) {
  const box = el('div');
  const showToken = (token) => {
    const cmd = installCommands(t, token);
    put(box, 
      el('p', { class: 'small' }, 'Run on the server (needs python3 + systemd). The token is shown only now — store it safely.'),
      el('pre', { class: 'cmd' }, cmd),
      el('div', { class: 'inline' }, el('button', { class: 'btn small primary', onclick: () => copy(cmd) }, 'Copy commands'),
        el('button', { class: 'btn small', onclick: () => copy(token) }, 'Copy token only')));
  };
  if (S.lastToken && S.lastToken.id === t.id) showToken(S.lastToken.token);
  else {
    box.append(el('p', { class: 'small muted' }, t.lastReportAt ? `Agent last reported ${ago(t.lastReportAt)}.` : 'No agent has reported yet.'),
      el('button', {
        class: 'btn small',
        onclick: async () => {
          if (t.lastReportAt && !window.confirm('Generating a new token disconnects the current agent until you update its config. Continue?')) return;
          const { token } = await api(`/api/targets/${encodeURIComponent(t.id)}/token`, { method: 'POST' });
          S.lastToken = { id: t.id, token };
          showToken(token);
        },
      }, t.lastReportAt ? 'Regenerate token / reinstall' : 'Show install command'));
  }
  return el('div', { class: 'panel' }, el('h2', {}, 'Agent'), box,
    el('p', { class: 'hint' }, 'The installer downloads the agent from this monitor, runs it as an unprivileged systemd service, and auto-detects beldexd, storage-server and belnet units. ',
      el('a', { href: '/agent/install-agent.sh', target: '_blank' }, 'Read the installer'), ' · ', el('a', { href: '/agent/beldex-agent.py', target: '_blank' }, 'Read the agent')));
}

// ------------------------------------------------------------------ add / edit

const ADD_TYPES = [
  ['masternode', 'Masternode', 'Track on-chain state by public key: decommission, uptime proofs, reachability, votes, versions, rewards.'],
  ['server', 'Server (agent)', 'Exit node, MN host or explorer host: services, disk, memory, clock, local beldexd and BelNet.'],
  ['explorer', 'Explorer', 'HTTP availability, TLS expiry and whether the displayed height keeps up with the chain.'],
  ['daemon', 'Daemon RPC', 'A beldexd JSON-RPC endpoint: reachability, sync lag, stalls.'],
  ['http', 'HTTP check', 'Any URL: status code, expected text, latency, TLS expiry.'],
  ['tcp', 'TCP port', 'Any host:port reachability (e.g. storage server or quorumnet port).'],
];

function field(label, input, hint) {
  return el('div', { class: 'row' }, el('label', { class: 'lbl' }, label), input, hint ? el('div', { class: 'hint' }, hint) : null);
}

function targetForm(type, t = {}) {
  const f = {};
  const rows = [];
  f.name = el('input', { type: 'text', value: t.name || '', maxlength: 60, required: type !== 'masternode' || !!t.id });
  rows.push(field(type === 'masternode' && !t.id ? 'Name (prefix when adding several)' : 'Name', f.name));
  if (HAS_NETWORK.has(type)) {
    const cur = t.network || (S.net !== 'all' ? S.net : 'mainnet');
    f.network = el('select', {}, NETWORKS.map((n) => el('option', { value: n, selected: cur === n }, NET_LABEL[n])));
    rows.push(field('Network', f.network, type === 'daemon' ? 'Default RPC ports: mainnet 19091 · testnet 29091 · devnet 39091' : null));
  }
  if (type === 'masternode') {
    if (t.id) {
      f.pubkey = el('input', { type: 'text', value: t.pubkey, class: 'mono' });
      rows.push(field('Public key', f.pubkey));
    } else {
      f.pubkeys = el('textarea', { rows: 4, class: 'mono', placeholder: 'a503480b81f9b95ab1056fec2b77b785ebdf33ab1afc58402496ec3c22aed8db  MN-01' });
      rows.push(field('Public key(s)', f.pubkeys, 'One per line. Optionally add a name after the key. Get it on the node with: beldexd print_mn_key — or use Import → "Find by wallet address" to add all your nodes at once.'));
    }
    f.probePorts = el('input', { type: 'checkbox', checked: t.probePorts !== false });
    rows.push(el('label', { class: 'check' }, f.probePorts, 'Probe storage-server and quorumnet ports from this monitor'));
  }
  if (type === 'daemon') {
    f.url = el('input', { type: 'text', value: t.url || '', placeholder: 'http://203.0.113.5:19091' });
    rows.push(field('RPC URL', f.url, 'Mainnet RPC default port is 19091.'));
  }
  if (type === 'explorer' || type === 'http') {
    f.url = el('input', { type: 'url', value: t.url || '', placeholder: type === 'explorer' ? 'https://explorer.beldex.io' : 'https://…' });
    rows.push(field('URL', f.url));
    f.contains = el('input', { type: 'text', value: t.contains || '' });
    rows.push(field('Must contain (optional)', f.contains));
    f.expectStatus = el('input', { type: 'number', value: t.expectStatus || '', min: 100, max: 599 });
    rows.push(field('Expected HTTP status (optional)', f.expectStatus, 'Default: any 2xx/3xx'));
    if (type === 'explorer') {
      f.heightRegex = el('input', { type: 'text', value: t.heightRegex || '', class: 'mono' });
      rows.push(field('Height regex (optional)', f.heightRegex, 'Only needed for a customised explorer theme; first capture group = height.'));
    }
    f.insecure = el('input', { type: 'checkbox', checked: !!t.insecure });
    rows.push(el('label', { class: 'check' }, f.insecure, 'Allow self-signed TLS certificate'));
  }
  if (type === 'tcp') {
    f.host = el('input', { type: 'text', value: t.host || '' });
    f.port = el('input', { type: 'number', value: t.port || '', min: 1, max: 65535 });
    rows.push(field('Host', f.host), field('Port', f.port));
  }
  if (type === 'server') {
    f.role = el('select', {}, Object.entries(ROLE_LABEL).map(([v, l]) => el('option', { value: v, selected: (t.role || 'exitnode') === v }, l)));
    rows.push(field('Role', f.role, 'Sets which checks matter, e.g. exit nodes also check IP forwarding.'));
  }
  f.tags = el('input', { type: 'text', value: (t.tags || []).join(', '), placeholder: 'frankfurt, team-a' });
  rows.push(field('Tags (optional, separated by commas)', f.tags));
  const sc = t.schedule;
  f.schedOn = el('input', { type: 'checkbox', checked: !!sc });
  f.schedDays = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']].map(([d, l]) => [d, el('input', { type: 'checkbox', checked: !!sc?.days.includes(d) }), l]);
  f.schedStart = el('input', { type: 'time', value: sc?.start || '03:00' });
  f.schedMin = el('input', { type: 'number', min: 5, max: 1440, value: sc?.minutes || 60 });
  const schedBox = el('div', { class: sc ? '' : 'hidden' },
    el('div', { class: 'inline' }, f.schedDays.map(([, cb, l]) => el('label', { class: 'check' }, cb, l))),
    el('div', { class: 'grid2' }, field('Start', f.schedStart, `Server time (${S.data.serverTz})`), field('Length (minutes)', f.schedMin)));
  f.schedOn.addEventListener('change', () => schedBox.classList.toggle('hidden', !f.schedOn.checked));
  rows.push(el('label', { class: 'check' }, f.schedOn, 'Weekly maintenance window (no notifications, not counted as downtime)'), schedBox);
  f.public = el('input', { type: 'checkbox', checked: !!t.public });
  rows.push(el('label', { class: 'check' }, f.public, 'Show name and status on the public status page (when it is switched on in Settings)'));
  f.notes = el('textarea', { rows: 2, value: t.notes || '' });
  rows.push(field('Notes (optional)', f.notes));
  return { f, rows };
}

const commonFields = (f) => ({
  notes: f.notes.value,
  tags: f.tags.value,
  public: f.public.checked,
  schedule: f.schedOn.checked ? { days: f.schedDays.filter(([, cb]) => cb.checked).map(([d]) => d), start: f.schedStart.value, minutes: Number(f.schedMin.value) } : null,
});

function collect(type, f) {
  const b = { type, name: f.name.value.trim(), ...commonFields(f) };
  if (f.network) b.network = f.network.value;
  if (f.pubkey) b.pubkey = f.pubkey.value.trim();
  if (f.probePorts) b.probePorts = f.probePorts.checked;
  if (f.url) b.url = f.url.value.trim();
  if (f.contains) b.contains = f.contains.value;
  if (f.expectStatus) b.expectStatus = f.expectStatus.value ? Number(f.expectStatus.value) : null;
  if (f.heightRegex) b.heightRegex = f.heightRegex.value;
  if (f.insecure) b.insecure = f.insecure.checked;
  if (f.host) b.host = f.host.value.trim();
  if (f.port) b.port = Number(f.port.value);
  if (f.role) b.role = f.role.value;
  return b;
}

function addView(type) {
  if (!type || !ADD_TYPES.some(([k]) => k === type)) {
    return el('div', {}, el('a', { href: '#/', class: 'small muted' }, '← Dashboard'), el('h1', {}, 'Add to monitor'),
      el('div', { class: 'type-grid' }, ADD_TYPES.map(([k, label, desc]) =>
        el('a', { class: 'tile', href: `#/add/${k}`, style: { textDecoration: 'none' } }, el('h3', {}, label), el('p', {}, desc)))));
  }
  const { f, rows } = targetForm(type);
  const err = el('div', { class: 'error', role: 'alert' });
  const result = el('div');
  const form = el('form', {
    class: 'panel',
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true;
      try {
        if (type === 'masternode') {
          const lines = f.pubkeys.value.split('\n').map((l) => l.trim()).filter(Boolean);
          if (!lines.length) throw new Error('Enter at least one public key');
          const prefix = f.name.value.trim() || 'MN';
          let added = 0;
          const errors = [];
          for (const [i, line] of lines.entries()) {
            const [pk, ...nameParts] = line.split(/\s+/);
            const name = nameParts.join(' ') || (lines.length > 1 ? `${prefix}-${String(i + 1).padStart(2, '0')}` : prefix);
            try {
              await api('/api/targets', { method: 'POST', body: { type, name, pubkey: pk.toLowerCase(), network: f.network.value, probePorts: f.probePorts.checked, ...commonFields(f) } });
              added++;
            } catch (x) { errors.push(`${short(pk)}: ${x.message}`); }
          }
          if (errors.length) err.textContent = errors.join(' · ');
          if (added) { toast(`Added ${added} masternode(s)`); await refresh(); if (!errors.length) location.hash = '#/'; }
        } else {
          const res = await api('/api/targets', { method: 'POST', body: collect(type, f) });
          await refresh();
          if (res.token) {
            S.lastToken = { id: res.target.id, token: res.token };
            form.replaceWith(el('div', { class: 'panel' }, el('h2', {}, `${res.target.name} added`),
              el('p', {}, 'Install the agent on that server to start receiving data:'),
              agentSetupPanel(res.target),
              el('a', { class: 'btn primary', href: `#/t/${encodeURIComponent(res.target.id)}` }, 'Open server')));
          } else {
            location.hash = `#/t/${encodeURIComponent(res.target.id)}`;
          }
        }
      } catch (x) {
        err.textContent = x.message;
      } finally {
        btn.disabled = false;
      }
    },
  }, rows, el('button', { class: 'btn primary', type: 'submit' }, 'Add'), err);
  return el('div', {}, el('a', { href: '#/add', class: 'small muted' }, '← Choose type'),
    el('h1', {}, `Add ${ADD_TYPES.find(([k]) => k === type)[1]}`), form, result);
}

function editView(id) {
  const t = S.data.targets.find((x) => x.id === id);
  if (!t) return el('div', { class: 'empty' }, 'Target not found.');
  const { f, rows } = targetForm(t.type, t);
  const err = el('div', { class: 'error', role: 'alert' });
  const form = el('form', {
    class: 'panel',
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const body = collect(t.type, f);
        delete body.type;
        await api(`/api/targets/${encodeURIComponent(t.id)}`, { method: 'PATCH', body });
        toast('Saved');
        location.hash = `#/t/${encodeURIComponent(t.id)}`;
        refresh();
      } catch (x) { err.textContent = x.message; }
    },
  }, rows, el('button', { class: 'btn primary', type: 'submit' }, 'Save'), err);
  return el('div', {}, el('a', { href: `#/t/${encodeURIComponent(t.id)}`, class: 'small muted' }, '← Back'), el('h1', {}, `Edit ${t.name}`), form);
}

// ------------------------------------------------------------------ push

function b64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /android/i.test(ua) ? 'Android' : isIOS() ? 'iOS' : /mac/i.test(ua) ? 'macOS' : /win/i.test(ua) ? 'Windows' : /linux/i.test(ua) ? 'Linux' : 'Device';
  const br = /edg\//i.test(ua) ? 'Edge' : /firefox/i.test(ua) ? 'Firefox' : /chrome|crios/i.test(ua) ? 'Chrome' : /safari/i.test(ua) ? 'Safari' : 'Browser';
  return `${os} · ${br}${isStandalone() ? ' (app)' : ''}`;
}

async function currentSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

async function enablePush() {
  if (!window.isSecureContext) throw new Error('Push needs HTTPS (or localhost). Open the monitor via its https:// address.');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    if (isIOS() && !isStandalone()) throw new Error('On iPhone/iPad: tap Share → "Add to Home Screen", open the app from the home screen, then enable notifications there.');
    throw new Error('This browser does not support Web Push. Use ntfy or Telegram for this device.');
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notification permission was not granted. Allow it in the browser/site settings.');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(S.data.vapidPublicKey) });
  }
  await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), label: deviceLabel() } });
}

async function disablePush() {
  const sub = await currentSubscription();
  if (sub) {
    await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
    await sub.unsubscribe();
  }
}

// ------------------------------------------------------------------ settings

async function saveSettings(patch, msg = 'Saved') {
  try {
    await api('/api/settings', { method: 'PUT', body: patch });
    toast(msg);
    await refresh();
  } catch (e) {
    toast(e.message);
    throw e;
  }
}

async function testChannel(channel) {
  try {
    const r = await api('/api/notify/test', { method: 'POST', body: { channel } });
    const res = r.results?.[channel] || 'not sent';
    toast(`${channel}: ${res}`);
  } catch (e) { toast(e.message); }
}

function section(title, ...kids) {
  return el('div', { class: 'panel' }, el('h2', {}, title), ...kids);
}

function themePicker() {
  const theme = el('select', {}, [['auto', 'Match system'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => el('option', { value: v, selected: (localStorage.getItem('theme') || 'auto') === v }, l)));
  theme.addEventListener('change', () => { localStorage.setItem('theme', theme.value); applyTheme(); });
  return field('Theme', theme);
}
async function signOut() { await api('/api/logout', { method: 'POST' }); S.authed = false; S.data = null; S.cursor = ''; panels.clear(); render(); }

function viewerSettingsView() {
  return el('div', {}, el('h1', {}, 'Settings'), section('This device',
    el('p', {}, 'You are signed in read-only.'), themePicker(), el('button', { class: 'btn', onclick: signOut }, 'Sign out')));
}

function settingsView() {
  const d = S.data;
  const s = d.settings;
  const n = s.notify;
  const frag = el('div', {}, el('h1', {}, 'Settings'));

  // --- this device
  const deviceBox = el('div', {}, el('span', { class: 'muted' }, 'Checking…'));
  (async () => {
    if (desktop) {
      put(deviceBox, el('div', { class: 'inline' }, badge('ok', 'Built into the desktop app'),
        el('button', { class: 'btn small', onclick: () => testChannel('desktop') }, 'Send test')));
      return;
    }
    const sub = await currentSubscription().catch(() => null);
    const on = !!sub && Notification.permission === 'granted';
    const status = !window.isSecureContext ? badge('warn', 'Needs HTTPS')
      : on ? badge('ok', 'Enabled on this device') : badge('unknown', 'Off on this device');
    put(deviceBox, 
      el('div', { class: 'inline' }, status,
        on ? el('button', { class: 'btn small', onclick: async () => { await disablePush(); toast('Disabled on this device'); render(true); } }, 'Disable')
          : el('button', {
            class: 'btn small primary',
            onclick: async (e) => {
              e.target.disabled = true;
              try { await enablePush(); toast('Push enabled on this device'); await refresh(); render(true); } catch (x) { toast(x.message); } finally { e.target.disabled = false; }
            },
          }, 'Enable push on this device'),
        el('button', { class: 'btn small', onclick: () => testChannel('webpush') }, 'Send test')),
      isIOS() && !isStandalone() ? el('p', { class: 'hint' }, 'iPhone/iPad: Web Push works only after "Add to Home Screen" (iOS 16.4+). Open the app from the home screen and enable it there.') : '',
      el('p', { class: 'hint' }, 'Install this page as an app (browser menu → Install / Add to Home screen) on each phone and desktop, then enable push. Critical alerts stay on screen until you act and have an Acknowledge button.'));
  })();

  const desk = el('input', { type: 'checkbox', checked: n.desktop?.enabled !== false });
  desk.addEventListener('change', () => saveSettings({ notify: { desktop: { enabled: desk.checked } } }));
  frag.append(section('Your devices',
    el('h3', {}, 'Add a phone or another computer'),
    el('p', { class: 'hint' }, 'Shows a QR code that signs the device in once (valid 10 minutes) and walks it through installing the app and enabling notifications. No password typing on the phone.'),
    pairPanel(),
    el('h3', {}, 'Install as an app'),
    el('div', { class: 'inline' }, installButton(false) || el('span', { class: 'muted small' }, isStandalone() || desktop ? 'Running as an installed app ✓' : isIOS() ? 'Safari → Share → Add to Home Screen' : 'Use the browser menu → "Install app" (Chrome, Edge) or "Add to Home screen".')),
    el('h3', {}, 'Desktop app'),
    el('label', { class: 'check' }, desk, 'Send alerts to the desktop app (Windows, macOS, Linux) while it runs — tray icon shows overall status'),
    el('div', { class: 'inline' }, el('button', { class: 'btn small', onclick: () => testChannel('desktop') }, 'Send test to desktop app'),
      desktop ? el('span', { class: 'tag' }, 'this is the desktop app') : null)));

  frag.append(section('Push notifications', deviceBox,
    el('h3', {}, `Subscribed devices (${d.pushDevices.length})`),
    d.pushDevices.length ? el('table', { class: 'list' }, el('tbody', {}, d.pushDevices.map((dev) => el('tr', {},
      el('td', {}, dev.label), el('td', { class: 'muted' }, dev.endpointHost),
      el('td', { class: 'muted' }, dev.lastOkAt ? `last delivered ${ago(dev.lastOkAt)}` : `added ${ago(dev.createdAt)}`),
      el('td', {}, el('button', { class: 'btn small danger', onclick: async () => { await api(`/api/push/devices/${dev.id}`, { method: 'DELETE' }); refresh(); render(true); } }, 'Remove')))))) : el('p', { class: 'muted small' }, 'None yet.'),
    el('h3', {}, 'Pause all notifications'),
    el('div', { class: 'inline' }, [[60, '1 hour'], [240, '4 hours'], [720, '12 hours'], [1440, '24 hours']].map(([m, l]) =>
      el('button', { class: 'btn small', onclick: () => pause(m) }, l)),
    n.pausedUntil > Date.now() ? el('button', { class: 'btn small primary', onclick: () => pause(0) }, `Resume (paused until ${when(n.pausedUntil)})`) : null)));

  // --- policy
  const minSev = el('select', {}, [['info', 'Info and above'], ['warn', 'Warnings and critical'], ['crit', 'Critical only']].map(([v, l]) => el('option', { value: v, selected: n.minSeverity === v }, l)));
  const rec = el('input', { type: 'checkbox', checked: n.notifyRecovery });
  const rew = el('input', { type: 'checkbox', checked: n.notifyRewards });
  const qh = n.quietHours;
  const qhOn = el('input', { type: 'checkbox', checked: qh.enabled });
  const qhStart = el('input', { type: 'time', value: qh.start });
  const qhEnd = el('input', { type: 'time', value: qh.end });
  const qhCrit = el('input', { type: 'checkbox', checked: qh.allowCritical });
  const remind = el('input', { type: 'number', min: 0, max: 1440, value: s.thresholds.remindEveryMin });
  const debounce = el('input', { type: 'number', min: 1, max: 20, value: s.thresholds.failuresBeforeAlert });
  frag.append(section('Alert policy',
    field('Send notifications for', minSev),
    el('label', { class: 'check' }, rec, 'Notify when a problem recovers'),
    el('label', { class: 'check' }, rew, 'Notify when a masternode receives a block reward'),
    field('Confirm problems over N consecutive checks', debounce, 'Avoids alerts for one-off network blips. Chain states (decommissioned, unlocking) alert immediately.'),
    field('Repeat unacknowledged critical alerts every (minutes, 0 = never)', remind),
    el('label', { class: 'check' }, qhOn, 'Quiet hours (held alerts are delivered when they end)'),
    el('div', { class: 'inline' }, qhStart, el('span', {}, 'to'), qhEnd),
    el('label', { class: 'check' }, qhCrit, 'Critical alerts still come through during quiet hours'),
    el('button', {
      class: 'btn primary',
      onclick: () => saveSettings({
        notify: { minSeverity: minSev.value, notifyRecovery: rec.checked, notifyRewards: rew.checked, quietHours: { enabled: qhOn.checked, start: qhStart.value, end: qhEnd.value, allowCritical: qhCrit.checked } },
        thresholds: { remindEveryMin: Number(remind.value), failuresBeforeAlert: Number(debounce.value) },
      }),
    }, 'Save policy')));

  // --- daily summary
  const ds = n.dailySummary;
  const dsOn = el('input', { type: 'checkbox', checked: ds.enabled });
  const dsTime = el('input', { type: 'time', value: ds.time });
  frag.append(section('Daily summary',
    el('p', { class: 'hint' }, 'One message a day on every enabled channel: current state, incidents, rewards and the lowest uptimes of the last 24 hours. Also a sign of life when nothing is wrong.'),
    el('label', { class: 'check' }, dsOn, 'Send a daily summary'),
    field('Time', dsTime, `Server time (${d.serverTz}); change it with the TZ variable. Quiet hours use the same clock.`),
    el('div', { class: 'inline' },
      el('button', { class: 'btn primary', onclick: () => saveSettings({ notify: { dailySummary: { enabled: dsOn.checked, time: dsTime.value } } }) }, 'Save'),
      el('button', { class: 'btn', onclick: async () => {
        try { const r = await api('/api/notify/summary', { method: 'POST' }); toast(Object.entries(r.results).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'No channel enabled'); } catch (e) { toast(e.message); }
      } }, 'Send now'))));

  // --- status page
  const spOn = el('input', { type: 'checkbox', checked: s.statusPage.enabled });
  const spTitle = el('input', { type: 'text', maxlength: 80, value: s.statusPage.title, placeholder: 'Service status' });
  const shown = d.targets.filter((t) => t.public).length;
  frag.append(section('Public status page',
    el('p', { class: 'hint' }, 'A page anyone can open without signing in. It shows only the names, state and daily uptime of targets you mark for it, never addresses, keys or alert details. Mark targets in their Edit form or with Select on the dashboard.'),
    el('label', { class: 'check' }, spOn, 'Publish the status page'),
    field('Title', spTitle),
    el('div', { class: 'inline' },
      el('button', { class: 'btn primary', onclick: async () => { await saveSettings({ statusPage: { enabled: spOn.checked, title: spTitle.value } }).catch(() => {}); render(true); } }, 'Save'),
      s.statusPage.enabled ? el('a', { class: 'btn', href: '/status', target: '_blank' }, 'Open status page') : null,
      el('span', { class: 'small muted' }, `${shown} of ${d.targets.length} targets marked`))));

  // --- read-only access
  const vw = el('input', { type: 'password', autocomplete: 'new-password', minlength: 10 });
  const setViewer = async (password, msg) => {
    try { await api('/api/viewer', { method: 'POST', body: { password } }); toast(msg); await refresh(); render(true); } catch (e) { toast(e.message); }
  };
  frag.append(section('Read-only access',
    el('p', { class: 'hint' }, 'A second password for people who should see everything but change nothing. They sign in on the same page. RPC addresses, notes, devices and channel settings stay hidden from them.'),
    badge(d.viewerSet ? 'ok' : 'unknown', d.viewerSet ? 'Enabled' : 'Off'),
    field(d.viewerSet ? 'New read-only password' : 'Read-only password', vw, 'At least 10 characters. Changing it signs out everyone who used the old one.'),
    el('div', { class: 'inline' },
      el('button', { class: 'btn primary', onclick: () => (vw.value ? setViewer(vw.value, 'Read-only password set') : toast('Enter a password')) }, 'Set password'),
      d.viewerSet ? el('button', { class: 'btn danger', onclick: () => setViewer('', 'Read-only access removed') }, 'Remove access') : null)));

  // --- ntfy
  const nt = n.ntfy;
  const ntOn = el('input', { type: 'checkbox', checked: nt.enabled });
  const ntServer = el('input', { type: 'url', value: nt.server });
  const ntTopic = el('input', { type: 'text', value: nt.topic, placeholder: 'bdx-ops-7f3k9q2x' });
  const ntToken = el('input', { type: 'password', placeholder: nt.tokenSet ? '•••••• (saved — type to replace)' : 'optional', autocomplete: 'off' });
  frag.append(section('ntfy (native Android/iOS app, self-hostable)',
    el('p', { class: 'hint' }, 'Install the ntfy app, subscribe to the same topic. Use a long random topic name, or your own ntfy server with an access token.'),
    el('label', { class: 'check' }, ntOn, 'Enabled'),
    field('Server', ntServer), field('Topic', ntTopic), field('Access token', ntToken),
    el('div', { class: 'inline' },
      el('button', {
        class: 'btn primary',
        onclick: () => saveSettings({ notify: { ntfy: { enabled: ntOn.checked, server: ntServer.value, topic: ntTopic.value, ...(ntToken.value ? { token: ntToken.value } : {}) } } }),
      }, 'Save'),
      el('button', { class: 'btn', onclick: () => testChannel('ntfy') }, 'Send test'))));

  // --- telegram
  const tg = n.telegram;
  const tgOn = el('input', { type: 'checkbox', checked: tg.enabled });
  const tgToken = el('input', { type: 'password', placeholder: tg.botTokenSet ? '•••••• (saved — type to replace)' : '123456:ABC…', autocomplete: 'off' });
  const tgChat = el('input', { type: 'text', value: tg.chatId, placeholder: '123456789' });
  const tgCmd = el('input', { type: 'checkbox', checked: tg.commands });
  frag.append(section('Telegram (alerts + remote control)',
    el('p', { class: 'hint' }, 'Create a bot with @BotFather, send it a message, then get your chat id from https://api.telegram.org/bot<TOKEN>/getUpdates. Commands: /status /alerts /ack /pause 60 /resume /check — only answered in this chat.'),
    el('label', { class: 'check' }, tgOn, 'Enabled'),
    field('Bot token', tgToken), field('Chat id', tgChat),
    el('label', { class: 'check' }, tgCmd, 'Accept commands from this chat'),
    el('div', { class: 'inline' },
      el('button', {
        class: 'btn primary',
        onclick: () => saveSettings({ notify: { telegram: { enabled: tgOn.checked, chatId: tgChat.value, commands: tgCmd.checked, ...(tgToken.value ? { botToken: tgToken.value } : {}) } } }),
      }, 'Save'),
      el('button', { class: 'btn', onclick: () => testChannel('telegram') }, 'Send test'))));

  // --- webhook
  const wh = n.webhook;
  const whOn = el('input', { type: 'checkbox', checked: wh.enabled });
  const whUrl = el('input', { type: 'password', placeholder: wh.urlSet ? `${wh.urlHint} (saved — type to replace)` : 'https://discord.com/api/webhooks/…', autocomplete: 'off' });
  const whFmt = el('select', {}, [['discord', 'Discord'], ['slack', 'Slack / Mattermost'], ['json', 'Generic JSON']].map(([v, l]) => el('option', { value: v, selected: wh.format === v }, l)));
  frag.append(section('Webhook (Discord, Slack, anything)',
    el('label', { class: 'check' }, whOn, 'Enabled'),
    field('URL', whUrl), field('Format', whFmt),
    el('div', { class: 'inline' },
      el('button', {
        class: 'btn primary',
        onclick: () => saveSettings({ notify: { webhook: { enabled: whOn.checked, format: whFmt.value, ...(whUrl.value ? { url: whUrl.value } : {}) } } }),
      }, 'Save'),
      el('button', { class: 'btn', onclick: () => testChannel('webhook') }, 'Send test'))));

  // --- networks
  frag.append(el('h2', { id: 'networks' }, 'Networks'));
  frag.append(el('p', { class: 'hint' }, 'Monitor mainnet, testnet and devnet side by side. A network is polled when it is enabled or when something you monitor is on it. Put your own master node daemon first in a list to also get storage/BelNet reachability results.'));
  for (const n of NETWORKS) {
    const cfg = s.networks[n];
    const on = el('input', { type: 'checkbox', checked: cfg.enabled });
    const eps = el('textarea', { rows: 3, class: 'mono', value: cfg.rpcEndpoints.join('\n'), placeholder: `http://your-node:${{ mainnet: 19091, testnet: 29091, devnet: 39091 }[n]}` });
    const warn = el('input', { type: 'number', min: 1, value: cfg.proofWarnMin });
    const crit = el('input', { type: 'number', min: 1, value: cfg.proofCritMin });
    const exp = el('input', { type: 'url', value: cfg.explorerUrl || '', placeholder: 'https://…' });
    const ref = d.refs?.[n];
    const sum = d.networks?.[n];
    const epRows = Object.entries(ref?.endpoints || {});
    frag.append(el('div', { class: 'panel' },
      el('div', { class: 'inline' }, el('h3', { style: { margin: 0, flex: 1 } }, NET_LABEL[n]),
        d.activeNetworks?.includes(n) ? badge(ref?.height ? 'ok' : 'warn', ref?.height ? `height ${num(ref.height)}` : 'no data yet') : el('span', { class: 'muted small' }, 'not polled')),
      sum ? el('p', { class: 'small muted' }, `${num(sum.active)} active · ${num(sum.decommissioned)} decommissioned · majority beldexd ${sum.majority.node || '—'}, storage ${sum.majority.storage || '—'}, BelNet ${sum.majority.belnet || '—'}`) : null,
      el('label', { class: 'check' }, on, `Poll ${NET_LABEL[n]} even when nothing on it is monitored`),
      field('RPC endpoints (one per line)', eps),
      epRows.length ? el('table', { class: 'list' }, el('tbody', {}, epRows.map(([ep, st]) => el('tr', {},
        el('td', {}, el('code', {}, ep)),
        el('td', {}, st.ok ? badge('ok', `height ${num(st.height)}`) : badge('crit', st.error || `wrong network (${st.nettype})`)),
        el('td', { class: 'muted' }, st.ms != null ? `${st.ms} ms` : ''))))) : null,
      el('div', { class: 'grid2' },
        field('Uptime proof warning (min)', warn),
        field('Uptime proof critical (min)', crit)),
      field('Explorer (for "view on explorer" links)', exp),
      el('button', {
        class: 'btn primary',
        onclick: () => saveSettings({ networks: { [n]: { enabled: on.checked, rpcEndpoints: eps.value.split('\n').map((x) => x.trim()).filter(Boolean), proofWarnMin: Number(warn.value), proofCritMin: Number(crit.value), explorerUrl: exp.value.trim() } } }, `${NET_LABEL[n]} saved`),
      }, `Save ${NET_LABEL[n]}`)));
  }
  const checkSec = el('input', { type: 'number', min: 15, max: 3600, value: s.intervals.checkSec });
  frag.append(section('Check interval',
    field('Seconds between checks', checkSec),
    el('button', { class: 'btn primary', onclick: () => saveSettings({ intervals: { checkSec: Number(checkSec.value) } }) }, 'Save')));

  // --- import / export
  frag.append(section('Import & export',
    el('p', { class: 'hint' }, 'Find masternodes by wallet address, paste or upload lists (CSV, JSON, one pubkey per line), or move your setup to another monitor. Exports never contain passwords, bot tokens or webhook URLs.'),
    el('div', { class: 'inline' },
      el('a', { class: 'btn primary', href: '#/import' }, 'Import'),
      el('button', { class: 'btn', onclick: exportConfig }, 'Export (JSON)'),
      el('a', { class: 'btn', href: '#/setup' }, 'Setup guide'))));

  // --- thresholds
  const TH = [
    ['heightLagWarn', 'Daemon lag warning (blocks)'], ['heightLagCrit', 'Daemon lag critical (blocks)'],
    ['stallMin', 'Height stall (min)'], ['explorerLagWarn', 'Explorer lag warning (blocks)'], ['explorerLagCrit', 'Explorer lag critical (blocks)'],
    ['missedVotesWarn', 'Missed votes warning'], ['peerWarnMin', 'Min peers'], ['agentStaleMin', 'Agent silent after (min)'],
    ['diskWarnPct', 'Disk warning (%)'], ['diskCritPct', 'Disk critical (%)'], ['memWarnPct', 'Memory warning (%)'],
    ['loadWarnPerCpu', 'Load per CPU warning'], ['clockSkewWarnSec', 'Clock skew warning (s)'], ['httpLatencyWarnMs', 'Slow HTTP (ms)'],
    ['certWarnDays', 'TLS expiry warning (days)'], ['certCritDays', 'TLS expiry critical (days)'], ['servicePingStaleMin', 'SS/BelNet ping stale (min)'],
  ];
  const thInputs = {};
  frag.append(section('Thresholds',
    el('p', { class: 'hint' }, 'Uptime-proof limits are set per network above (mainnet proofs are hourly, testnet/devnet every 10 minutes).'),
    el('div', { class: 'grid2' }, TH.map(([k, l]) => {
      thInputs[k] = el('input', { type: 'number', step: 'any', value: s.thresholds[k] });
      return field(l, thInputs[k]);
    })),
    el('button', {
      class: 'btn primary',
      onclick: () => saveSettings({ thresholds: Object.fromEntries(Object.entries(thInputs).map(([k, i]) => [k, Number(i.value)])) }),
    }, 'Save thresholds')));

  // --- appearance + security
  const cur = el('input', { type: 'password', autocomplete: 'current-password' });
  const next = el('input', { type: 'password', autocomplete: 'new-password', minlength: 10 });
  frag.append(section('Appearance & security',
    themePicker(),
    el('h3', {}, 'Change password'),
    field('Current password', cur), field('New password (min 10 chars)', next),
    el('div', { class: 'inline' },
      el('button', {
        class: 'btn primary',
        onclick: async () => {
          try { await api('/api/password', { method: 'POST', body: { current: cur.value, next: next.value } }); toast('Password changed — other devices were signed out'); cur.value = ''; next.value = ''; } catch (e) { toast(e.message); }
        },
      }, 'Change password'),
      el('button', { class: 'btn', onclick: signOut }, 'Sign out'),
      el('button', {
        class: 'btn danger',
        onclick: async () => { if (!window.confirm('Sign out every device, including this one?')) return; await api('/api/logout-all', { method: 'POST' }); await signOut(); },
      }, 'Sign out all devices')),
    el('p', { class: 'hint' }, `Beldex Ops Monitor v${d.version}${d.lastCycle ? ` · last check cycle ${ago(d.lastCycle.at)} (${d.lastCycle.ms} ms)` : ''}`)));
  return frag;
}

// ------------------------------------------------------------------ summary / install / desktop

function overallSummary() {
  const c = { ok: 0, info: 0, warn: 0, crit: 0, unknown: 0 };
  for (const t of S.data.targets) c[statusOf(t)]++;
  const sys = S.data.system?.status;
  if (sys && sys !== 'ok') c[sys] = (c[sys] || 0) + 1;
  const worst = c.crit ? 'crit' : c.warn ? 'warn' : c.unknown && !c.ok ? 'unknown' : 'ok';
  return {
    worst, counts: c, total: S.data.targets.length,
    openAlerts: S.data.alerts.filter((a) => !a.acked && a.severity !== 'info').length,
    paused: S.data.settings.notify.pausedUntil > Date.now(),
    alerts: S.data.alerts.filter((a) => !a.acked && a.severity !== 'info').slice(0, 5).map((a) => `${a.targetName}: ${a.message}`),
  };
}

let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvt = e;
  if (S.authed) render();
});
window.addEventListener('appinstalled', () => { installEvt = null; toast('App installed'); });

function installButton(compact) {
  if (!installEvt || desktop || isStandalone()) return null;
  return el('button', {
    class: `btn ${compact ? 'small' : 'primary'}`,
    onclick: async () => {
      installEvt.prompt();
      await installEvt.userChoice.catch(() => null);
      installEvt = null;
      render(true);
    },
  }, compact ? '⤓ Install' : 'Install app');
}

if (desktop) {
  desktop.onCommand?.(async (cmd) => {
    try {
      if (cmd.type === 'pause') await pause(cmd.minutes || 60);
      else if (cmd.type === 'resume') await pause(0);
      else if (cmd.type === 'check') { await api('/api/check-now', { method: 'POST' }); await refresh(); }
    } catch (e) { toast(e.message); }
  });
  desktop.onNavigate?.((hash) => { if (typeof hash === 'string' && hash.startsWith('#/')) location.hash = hash; });
}

async function exportConfig() {
  try {
    const res = await fetch('/api/export', { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const a = el('a', { href: URL.createObjectURL(blob), download: `beldex-ops-monitor-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  } catch (e) { toast(`Export failed: ${e.message}`); }
}

// ------------------------------------------------------------------ pairing (phone sign-in by QR)

function pairPanel() {
  const box = el('div');
  const start = async () => {
    try {
      const { code, expiresAt, url } = await api('/api/pair', { method: 'POST' });
      const link = url || `${location.origin}/#/pair/${code}`;
      const img = el('img', { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg(link, { scale: 5 }))}`, alt: 'QR code to sign in a phone', class: 'qr' });
      const left = el('span', { class: 'small muted' });
      const tick = () => {
        const sec = Math.round((expiresAt - Date.now()) / 1000);
        left.textContent = sec > 0 ? `Expires in ${dur(sec)} · works once` : 'Expired — create a new code';
        if (sec <= 0) { clearInterval(timer); img.style.opacity = '0.2'; }
      };
      const timer = setInterval(tick, 1000);
      tick();
      put(box, el('div', { class: 'pair' }, img, el('div', {},
        el('p', { class: 'small' }, '1. Scan with the phone camera and open the link.', el('br'), '2. Install the app and enable notifications on the next screen.'),
        left,
        el('div', { class: 'inline', style: { marginTop: '8px' } },
          el('button', { class: 'btn small', onclick: () => copy(link) }, 'Copy link'),
          el('button', { class: 'btn small', onclick: start }, 'New code')),
        location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1'
          ? el('p', { class: 'hint' }, 'Phones need the monitor on https:// for notifications. Set PUBLIC_URL and use the HTTPS address.') : null)));
    } catch (e) { toast(e.message); }
  };
  box.append(el('button', { class: 'btn primary', onclick: start }, 'Show pairing QR code'));
  return box;
}

async function redeemPairing(code) {
  try {
    await api('/api/pair/redeem', { method: 'POST', body: { code } });
    location.replace('#/welcome');
    await refresh();
    return true;
  } catch (e) {
    return e.message;
  }
}

function welcomeView() {
  const steps = el('div');
  const draw = async () => {
    const sub = await currentSubscription().catch(() => null);
    const pushOn = !!desktop || (!!sub && window.Notification && Notification.permission === 'granted');
    const installed = isStandalone() || !!desktop;
    put(steps, 
      el('div', { class: 'problem' }, badge(installed ? 'ok' : 'unknown', installed ? 'Done' : 'Step 1'),
        el('div', { class: 'grow' }, el('b', {}, 'Install the app'),
          el('div', { class: 'small muted' }, installed ? 'Running as an installed app.'
            : isIOS() ? 'In Safari tap Share → "Add to Home Screen", then open Beldex Ops from your home screen and come back to this page (Settings → Your devices).'
              : 'Adds Beldex Ops to your home screen / app list with its own icon and notifications.')),
        installButton(false)),
      el('div', { class: 'problem' }, badge(pushOn ? 'ok' : 'unknown', pushOn ? 'Done' : 'Step 2'),
        el('div', { class: 'grow' }, el('b', {}, 'Turn on notifications'),
          el('div', { class: 'small muted' }, pushOn ? 'This device receives alerts.' : 'Critical alerts arrive even when the app is closed.')),
        pushOn ? el('button', { class: 'btn small', onclick: () => testChannel(desktop ? 'desktop' : 'webpush') }, 'Send test')
          : el('button', {
            class: 'btn small primary',
            onclick: async (e) => {
              e.target.disabled = true;
              try { await enablePush(); toast('Notifications on'); await refresh(); draw(); } catch (x) { toast(x.message); } finally { e.target.disabled = false; }
            },
          }, 'Enable')),
      el('div', { class: 'problem' }, badge('info', 'Step 3'),
        el('div', { class: 'grow' }, el('b', {}, 'You are set'),
          el('div', { class: 'small muted' }, 'Tap a notification to open the node; use Acknowledge to stop reminders.')),
        el('a', { class: 'btn small primary', href: '#/' }, 'Open dashboard')),
    );
  };
  draw();
  return el('div', {}, el('h1', {}, 'Welcome to Beldex Ops'), el('div', { class: 'panel' }, steps));
}

// ------------------------------------------------------------------ discovery + import

const MN_NAME = (prefix, i) => `${prefix}-${String(i + 1).padStart(2, '0')}`;
/** First free index for "<prefix>-NN" names, so new nodes continue an existing series. */
function nextIndex(prefix) {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`);
  return S.data.targets.reduce((max, t) => { const m = re.exec(t.name); return m ? Math.max(max, Number(m[1])) : max; }, 0);
}

/** Find nodes by wallet address / IP and add the selected ones. */
function discoverPanel({ compact = false } = {}) {
  const q = el('input', { type: 'text', class: 'mono', placeholder: 'Wallet address (bx…, 9…/A…, dV…) or server IP', autocomplete: 'off' });
  const prefix = el('input', { type: 'text', value: 'MN', maxlength: 40, style: { maxWidth: '140px' } });
  const out = el('div');
  const run = async (e) => {
    e?.preventDefault();
    const query = q.value.trim();
    if (!query) return;
    put(out, el('p', { class: 'muted small' }, 'Searching every configured network… (large networks take a few seconds)'));
    try {
      const r = await api('/api/discover', { method: 'POST', body: { query } });
      const errs = Object.entries(r.errors || {}).map(([n, m]) => el('p', { class: 'error' }, `${NET_LABEL[n]}: ${m}`));
      if (!r.matches.length) { put(out, ...errs, el('p', {}, 'No master nodes found for that address/IP on the configured networks.')); return; }
      const boxes = [];
      const rows = r.matches.map((m) => {
        const cb = el('input', { type: 'checkbox', checked: !m.tracked, disabled: m.tracked });
        boxes.push([cb, m]);
        return el('tr', {},
          el('td', {}, cb),
          el('td', {}, el('code', {}, short(m.pubkey, 10, 8))),
          el('td', {}, el('span', { class: `tag net-${m.network}` }, NET_LABEL[m.network])),
          el('td', {}, m.role === 'host' ? 'on this IP' : m.role, m.role === 'contributor' ? ` (${num(m.stake)} BDX)` : ''),
          el('td', {}, m.tracked ? el('span', { class: 'muted' }, 'already monitored') : !m.funded ? badge('info', 'awaiting stake') : m.active ? badge('ok', 'active') : badge('crit', 'decommissioned')));
      });
      const add = async () => {
        const chosen = boxes.filter(([cb]) => cb.checked).map(([, m]) => m);
        if (!chosen.length) { toast('Nothing selected'); return; }
        const base = prefix.value.trim() || 'MN';
        const start = nextIndex(base);
        const targets = chosen.map((m, i) => ({ type: 'masternode', network: m.network, pubkey: m.pubkey, name: MN_NAME(base, start + i) }));
        const res = await api('/api/import', { method: 'POST', body: { targets } });
        toast(`Added ${res.added.length} masternode(s)`);
        await refresh();
        if (!compact) location.hash = '#/';
      };
      put(out, ...errs,
        el('p', { class: 'small' }, `Found ${r.matches.length} master node(s).`),
        el('table', { class: 'list' }, el('thead', {}, el('tr', {}, el('th', {}), el('th', {}, 'Public key'), el('th', {}, 'Network'), el('th', {}, 'Role'), el('th', {}, 'State'))), el('tbody', {}, rows)),
        el('div', { class: 'inline', style: { marginTop: '10px' } }, el('label', { class: 'small muted' }, 'Name prefix'), prefix,
          el('button', { class: 'btn primary', onclick: add }, 'Add selected')));
    } catch (x) {
      put(out, el('p', { class: 'error' }, x.message));
    }
  };
  return el('div', {},
    el('form', { class: 'inline', onsubmit: run }, q, el('button', { class: 'btn primary', type: 'submit' }, 'Find')),
    el('p', { class: 'hint' }, 'Matches nodes where the address is the operator or a contributor, or nodes whose public IP is the one you enter. Searches mainnet, testnet and devnet (whichever have RPC endpoints).'),
    out);
}

function importView() {
  const defNet = el('select', {}, NETWORKS.map((n) => el('option', { value: n }, NET_LABEL[n])));
  const text = el('textarea', { rows: 8, class: 'mono', placeholder: 'Paste here: one masternode pubkey per line (optionally followed by a name and "testnet"), a CSV with a header row, or a JSON export from another Beldex Ops Monitor.' });
  const file = el('input', { type: 'file', accept: '.json,.csv,.txt,text/plain,application/json,text/csv' });
  const preview = el('div');
  let parsed = null;

  file.addEventListener('change', async () => {
    const f = file.files[0];
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) { toast('File too large (max 2 MB)'); return; }
    text.value = await f.text();
    doPreview();
  });

  const doPreview = () => {
    try {
      parsed = parseImport(text.value, defNet.value);
    } catch (e) {
      put(preview, el('p', { class: 'error' }, `Could not read that: ${e.message}`));
      return;
    }
    const existing = new Set(S.data.targets.map(keyOf));
    const seen = new Set();
    let mnIdx = nextIndex('MN');
    const items = parsed.items.map((it) => {
      if (it._error) return { it, state: 'error' };
      if (it.type === 'masternode' && !it.name) it.name = MN_NAME('MN', mnIdx++);
      const k = keyOf(it);
      const state = existing.has(k) ? 'exists' : seen.has(k) ? 'duplicate' : 'new';
      seen.add(k);
      return { it, state };
    });
    const fresh = items.filter((x) => x.state === 'new');
    const applySettings = el('input', { type: 'checkbox' });
    put(preview, 
      el('p', { class: 'small' }, `${items.length} line(s): ${fresh.length} new · ${items.filter((x) => x.state !== 'new' && x.state !== 'error').length} already there · ${items.filter((x) => x.state === 'error').length} not recognised`),
      el('table', { class: 'list' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Type'), el('th', {}, 'Name'), el('th', {}, 'Network'), el('th', {}, 'Key / address'), el('th', {}, ''))),
        el('tbody', {}, items.slice(0, 300).map(({ it, state }) => el('tr', {},
          el('td', {}, it._error ? '—' : TYPE_LABEL[it.type] || it.type, it.role ? ` (${ROLE_LABEL[it.role] || it.role})` : ''),
          el('td', {}, it.name || ''),
          el('td', {}, it.network ? NET_LABEL[it.network] || it.network : ''),
          el('td', {}, el('code', {}, it._error ? it._line || '' : it.pubkey ? short(it.pubkey, 10, 8) : it.url || (it.host ? `${it.host}:${it.port}` : ''))),
          el('td', {}, state === 'new' ? badge('ok', 'new') : state === 'error' ? badge('warn', it._error) : el('span', { class: 'muted small' }, state === 'exists' ? 'already monitored' : 'duplicate')))))),
      parsed.settings ? el('label', { class: 'check' }, applySettings, 'Also apply the settings in this file (networks, thresholds, alert policy)') : null,
      el('div', { class: 'inline', style: { marginTop: '10px' } },
        el('button', {
          class: 'btn primary',
          disabled: !fresh.length && !parsed.settings,
          onclick: async (e) => {
            e.target.disabled = true;
            try {
              if (parsed.settings && applySettings.checked) await api('/api/settings', { method: 'PUT', body: parsed.settings });
              let res = { added: [], skipped: [], errors: [], tokens: [] };
              if (fresh.length) res = await api('/api/import', { method: 'POST', body: { targets: fresh.map((x) => x.it) } });
              await refresh();
              showImportResult(res);
            } catch (x) { toast(x.message); e.target.disabled = false; }
          },
        }, `Import ${fresh.length} target(s)`)));
  };

  const showImportResult = (res) => {
    const servers = res.tokens.map((tk) => {
      const t = { role: tk.role };
      return el('div', { class: 'panel' }, el('h3', {}, tk.name), el('pre', { class: 'cmd' }, installCommands(t, tk.token)),
        el('button', { class: 'btn small', onclick: () => copy(installCommands(t, tk.token)) }, 'Copy commands'));
    });
    put(preview, 
      el('div', { class: 'banner info' }, el('span', { class: 'grow' }, `Imported ${res.added.length} · skipped ${res.skipped.length} · errors ${res.errors.length}`),
        el('a', { class: 'btn small primary', href: '#/' }, 'Open dashboard')),
      res.errors.length ? el('ul', { class: 'small' }, res.errors.map((x) => el('li', {}, `${x.name || `#${x.index + 1}`}: ${x.error}`))) : null,
      servers.length ? el('div', {}, el('h3', {}, 'Install the agent on each imported server (tokens are shown only now)'), servers) : null);
  };

  text.addEventListener('input', () => { clearTimeout(text._t); text._t = setTimeout(doPreview, 300); });
  defNet.addEventListener('change', doPreview);

  return el('div', {},
    el('a', { href: '#/', class: 'small muted' }, '← Dashboard'),
    el('h1', {}, 'Import'),
    section('Find my masternodes', discoverPanel()),
    section('Paste or upload a list',
      el('div', { class: 'inline' }, file, el('span', { class: 'small muted' }, 'Default network for lines without one'), defNet),
      text,
      el('div', { class: 'inline', style: { margin: '8px 0' } },
        el('button', { class: 'btn small', onclick: doPreview }, 'Preview'),
        el('button', { class: 'btn small', onclick: () => { text.value = CSV_TEMPLATE; doPreview(); } }, 'Show CSV example'),
        el('button', { class: 'btn small', onclick: exportConfig }, 'Export current setup')),
      preview));
}

// ------------------------------------------------------------------ setup guide

function setupView() {
  const d = S.data;
  const s = d.settings;
  const netBoxes = NETWORKS.map((n) => [n, el('input', { type: 'checkbox', checked: s.networks[n].enabled || d.activeNetworks?.includes(n) })]);
  const explorerButtons = NETWORKS.filter((n) => s.networks[n].explorerUrl).map((n) => {
    const url = s.networks[n].explorerUrl;
    const have = d.targets.some((t) => t.type === 'explorer' && (t.url || '').replace(/\/$/, '') === url.replace(/\/$/, ''));
    return have ? el('span', { class: 'tag' }, `${NET_LABEL[n]} explorer ✓`)
      : el('button', {
        class: 'btn small',
        onclick: async () => {
          try { await api('/api/targets', { method: 'POST', body: { type: 'explorer', network: n, name: `${NET_LABEL[n]} explorer`, url } }); toast('Explorer added'); await refresh(); render(true); } catch (e) { toast(e.message); }
        },
      }, `+ ${NET_LABEL[n]} explorer (${url.replace(/^https?:\/\//, '')})`);
  });
  const step = (n, title, ...body) => el('div', { class: 'panel' }, el('h2', {}, el('span', { class: 'step' }, n), title), ...body);
  return el('div', {},
    el('a', { href: '#/', class: 'small muted' }, '← Dashboard'),
    el('h1', {}, 'Setup guide'),
    step(1, 'Which networks do you run?',
      el('div', { class: 'inline' }, netBoxes.map(([n, cb]) => el('label', { class: 'check' }, cb, NET_LABEL[n]))),
      el('button', {
        class: 'btn primary',
        onclick: () => saveSettings({ networks: Object.fromEntries(netBoxes.map(([n, cb]) => [n, { enabled: cb.checked }])) }, 'Networks saved'),
      }, 'Save networks'),
      el('p', { class: 'hint' }, 'Public RPC nodes are preconfigured for mainnet and testnet; add your own under Settings → Networks (required for devnet).')),
    step(2, 'Find your masternodes', discoverPanel({ compact: true }),
      el('p', { class: 'small' }, 'Have a list already? ', el('a', { href: '#/import' }, 'Import a file or paste pubkeys'), '.')),
    step(3, 'Explorers', explorerButtons.length ? el('div', { class: 'inline' }, explorerButtons) : el('p', { class: 'muted small' }, 'Set explorer URLs under Settings → Networks.'),
      el('p', { class: 'small' }, el('a', { href: '#/add/explorer' }, 'Add another explorer'))),
    step(4, 'Exit nodes and servers',
      el('p', {}, 'Add each server, then run the two commands it shows on that machine (installs a small read-only agent).'),
      el('div', { class: 'inline' }, el('a', { class: 'btn', href: '#/add/server' }, '+ Add server / exit node'))),
    step(5, 'Get alerts on your phone and computer',
      el('div', { class: 'grid2' },
        el('div', {}, el('h3', {}, 'This device'), el('div', { class: 'inline' }, el('a', { class: 'btn', href: '#/welcome' }, 'Install & enable notifications'))),
        el('div', {}, el('h3', {}, 'Your phone'), pairPanel()))),
    el('div', { class: 'inline' }, el('a', { class: 'btn primary', href: '#/' }, 'Finish — open dashboard')));
}

// ------------------------------------------------------------------ boot

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'navigate' && e.data.url) {
      const u = new URL(e.data.url);
      if (u.hash) location.hash = u.hash;
    }
  });
}

(async () => {
  try {
    const r = route();
    const s = await api('/api/session');
    if (!(s.authed || s.authenticated) && r.name === 'pair' && r.arg) {
      const ok = await redeemPairing(r.arg);
      if (ok === true) return;
      S.pairError = ok;
      location.replace('#/');
    }
    if (s.authed || s.authenticated) await refresh();
    else render();
  } catch {
    render();
  }
})();
