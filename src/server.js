import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { config } from './config.js';
import { Store, NETWORKS } from './store.js';
import { Auth, COOKIE, parseCookies } from './auth.js';
import { Engine, SYSTEM_ID } from './engine.js';
import { Notifier, TelegramCommands } from './notify/index.js';
import { PUBKEY_RE } from './checks/masternode.js';
import { NET_LABEL } from './engine.js';
import { StateDelta } from './delta.js';
import { renderMetrics } from './metrics.js';
import { uid, randomToken, sha256, safeEqual, clampInt, errMsg, safeDecode, maintenanceEnd } from './util.js';
import { buildReport, metricSeries, publicStatus, reportCsv } from './records.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const NETWORK_TYPES = new Set(['masternode', 'daemon', 'explorer']);
const EXPORT_FIELDS = ['type', 'name', 'network', 'pubkey', 'url', 'host', 'port', 'role', 'notes', 'probePorts', 'expectStatus', 'contains', 'heightRegex', 'insecure', 'muted', 'tags', 'public', 'schedule'];
const TYPES = ['masternode', 'daemon', 'explorer', 'http', 'tcp', 'server'];
const ROLES = ['masternode', 'exitnode', 'explorer', 'server'];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon', '.py': 'text/plain; charset=utf-8', '.sh': 'text/plain; charset=utf-8',
};
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ------------------------------------------------------------------ validation

function str(v, max, field, { required = false, pattern = null } = {}) {
  if (v == null || v === '') {
    if (required) throw new HttpError(400, `${field} is required`);
    return '';
  }
  if (typeof v !== 'string' && typeof v !== 'number') throw new HttpError(400, `${field} must be a string`);
  const s = String(v).trim();
  if (s.length > max) throw new HttpError(400, `${field} is too long (max ${max})`);
  if (pattern && s && !pattern.test(s)) throw new HttpError(400, `${field} is invalid`);
  return s;
}

function httpUrl(v, field, { required = true } = {}) {
  const s = str(v, 500, field, { required });
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { throw new HttpError(400, `${field} must be a valid URL`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new HttpError(400, `${field} must be http(s)`);
  return u.toString().replace(/\/$/, u.pathname === '/' ? '' : '/');
}

function daemonUrl(v, field) {
  let s = str(v, 300, field, { required: true });
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return httpUrl(s, field);
}

/** Tags as a list, or as text separated by commas or semicolons (CSV import). */
function cleanTags(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').split(/[,;]/);
  const tags = [...new Set(list.map((x) => str(x, 24, 'tag', { pattern: /^[\p{L}\p{N} _.:-]+$/u })).filter(Boolean))];
  if (tags.length > 10) throw new HttpError(400, 'At most 10 tags');
  return tags;
}

function cleanSchedule(v) {
  if (!v) return null;
  const days = Array.isArray(v.days) ? [...new Set(v.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort() : [];
  if (!days.length) throw new HttpError(400, 'Choose at least one day for the weekly maintenance');
  if (!HHMM.test(v.start)) throw new HttpError(400, 'Maintenance start must be HH:MM');
  return { days, start: v.start, minutes: num(v.minutes, 5, 1440, 'Maintenance length') };
}

function cleanTarget(input, existing = null) {
  const type = existing ? existing.type : input.type;
  if (!TYPES.includes(type)) throw new HttpError(400, `type must be one of ${TYPES.join(', ')}`);
  const t = existing ? { ...existing } : { id: uid('t_'), type, createdAt: Date.now() };
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  if (!existing || has('name')) t.name = str(input.name, 60, 'name', { required: true });
  if (has('notes')) t.notes = str(input.notes, 500, 'notes');
  if (has('muted')) t.muted = !!input.muted;
  if (has('public')) t.public = input.public === true || input.public === 'true';
  if (has('tags')) t.tags = cleanTags(input.tags);
  if (has('schedule')) t.schedule = cleanSchedule(input.schedule);
  if (NETWORK_TYPES.has(type) && (!existing || has('network'))) {
    const net = input.network == null || input.network === '' ? (t.network || 'mainnet') : String(input.network).toLowerCase();
    if (!NETWORKS.includes(net)) throw new HttpError(400, `network must be one of ${NETWORKS.join(', ')}`);
    t.network = net;
  }

  switch (type) {
    case 'masternode':
      if (!existing || has('pubkey')) t.pubkey = str(input.pubkey, 64, 'pubkey', { required: true }).toLowerCase();
      if (!PUBKEY_RE.test(t.pubkey)) throw new HttpError(400, 'pubkey must be 64 hex characters');
      if (has('probePorts')) t.probePorts = !!input.probePorts;
      break;
    case 'daemon':
      if (!existing || has('url')) t.url = daemonUrl(input.url, 'url');
      break;
    case 'explorer':
    case 'http':
      if (!existing || has('url')) t.url = httpUrl(input.url, 'url');
      if (has('expectStatus')) t.expectStatus = input.expectStatus ? clampInt(input.expectStatus, 100, 599, null) : null;
      if (has('contains')) t.contains = str(input.contains, 200, 'contains');
      if (has('insecure')) t.insecure = !!input.insecure;
      if (has('heightRegex')) {
        t.heightRegex = str(input.heightRegex, 200, 'heightRegex');
        if (t.heightRegex) {
          try { new RegExp(t.heightRegex); } catch { throw new HttpError(400, 'heightRegex is not a valid regular expression'); }
        }
      }
      break;
    case 'tcp':
      if (!existing || has('host')) t.host = str(input.host, 253, 'host', { required: true, pattern: /^[A-Za-z0-9.:\-[\]]+$/ });
      if (!existing || has('port')) {
        t.port = clampInt(input.port, 1, 65535, null);
        if (!t.port) throw new HttpError(400, 'port must be 1-65535');
      }
      break;
    case 'server':
      if (!existing || has('role')) {
        t.role = ROLES.includes(input.role) ? input.role : 'server';
      }
      break;
    default:
  }
  return t;
}

/** Natural identity of a target, used to skip duplicates. */
export function targetKey(t) {
  switch (t.type) {
    case 'masternode': return `mn:${t.network || 'mainnet'}:${t.pubkey}`;
    case 'daemon':
    case 'explorer':
    case 'http': return `${t.type}:${t.network || ''}:${String(t.url).toLowerCase()}`;
    case 'tcp': return `tcp:${String(t.host).toLowerCase()}:${t.port}`;
    default: return `${t.type}:${String(t.name).toLowerCase()}`;
  }
}

function num(v, min, max, field) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${field} must be between ${min} and ${max}`);
  return n;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Validate a settings patch; secrets are only changed when present. */
function cleanSettings(input, current) {
  const out = {};
  if (input.networks && typeof input.networks === 'object') {
    out.networks = {};
    for (const [net, v] of Object.entries(input.networks)) {
      if (!NETWORKS.includes(net)) throw new HttpError(400, `unknown network ${net}`);
      if (!v || typeof v !== 'object') continue;
      const o = (out.networks[net] = {});
      if (v.enabled != null) o.enabled = !!v.enabled;
      if (v.rpcEndpoints != null) {
        if (!Array.isArray(v.rpcEndpoints) || v.rpcEndpoints.length > 10) throw new HttpError(400, `${net}.rpcEndpoints must be a list (max 10)`);
        o.rpcEndpoints = v.rpcEndpoints.map((e, i) => daemonUrl(e, `${net}.rpcEndpoints[${i}]`));
      }
      if (v.proofWarnMin != null) o.proofWarnMin = num(v.proofWarnMin, 1, 10000, `${net}.proofWarnMin`);
      if (v.proofCritMin != null) o.proofCritMin = num(v.proofCritMin, 1, 10000, `${net}.proofCritMin`);
      if (v.explorerUrl != null) o.explorerUrl = v.explorerUrl ? httpUrl(v.explorerUrl, `${net}.explorerUrl`) : '';
    }
  }
  if (input.intervals) {
    out.intervals = {};
    if (input.intervals.checkSec != null) out.intervals.checkSec = num(input.intervals.checkSec, 15, 3600, 'checkSec');
    if (input.intervals.networkSnapshotSec != null) out.intervals.networkSnapshotSec = num(input.intervals.networkSnapshotSec, 60, 86400, 'networkSnapshotSec');
  }
  if (input.thresholds) {
    out.thresholds = {};
    for (const k of Object.keys(current.thresholds)) {
      if (input.thresholds[k] != null) out.thresholds[k] = num(input.thresholds[k], 0, 1e6, k);
    }
  }
  if (input.statusPage) {
    out.statusPage = {};
    if (input.statusPage.enabled != null) out.statusPage.enabled = !!input.statusPage.enabled;
    if (input.statusPage.title != null) out.statusPage.title = str(input.statusPage.title, 80, 'statusPage.title');
  }
  const n = input.notify;
  if (n) {
    const o = (out.notify = {});
    if (n.minSeverity != null) {
      if (!['info', 'warn', 'crit'].includes(n.minSeverity)) throw new HttpError(400, 'minSeverity invalid');
      o.minSeverity = n.minSeverity;
    }
    for (const k of ['notifyRecovery', 'notifyRewards']) if (n[k] != null) o[k] = !!n[k];
    if (n.quietHours) {
      o.quietHours = {};
      if (n.quietHours.enabled != null) o.quietHours.enabled = !!n.quietHours.enabled;
      if (n.quietHours.allowCritical != null) o.quietHours.allowCritical = !!n.quietHours.allowCritical;
      for (const k of ['start', 'end']) {
        if (n.quietHours[k] != null) {
          if (!HHMM.test(n.quietHours[k])) throw new HttpError(400, `quietHours.${k} must be HH:MM`);
          o.quietHours[k] = n.quietHours[k];
        }
      }
    }
    if (n.dailySummary) {
      o.dailySummary = {};
      if (n.dailySummary.enabled != null) o.dailySummary.enabled = !!n.dailySummary.enabled;
      if (n.dailySummary.time != null) {
        if (!HHMM.test(n.dailySummary.time)) throw new HttpError(400, 'dailySummary.time must be HH:MM');
        o.dailySummary.time = n.dailySummary.time;
      }
    }
    if (n.webpush && n.webpush.enabled != null) o.webpush = { enabled: !!n.webpush.enabled };
    if (n.desktop && n.desktop.enabled != null) o.desktop = { enabled: !!n.desktop.enabled };
    if (n.ntfy) {
      o.ntfy = {};
      if (n.ntfy.enabled != null) o.ntfy.enabled = !!n.ntfy.enabled;
      if (n.ntfy.server != null) o.ntfy.server = httpUrl(n.ntfy.server || 'https://ntfy.sh', 'ntfy.server');
      if (n.ntfy.topic != null) o.ntfy.topic = str(n.ntfy.topic, 64, 'ntfy.topic', { pattern: /^[A-Za-z0-9_-]+$/ });
      if (n.ntfy.token != null) o.ntfy.token = str(n.ntfy.token, 200, 'ntfy.token');
    }
    if (n.telegram) {
      o.telegram = {};
      if (n.telegram.enabled != null) o.telegram.enabled = !!n.telegram.enabled;
      if (n.telegram.commands != null) o.telegram.commands = !!n.telegram.commands;
      if (n.telegram.botToken != null) o.telegram.botToken = str(n.telegram.botToken, 100, 'telegram.botToken', { pattern: /^\d+:[A-Za-z0-9_-]+$/ });
      if (n.telegram.chatId != null) o.telegram.chatId = str(n.telegram.chatId, 32, 'telegram.chatId', { pattern: /^-?\d+$/ });
    }
    if (n.webhook) {
      o.webhook = {};
      if (n.webhook.enabled != null) o.webhook.enabled = !!n.webhook.enabled;
      if (n.webhook.url != null) o.webhook.url = n.webhook.url ? httpUrl(n.webhook.url, 'webhook.url') : '';
      if (n.webhook.format != null) {
        if (!['discord', 'slack', 'json'].includes(n.webhook.format)) throw new HttpError(400, 'webhook.format invalid');
        o.webhook.format = n.webhook.format;
      }
    }
  }
  return out;
}

function redactSettings(s) {
  const c = JSON.parse(JSON.stringify(s));
  const n = c.notify;
  n.ntfy.tokenSet = !!n.ntfy.token; n.ntfy.token = '';
  n.telegram.botTokenSet = !!n.telegram.botToken; n.telegram.botToken = '';
  n.webhook.urlSet = !!n.webhook.url;
  n.webhook.urlHint = n.webhook.url ? `${n.webhook.url.slice(0, 30)}…` : '';
  n.webhook.url = '';
  return c;
}

function exportDoc(store) {
  const s = redactSettings(store.settings);
  const n = s.notify;
  return {
    app: 'beldex-ops-monitor',
    format: 1,
    exportedAt: new Date().toISOString(),
    targets: store.targets.map((t) => Object.fromEntries(EXPORT_FIELDS.filter((k) => t[k] !== undefined && t[k] !== null && t[k] !== '').map((k) => [k, t[k]]))),
    // Non-secret settings only: channel credentials and topics stay on this server.
    settings: {
      networks: s.networks,
      intervals: s.intervals,
      thresholds: s.thresholds,
      notify: { minSeverity: n.minSeverity, notifyRecovery: n.notifyRecovery, notifyRewards: n.notifyRewards, quietHours: n.quietHours },
    },
  };
}

// ------------------------------------------------------------------ app

export function createApp(opts = {}) {
  const cfg = { ...config, ...opts };
  const log = opts.log || console;
  const store = new Store(cfg.dataDir);
  const notifier = new Notifier(store, { publicUrl: cfg.publicUrl, vapidSubject: cfg.vapidSubject, log, pushAgent: opts.pushAgent || null, telegramBase: opts.telegramBase });
  notifier.init();
  const auth = new Auth(store, { adminPassword: cfg.adminPassword, cookieSecure: cfg.cookieSecure, log });
  const sseClients = new Set();
  const notifyClients = new Set(); // desktop app / dashboards that show alerts from the stream
  const pairCodes = new Map(); // one-time phone pairing codes -> expiry
  const deltas = { admin: new StateDelta(), viewer: new StateDelta() };
  let updateTimer = null;
  let stopping = null;
  // A client that stopped reading must not pile up data in memory.
  const push = (res, text) => {
    if (res.writableLength > 1024 * 1024) res.destroy();
    else res.write(text);
  };
  // At most one update per 250 ms; not reset by later changes, so it cannot starve.
  const broadcast = () => {
    updateTimer ??= setTimeout(() => {
      updateTimer = null;
      for (const res of sseClients) push(res, `event: update\ndata: ${Date.now()}\n\n`);
    }, 250);
  };
  const engine = new Engine(store, notifier, { log, onUpdate: broadcast, heartbeatUrl: cfg.heartbeatUrl });
  notifier.live = {
    count: () => notifyClients.size,
    emit: (payload) => { for (const res of notifyClients) push(res, `event: notify\ndata: ${JSON.stringify(payload)}\n\n`); },
  };
  const telegram = new TelegramCommands(notifier, engine.telegramHandlers(), log);

  function clientIp(req) {
    // The last entry is the one our own proxy added; earlier ones can be forged by the client.
    if (cfg.trustProxy && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',').at(-1).trim();
    return req.socket.remoteAddress || 'unknown';
  }

  function send(res, status, body, headers = {}) {
    const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
    const payload = isJson ? JSON.stringify(body) : body;
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    });
    res.end(payload);
  }

  function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (d) => {
        size += d.length;
        if (size > limit) { reject(new HttpError(413, 'Body too large')); req.destroy(); return; }
        chunks.push(d);
      });
      req.on('end', () => {
        if (!size) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'Invalid JSON')); }
      });
      req.on('error', reject);
    });
  }

  /** 'admin', 'viewer' or null. */
  function isAuthed(req) {
    return auth.verify(parseCookies(req.headers.cookie)[COOKIE]);
  }

  function serveStatic(req, res, pathname) {
    let rel = pathname === '/' ? '/index.html' : pathname === '/status' ? '/status.html' : pathname;
    if (rel === '/status.html' && !store.settings.statusPage.enabled) return send(res, 404, 'Not found');
    let base = cfg.publicDir;
    if (rel.startsWith('/agent/')) {
      base = cfg.agentDir;
      rel = rel.slice('/agent'.length);
    }
    const decoded = safeDecode(rel);
    if (decoded == null || decoded.includes('\0')) return send(res, 400, 'Bad request');
    const file = path.normalize(path.join(base, decoded));
    if (!file.startsWith(base + path.sep)) return send(res, 404, 'Not found');
    const ext = path.extname(file);
    if (!MIME[ext]) return send(res, 404, 'Not found');
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, 'Not found');
      const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
      const headers = {
        ...SECURITY_HEADERS,
        'content-type': MIME[ext] || 'application/octet-stream',
        'cache-control': ext === '.png' || ext === '.svg' ? 'public, max-age=86400' : 'no-cache',
        etag,
      };
      if (pathname === '/sw.js') headers['service-worker-allowed'] = '/';
      if (String(req.headers['if-none-match'] || '').replace(/^W\//, '') === etag) {
        res.writeHead(304, headers);
        return res.end();
      }
      headers['content-length'] = st.size;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(file);
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    });
  }

  function publicTarget(t, now) {
    const { tokenHash, ...rest } = t;
    const r = store.runtime.results[t.id] || null;
    const hist = store.history[t.id] || [];
    const BUCKET = 5 * 60 * 1000;
    const start = Math.floor(now / BUCKET) * BUCKET - 287 * BUCKET;
    const timeline = new Array(288).fill(-2);
    for (const [ts, code] of hist) {
      const i = Math.round((ts - start) / BUCKET);
      if (i >= 0 && i < 288) timeline[i] = code;
    }
    return {
      ...rest,
      hasToken: !!tokenHash,
      maintenance: maintenanceEnd(t, now) > 0,
      maintenanceUntil: maintenanceEnd(t, now),
      result: r,
      uptime24h: engine.uptime(t.id, now - 86400000),
      uptime7d: engine.uptime(t.id, now - 7 * 86400000),
      timeline,
      lastReportAt: store.runtime.reports[t.id]?.receivedAt || null,
    };
  }

  function fullSnapshot() {
    const now = Date.now();
    const rt = store.runtime;
    return {
      now,
      version: VERSION,
      publicUrl: cfg.publicUrl,
      vapidPublicKey: store.vapid.publicKey,
      settings: redactSettings(store.settings),
      refs: rt.refs,
      networks: rt.networkSummaries,
      activeNetworks: engine.activeNetworks(),
      netLabels: NET_LABEL,
      lastCycle: rt.lastCycle,
      system: rt.results[SYSTEM_ID] || null,
      targets: store.targets.map((t) => publicTarget(t, now)),
      alerts: Object.values(store.alerts),
      events: store.events.slice(0, 150),
      pushDevices: store.pushSubscriptions.map((s) => ({ id: s.id, label: s.label, createdAt: s.createdAt, lastOkAt: s.lastOkAt || null, endpointHost: (() => { try { return new URL(s.endpoint).host; } catch { return ''; } })() })),
      notifyLast: notifier.lastResults,
    };
  }

  /** Viewers get no channel details, devices or RPC addresses (those may contain credentials). */
  function stateSnapshot(role) {
    const s = { ...fullSnapshot(), role, demo: !!cfg.demo, serverTz: Intl.DateTimeFormat().resolvedOptions().timeZone, viewerSet: !!store.auth.viewerHash };
    if (role === 'admin') return s;
    const { notify, networks, ...settings } = s.settings;
    const noAuth = (u) => (u ? u.replace(/\/\/[^/@]*@/, '//') : u);
    return {
      ...s,
      settings: {
        ...settings,
        networks: Object.fromEntries(Object.entries(networks).map(([n, v]) => [n, { ...v, rpcEndpoints: [] }])),
        notify: { pausedUntil: notify.pausedUntil },
      },
      refs: Object.fromEntries(Object.entries(s.refs).map(([n, r]) => [n, { ...r, endpoints: {} }])),
      targets: s.targets.map((t) => ({ ...t, notes: '', ...(t.url ? { url: noAuth(t.url) } : {}) })),
      pushDevices: [], notifyLast: {},
    };
  }

  function findAgentTarget(req) {
    const h = String(req.headers.authorization || '');
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (!m) return null;
    const hash = sha256(m[1]);
    return store.targets.find((t) => t.type === 'server' && t.tokenHash && safeEqual(t.tokenHash, hash)) || null;
  }

  async function api(req, res, pathname) {
    const method = req.method;
    const ip = clientIp(req);

    // Agent ingestion (token auth, no cookie).
    if (pathname === '/api/agent/report' && method === 'POST') {
      const target = findAgentTarget(req);
      if (!target) throw new HttpError(401, 'Invalid agent token');
      const body = await readBody(req, 512 * 1024);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Report must be a JSON object');
      try {
        engine.ingestReport(target, body);
      } catch (e) {
        log.warn(`[agent] unusable report from ${target.name}: ${errMsg(e)}`);
        throw new HttpError(400, 'Report has an unexpected format');
      }
      return send(res, 200, { ok: true, interval: store.settings.intervals.checkSec });
    }

    const mutating = method !== 'GET' && method !== 'HEAD';
    if (mutating && req.headers['x-bdxmon'] !== '1') throw new HttpError(403, 'Missing X-Bdxmon header');

    if (pathname === '/api/login' && method === 'POST') {
      if (!auth.allowAttempt(ip)) throw new HttpError(429, 'Too many attempts — try again in 15 minutes');
      const body = await readBody(req);
      if (!auth.allowAttempt(ip)) throw new HttpError(429, 'Too many attempts — try again in 15 minutes'); // parallel requests
      const role = auth.roleFor(String(body.password || ''));
      if (!role) {
        auth.recordFailure(ip);
        log.warn(`[auth] failed login from ${ip}`);
        throw new HttpError(401, 'Wrong password');
      }
      auth.clearFailures(ip);
      const s = auth.issue(role);
      return send(res, 200, { ok: true, role }, { 'set-cookie': auth.cookieHeader(s.value, s.maxAge) });
    }
    if (pathname === '/api/logout' && method === 'POST') {
      return send(res, 200, { ok: true }, { 'set-cookie': auth.cookieHeader('', 0) });
    }
    if (pathname === '/api/session') {
      return send(res, 200, { authenticated: !!isAuthed(req) });
    }
    if (pathname === '/api/pair/redeem' && method === 'POST') {
      if (!auth.allowAttempt(ip)) throw new HttpError(429, 'Too many attempts — try again in 15 minutes');
      const body = await readBody(req);
      const code = String(body.code || '');
      const exp = pairCodes.get(code);
      pairCodes.delete(code); // single use, even on failure
      if (!exp || exp < Date.now()) {
        auth.recordFailure(ip);
        throw new HttpError(401, 'This pairing code is invalid or expired — create a new one on your desktop');
      }
      const sess = auth.issue();
      store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: `New device signed in with a pairing code (${String(req.headers['user-agent'] || '').slice(0, 80)})` });
      return send(res, 200, { ok: true }, { 'set-cookie': auth.cookieHeader(sess.value, sess.maxAge) });
    }

    if (pathname === '/api/public/status' && method === 'GET') {
      if (!store.settings.statusPage.enabled) throw new HttpError(404, 'Not found');
      return send(res, 200, publicStatus(store, Date.now(), (t, now) => maintenanceEnd(t, now) > 0), { 'cache-control': 'public, max-age=15' });
    }

    const role = isAuthed(req);
    if (!role) throw new HttpError(401, 'Not logged in');
    // Allow-list: anything added later is admin-only unless it is named here.
    if (role !== 'admin' && !(method === 'GET' && /^\/api\/(state|stream|report|report\.csv|targets\/[\w-]+\/(metrics|history))$/.test(pathname))) {
      throw new HttpError(403, 'You are signed in read-only');
    }

    if (pathname === '/api/state' && method === 'GET') {
      const cursor = new URL(req.url, 'http://x').searchParams.get('since');
      if (cursor == null) return send(res, 200, stateSnapshot(role));
      return send(res, 200, deltas[role].render(stateSnapshot(role), cursor), { 'content-type': 'application/json; charset=utf-8' });
    }

    if (pathname === '/api/stream' && method === 'GET') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.write('retry: 5000\n\n');
      sseClients.add(res);
      const wantsNotify = new URL(req.url, 'http://x').searchParams.get('notify') === '1';
      if (wantsNotify) notifyClients.add(res);
      const ping = setInterval(() => {
        if (isAuthed(req)) push(res, ': ping\n\n');
        else res.end(); // signed out everywhere or session expired
      }, 25000);
      req.on('close', () => { clearInterval(ping); sseClients.delete(res); notifyClients.delete(res); });
      return undefined;
    }

    if (pathname === '/api/targets' && method === 'POST') {
      const body = await readBody(req);
      const t = cleanTarget(body);
      if (store.targets.some((x) => targetKey(x) === targetKey(t))) {
        throw new HttpError(409, t.type === 'masternode' ? `This ${t.network} master node is already monitored` : 'Already monitored');
      }
      let token = null;
      if (t.type === 'server') {
        token = randomToken(24);
        t.tokenHash = sha256(token);
      }
      store.targets.push(t);
      store.saveConfig();
      engine.checkTarget(t.id).catch((e) => log.warn(`[engine] initial check failed: ${errMsg(e)}`));
      return send(res, 201, { target: publicTarget(t, Date.now()), token });
    }

    let m = /^\/api\/targets\/([\w-]+)(?:\/(\w+))?$/.exec(pathname);
    if (m) {
      const t = store.getTarget(m[1]);
      if (!t) throw new HttpError(404, 'Target not found');
      const action = m[2];
      if (!action && method === 'PATCH') {
        const body = await readBody(req);
        const updated = cleanTarget(body, t);
        Object.assign(t, updated);
        store.saveConfig();
        broadcast();
        return send(res, 200, { target: publicTarget(t, Date.now()) });
      }
      if (!action && method === 'DELETE') {
        store.targets = store.targets.filter((x) => x.id !== t.id);
        engine.removeTargetState(t.id);
        store.saveConfig();
        broadcast();
        return send(res, 200, { ok: true });
      }
      if (action === 'maintenance' && method === 'POST') {
        const body = await readBody(req);
        const minutes = clampInt(body.minutes, 0, 30 * 24 * 60, 0);
        t.maintenanceUntil = minutes ? Date.now() + minutes * 60000 : 0;
        store.addEvent({ type: 'system', targetId: t.id, targetName: t.name, severity: 'info', message: minutes ? `Maintenance for ${minutes} min` : 'Maintenance ended' });
        store.saveConfig();
        broadcast();
        return send(res, 200, { target: publicTarget(t, Date.now()) });
      }
      if (action === 'token' && method === 'POST') {
        if (t.type !== 'server') throw new HttpError(400, 'Only server targets have agent tokens');
        const token = randomToken(24);
        t.tokenHash = sha256(token);
        store.saveConfig();
        return send(res, 200, { token });
      }
      if (action === 'check' && method === 'POST') {
        const r = await engine.checkTarget(t.id);
        return send(res, 200, { result: r });
      }
      if (action === 'metrics' && method === 'GET') return send(res, 200, { series: metricSeries(store, t) });
      if (action === 'history' && method === 'GET') {
        return send(res, 200, { history: store.history[t.id] || [] });
      }
    }

    if ((pathname === '/api/report' || pathname === '/api/report.csv') && method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams;
      const report = buildReport(store, clampInt(q.get('days'), 1, 90, 30), Date.now());
      if (pathname === '/api/report') return send(res, 200, report);
      const kind = q.get('kind') === 'incidents' ? 'incidents' : 'uptime';
      return send(res, 200, reportCsv(report, kind), { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="beldex-${kind}-${report.days}d.csv"` });
    }

    if (pathname === '/api/bulk' && method === 'POST') {
      const body = await readBody(req, 256 * 1024);
      const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
      const list = store.targets.filter((t) => ids.has(t.id));
      if (!list.length) throw new HttpError(400, 'No targets selected');
      const minutes = clampInt(body.minutes, 0, 30 * 24 * 60, 0);
      const tag = cleanTags([body.tag ?? ''])[0];
      if (['tag', 'untag'].includes(body.action) && !tag) throw new HttpError(400, 'Enter a tag');
      const apply = {
        mute: (t) => { t.muted = true; },
        unmute: (t) => { t.muted = false; },
        publish: (t) => { t.public = true; },
        unpublish: (t) => { t.public = false; },
        maintenance: (t) => { t.maintenanceUntil = minutes ? Date.now() + minutes * 60000 : 0; },
        tag: (t) => { t.tags = cleanTags([...(t.tags || []), tag]); },
        untag: (t) => { t.tags = (t.tags || []).filter((x) => x !== tag); },
        delete: (t) => { store.targets = store.targets.filter((x) => x !== t); engine.removeTargetState(t.id); },
      };
      if (!Object.hasOwn(apply, body.action)) throw new HttpError(400, 'Unknown action');
      if (body.action === 'tag' && list.some((t) => (t.tags || []).length >= 10 && !t.tags.includes(tag))) throw new HttpError(400, 'At most 10 tags per target');
      list.forEach(apply[body.action]);
      store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: `Bulk change: ${body.action}${tag ? ` "${tag}"` : ''} on ${list.length} target(s)` });
      store.saveConfig();
      broadcast();
      return send(res, 200, { changed: list.length });
    }

    if (pathname === '/api/viewer' && method === 'POST') {
      const pw = String((await readBody(req)).password || '');
      if (pw && pw.length < 10) throw new HttpError(400, 'The read-only password must be at least 10 characters');
      if (pw && auth.checkPassword(pw)) throw new HttpError(400, 'Use a password different from the admin password');
      auth.setViewerPassword(pw);
      broadcast();
      return send(res, 200, { ok: true });
    }

    if (pathname === '/api/discover' && method === 'POST') {
      const body = await readBody(req);
      const query = str(body.query, 120, 'query', { required: true });
      const nets = Array.isArray(body.networks) ? body.networks.filter((n) => NETWORKS.includes(n)) : null;
      return send(res, 200, await engine.discover(query, nets && nets.length ? nets : null));
    }

    if (pathname === '/api/import' && method === 'POST') {
      const body = await readBody(req, 2 * 1024 * 1024);
      const list = Array.isArray(body.targets) ? body.targets : [];
      if (!list.length) throw new HttpError(400, 'Nothing to import');
      if (list.length > 1000) throw new HttpError(400, 'At most 1000 targets per import');
      const keys = new Set(store.targets.map(targetKey));
      const result = { added: [], skipped: [], errors: [], tokens: [] };
      list.forEach((input, i) => {
        try {
          const { id, createdAt, tokenHash, maintenanceUntil, ...clean } = input || {};
          const t = cleanTarget(clean);
          const key = targetKey(t);
          if (keys.has(key)) { result.skipped.push({ index: i, name: t.name, reason: 'already monitored' }); return; }
          keys.add(key);
          if (t.type === 'server') {
            const token = randomToken(24);
            t.tokenHash = sha256(token);
            result.tokens.push({ id: t.id, name: t.name, role: t.role, token });
          }
          store.targets.push(t);
          result.added.push({ id: t.id, name: t.name, type: t.type, network: t.network || null });
        } catch (e) {
          result.errors.push({ index: i, name: input?.name || null, error: e.message });
        }
      });
      if (result.added.length) {
        store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: `Imported ${result.added.length} target(s)` });
        store.saveConfig();
        broadcast();
        engine.runCycle().catch((e) => log.warn(`[engine] post-import cycle failed: ${errMsg(e)}`));
      }
      return send(res, 200, result);
    }

    if (pathname === '/api/export' && method === 'GET') {
      const stamp = new Date().toISOString().slice(0, 10);
      return send(res, 200, exportDoc(store), { 'content-disposition': `attachment; filename="beldex-ops-monitor-${stamp}.json"` });
    }

    if (pathname === '/api/pair' && method === 'POST') {
      const now = Date.now();
      for (const [c, exp] of pairCodes) if (exp < now) pairCodes.delete(c);
      if (pairCodes.size > 20) throw new HttpError(429, 'Too many open pairing codes');
      const code = randomToken(18);
      const expiresAt = now + 10 * 60000;
      pairCodes.set(code, expiresAt);
      return send(res, 200, { code, expiresAt, url: cfg.publicUrl ? `${cfg.publicUrl}/#/pair/${code}` : null });
    }

    if (pathname === '/api/check-now' && method === 'POST') {
      await engine.runCycle();
      return send(res, 200, { ok: true });
    }

    m = /^\/api\/alerts\/(.+)\/ack$/.exec(pathname);
    if (m && method === 'POST') {
      const id = safeDecode(m[1]);
      if (id == null) throw new HttpError(400, 'Bad alert id');
      const snooze = clampInt((await readBody(req)).snoozeMin, 0, 7 * 24 * 60, 0);
      if (!engine.ack(id, String(req.headers['x-bdxmon-via'] || 'dashboard').slice(0, 20), snooze)) throw new HttpError(404, 'Alert not found');
      return send(res, 200, { ok: true });
    }
    if (pathname === '/api/alerts/ack-all' && method === 'POST') {
      return send(res, 200, { acked: engine.ackAll() });
    }

    if (pathname === '/api/settings' && method === 'PUT') {
      const body = await readBody(req);
      store.updateSettings(cleanSettings(body, store.settings));
      broadcast();
      return send(res, 200, { settings: redactSettings(store.settings) });
    }

    if (pathname === '/api/pause' && method === 'POST') {
      const body = await readBody(req);
      const minutes = clampInt(body.minutes, 0, 7 * 24 * 60, 0);
      store.settings.notify.pausedUntil = minutes ? Date.now() + minutes * 60000 : 0;
      store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: minutes ? `Notifications paused for ${minutes} min` : 'Notifications resumed' });
      store.saveConfig();
      broadcast();
      return send(res, 200, { pausedUntil: store.settings.notify.pausedUntil });
    }

    if (pathname === '/api/push/subscribe' && method === 'POST') {
      const body = await readBody(req);
      const sub = body.subscription || {};
      const endpoint = httpUrl(sub.endpoint, 'endpoint');
      if (!endpoint.startsWith('https://')) throw new HttpError(400, 'Push endpoint must be https');
      const keys = sub.keys || {};
      const p256dh = str(keys.p256dh, 200, 'p256dh', { required: true, pattern: /^[A-Za-z0-9_\-=+/]+$/ });
      const authKey = str(keys.auth, 100, 'auth', { required: true, pattern: /^[A-Za-z0-9_\-=+/]+$/ });
      const label = str(body.label, 60, 'label') || 'Device';
      const existing = store.pushSubscriptions.find((s) => s.endpoint === endpoint);
      if (existing) {
        existing.keys = { p256dh, auth: authKey };
        existing.label = label;
      } else {
        if (store.pushSubscriptions.length >= 50) throw new HttpError(400, 'Too many devices (max 50)');
        store.pushSubscriptions.push({ id: uid('d_'), endpoint, keys: { p256dh, auth: authKey }, label, createdAt: Date.now() });
      }
      store.saveConfig();
      broadcast();
      return send(res, 200, { ok: true });
    }
    if (pathname === '/api/push/unsubscribe' && method === 'POST') {
      const body = await readBody(req);
      store.pushSubscriptions = store.pushSubscriptions.filter((s) => s.endpoint !== body.endpoint);
      store.saveConfig();
      broadcast();
      return send(res, 200, { ok: true });
    }
    m = /^\/api\/push\/devices\/([\w-]+)$/.exec(pathname);
    if (m && method === 'DELETE') {
      store.pushSubscriptions = store.pushSubscriptions.filter((s) => s.id !== m[1]);
      store.saveConfig();
      broadcast();
      return send(res, 200, { ok: true });
    }

    if (pathname === '/api/notify/test' && method === 'POST') {
      const body = await readBody(req);
      const channel = ['webpush', 'desktop', 'ntfy', 'telegram', 'webhook'].includes(body.channel) ? body.channel : null;
      const r = await notifier.send({
        title: 'Test notification',
        body: 'Beldex Ops Monitor can reach you on this channel.',
        severity: 'info', kind: 'test', url: '#/', tag: 'test', force: true,
      }, { onlyChannel: channel });
      return send(res, 200, r);
    }

    if (pathname === '/api/notify/summary' && method === 'POST') {
      return send(res, 200, await notifier.send({ ...engine.summaryMessage(Date.now()), force: true }));
    }

    if (pathname === '/api/password' && method === 'POST') {
      const body = await readBody(req);
      if (!auth.checkPassword(String(body.current || ''))) throw new HttpError(401, 'Current password is wrong');
      const next = String(body.next || '');
      if (next.length < 10) throw new HttpError(400, 'New password must be at least 10 characters');
      auth.setPassword(next);
      auth.rotateSecret();
      const s = auth.issue();
      return send(res, 200, { ok: true }, { 'set-cookie': auth.cookieHeader(s.value, s.maxAge) });
    }
    if (pathname === '/api/logout-all' && method === 'POST') {
      auth.rotateSecret();
      return send(res, 200, { ok: true }, { 'set-cookie': auth.cookieHeader('', 0) });
    }

    throw new HttpError(404, 'Not found');
  }

  /** 200 while check cycles complete on time; for Docker, load balancers and uptime checks. */
  function health() {
    const interval = Math.max(15, Number(store.settings.intervals.checkSec) || 60) * 1000;
    const age = Date.now() - (engine.lastCycleDone || engine.startedAt);
    const checks = cfg.noScheduler || age < interval + 5 * 60000;
    const storage = !Object.keys(store.saveErrors).length;
    return { ok: checks && storage, checks, storage };
  }

  const server = http.createServer(async (req, res) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://x').pathname;
    } catch {
      return send(res, 400, 'Bad request');
    }
    if (pathname === '/healthz') {
      const h = health();
      return send(res, h.ok ? 200 : 503, h);
    }
    if (pathname === '/metrics') {
      const token = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''))?.[1];
      if (!cfg.metricsToken) return send(res, 404, 'Not found');
      if (!token || !safeEqual(token, cfg.metricsToken)) return send(res, 401, 'Unauthorized', { 'www-authenticate': 'Bearer' });
      return send(res, 200, renderMetrics({ store, engine, version: VERSION }), { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
    }
    if (pathname.startsWith('/api/')) {
      try {
        await api(req, res, pathname);
      } catch (e) {
        const status = e.status || 500;
        if (status >= 500) log.error(`[http] ${req.method} ${pathname}: ${e.stack || e}`);
        if (!res.headersSent) send(res, status, { error: status >= 500 ? 'Server error' : e.message });
      }
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, pathname);
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 20000;

  return {
    server, store, engine, notifier, auth, telegram,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(cfg.port, cfg.host, () => {
          if (!cfg.noScheduler) engine.start();
          telegram.start();
          resolve(server.address());
        });
      });
    },
    /** Safe to call twice. Data is saved first, so a slow connection can't cost any. */
    stop() {
      stopping ??= (async () => {
        engine.stop();
        telegram.stop();
        clearTimeout(updateTimer);
        store.flushAll();
        for (const r of sseClients) r.end();
        const closed = new Promise((r) => server.close(r));
        server.closeIdleConnections();
        const force = setTimeout(() => server.closeAllConnections(), 3000);
        await closed;
        clearTimeout(force);
        store.close();
      })();
      return stopping;
    },
  };
}

// Run directly.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp();
  app.start().then((addr) => {
    console.log(`Beldex Ops Monitor ${VERSION} listening on http://${addr.address}:${addr.port}`);
    if (config.adminPassword && config.adminPassword.length < 10) console.warn('[auth] ADMIN_PASSWORD is shorter than 10 characters — use a longer one.');
    if (!config.publicUrl) console.log('Tip: set PUBLIC_URL (https://…) so notification links open the dashboard.');
  }).catch((e) => {
    console.error(`Cannot start: ${errMsg(e)}`);
    process.exit(1);
  });
  // A bug in one check must not silence all alerts: log it and keep monitoring.
  process.on('unhandledRejection', (e) => console.error('[bug] unhandled rejection:', e));
  // State may be inconsistent after an uncaught exception: save and let the supervisor restart us.
  process.on('uncaughtException', (e) => {
    console.error('[bug] uncaught exception:', e);
    app.store.close();
    process.exit(1);
  });
  const shutdown = async () => {
    console.log('Shutting down…');
    await app.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
