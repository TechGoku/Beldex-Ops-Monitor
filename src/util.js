import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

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
  // Found from each "://" (one pass over the text, whatever it contains): up to the last "@"
  // of the address part, when what stands before the "://" can be a scheme.
  return String(s ?? '').replace(/:\/\/[^\s/?#]*@/g, (m, at, all) => (/[a-z0-9+.-]/i.test(all[at - 1] || '') ? '://' : m));
}

function ipv4ToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.some((x) => x > 255) ? null : ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

// Not reachable from the internet: "this network", private, carrier-grade NAT, loopback, link-local.
const PRIVATE_V4 = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]
  .map(([base, bits]) => [ipv4ToInt(base), bits === 32 ? 0xffffffff : (~(0xffffffff >>> bits)) >>> 0]);
const privateV4 = (n) => n == null || PRIVATE_V4.some(([base, mask]) => ((n & mask) >>> 0) === base);

/** The 16 bytes of an IPv6 address (any spelling, with or without a zone), or null. */
function ipv6ToBytes(text) {
  let s = text.split('%')[0];
  if (net.isIP(s) !== 6) return null;
  const last = s.lastIndexOf(':');
  if (s.includes('.', last)) { // ends in a dotted IPv4 address: the same four bytes as two groups
    const v4 = ipv4ToInt(s.slice(last + 1));
    if (v4 == null) return null;
    s = `${s.slice(0, last + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const groups = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  if (groups.length !== 8) return null;
  const out = new Uint8Array(16);
  groups.forEach((g, i) => { const n = Number.parseInt(g, 16); out[i * 2] = n >> 8; out[i * 2 + 1] = n & 255; });
  return out;
}

/**
 * True for an IP address that is not on the public internet: loopback, private (RFC 1918,
 * IPv6 unique-local and site-local), link-local, carrier-grade NAT and the unspecified
 * address. IPv6 addresses that only wrap an IPv4 address (IPv4-mapped "::ffff:10.0.0.1",
 * IPv4-compatible, NAT64) are judged by that address. Anything that is not an IP address
 * at all counts as private: it cannot be shown to be public.
 */
export function isPrivateAddress(address) {
  const ip = String(address ?? '').replace(/^\[|\]$/g, '');
  if (net.isIP(ip) === 4) return privateV4(ipv4ToInt(ip));
  const b = ipv6ToBytes(ip);
  if (!b) return true;
  const zero = (from, to) => b.subarray(from, to).every((x) => x === 0);
  const v4 = ((b[12] << 24) | (b[13] << 16) | (b[14] << 8) | b[15]) >>> 0;
  if (zero(0, 15) && b[15] <= 1) return true; // "::" and "::1"
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return privateV4(v4); // ::ffff:a.b.c.d
  if (zero(0, 12)) return privateV4(v4); // ::a.b.c.d
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return privateV4(v4); // 64:ff9b::a.b.c.d
  if ((b[0] & 0xfe) === 0xfc) return true; // fc00::/7
  return b[0] === 0xfe && (b[1] & 0x80) === 0x80; // fe80::/10 and fec0::/10
}

/** The host of a URL when it is written as an IP address (in any notation a URL allows), else null. */
function ipLiteral(url) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  return net.isIP(host) ? host : null;
}

/** One request, no redirects. Resolves { status, headers, body, ms, cert }. */
function requestOnce(url, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 10000,
  maxBytes = 8 * 1024 * 1024,
  insecure = false,
  lookup = null,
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
    if (lookup) {
      opts.lookup = lookup;
      opts.agent = false; // a kept-alive socket would skip the lookup, and with it the check it makes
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
 * dns.lookup for one hop of a redirect chain. The hop a request starts with tells what kind
 * of target it is; a later hop is refused when it would take a public target to a private
 * address. Every address a name resolves to is looked at, because the connection may be
 * made to any of them, and the answer checked here is the one the connection uses.
 */
function hopLookup(state, hop, where, { lookup, isPrivate }) {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const o = typeof options === 'function' || !options ? {} : options;
    lookup(hostname, { ...o, all: true }, (err, found, family) => {
      if (err) return cb(err);
      const list = Array.isArray(found) ? found : [{ address: found, family }];
      if (!list.length) return cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }));
      if (hop === 0) state.privateTarget = list.every((a) => isPrivate(a.address, hostname));
      else if (!state.privateTarget && list.some((a) => isPrivate(a.address, hostname))) return cb(redirectError(`Redirects to a private address: ${where}`));
      return o.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
    });
  };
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
 *
 * So does a redirect into a private address (see isPrivateAddress) when the address the
 * request started with is a public one: a site on the internet must not be able to send
 * the monitor to the machines around it. A target that is itself private may redirect
 * wherever it likes. `lookup` and `isPrivate` replace DNS and that rule (tests).
 */
export async function httpRequest(url, { maxRedirects = 0, lookup = dns.lookup, isPrivate = isPrivateAddress, ...opts } = {}) {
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
  // Names are judged when they are resolved (hopLookup); an address written out is judged here.
  const state = { privateTarget: false };
  try { const ip = ipLiteral(current); if (ip) state.privateTarget = isPrivate(ip, ip); } catch { /* not a URL */ }
  for (let hops = 0; ; hops++) {
    seen.add(current);
    let res;
    try {
      const guard = hopLookup(state, hops, redactUrl(current).slice(0, 200), { lookup, isPrivate });
      res = await requestOnce(current, { ...opts, headers, timeoutMs: Math.max(1, deadline - Date.now()), lookup: guard });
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
    const ip = ipLiteral(next.href);
    if (ip && !state.privateTarget && isPrivate(ip, ip)) throw redirectError(`Redirects to a private address: ${redactUrl(next.href).slice(0, 200)}`);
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
