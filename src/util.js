import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const SEV = { ok: 0, info: 1, warn: 2, crit: 3 };
export const SEV_NAMES = ['ok', 'info', 'warn', 'crit'];

export function sevMax(a, b) {
  return (SEV[a] ?? -1) >= (SEV[b] ?? -1) ? a : b;
}

export function uid(prefix = '') {
  return prefix + crypto.randomBytes(6).toString('hex');
}

export function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Human duration, e.g. 3725s -> "1h 2m". */
export function fmtDuration(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

/** Compare version arrays/strings: returns -1, 0, 1. */
export function cmpVersion(a, b) {
  const pa = Array.isArray(a) ? a : String(a || '').split('.').map(Number);
  const pb = Array.isArray(b) ? b : String(b || '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function verStr(v) {
  return Array.isArray(v) && v.length ? v.join('.') : null;
}

/** Atomic BDX units -> BDX (9 decimals). */
export function atomicToBdx(v) {
  const n = Number(v || 0) / 1e9;
  return Math.round(n * 1000) / 1000;
}

/**
 * Text (a URL, or a message containing URLs) without any `user:password@` part.
 * RPC endpoints and probe URLs may carry credentials; use this on everything that is
 * shown, logged, stored in an alert or sent in a notification.
 */
export function redactUrl(s) {
  return String(s ?? '').replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, '$1');
}

/** One request, no redirects. Resolves { status, headers, body, ms, cert }. */
function requestOnce(url, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 10000,
  maxBytes = 8 * 1024 * 1024,
  insecure = false,
} = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error(`Invalid URL: ${redactUrl(url)}`)); }
    const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!lib) return reject(new Error(`Unsupported protocol: ${u.protocol}`));
    const started = Date.now();
    const opts = {
      method,
      headers: { 'user-agent': `beldex-ops-monitor/${VERSION}`, ...headers },
      timeout: timeoutMs,
    };
    if (lib === https) {
      opts.rejectUnauthorized = !insecure;
      opts.agent = false; // fresh socket so we always see the certificate
    }
    if (body != null) {
      opts.headers['content-length'] = Buffer.byteLength(body);
    }
    const req = lib.request(u, opts, (res) => {
      let cert = null;
      if (lib === https && res.socket && typeof res.socket.getPeerCertificate === 'function') {
        const c = res.socket.getPeerCertificate();
        if (c && c.valid_to) cert = { validTo: c.valid_to, subject: c.subject?.CN || null, issuer: c.issuer?.O || c.issuer?.CN || null };
      }
      const chunks = [];
      let size = 0;
      res.on('data', (d) => {
        size += d.length;
        if (size > maxBytes) {
          req.destroy(new Error(`Response exceeded ${maxBytes} bytes`));
          return;
        }
        chunks.push(d);
      });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        ms: Date.now() - started,
        cert,
      }));
      res.on('error', reject);
    });
    const hard = setTimeout(() => req.destroy(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs + 50);
    req.on('timeout', () => req.destroy(new Error(`Timed out after ${timeoutMs}ms`)));
    req.on('error', (e) => { clearTimeout(hard); reject(e); });
    req.on('close', () => clearTimeout(hard));
    if (body != null) req.write(body);
    req.end();
  });
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);

function redirectError(message) {
  const e = new Error(message);
  e.redirect = true; // told apart from "not reachable" by the HTTP check
  return e;
}

/**
 * Small HTTP(S) client with hard timeout, body cap and TLS certificate capture.
 * Returns { status, headers, body, ms, cert, url, redirects } or throws on network
 * error/timeout.
 *
 * `maxRedirects` (default 0: the 3xx itself is returned) follows redirects of GET/HEAD
 * requests. `timeoutMs` then covers the whole chain, `ms` is the sum of all hops, and
 * `cert`, `status` and `body` are those of the last one. A loop or a longer chain throws
 * an error with `redirect: true`.
 */
export async function httpRequest(url, { maxRedirects = 0, ...opts } = {}) {
  const follow = maxRedirects > 0 && ['GET', 'HEAD'].includes(opts.method || 'GET');
  if (!follow) {
    const res = await requestOnce(url, opts);
    return { ...res, url, redirects: 0 };
  }
  const timeoutMs = opts.timeoutMs ?? 10000;
  const deadline = Date.now() + timeoutMs;
  const seen = new Set();
  let headers = opts.headers || {};
  let current = String(url);
  try { current = new URL(url).href; } catch { /* reported by the request below */ }
  let ms = 0;
  for (let hops = 0; ; hops++) {
    seen.add(current);
    let res;
    try {
      res = await requestOnce(current, { ...opts, headers, timeoutMs: Math.max(1, deadline - Date.now()) });
    } catch (e) {
      if (hops && /^Timed out/.test(e.message)) throw new Error(`Timed out after ${timeoutMs}ms (following ${hops} redirect${hops > 1 ? 's' : ''})`);
      throw e;
    }
    ms += res.ms;
    const location = res.headers.location;
    if (!REDIRECT.has(res.status) || !location) return { ...res, ms, url: current, redirects: hops };
    let next;
    try { next = new URL(location, current); } catch { throw redirectError(`Redirects to an invalid address: ${redactUrl(location).slice(0, 200)}`); }
    if (!['http:', 'https:'].includes(next.protocol)) throw redirectError(`Redirects to an unsupported address: ${redactUrl(next.href).slice(0, 200)}`);
    next.hash = '';
    if (seen.has(next.href)) throw redirectError(`Redirect loop: ${redactUrl(current)} → ${redactUrl(next.href)}`);
    if (hops >= maxRedirects) throw redirectError(`Too many redirects (more than ${maxRedirects}), last to ${redactUrl(next.href)}`);
    // Credentials are for the site they were given for, not for wherever it points.
    const from = new URL(current);
    if (next.origin !== from.origin) {
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !['authorization', 'cookie'].includes(k.toLowerCase())));
    } else if (!next.username) {
      next.username = from.username;
      next.password = from.password;
    }
    current = next.href;
  }
}

/** Run async fn over items with limited concurrency. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

/** Local calendar day (server time zone, set with TZ) as YYYY-MM-DD. */
export function dayKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** End of the weekly maintenance window that `now` falls into, or 0. Windows may cross midnight. */
export function scheduledUntil(schedule, now) {
  if (!schedule?.days?.length) return 0;
  const [h, m] = schedule.start.split(':').map(Number);
  const d = new Date(now);
  for (const back of [0, 1]) {
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back, h, m);
    const end = start.getTime() + schedule.minutes * 60000;
    if (schedule.days.includes(start.getDay()) && now >= start.getTime() && now < end) return end;
  }
  return 0;
}

/** When the current maintenance (one-off or weekly) ends, or 0 when not in maintenance. */
export function maintenanceEnd(t, now) {
  return Math.max(t.maintenanceUntil > now ? t.maintenanceUntil : 0, scheduledUntil(t.schedule, now));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * httpRequest for notification channels: one retry on network errors, 5xx and rate
 * limits, honouring Retry-After when it is short.
 */
export async function httpDeliver(url, opts, { retryMs = 1000, maxWaitMs = 10000 } = {}) {
  let res = null;
  try {
    res = await httpRequest(url, opts);
    if (res.status !== 429 && res.status < 500) return res;
  } catch { /* retried below */ }
  const after = Number(res?.headers['retry-after']) * 1000;
  const delay = after > 0 ? after : retryMs;
  if (delay > maxWaitMs) return res;
  await wait(delay);
  return httpRequest(url, opts);
}

/** decodeURIComponent that returns null instead of throwing on malformed input. */
export function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return null; }
}

export function clampInt(v, min, max, dflt) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

export function errMsg(e) {
  if (!e) return 'unknown error';
  const code = e.code ? ` (${e.code})` : '';
  return `${e.message || String(e)}${code}`;
}
