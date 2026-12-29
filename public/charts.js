/* Charts (SVG, no dependencies): single-series time charts with crosshair, keyboard and
   table view; progress rings and status donuts. */
const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, text) => {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
};
const html = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

/** Round axis maximum (1, 2, 2.5, 5 × 10^n) and its ticks from zero. */
export function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw - 1e-12);
  const out = [];
  for (let i = 0; i * step < max + step - 1e-9; i++) out.push(+(i * step).toPrecision(12));
  return out;
}

const fmt = (v) => (v >= 10000 ? new Intl.NumberFormat(undefined, { notation: 'compact' }).format(v)
  : v.toLocaleString(undefined, { maximumFractionDigits: v < 10 ? 2 : v < 100 ? 1 : 0 }));
const stamp = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/**
 * series: { label, unit, points: [[ts, value|null]] }; limits: [{ value, label }] drawn dashed.
 * Time without data stays a gap instead of being bridged by a line.
 */
export function timeChart({ label, unit, points, from, to, limits = [], fixedMax = null, gapMs = 45 * 60000 }) {
  const W = 520; const H = 170; const L = 44; const R = 12; const T = 12; const B = 24;
  const pts = points.filter(([t, v]) => v != null && t >= from && t <= to);
  const withUnit = (v) => `${fmt(v)}${unit ? (unit === '%' ? '%' : ` ${unit}`) : ''}`;
  const box = html('figure', 'chart');
  const head = html('figcaption', 'chart-head');
  head.append(html('span', 'chart-title', label));
  if (pts.length) {
    head.append(html('span', 'chart-now', withUnit(pts.at(-1)[1])));
    if (limits.length) head.append(html('span', 'chart-note', `${String(limits[0].label).toLowerCase()} at ${withUnit(limits[0].value)}`));
  }
  box.append(head);
  if (!pts.length) { box.append(html('div', 'muted small chart-none', 'No data in this period yet.')); return box; }

  const peak = Math.max(...pts.map((p) => p[1]));
  // A limit far above the data would flatten the line: show it only when it is near.
  const shown = limits.filter((l) => fixedMax || l.value <= peak * 2);
  const ticks = fixedMax ? [0, 0.25, 0.5, 0.75, 1].map((f) => f * fixedMax) : niceTicks(Math.max(peak, ...shown.map((l) => l.value)));
  const top = ticks.at(-1);
  const x = (t) => L + ((t - from) / (to - from)) * (W - L - R);
  const y = (v) => H - B - (Math.min(v, top) / top) * (H - T - B);
  const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', tabindex: '0', 'aria-label': `${label}: now ${withUnit(pts.at(-1)[1])}, highest ${withUnit(peak)}. Use the arrow keys to read values.` });
  for (const v of ticks) {
    s.append(svg('line', { class: 'c-grid', x1: L, x2: W - R, y1: y(v), y2: y(v) }), svg('text', { class: 'c-text', x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, fmt(v)));
  }
  const days = to - from > 2 * 86400000;
  for (let i = 0; i <= 4; i++) {
    const t = from + ((to - from) * i) / 4;
    const text = i === 4 ? 'now' : new Date(t).toLocaleString([], days ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' });
    s.append(svg('text', { class: 'c-text', x: x(t), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === 4 ? 'end' : 'middle' }, text));
  }
  for (const l of shown) {
    s.append(svg('line', { class: 'c-limit', x1: L, x2: W - R, y1: y(l.value), y2: y(l.value) }),
      svg('text', { class: 'c-text c-halo', x: L + 4, y: y(l.value) - 4 }, `${l.label} ${withUnit(l.value)}`));
  }
  const runs = [];
  pts.forEach((p, i) => { if (!i || p[0] - pts[i - 1][0] > gapMs) runs.push([]); runs.at(-1).push(p); });
  for (const run of runs) {
    if (run.length === 1) { s.append(svg('circle', { class: 'c-dot', cx: x(run[0][0]), cy: y(run[0][1]), r: 2.5 })); continue; }
    const d = run.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join('');
    s.append(svg('path', { class: 'c-area', d: `${d}L${x(run.at(-1)[0]).toFixed(1)} ${y(0)}L${x(run[0][0]).toFixed(1)} ${y(0)}Z` }), svg('path', { class: 'c-line', d }));
  }

  const cross = svg('line', { class: 'c-cross', y1: T, y2: H - B });
  const dot = svg('circle', { class: 'c-dot c-ring', r: 4 });
  const hover = svg('g', { visibility: 'hidden' });
  hover.append(cross, dot);
  s.append(hover);
  const tip = html('div', 'chart-tip');
  tip.hidden = true;
  let at = pts.length - 1;
  const show = (i) => {
    at = Math.max(0, Math.min(pts.length - 1, i));
    const [t, v] = pts[at];
    cross.setAttribute('x1', x(t)); cross.setAttribute('x2', x(t));
    dot.setAttribute('cx', x(t)); dot.setAttribute('cy', y(v));
    hover.setAttribute('visibility', 'visible');
    tip.replaceChildren(html('b', '', withUnit(v)), html('span', '', stamp(t)));
    tip.hidden = false;
    const share = x(t) / W;
    tip.style.left = `${share * 100}%`;
    tip.style.transform = `translateX(${share > 0.6 ? 'calc(-100% - 10px)' : '10px'})`;
  };
  const hide = () => { hover.setAttribute('visibility', 'hidden'); tip.hidden = true; };
  s.addEventListener('pointermove', (e) => {
    const r = s.getBoundingClientRect();
    const t = from + (((e.clientX - r.left) / r.width) * W - L) / (W - L - R) * (to - from);
    let best = 0;
    pts.forEach((p, i) => { if (Math.abs(p[0] - t) < Math.abs(pts[best][0] - t)) best = i; });
    show(best);
  });
  s.addEventListener('pointerleave', hide);
  s.addEventListener('focus', () => { if (s.matches(':focus-visible')) show(at); });
  s.addEventListener('blur', hide);
  s.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[e.key];
    if (!step) return;
    e.preventDefault();
    show(at + step);
  });
  const plot = html('div', 'chart-plot');
  plot.append(s, tip);

  const table = html('details', 'chart-table small');
  table.append(html('summary', 'muted', 'Table'));
  table.addEventListener('toggle', () => {
    if (!table.open || table.children.length > 1) return;
    const wrap = html('div', 'scroll');
    const t = html('table', 'list');
    const hr = t.createTHead().insertRow();
    for (const h of ['Time', unit ? `${label} (${unit})` : label]) hr.append(html('th', '', h));
    const body = t.createTBody();
    for (const [ts, v] of [...pts].reverse()) { const r = body.insertRow(); r.insertCell().textContent = stamp(ts); r.insertCell().textContent = fmt(v); }
    wrap.append(t);
    table.append(wrap);
  });
  box.append(plot, table);
  return box;
}

/** One cell per day; `daily` holds uptime ratios or null. Colour is backed by title and label text. */
export function dayStrip(dates, daily) {
  const box = html('div', 'days');
  const known = daily.filter((v) => v != null);
  box.setAttribute('role', 'img');
  box.setAttribute('aria-label', `Daily uptime: ${known.filter((v) => v >= 0.999).length} of ${known.length} days without problems`);
  daily.forEach((v, i) => {
    const c = html('span', `cell${v == null ? '' : v >= 0.999 ? ' c0' : v >= 0.95 ? ' c2' : ' c3'}`);
    c.title = `${dates[i]}: ${v == null ? 'no data' : `${(v * 100).toFixed(v >= 0.99995 ? 0 : 2)}% uptime`}`;
    box.append(c);
  });
  return box;
}

// ------------------------------------------------------------------ rings and donuts

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
function ringBox(cls, size, label) {
  const box = html('div', cls);
  box.setAttribute('role', 'img');
  box.setAttribute('aria-label', label || '');
  box.style.width = `${size}px`;
  box.style.height = `${size}px`;
  return box;
}
function ringCenter(size, center, sub) {
  const mid = html('div', 'ring-center');
  mid.setAttribute('aria-hidden', 'true');
  if (center != null) {
    const b = html('b', '', String(center));
    b.style.fontSize = `${Math.max(10, Math.round(size * (String(center).length > 4 ? 0.19 : 0.23)))}px`;
    mid.append(b);
  }
  if (sub) {
    const sm = html('small', '', sub);
    sm.style.fontSize = `${Math.max(9, Math.round(size * 0.115))}px`;
    mid.append(sm);
  }
  return mid;
}

/**
 * Progress ring: `value` is 0–100 (null or NaN = no data, drawn as an empty track).
 * status: ok | warn | crit | info | accent | unknown — sets the colour; say the same in
 * `label` (the accessible name) and in the text next to the ring.
 * The fill animates once when the ring is first shown; later updates glide to the new value.
 */
export function ring({ value, status = 'ok', size = 88, thickness = null, center = null, sub = null, label = '', animate = true } = {}) {
  const raw = finite(value);
  const v = raw == null ? null : Math.max(0, Math.min(100, raw));
  const t = thickness ?? Math.max(4, Math.round(size * 0.105));
  const r = (size - t) / 2;
  const c = size / 2;
  const box = ringBox(`ring s-${v == null ? 'unknown' : status}${animate ? ' animate' : ''}`, size, label);
  const s = svg('svg', { viewBox: `0 0 ${size} ${size}`, width: size, height: size, 'data-live': '1', 'aria-hidden': 'true', focusable: 'false' });
  s.append(svg('circle', { class: 'ring-track', cx: c, cy: c, r, 'stroke-width': t }),
    svg('circle', {
      class: 'ring-fill', cx: c, cy: c, r, 'stroke-width': t, pathLength: 100, 'stroke-dasharray': '100 100',
      'stroke-dashoffset': (100 - (v ?? 0)).toFixed(2), transform: `rotate(-90 ${c} ${c})`, visibility: v ? 'visible' : 'hidden',
    }));
  box.append(s, ringCenter(size, center ?? (v == null ? '—' : `${Math.round(v)}%`), sub));
  return box;
}

/** A ring with its title and a detail line: under it, or beside it with `horizontal`. `extra` is an optional node (e.g. a status pill). */
export function gauge({ title, detail = '', extra = null, horizontal = false, ...ringOptions }) {
  const box = html('div', `gauge${horizontal ? ' h' : ''}`);
  box.append(ring(ringOptions), html('div', 'g-title', title));
  if (detail) box.append(html('div', 'g-detail', detail));
  if (extra) box.append(extra);
  return box;
}

/**
 * Donut of parts. segments: [{ value, status }] with status ok | warn | crit | info | unknown.
 * One arc is always drawn per segment so live updates keep their place.
 */
export function donut({ segments, size = 56, thickness = null, center = null, sub = null, label = '', animate = true } = {}) {
  const parts = segments.map((p) => ({ status: p.status, value: Math.max(0, finite(p.value) ?? 0) }));
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  const t = thickness ?? Math.max(4, Math.round(size * 0.13));
  const r = (size - t) / 2;
  const c = size / 2;
  const box = ringBox(`ring donut${animate ? ' animate' : ''}`, size, label);
  const s = svg('svg', { viewBox: `0 0 ${size} ${size}`, width: size, height: size, 'data-live': '1', 'aria-hidden': 'true', focusable: 'false' });
  s.append(svg('circle', { class: 'ring-track', cx: c, cy: c, r, 'stroke-width': t }));
  const gap = parts.filter((p) => p.value > 0).length > 1 ? 2 : 0;
  let start = 0;
  for (const p of parts) {
    const share = total ? (p.value / total) * 100 : 0;
    const len = Math.max(share - gap, share ? 0.8 : 0);
    s.append(svg('circle', {
      class: `d-seg d-${p.status}`, cx: c, cy: c, r, 'stroke-width': t, pathLength: 100,
      'stroke-dasharray': `${len.toFixed(2)} ${(100 - len).toFixed(2)}`, 'stroke-dashoffset': (-start - gap / 2).toFixed(2),
      transform: `rotate(-90 ${c} ${c})`, visibility: share ? 'visible' : 'hidden',
    }));
    start += share;
  }
  box.append(s, ringCenter(size, center ?? total, sub));
  return box;
}
