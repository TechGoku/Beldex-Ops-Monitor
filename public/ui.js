/* Beldex Ops Monitor — DOM helpers, icons, formatting, toasts and sheets shared by the
   dashboard and the public status page. Nothing here uses innerHTML: everything that
   comes from the API is inserted as text. */

const SVG_NS = 'http://www.w3.org/2000/svg';

export function el(tag, attrs = {}, ...kids) {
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

export const $ = (sel, root = document) => root.querySelector(sel);
/** replaceChildren that skips null/false (the DOM would render them as text). */
export const put = (node, ...kids) => node.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));

let seq = 0;
export const uid = (prefix = 'id') => `${prefix}-${++seq}`;
export const reducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/**
 * Update `old` to look like `next` without rebuilding it, so live updates don't flicker,
 * lose the scroll position or close an open menu. Rows whose controls act on one item
 * carry data-key (cards: href): a different key is a different item and is replaced whole.
 */
const CONTROLS = new Set(['BUTTON', 'SELECT', 'INPUT', 'TEXTAREA', 'FORM', 'svg']);
export function morph(old, next) {
  if (old === next) return;
  if (old.nodeType === 3 && next.nodeType === 3) { if (old.data !== next.data) old.data = next.data; return; }
  if (old.nodeType !== 1 || next.nodeType !== 1 || old.tagName !== next.tagName
    || old.dataset.key !== next.dataset.key || old.getAttribute('href') !== next.getAttribute('href')) { old.replaceWith(next); return; }
  if (old.dataset.panel || next.dataset.panel) { if (old.dataset.panel !== next.dataset.panel) old.replaceWith(next); return; }
  // Icons are static drawings: the same icon stays, so it never blinks or restarts.
  if (old.dataset.i || next.dataset.i) {
    if (old.dataset.i !== next.dataset.i || old.getAttribute('class') !== next.getAttribute('class')) old.replaceWith(next);
    return;
  }
  // data-live marks drawings (rings) that are updated in place so their transition runs.
  if (CONTROLS.has(old.tagName) && !old.dataset.live) {
    // Fresh handlers come with the new control; one in use stays as it is.
    if (old.getAttribute('aria-busy') === 'true') return; // its action is still running
    const focused = old === document.activeElement;
    const busy = focused || old.matches(':hover, :active');
    if (busy && (old.id === 'search' || old.isEqualNode(next))) return;
    old.replaceWith(next);
    if (focused && old.tagName === 'BUTTON' && next.isConnected) next.focus({ preventScroll: true });
    return;
  }
  for (const { name } of [...old.attributes]) {
    if (next.hasAttribute(name) || (name === 'open' && old.tagName === 'DETAILS')) continue;
    old.removeAttribute(name);
  }
  for (const { name, value } of [...next.attributes]) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  morphChildren(old, [...next.childNodes]);
}
export function morphChildren(parent, next) {
  const old = [...parent.childNodes];
  next.forEach((n, i) => { if (old[i]) morph(old[i], n); else parent.append(n); });
  old.slice(next.length).forEach((n) => n.remove());
}

// ------------------------------------------------------------------ formatting
// Values reported by agents and RPC nodes are not trusted to have the right type:
// every formatter answers "—" for anything it cannot show instead of throwing.

export const DASH = '—';
export const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
/** A finite number, or null. Numeric strings count; '', true, [] and objects do not. */
export function toNum(v) {
  if (typeof v === 'string' && v.trim() !== '') v = Number(v);
  return isNum(v) ? v : null;
}
export const arr = (v) => (Array.isArray(v) ? v : []);
export const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
/** `map[key]` for the map's own keys only: a name such as "constructor" from a link or a file finds nothing. */
export const own = (map, key, fallback = null) => (typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : fallback);
/** Text for display: strings and numbers as they are, everything else the fallback. */
export function txt(v, fallback = DASH) {
  if (typeof v === 'string') return v.trim() === '' ? fallback : v;
  if (isNum(v)) return String(v);
  return fallback;
}
export function fixed(v, digits = 0, suffix = '') {
  const n = toNum(v);
  return n == null ? DASH : `${n.toFixed(digits)}${suffix}`;
}
export function num(v) {
  const n = toNum(v);
  return n == null ? DASH : n.toLocaleString();
}
export function dur(sec) {
  sec = toNum(sec);
  if (sec == null) return DASH;
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
export function ago(ts) {
  ts = toNum(ts);
  if (!ts) return DASH;
  return (Date.now() - ts) < 5000 ? 'just now' : `${dur((Date.now() - ts) / 1000)} ago`;
}
export function bytes(v) {
  let n = toNum(v);
  if (n == null) return DASH;
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (Math.abs(n) >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return `${n.toFixed(Math.abs(n) < 10 && i ? 1 : 0)} ${u[i]}`;
}
export const rate = (bps) => (toNum(bps) == null ? DASH : `${bytes(bps)}/s`);
export const millis = (v) => (toNum(v) == null ? DASH : `${num(Math.round(toNum(v)))} ms`);
export function uptimePct(x) {
  x = toNum(x);
  if (x == null) return DASH;
  if (x >= 0.99995) return '100%';
  return `${(x * 100).toFixed(2)}%`;
}
export function short(s, a = 8, b = 6) {
  if (typeof s !== 'string' || !s) return DASH;
  return s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s;
}
const validDate = (ts) => { const d = new Date(toNum(ts) ?? NaN); return Number.isNaN(d.getTime()) ? null : d; };
// One formatter for every clock time: toLocaleTimeString() makes a new one on each call, which
// is many times slower. Made again every ten minutes, so a changed system time zone shows.
let timeFmt = null;
let timeFmtAt = 0;
function timeFormat() {
  if (!timeFmt || Date.now() - timeFmtAt > 600000) {
    timeFmt = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' });
    timeFmtAt = Date.now();
  }
  return timeFmt;
}
export function clock(ts) {
  const d = validDate(ts);
  return d ? timeFormat().format(d) : DASH;
}
export function when(ts) {
  const d = validDate(ts);
  if (!d) return DASH;
  return d.toDateString() === new Date().toDateString() ? clock(ts) : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${clock(ts)}`;
}
export function dayLabel(ts) {
  const d = validDate(ts);
  if (!d) return DASH;
  const today = new Date();
  const yest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}
export function isoTime(ts) { const d = validDate(ts); return d ? d.toISOString() : ''; }
export function dateOnly(v) {
  const d = new Date(v ?? NaN);
  return Number.isNaN(d.getTime()) ? DASH : d.toLocaleDateString();
}
export const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;

// ------------------------------------------------------------------ icons

/* Line icons on a 24 px grid (stroke = currentColor). */
const ICONS = {
  grid: 'M5 3h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M15 3h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M5 13h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2z M15 13h4a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2z',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9 M13.73 21a2 2 0 0 1-3.46 0',
  'bell-off': 'M13.73 21a2 2 0 0 1-3.46 0 M18.63 13A17.9 17.9 0 0 1 18 8 M6.26 6.26A5.9 5.9 0 0 0 6 8c0 7-3 9-3 9h14 M18 8a6 6 0 0 0-9.33-5 M2 2l20 20',
  chart: 'M19 20v-7 M12 20V4 M5 20V10',
  list: 'M4 6h16 M4 12h16 M4 18h10',
  gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z',
  sliders: 'M4 21v-7 M4 10V3 M12 21v-9 M12 8V3 M20 21v-5 M20 12V3 M1 14h6 M9 8h6 M17 16h6',
  search: 'M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16z M21 21l-4.35-4.35',
  plus: 'M12 5v14 M5 12h14',
  'chevron-right': 'M9 18l6-6-6-6',
  'chevron-left': 'M15 18l-6-6 6-6',
  'chevron-down': 'M6 9l6 6 6-6',
  check: 'M20 6L9 17l-5-5',
  x: 'M18 6L6 18 M6 6l12 12',
  refresh: 'M23 4v6h-6 M1 20v-6h6 M3.51 9a9 9 0 0 1 14.85-3.36L23 10 M1 14l4.64 4.36A9 9 0 0 0 20.49 15',
  trash: 'M3 6h18 M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6 M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2 M10 11v6 M14 11v6',
  edit: 'M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z',
  copy: 'M11 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
  external: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6 M15 3h6v6 M10 14L21 3',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5 M12 15V3',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M17 8l-5-5-5 5 M12 3v12',
  share: 'M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8 M16 6l-4-4-4 4 M12 2v13',
  'plus-square': 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M12 8v8 M8 12h8',
  phone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z M12 18h.01',
  monitor: 'M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M8 21h8 M12 17v4',
  server: 'M4 2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z M4 14h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2z M6 6h.01 M6 18h.01',
  box: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z M3.27 6.96L12 12.01l8.73-5.05 M12 22.08V12',
  globe: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z M2 12h20 M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z',
  database: 'M21 5c0 1.66-4.03 3-9 3S3 6.66 3 5s4.03-3 9-3 9 1.34 9 3z M21 12c0 1.66-4 3-9 3s-9-1.34-9-3 M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71 M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  zap: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
  lock: 'M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z M7 11V7a5 5 0 0 1 10 0v4',
  key: 'M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.78 7.78 5.5 5.5 0 0 1 7.78-7.78zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4',
  eye: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  'eye-off': 'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94 M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19 M14.12 14.12a3 3 0 1 1-4.24-4.24 M1 1l22 22',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 M16 17l5-5-5-5 M21 12H9',
  pause: 'M8 5v14 M16 5v14',
  play: 'M6 3l14 9-14 9V3z',
  wrench: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z',
  tag: 'M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z M7 7h.01',
  send: 'M22 2L11 13 M22 2l-7 20-4-9-9-4 20-7z',
  message: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  hash: 'M4 9h16 M4 15h16 M10 3L8 21 M16 3l-2 18',
  code: 'M16 18l6-6-6-6 M8 6l-6 6 6 6',
  moon: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z',
  sun: 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z M12 1v2 M12 21v2 M4.22 4.22l1.42 1.42 M18.36 18.36l1.42 1.42 M1 12h2 M21 12h2 M4.22 19.78l1.42-1.42 M18.36 5.64l1.42-1.42',
  more: 'M12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z M19 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z M5 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2z',
  'wifi-off': 'M1 1l22 22 M16.72 11.06A10.94 10.94 0 0 1 19 12.55 M5 12.55a10.94 10.94 0 0 1 5.17-2.39 M10.71 5.05A16 16 0 0 1 22.58 9 M1.42 9a15.91 15.91 0 0 1 4.7-2.88 M8.53 16.11a6 6 0 0 1 6.95 0 M12 20h.01',
  info: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z M12 16v-4 M12 8h.01',
  alert: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z M12 9v4 M12 17h.01',
  octagon: 'M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86L7.86 2z M15 9l-6 6 M9 9l6 6',
  clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z M12 6v6l4 2',
  qr: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h3v3h-3z M20 14h1 M14 20h1 M18 18h3v3h-3z',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8 M10 9H8',
  select: 'M9 11l3 3L22 4 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11',
  circle: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z',
  'check-circle': 'M22 11.08V12a10 10 0 1 1-5.93-9.14 M22 4L12 14.01l-3-3',
  rows: 'M3 6h18 M3 12h18 M3 18h18',
  pulse: 'M3 12h4l2.5-6 4 12 2.5-6h5',
  help: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3 M12 17h.01',
  calendar: 'M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M16 2v4 M8 2v4 M3 10h18',
  award: 'M12 1a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M8.21 13.89L7 23l5-3 5 3-1.21-9.12',
  swap: 'M17 1l4 4-4 4 M3 11V9a4 4 0 0 1 4-4h14 M7 23l-4-4 4-4 M21 13v2a4 4 0 0 1-4 4H3',
  users: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2 M9 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8z M23 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75',
};

function svgEl(tag, attrs) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  return e;
}

/** A decorative line icon; give it a `label` only when it stands alone without text. */
export function icon(name, { size = 20, cls = '', label = null, stroke = 1.8 } = {}) {
  const s = svgEl('svg', {
    class: `ico${cls ? ` ${cls}` : ''}`, 'data-i': name, viewBox: '0 0 24 24', width: size, height: size,
    fill: 'none', stroke: 'currentColor', 'stroke-width': stroke, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': label ? null : 'true', role: label ? 'img' : null, 'aria-label': label, focusable: 'false',
  });
  s.append(svgEl('path', { d: ICONS[name] || ICONS.circle }));
  return s;
}

/* Status glyphs: a filled shape per state (circle, triangle, octagon) with a mark cut in,
   so the state reads without colour. 20 px grid. */
const GLYPH = {
  ok: ['M10 1a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M6 10.4l2.7 2.7L14 7.3'],
  info: ['M10 1a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M10 9.3v4.5 M10 6.2v.01'],
  warn: ['M10 1.9c.62 0 1.19.33 1.5.87l7.02 12.2c.67 1.16-.17 2.6-1.5 2.6H2.98c-1.33 0-2.17-1.44-1.5-2.6L8.5 2.77c.31-.54.88-.87 1.5-.87z', 'M10 7.2v4.3 M10 14.4v.01'],
  crit: ['M6.6 1.4h6.8a1.2 1.2 0 0 1 .85.35l4 4a1.2 1.2 0 0 1 .35.85v6.8a1.2 1.2 0 0 1-.35.85l-4 4a1.2 1.2 0 0 1-.85.35H6.6a1.2 1.2 0 0 1-.85-.35l-4-4a1.2 1.2 0 0 1-.35-.85V6.6a1.2 1.2 0 0 1 .35-.85l4-4a1.2 1.2 0 0 1 .85-.35z', 'M7 7l6 6 M13 7l-6 6'],
  unknown: ['M10 1a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M7.7 7.8a2.4 2.4 0 1 1 3.5 2.1c-.7.4-1.2.9-1.2 1.6 M10 14.5v.01'],
  paused: ['M10 1a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M7.8 6.8v6.4 M12.2 6.8v6.4'],
};
export const STATUS = {
  ok: { label: 'OK', icon: 'check' },
  info: { label: 'Info', icon: 'info' },
  warn: { label: 'Warning', icon: 'alert' },
  crit: { label: 'Critical', icon: 'octagon' },
  unknown: { label: 'Unknown', icon: 'help' },
  paused: { label: 'Paused', icon: 'pause' },
};
export const statusKey = (s) => (Object.prototype.hasOwnProperty.call(GLYPH, s) ? s : 'unknown');

/** The glyph alone. Pass `label` when no text next to it says the same. */
export function glyph(status, { size = 18, label = null } = {}) {
  const k = statusKey(status);
  const s = svgEl('svg', {
    class: `ico sg s-${k}`, 'data-i': `sg-${k}`, viewBox: '0 0 20 20', width: size, height: size,
    'aria-hidden': label ? null : 'true', role: label ? 'img' : null, 'aria-label': label, focusable: 'false',
  });
  s.append(svgEl('path', { class: 'sg-shape', d: GLYPH[k][0] }),
    svgEl('path', { class: 'sg-mark', d: GLYPH[k][1], fill: 'none', 'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  return s;
}

/** Status pill: icon + words on a tinted background. */
export function badge(status, label, { large = false } = {}) {
  const k = statusKey(status);
  // A long label is cut with "…" where there is no room: the whole text stays readable on hover.
  const title = typeof label === 'string' && label.length > 28 ? label : null;
  return el('span', { class: `pill s-${k}${large ? ' large' : ''}`, title }, glyph(k, { size: large ? 15 : 13 }), el('span', {}, label || STATUS[k].label));
}

/** Round tinted badge with the state's line icon (summary cards, empty states). */
export function orb(status, { size = 44, name = null } = {}) {
  const k = statusKey(status);
  return el('span', { class: `orb s-${k}`, style: { width: `${size}px`, height: `${size}px` }, 'aria-hidden': 'true' },
    icon(name || STATUS[k].icon, { size: Math.round(size / 2), stroke: 2.2 }));
}

// ------------------------------------------------------------------ toasts

let toastBox;
/** Non-blocking message. kind: 'info' | 'ok' | 'error'. */
export function toast(msg, kind = 'info') {
  if (!toastBox) {
    toastBox = el('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(toastBox);
  }
  const t = el('div', { class: `toast ${kind}` }, kind === 'error' ? glyph('crit', { size: 16 }) : kind === 'ok' ? glyph('ok', { size: 16 }) : null, el('span', {}, String(msg)));
  toastBox.append(t);
  while (toastBox.children.length > 3) toastBox.firstChild.remove();
  const close = () => {
    if (!t.isConnected) return;
    t.classList.add('leaving');
    setTimeout(() => t.remove(), reducedMotion() ? 0 : 220);
  };
  t.addEventListener('click', close);
  setTimeout(close, kind === 'error' ? 6000 : 3500);
}

/** Says something to screen readers only (overall state changes). */
let liveBox;
export function announce(msg) {
  if (!liveBox) { liveBox = el('div', { class: 'sr-only', 'aria-live': 'polite', role: 'status' }); document.body.append(liveBox); }
  if (liveBox.textContent !== msg) liveBox.textContent = msg;
}

// ------------------------------------------------------------------ tooltip (one listener for every [data-tip])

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
// The text is the element's data-tip, or it is made by a function registered for a selector.
// Such text is only worked out when the pointer is on the element, not on every redraw.
const tipMakers = [];
export function lazyTip(selector, make) { tipMakers.push([selector, make]); }
function tipText(e) {
  if (!(e.target instanceof Element)) return null;
  const fixed = e.target.closest('[data-tip]');
  if (fixed) return fixed.dataset.tip;
  for (const [selector, make] of tipMakers) {
    const node = e.target.closest(selector);
    if (node) { try { return make(node) || null; } catch { return null; } }
  }
  return null;
}
export function initTips() {
  const on = (e) => { const text = tipText(e); if (text) showTip(e, text); else hideTip(); };
  document.addEventListener('pointerover', on);
  document.addEventListener('pointermove', on, { passive: true });
  document.addEventListener('pointerdown', on);
  document.documentElement.addEventListener('pointerleave', hideTip);
  document.addEventListener('scroll', hideTip, { passive: true, capture: true });
}

// ------------------------------------------------------------------ sheets and dialogs
// One <dialog> per question: the browser traps focus, closes on Escape and returns focus
// to the control that opened it. On phones it rises from the bottom as a sheet.

const canDialog = typeof HTMLDialogElement !== 'undefined' && 'showModal' in HTMLDialogElement.prototype;

const openSheets = new Set(); // one "close now" function per sheet that is open

/**
 * Closes every open sheet at once, as if each had been dismissed: what waited for an answer
 * gets the sheet's "dismissed" value, so nothing that was only asked about is carried out.
 * For when the app locks or signs out — sheets live outside the app's own element.
 */
export function dismissSheets() {
  for (const close of [...openSheets]) close();
  hideTip();
}

/**
 * A sheet with custom content: `build(box, finish, isOpen)` fills it and calls finish(value)
 * to close. `isOpen()` turns false once the sheet is closed or dismissed: check it after
 * waiting for something before acting on the answer.
 */
export function openSheet({ title, message, body, buttons, build, role = 'dialog', dismiss = null, wide = false }) {
  return new Promise((resolve) => {
    const id = uid('sheet');
    let state = 'open'; // open -> closing (animation runs) -> closed
    let answer = dismiss;
    let timer = null;
    const dlg = el('dialog', {
      class: `sheet${wide ? ' wide' : ''}`, role, 'aria-modal': 'true', 'aria-labelledby': `${id}-t`, 'aria-describedby': message ? `${id}-m` : null,
    });
    // Removes the sheet now. An answer already given (the closing animation was running) stands.
    const remove = () => {
      if (state === 'closed') return;
      state = 'closed';
      clearTimeout(timer);
      openSheets.delete(remove);
      if (dlg.open) dlg.close();
      dlg.remove();
      if (!document.querySelector('dialog.sheet')) document.documentElement.classList.remove('modal-open');
      resolve(answer);
    };
    const finish = (value) => {
      if (state !== 'open') return;
      state = 'closing';
      answer = value;
      dlg.classList.add('closing');
      timer = setTimeout(remove, reducedMotion() ? 0 : 170);
    };
    openSheets.add(remove);
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(dismiss); });
    // Only a press that starts and ends on the backdrop closes the sheet. Selecting the text of
    // a field and letting go outside the box also "clicks" the dialog, and must not close it.
    let downOn = null;
    let upOn = null;
    dlg.addEventListener('pointerdown', (e) => { downOn = e.target; upOn = null; });
    dlg.addEventListener('pointerup', (e) => { upOn = e.target; });
    dlg.addEventListener('click', (e) => {
      if (e.target === dlg && downOn === dlg && upOn === dlg) finish(dismiss);
      downOn = null; upOn = null;
    });
    const box = el('div', { class: 'sheet-box' },
      el('div', { class: 'sheet-grabber', 'aria-hidden': 'true' }),
      el('h2', { id: `${id}-t`, class: 'sheet-title' }, title),
      message ? el('p', { id: `${id}-m`, class: 'sheet-msg' }, message) : null);
    if (build) build(box, finish, () => state === 'open');
    else {
      if (body) box.append(body);
      box.append(el('div', { class: 'sheet-actions' }, buttons.map((b) => el('button', {
        type: 'button', class: `btn ${b.kind || ''}`, autofocus: b.focus || null, onclick: () => finish(b.value),
      }, b.label))));
    }
    dlg.append(box);
    document.body.append(dlg);
    document.documentElement.classList.add('modal-open');
    dlg.showModal();
  });
}

/** Resolves true when confirmed, false when cancelled or dismissed. */
export function confirmSheet({ title, message, confirm = 'Confirm', cancel = 'Cancel', destructive = false }) {
  if (!canDialog) return Promise.resolve(window.confirm(`${title}\n\n${message || ''}`));
  return openSheet({
    title, message, role: 'alertdialog', dismiss: false,
    buttons: [{ label: cancel, value: false, focus: destructive }, { label: confirm, value: true, kind: destructive ? 'destructive' : 'primary', focus: !destructive }],
  });
}

/** Resolves the entered text, or null when cancelled. */
export function promptSheet({ title, message, label, value = '', placeholder = '', confirm = 'OK', maxlength = 200 }) {
  if (!canDialog) return Promise.resolve(window.prompt(title, value));
  return openSheet({
    title, message, dismiss: null,
    build(box, finish) {
      const id = uid('prompt');
      const input = el('input', { type: 'text', id, value, placeholder, maxlength, autocomplete: 'off', autofocus: true, enterkeyhint: 'done' });
      const form = el('form', {
        onsubmit: (e) => { e.preventDefault(); const v = input.value.trim(); if (v) finish(v); else input.focus(); },
      },
      el('div', { class: 'field' }, el('label', { class: 'lbl', for: id }, label || title), input),
      el('div', { class: 'sheet-actions' },
        el('button', { type: 'button', class: 'btn', onclick: () => finish(null) }, 'Cancel'),
        el('button', { type: 'submit', class: 'btn primary' }, confirm)));
      box.append(form);
      setTimeout(() => input.select(), 0);
    },
  });
}

/** A list of choices. actions: [{ label, value, icon, destructive }]. Resolves the value or null. */
export function actionSheet({ title, message, actions }) {
  if (!canDialog) return Promise.resolve(null);
  return openSheet({
    title, message, dismiss: null,
    build(box, finish) {
      box.append(el('div', { class: 'sheet-list' }, actions.map((a) => el('button', {
        type: 'button', class: `sheet-item${a.destructive ? ' destructive' : ''}`, onclick: () => finish(a.value),
      }, a.icon ? icon(a.icon, { size: 20 }) : null, el('span', {}, a.label)))),
      el('div', { class: 'sheet-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => finish(null) }, 'Cancel')));
    },
  });
}

/** Free-form content with a single Done button (used for longer explanations). */
export function infoSheet({ title, message, body, done = 'Done', wide = false }) {
  if (!canDialog) return Promise.resolve(null);
  return openSheet({ title, message, body, wide, buttons: [{ label: done, value: null, kind: 'primary', focus: true }] });
}

export async function copy(text, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(what, 'ok');
  } catch {
    // No clipboard access (http://, old browser): show the text selected, ready to copy by hand.
    const box = el('textarea', { class: 'mono', rows: 4, readonly: true, 'aria-label': 'Text to copy' });
    box.value = text;
    setTimeout(() => { box.focus(); box.select(); }, 50);
    await infoSheet({ title: 'Copy this', message: 'Clipboard access is not available here. Select the text and copy it.', body: box });
  }
}

/**
 * Wraps a click handler for a button: shows it busy, blocks double clicks and reports a
 * failure as a toast instead of leaving a silent rejection.
 */
export function act(fn) {
  return async (e) => {
    const b = e.currentTarget;
    if (b.getAttribute('aria-busy') === 'true') return;
    // Busy, not disabled: a disabled button would drop the keyboard focus.
    b.setAttribute('aria-busy', 'true');
    try { await fn(e); } catch (x) { toast(x?.message || 'Something went wrong', 'error'); } finally {
      b.removeAttribute('aria-busy');
    }
  };
}
