/* Beldex Ops Monitor — state, API access, live refresh and the building blocks every view shares. */
import { el, $, toast, badge, glyph, icon, orb, uid, act, copy, when, dur, num } from './ui.js';
import { HAS_NETWORK } from './importer.js';

export const NET_LABEL = { mainnet: 'Mainnet', testnet: 'Testnet', devnet: 'Devnet' };
export const netOf = (t) => (HAS_NETWORK.has(t.type) ? t.network || 'mainnet' : null);
/** Desktop app bridge (set by the Electron preload); null in browsers. */
export const desktop = window.bdxDesktop || null;

export const RANK = { crit: 4, warn: 3, unknown: 2, info: 1, ok: 0 };
export const TYPE_LABEL = { masternode: 'Masternode', daemon: 'Daemon RPC', explorer: 'Explorer', http: 'HTTP check', tcp: 'TCP port', server: 'Server agent' };
export const TYPE_ICON = { masternode: 'box', daemon: 'database', explorer: 'globe', http: 'link', tcp: 'zap', server: 'server' };
export const ROLE_LABEL = { masternode: 'Masternode host', exitnode: 'BelNet exit node', explorer: 'Explorer host', server: 'Server' };
export const GROUPS = [['mn', 'Masternodes'], ['exit', 'Exit nodes'], ['explorer', 'Explorers'], ['daemon', 'Daemons'], ['server', 'Servers'], ['check', 'Checks']];
export function groupOf(t) {
  if (t.type === 'masternode') return 'mn';
  if (t.type === 'daemon') return 'daemon';
  if (t.type === 'explorer') return 'explorer';
  if (t.type === 'server') return t.role === 'exitnode' ? 'exit' : t.role === 'explorer' ? 'explorer' : 'server';
  return 'check';
}
export const typeLine = (t) => (t.type === 'server' ? ROLE_LABEL[t.role] || 'Server' : TYPE_LABEL[t.type] || String(t.type || 'Target'));
export const statusOf = (t) => (t.result?.status in RANK ? t.result.status : 'unknown');
export const targetHref = (id) => `#/t/${encodeURIComponent(id)}`;

// ------------------------------------------------------------------ api

export class AuthError extends Error {}

export async function api(path, { method = 'GET', body, signal } = {}) {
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

const stored = (k, fallback = '') => { try { return localStorage.getItem(k) ?? fallback; } catch { return fallback; } };
export const remember = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

export const S = {
  data: null,
  authed: false,
  filter: stored('filter', 'all'),
  net: stored('netFilter', 'all'),
  problemsOnly: stored('problemsOnly') === '1',
  search: '',
  es: null,
  lastToken: null,
  tag: stored('tagFilter'),
  layout: stored('layout', 'auto'), // auto | grid | list
  showAll: false,
  selecting: false,
  selected: new Set(),
  cursor: '', // position in the server's change log, for incremental refreshes
  failures: 0, // refreshes that failed in a row
  lastOk: 0,
  push: 'unknown', // on | off | unsupported | insecure — this device's Web Push state
  pairError: null,
  loadError: null, // why the first load failed (nothing to show yet)
  session: {}, // answer of /api/session: { authenticated, passkeys, passkeysAvailable }
  locked: false, // app lock: nothing is shown or fetched until a passkey unlocks it
  lockCheck: null, // set by the shell: should the app lock now that it is visible again?
};

/** Asks the server who we are and whether passkeys can be used. */
export async function loadSession() {
  const s = await api('/api/session');
  S.session = s && typeof s === 'object' ? s : {};
  return S.session;
}
export const signedIn = (s = S.session) => !!(s.authed || s.authenticated);

/** False for read-only sessions; the server enforces it, this only hides the controls. */
export const isAdmin = () => S.data?.role !== 'viewer';
/**
 * True when the monitor runs inside the desktop app: it listens on this computer only, so
 * nothing outside it (a phone, Slack, a visitor of the status page) can open a page of it.
 */
export const localOnly = () => S.data?.standalone === true;
export const LOCAL_ONLY = 'This monitor runs inside the desktop app and can only be reached from this computer';

export const getTheme = () => (window.bdxTheme ? window.bdxTheme.get() : 'auto');
export function setTheme(t) { if (window.bdxTheme) window.bdxTheme.set(t); }

let renderImpl = () => {};
export const setRenderer = (fn) => { renderImpl = fn; };
/** Redraw the current view; `navigated` rebuilds it (and scrolls up) instead of updating in place. */
export const render = (navigated = false) => renderImpl(navigated);

/** Apply an incremental answer from /api/state?since=… to S.data. */
function mergeState(d) {
  const byId = new Map(d.full ? [] : S.data.targets.map((t) => [t.id, t]));
  for (const [id, t] of Object.entries(d.targets)) byId.set(id, t);
  S.data = { ...(d.full ? {} : S.data), ...d.sections, now: d.now, targets: d.order.map((id) => byId.get(id)).filter(Boolean) };
  S.cursor = d.cursor;
}

let refreshing = null;
let refreshAgain = false;
// The one pending retry after a failed refresh. Every failure used to start a timer of its
// own that renewed itself, so the requests to a monitor that was down grew without bound.
let retryTimer = null;
function retryLater() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if ((S.authed || S.loadError) && S.failures) refresh();
  }, Math.min(60000, 5000 * S.failures));
}
function noRetry() { clearTimeout(retryTimer); retryTimer = null; }
/** Concurrent calls share one request; a call during it triggers one more afterwards. */
export function refresh() {
  // Locked: nothing is fetched. The desktop app keeps its tray status and alerts current.
  if (S.locked && !desktop) return Promise.resolve();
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
    S.loadError = null;
    S.lastOk = Date.now();
    noRetry();
    render();
    if (desktop) desktop.status(overallSummary());
  } catch (e) {
    if (e instanceof AuthError) {
      S.authed = false; S.data = null; S.cursor = '';
      noRetry();
      render();
      if (desktop) desktop.status({ worst: 'unknown', problem: 'Signed out — open the dashboard to sign in' });
      return;
    }
    S.failures++;
    if (S.data && S.failures === 1) render(); // show the "connection lost" banner
    if (!S.data) { S.loadError = e.message || 'No connection'; render(); }
    // Never leave a green tray icon when the monitor itself is gone.
    if (desktop && S.failures >= 2) {
      desktop.status({ worst: 'unknown', problem: 'Cannot reach the monitor' });
      if (S.failures === 4) desktop.notify({ title: '🔴 Monitor unreachable', body: `No connection to ${location.host} — alerts cannot reach this computer.`, severity: 'crit', url: '#/' });
    }
    retryLater();
  }
}

let refreshTimer;
function scheduleRefresh() {
  // Hidden tabs catch up when they are shown again; the desktop app always needs its tray status.
  if (!desktop && document.visibilityState === 'hidden') return;
  refreshTimer ??= setTimeout(() => { refreshTimer = null; refresh(); }, 300);
}

export function connectStream() {
  if (S.es || !window.EventSource || (S.locked && !desktop)) return;
  S.es = new EventSource(desktop ? '/api/stream?notify=1' : '/api/stream');
  S.es.addEventListener('update', scheduleRefresh);
  if (desktop) S.es.addEventListener('notify', (e) => { try { desktop.notify(JSON.parse(e.data)); } catch { /* ignore */ } });
  S.es.onerror = () => {
    // Notices a lost connection or an ended session right away. While a retry is already
    // waiting, that retry is the next attempt: the stream fails again every few seconds.
    if (!retryTimer) scheduleRefresh();
    // EventSource retries dropped connections, but gives up for good on an HTTP error
    // (e.g. 502 from the proxy while the monitor restarts).
    if (S.es?.readyState !== EventSource.CLOSED) return;
    S.es = null;
    setTimeout(() => { if (S.authed) connectStream(); }, 5000);
  };
}
export function closeStream() { if (S.es) { S.es.close(); S.es = null; } }

// Fallback poll (also catches session expiry). Not while a retry after a failure is waiting.
setInterval(() => { if (S.authed && !retryTimer && (desktop || document.visibilityState === 'visible')) refresh(); }, 60000);
/** Back in front after a long while with the app lock on: cover everything before anything is fetched. */
export function relockIfAway() {
  if (!S.lockCheck?.()) return false;
  S.locked = true;
  if (!desktop) closeStream();
  render();
  return true;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  relockIfAway();
  if (S.authed) refresh();
});

export function route() {
  const h = location.hash.replace(/^#\/?/, '');
  const [name, arg] = h.split('/');
  let decoded = null;
  try { decoded = arg ? decodeURIComponent(arg) : null; } catch { decoded = arg; }
  return { name: name || 'home', arg: decoded };
}

export function overallSummary() {
  const c = { ok: 0, info: 0, warn: 0, crit: 0, unknown: 0 };
  for (const t of S.data.targets) c[statusOf(t)]++;
  const sys = S.data.system?.status;
  if (sys && sys !== 'ok') c[sys] = (c[sys] || 0) + 1;
  const worst = c.crit ? 'crit' : c.warn ? 'warn' : c.unknown && !c.ok ? 'unknown' : 'ok';
  const open = S.data.alerts.filter((a) => !a.acked && a.severity !== 'info');
  return {
    worst, counts: c, total: S.data.targets.length,
    openAlerts: open.length,
    paused: S.data.settings.notify.pausedUntil > Date.now(),
    alerts: open.slice(0, 5).map((a) => `${a.targetName}: ${a.message}`),
  };
}

// ------------------------------------------------------------------ actions used by several views

export async function ack(id, snoozeMin = 0) {
  try { await api(`/api/alerts/${encodeURIComponent(id)}/ack`, { method: 'POST', body: { snoozeMin } }); await refresh(); } catch (e) { toast(e.message, 'error'); }
}
export async function pause(minutes) {
  try {
    await api('/api/pause', { method: 'POST', body: { minutes } });
    await refresh();
    toast(minutes ? `Notifications paused for ${dur(minutes * 60)}` : 'Notifications resumed', 'ok');
  } catch (e) { toast(e.message, 'error'); }
}
export async function saveSettings(patch, msg = 'Saved') {
  try {
    await api('/api/settings', { method: 'PUT', body: patch });
    toast(msg, 'ok');
    await refresh();
  } catch (e) {
    toast(e.message, 'error');
    throw e;
  }
}
const CHANNEL_NAME = { webpush: 'Push', desktop: 'Desktop app', ntfy: 'ntfy', telegram: 'Telegram', slack: 'Slack', webhook: 'Webhook' };
export async function testChannel(channel) {
  try {
    const r = await api('/api/notify/test', { method: 'POST', body: { channel } });
    const res = String(r.results?.[channel] || 'not sent');
    toast(`${CHANNEL_NAME[channel] || channel}: ${res}`, /^(error|skipped|not sent)/i.test(res) ? 'error' : 'ok');
  } catch (e) { toast(e.message, 'error'); }
}
/**
 * Before signing out: this browser stops receiving alert texts. Best effort and never in the
 * way — the monitor forgets the device while the session can still ask for that, and the
 * browser's own subscription is dropped even when the monitor could not be told.
 */
export async function forgetPush() {
  try {
    const sub = await currentSubscription();
    if (!sub) return;
    const signal = AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined;
    await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint }, signal }).catch(() => {});
    await sub.unsubscribe();
    S.push = 'off';
  } catch { /* signing out matters more */ }
}

export async function signOut() {
  await Promise.race([forgetPush(), new Promise((r) => { setTimeout(r, 6000); })]);
  try { await api('/api/logout', { method: 'POST' }); } catch { /* the session is gone either way */ }
  S.authed = false; S.data = null; S.cursor = '';
  noRetry();
  render();
}

// ------------------------------------------------------------------ this device: install + Web Push

function b64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
export const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => !!window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /android/i.test(ua) ? 'Android' : isIOS() ? 'iOS' : /mac/i.test(ua) ? 'macOS' : /win/i.test(ua) ? 'Windows' : /linux/i.test(ua) ? 'Linux' : 'Device';
  const br = /edg\//i.test(ua) ? 'Edge' : /firefox/i.test(ua) ? 'Firefox' : /chrome|crios/i.test(ua) ? 'Chrome' : /safari/i.test(ua) ? 'Safari' : 'Browser';
  return `${os} · ${br}${isStandalone() ? ' (app)' : ''}`;
}

export async function currentSubscription() {
  if (!pushSupported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

/** Works out whether this device receives pushes; redraws when the answer changed. */
export async function checkPush() {
  let state;
  if (desktop) state = 'on';
  else if (!window.isSecureContext) state = 'insecure';
  else if (!pushSupported()) state = 'unsupported';
  else {
    const sub = await currentSubscription().catch(() => null);
    state = sub && Notification.permission === 'granted' ? 'on' : Notification.permission === 'denied' ? 'denied' : 'off';
  }
  if (state !== S.push) { S.push = state; if (S.authed && S.data) render('rebuild'); }
  return state;
}

export async function enablePush() {
  if (!window.isSecureContext) throw new Error('Notifications need HTTPS (or localhost). Open the monitor via its https:// address.');
  if (!pushSupported()) {
    if (isIOS() && !isStandalone()) throw new Error('On iPhone and iPad, add the app to your Home Screen first, then turn notifications on there.');
    throw new Error('This browser does not support Web Push. Use ntfy, Telegram or Slack for this device.');
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notifications are blocked for this site. Allow them in the browser or system settings, then try again.');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(S.data.vapidPublicKey) });
  }
  await api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON(), label: deviceLabel() } });
  S.push = 'on';
}

export async function disablePush() {
  const sub = await currentSubscription();
  if (sub) {
    await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
    await sub.unsubscribe();
  }
  S.push = 'off';
}

let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvt = e;
  if (S.authed) render();
});
window.addEventListener('appinstalled', () => { installEvt = null; toast('App installed', 'ok'); if (S.authed) render(); });
export const canInstall = () => !!installEvt && !desktop && !isStandalone();
export const isInstalled = () => isStandalone() || !!desktop;

export function installButton({ compact = false, cls = 'primary' } = {}) {
  if (!canInstall()) return null;
  return el('button', {
    class: `btn ${compact ? 'small tint' : cls}`, type: 'button',
    onclick: async () => {
      installEvt.prompt();
      await installEvt.userChoice.catch(() => null);
      installEvt = null;
      render(true);
    },
  }, icon('download', { size: 16 }), compact ? 'Install' : 'Install app');
}

// ------------------------------------------------------------------ building blocks

/** Gives a control an id (once) and returns it, so labels can point at it. */
export function idOf(input) { if (!input.id) input.id = uid('f'); return input.id; }

/** Page header: large title, quiet subtitle, optional back link (desktop) and actions. */
export function pageHead({ title, sub = null, back = null, actions = null, extra = null, lead = null }) {
  return el('header', { class: 'page-head' },
    back ? el('a', { class: 'crumb', href: back.href }, icon('chevron-left', { size: 16 }), back.label) : null,
    el('div', { class: 'title-row' },
      el('div', { class: 'title-block' }, lead,
        el('div', {}, el('div', { class: 'title-line' }, el('h1', {}, title), extra),
          sub ? el('p', { class: 'sub' }, sub) : null)),
      actions ? el('div', { class: 'title-actions' }, actions) : null));
}

/** A titled block: muted header above, content (cards, groups, footnotes) below. */
export function section(title, ...kids) {
  return el('section', { class: 'sec' }, title ? el('h2', { class: 'ghead' }, title) : null, ...kids);
}
/** Like section(), with controls on the right of the header. */
export function sectionWith(title, tools, ...kids) {
  return el('section', { class: 'sec' }, el('div', { class: 'sec-head' }, el('h2', { class: 'ghead' }, title), tools), ...kids);
}
export const group = (...rows) => el('div', { class: 'group' }, ...rows);
export const card = (...kids) => el('div', { class: 'card pad' }, ...kids);
export const foot = (...kids) => el('p', { class: 'gfoot' }, ...kids);

export function toggle(checked, attrs = {}) {
  return el('input', { type: 'checkbox', class: 'switch', role: 'switch', checked: !!checked, ...attrs });
}
/** Row with a title (and optional second line) on the left and a switch on the right. */
export function rowSwitch(title, input, sub = null) {
  return el('div', { class: 'row' }, el('label', { class: 'grow', for: idOf(input) }, el('div', { class: 't' }, title), sub ? el('div', { class: 's' }, sub) : null), input);
}
/** Row with the label on the left and a compact control (select, time, number) on the right. */
export function rowInline(title, input, sub = null) {
  return el('div', { class: 'row' }, el('label', { class: 'grow', for: idOf(input) }, el('div', { class: 't' }, title), sub ? el('div', { class: 's' }, sub) : null), input);
}
/** Row with the label above a full-width control and help text under it. */
export function rowField(title, node, hint = null, control = node) {
  const hintId = hint ? uid('h') : null;
  if (hintId) control.setAttribute('aria-describedby', hintId);
  return el('div', { class: 'row stack' }, el('label', { class: 'lbl', for: idOf(control) }, title), node,
    hint ? el('div', { class: 'hint', id: hintId }, hint) : null);
}
export const rowActions = (...kids) => el('div', { class: 'row actions' }, ...kids);
export const rowText = (...kids) => el('div', { class: 'row' }, el('div', { class: 'grow' }, ...kids));
/** Navigation row: leading icon tile, title, optional second line, value and chevron. */
export function rowNav({ href, ico = null, color = 'gray', title, sub = null, value = null, current = false, target = null }) {
  return el('a', { class: `row${ico ? ' has-ico' : ''}${current ? ' current' : ''}`, href, 'aria-current': current ? 'page' : null, target, rel: target ? 'noopener noreferrer' : null },
    ico ? el('span', { class: `ico-tile c-${color}` }, icon(ico, { size: 17, stroke: 2 })) : null,
    el('div', { class: 'grow' }, el('div', { class: 't' }, title), sub ? el('div', { class: 's' }, sub) : null),
    value != null ? el('span', { class: 'v' }, value) : null,
    icon(target ? 'external' : 'chevron-right', { size: 18, cls: 'chev' }));
}

/** Plain labelled field outside a grouped list (forms in cards, sheets). */
export function field(title, input, hint = null) {
  const hintId = hint ? uid('h') : null;
  if (hintId) input.setAttribute('aria-describedby', hintId);
  return el('div', { class: 'field' }, el('label', { class: 'lbl', for: idOf(input) }, title), input, hint ? el('div', { class: 'hint', id: hintId }, hint) : null);
}

/** Password input with a show/hide button. Returns the wrapper; keep using the input you passed in. */
export function withReveal(input) {
  const btn = el('button', {
    type: 'button', class: 'icon-btn', 'aria-label': 'Show password', 'aria-pressed': 'false',
    onclick: () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(show));
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      btn.replaceChildren(icon(show ? 'eye-off' : 'eye', { size: 18 }));
    },
  }, icon('eye', { size: 18 }));
  return el('div', { class: 'pw' }, input, btn);
}

/** Segmented control. options: [[value, label, count?]]. */
export function seg(options, current, onPick, label, { block = false } = {}) {
  return el('div', { class: `seg${block ? ' block' : ''}`, role: 'group', 'aria-label': label }, options.map(([v, l, count]) =>
    el('button', { type: 'button', 'aria-pressed': String(current === v), onclick: () => { if (current !== v) onPick(v); } }, l, count ? el('span', { class: 'count' }, count) : null)));
}

const BANNER_ICON = { crit: 'crit', warn: 'warn', info: 'info', ok: 'ok' };
export function banner(status, text, ...actions) {
  return el('div', { class: `banner s-${status}`, role: status === 'crit' ? 'alert' : null },
    glyph(BANNER_ICON[status] || 'info', { size: 18 }), el('div', { class: 'grow msg' }, text), ...actions);
}

export function emptyState({ status = 'unknown', iconName = null, title, text = null, actions = null, compact = false }) {
  return el('div', { class: `empty${compact ? ' compact' : ''}` }, orb(status, { size: compact ? 40 : 56, name: iconName }),
    el(compact ? 'h3' : 'h2', {}, title), text ? el('p', {}, text) : null, actions ? el('div', { class: 'inline' }, actions) : null);
}

export function skeleton(kind = 'cards') {
  if (kind === 'chart') return el('div', { class: 'loading', role: 'status', 'aria-label': 'Loading' }, el('div', { class: 'sk block' }));
  return el('div', { class: 'loading', role: 'status', 'aria-label': 'Loading' },
    el('div', { class: 'sk block', style: { height: '84px' } }), el('div', { class: 'sk block', style: { height: '220px' } }));
}

/** Small "Copy" button for a value. */
export function copyBtn(getText, label = 'Copy', what = 'Copied') {
  return el('button', {
    type: 'button', class: 'btn small',
    onclick: () => copy(typeof getText === 'function' ? getText() : getText, what),
  }, icon('copy', { size: 14 }), label);
}

/** One alert or problem line with its Acknowledge / Snooze controls. */
export function alertRow(a, { showTarget = true } = {}) {
  const t = S.data.targets.find((x) => x.id === a.targetId);
  return el('div', { class: 'problem', 'data-key': a.id },
    glyph(a.severity, { size: 18, label: sevWord(a.severity) }),
    el('div', { class: 'body' },
      el('div', {}, showTarget ? [t ? el('a', { href: targetHref(t.id) }, el('b', {}, a.targetName)) : el('b', {}, a.targetName), ' — '] : null, a.message),
      el('div', { class: 'meta' }, `Since ${when(a.since)} · ${dur((Date.now() - a.since) / 1000)}`, ackText(a), a.notifiedAt ? ' · notified' : '')),
    ackButtons(a));
}
export const sevWord = (s) => ({ crit: 'Critical', warn: 'Warning', info: 'Info', ok: 'OK' }[s] || 'Unknown');
export const ackText = (a) => (a.snoozedUntil > Date.now() ? ` · snoozed until ${when(a.snoozedUntil)}` : a.acked ? ' · acknowledged' : '');
export function ackButtons(a) {
  if (a.acked || !isAdmin()) return null;
  const snooze = el('select', { class: 'btn small', 'aria-label': 'Snooze this alert' }, el('option', { value: '' }, 'Snooze…'),
    [[60, '1 hour'], [240, '4 hours'], [1440, '24 hours'], [10080, '7 days']].map(([m, l]) => el('option', { value: m }, l)));
  snooze.addEventListener('change', () => { if (snooze.value) ack(a.id, Number(snooze.value)); });
  return el('div', { class: 'acts' }, el('button', { type: 'button', class: 'btn small tint', onclick: act(() => ack(a.id)) }, 'Acknowledge'), snooze);
}

export { badge, num, $ };
