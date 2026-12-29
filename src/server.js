import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { config, androidPackageName, androidFingerprints } from './config.js';
import { Store, NETWORKS, DEFAULT_CHECK_SEC } from './store.js';
import { Auth, COOKIE, parseCookies } from './auth.js';
import { Engine, SYSTEM_ID } from './engine.js';
import { Notifier, TelegramCommands, SlackCommands } from './notify/index.js';
import { PUBKEY_RE } from './checks/masternode.js';
import { NET_LABEL } from './engine.js';
import { StateDelta } from './delta.js';
import { renderMetrics } from './metrics.js';
import { VERSION, uid, randomToken, sha256, safeEqual, clampInt, errMsg, safeDecode, maintenanceEnd, redactUrl } from './util.js';
import { buildReport, metricSeries, publicStatus, reportCsv } from './records.js';
import { encryptBackup, decryptBackup, BackupError } from './backup.js';
import { ChallengeStore, SignedChallenges, registrationOptions, verifyRegistration, authenticationOptions, verifyAuthentication } from './webauthn.js';

const NETWORK_TYPES = new Set(['masternode', 'daemon', 'explorer']);
const EXPORT_FIELDS = ['type', 'name', 'network', 'pubkey', 'url', 'host', 'port', 'role', 'notes', 'probePorts', 'expectStatus', 'contains', 'heightRegex', 'insecure', 'muted', 'tags', 'public', 'schedule'];
const TYPES = ['masternode', 'daemon', 'explorer', 'http', 'tcp', 'server'];
const MAX_PASSKEYS = 20;
const PASSKEY_SETUP = 'Set PUBLIC_URL (https) to use fingerprint or Face ID sign-in';
const PASSKEY_FAILED = 'Fingerprint / Face ID sign-in failed';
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

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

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

/**
 * Natural identity of a target, used to skip duplicates. An address is the same target with
 * and without credentials: a plain export leaves them out, and importing it into the monitor
 * it came from must not add everything a second time.
 */
export function targetKey(t) {
  switch (t.type) {
    case 'masternode': return `mn:${t.network || 'mainnet'}:${t.pubkey}`;
    case 'daemon':
    case 'explorer':
    case 'http': return `${t.type}:${t.network || ''}:${redactUrl(t.url).toLowerCase()}`;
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
      if (input.thresholds[k] == null) continue;
      // Minutes between port tests of one master node: never "all the time", at most a day.
      out.thresholds[k] = k === 'portProbeMin' ? num(input.thresholds[k], 1, 1440, k) : num(input.thresholds[k], 0, 1e6, k);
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
    if (n.slack) {
      o.slack = {};
      if (n.slack.enabled != null) o.slack.enabled = !!n.slack.enabled;
      if (n.slack.commands != null) o.slack.commands = !!n.slack.commands;
      if (n.slack.botToken != null) o.slack.botToken = str(n.slack.botToken, 200, 'slack.botToken', { pattern: /^xox[bp]-[A-Za-z0-9-]+$/ });
      // A channel ID (C…, G…, D…) or "#name". Commands are tied to the channel most reliably with an ID.
      if (n.slack.channel != null) o.slack.channel = str(n.slack.channel, 81, 'slack.channel', { pattern: /^(?:[CGD][A-Z0-9]{6,20}|#[a-z0-9._-]{1,80})$/ });
      if (n.slack.signingSecret != null) o.slack.signingSecret = str(n.slack.signingSecret, 64, 'slack.signingSecret', { pattern: /^[a-f0-9]{16,64}$/i });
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
  n.slack.botTokenSet = !!n.slack.botToken; n.slack.botToken = '';
  n.slack.signingSecretSet = !!n.slack.signingSecret; n.slack.signingSecret = '';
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
    // A plain file, made to be read, edited and passed on: addresses go into it without their
    // user:password. (The encrypted backup is the file that keeps them.)
    targets: store.targets.map((t) => Object.fromEntries(EXPORT_FIELDS.filter((k) => t[k] !== undefined && t[k] !== null && t[k] !== '').map((k) => [k, k === 'url' ? redactUrl(t[k]) : t[k]]))),
    // Non-secret settings only: channel credentials and topics stay on this server.
    settings: {
      networks: Object.fromEntries(Object.entries(s.networks).map(([name, v]) => [name, {
        ...v, rpcEndpoints: [...new Set((v.rpcEndpoints || []).map(redactUrl))], explorerUrl: redactUrl(v.explorerUrl),
      }])),
      intervals: s.intervals,
      thresholds: s.thresholds,
      notify: { minSeverity: n.minSeverity, notifyRecovery: n.notifyRecovery, notifyRewards: n.notifyRewards, quietHours: n.quietHours },
    },
  };
}

/** A target's optional fields as they are when never set: what "replace" puts back where a backup has no value. */
const UNSET = { notes: '', muted: false, public: false, tags: [], schedule: null, probePorts: true, expectStatus: null, contains: '', heightRegex: '', insecure: false };

const SECRET_FIELDS = [['ntfy', 'token'], ['telegram', 'botToken'], ['slack', 'botToken'], ['slack', 'signingSecret'], ['webhook', 'url']];

/** Everything needed to rebuild this monitor elsewhere, secrets included. Only ever leaves encrypted. */
function backupDoc(store) {
  return {
    // With the agent token hashes, so installed agents keep reporting to the restored monitor.
    targets: store.targets.map((t) => Object.fromEntries([...EXPORT_FIELDS, 'tokenHash'].filter((k) => t[k] !== undefined && t[k] !== null && t[k] !== '').map((k) => [k, t[k]]))),
    settings: store.settings,
    vapid: store.vapid,
    pushSubscriptions: store.pushSubscriptions,
    // Not the sign-in: the monitor a backup is restored into keeps its own passwords and sessions.
  };
}

/**
 * Settings from a backup as a validated patch. A backup is untrusted input even when it
 * decrypts, and may come from another version: each part is checked on its own, so one
 * value that is no longer valid does not cost the rest.
 */
function settingsFromBackup(input, current, { keepSecrets = false } = {}) {
  const patch = {};
  const errors = [];
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const parts = [];
  if (isObj(input)) {
    for (const [net, v] of Object.entries(isObj(input.networks) ? input.networks : {})) parts.push([`networks.${net}`, { networks: { [net]: v } }]);
    for (const k of ['intervals', 'thresholds', 'statusPage']) if (isObj(input[k])) parts.push([k, { [k]: input[k] }]);
    for (const [k, v] of Object.entries(isObj(input.notify) ? input.notify : {})) parts.push([`notify.${k}`, { notify: { [k]: v } }]);
  }
  for (const [name, part] of parts) {
    try {
      const clean = cleanSettings(part, current);
      for (const [k, v] of Object.entries(clean)) patch[k] = { ...patch[k], ...v };
    } catch (e) {
      errors.push({ index: -1, name: `settings: ${name}`, error: e.message });
    }
  }
  const n = patch.notify || {};
  // Merging adds to what is here: a channel that was not set up in the backup does not wipe this monitor's.
  if (keepSecrets) for (const [ch, field] of SECRET_FIELDS) if (n[ch]?.[field] === '') delete n[ch][field];
  const channels = [...new Set(SECRET_FIELDS.filter(([ch, field]) => n[ch]?.[field]).map(([ch]) => ch))];
  return { patch, errors, channels };
}

/** Push keys and devices from a backup, or null when they are not usable. */
function pushFromBackup(doc) {
  const b64 = (v, bytes) => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v) && Buffer.from(v, 'base64url').length === bytes;
  if (!b64(doc.vapid?.publicKey, 65) || !b64(doc.vapid?.privateKey, 32)) return null;
  const subs = [];
  for (const s of (Array.isArray(doc.pushSubscriptions) ? doc.pushSubscriptions : []).slice(0, 50)) {
    try {
      const endpoint = httpUrl(s?.endpoint, 'endpoint');
      if (!endpoint.startsWith('https://') || subs.some((x) => x.endpoint === endpoint)) continue;
      const key = (v, max, field) => str(v, max, field, { required: true, pattern: /^[A-Za-z0-9_\-=+/]+$/ });
      subs.push({
        id: uid('d_'), endpoint, keys: { p256dh: key(s.keys?.p256dh, 200, 'p256dh'), auth: key(s.keys?.auth, 100, 'auth') },
        label: str(s.label, 60, 'label') || 'Device', createdAt: Number.isFinite(s.createdAt) ? s.createdAt : Date.now(),
      });
    } catch { /* a device that cannot be validated is left out; it can subscribe again */ }
  }
  return { vapid: { publicKey: doc.vapid.publicKey, privateKey: doc.vapid.privateKey }, subs };
}

// ------------------------------------------------------------------ app

export function createApp(opts = {}) {
  const cfg = { ...config, ...opts };
  const log = opts.log || console;
  const store = new Store(cfg.dataDir);
  const notifier = new Notifier(store, {
    // A standalone monitor's address opens only inside the desktop app on its own computer: a link to it
    // in a chat message would lead nowhere, so those messages carry none.
    publicUrl: cfg.standalone ? '' : cfg.publicUrl, vapidSubject: cfg.vapidSubject, log, pushAgent: opts.pushAgent || null,
    telegramBase: opts.telegramBase, slackBase: opts.slackBase, slackHooksBase: opts.slackHooksBase,
  });
  notifier.init();
  const auth = new Auth(store, { adminPassword: cfg.adminPassword, cookieSecure: cfg.cookieSecure, log });
  // Digital Asset Links: lets the Android app prove it belongs to this site. Off without a fingerprint.
  const android = { package: androidPackageName(cfg.androidPackage, log), fingerprints: androidFingerprints(cfg.androidCertSha256, log) };
  // Pending passkey ceremonies: single use, five minutes. Registering is for a signed-in admin
  // and keeps its challenges here. Sign-in is open to anyone, so nothing is kept for it until a
  // token comes back: asking for challenges, however often, cannot push out anybody's sign-in.
  const challenges = new ChallengeStore();
  const loginChallenges = new SignedChallenges();
  const sseClients = new Set();
  const notifyClients = new Set(); // desktop app / dashboards that show alerts from the stream
  const pairCodes = new Map(); // one-time phone pairing codes -> expiry
  /** A code that signs one device in: single use, ten minutes. */
  function newPairCode() {
    const now = Date.now();
    for (const [c, exp] of pairCodes) if (exp < now) pairCodes.delete(c);
    if (pairCodes.size > 20) throw new HttpError(429, 'Too many open pairing codes');
    const code = randomToken(18);
    const expiresAt = now + 10 * 60000;
    pairCodes.set(code, expiresAt);
    return { code, expiresAt };
  }
  const deltas = { admin: new StateDelta(), viewer: new StateDelta() };
  let updateTimer = null;
  let stopping = null;
  /**
   * End a live stream for good: out of both lists first, then destroyed. Not res.end(): a
   * response that is ended while its client has stopped reading keeps its unsent data and
   * stays unfinished, and the next write to it is an 'error' event, which with nobody
   * listening took the whole process down.
   */
  const endStream = (res) => {
    sseClients.delete(res);
    notifyClients.delete(res);
    clearInterval(res.ping);
    res.destroy();
  };
  // A client that stopped reading must not pile up data in memory.
  const push = (res, text) => {
    if (res.writableEnded || res.destroyed) return;
    if (res.writableLength > 1024 * 1024) endStream(res);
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
  const telegram = new TelegramCommands(notifier, engine.chatHandlers('telegram'), log);
  const slack = new SlackCommands(notifier, engine.chatHandlers('slack'), log);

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

  /** The request body as a Buffer; rejects with 413 over `limit`. */
  function readRaw(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (d) => {
        size += d.length;
        if (size <= limit) { chunks.push(d); return; }
        // Refuse, but keep reading (and dropping) a little: a client cut off in the middle of
        // its upload sees a broken connection instead of the 413. Past that, hang up.
        chunks.length = 0;
        reject(new HttpError(413, 'Body too large'));
        if (size > limit + 4 * 1024 * 1024) req.destroy();
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  async function readBody(req, limit = 64 * 1024) {
    const raw = await readRaw(req, limit);
    if (!raw.length) return {};
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON'); }
    // Every endpoint reads fields of an object; `null` or a number used to end in a 500.
    if (!body || typeof body !== 'object') throw new HttpError(400, 'The request body must be a JSON object');
    return body;
  }

  const sessionOf = (req) => parseCookies(req.headers.cookie)[COOKIE];

  /** End live streams whose session is no longer valid, at once rather than at their next ping. */
  function dropStaleStreams() {
    for (const res of [...sseClients]) if (!auth.verify(res.session)) endStream(res);
  }

  /**
   * Who a passkey is registered with and where the browser must be: { rpId, origins }, or
   * null when that cannot be known. It comes from PUBLIC_URL. A browser binds a passkey to
   * the site it is on and signs that site's address, so taking the address from request
   * headers would let anyone who can send a request choose it. The one exception is
   * "localhost", which every browser resolves to the machine it runs on, and there only
   * the port this server listens on: every other port of that machine is another site,
   * and a passkey for "localhost" answers to all of them.
   */
  function relyingParty(req) {
    if (cfg.publicUrl) {
      try {
        const u = new URL(cfg.publicUrl);
        // A passkey belongs to a domain name; browsers refuse an IP address as its site.
        if (net.isIP(u.hostname.replace(/^\[|\]$/g, ''))) return null;
        // Browsers offer passkeys on https and on localhost only.
        return u.protocol === 'https:' || u.hostname === 'localhost' ? { rpId: u.hostname, origins: [u.origin] } : null;
      } catch { return null; }
    }
    const m = /^localhost(?::(\d{1,5}))?$/i.exec(String(req.headers.host || ''));
    const port = m ? Number(m[1] || 80) : null;
    if (!m || port !== server.address()?.port) return null;
    return { rpId: 'localhost', origins: [`http://localhost${port === 80 ? '' : `:${port}`}`] };
  }

  function needRelyingParty(req) {
    const rp = relyingParty(req);
    if (!rp) throw new HttpError(400, PASSKEY_SETUP);
    return rp;
  }

  function passkeys() {
    if (!Array.isArray(store.auth.passkeys)) store.auth.passkeys = [];
    return store.auth.passkeys;
  }

  /** 'admin', 'viewer' or null. */
  function isAuthed(req) {
    return auth.verify(sessionOf(req));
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
      // Nothing catches what is thrown in a callback: it must not be able to end the process.
      try {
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
        // Closes the file when the client leaves in the middle, and the response when the file cannot be read.
        return pipeline(fs.createReadStream(file), res, () => {});
      } catch {
        return res.destroy();
      }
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
    const s = { ...fullSnapshot(), role, demo: !!cfg.demo, standalone: !!cfg.standalone, serverTz: Intl.DateTimeFormat().resolvedOptions().timeZone, viewerSet: !!store.auth.viewerHash };
    if (role === 'admin') return s;
    const { notify, networks, ...settings } = s.settings;
    return {
      ...s,
      settings: {
        ...settings,
        networks: Object.fromEntries(Object.entries(networks).map(([n, v]) => [n, { ...v, rpcEndpoints: [], explorerUrl: redactUrl(v.explorerUrl) }])),
        notify: { pausedUntil: notify.pausedUntil },
      },
      // The node the network figures were read from is an RPC address as well.
      networks: Object.fromEntries(Object.entries(s.networks).map(([n, v]) => { const { endpoint, ...sum } = v || {}; return [n, sum]; })),
      refs: Object.fromEntries(Object.entries(s.refs).map(([n, r]) => [n, { ...r, endpoints: {} }])),
      targets: s.targets.map((t) => ({ ...t, notes: '', ...(t.url ? { url: redactUrl(t.url) } : {}) })),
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

  /**
   * Add targets that are not monitored yet. `restore` (an encrypted backup) keeps the agent
   * tokens of servers; `replace` also brings targets that already exist in line with the backup.
   */
  function importTargets(list, { restore = false, replace = false } = {}) {
    const byKey = new Map(store.targets.map((t) => [targetKey(t), t]));
    const fromList = new Set();
    const result = { added: [], skipped: [], errors: [], tokens: [], agentTokens: 0, keys: fromList };
    list.forEach((input, i) => {
      try {
        const { id, createdAt, tokenHash, maintenanceUntil, ...clean } = input || {};
        const t = cleanTarget(clean);
        const key = targetKey(t);
        const hash = restore && t.type === 'server' && typeof tokenHash === 'string' && /^[a-f0-9]{64}$/.test(tokenHash) ? tokenHash : null;
        const existing = byKey.get(key);
        if (existing) {
          const update = replace && !fromList.has(key);
          if (update) {
            // A backup leaves empty fields out, so what it does not mention was empty or off when
            // it was made: a note, a mute, tags or a weekly maintenance added since go too.
            Object.assign(existing, cleanTarget({ ...UNSET, ...clean }, existing));
            existing.maintenanceUntil = 0;
            if (hash && existing.tokenHash !== hash) { existing.tokenHash = hash; result.agentTokens++; }
          }
          fromList.add(key);
          result.skipped.push({ index: i, name: t.name, reason: update ? 'already monitored — updated from the backup' : 'already monitored' });
          return;
        }
        fromList.add(key);
        byKey.set(key, t);
        if (hash) {
          t.tokenHash = hash;
          result.agentTokens++;
        } else if (t.type === 'server') {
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
    return result;
  }

  /** Restore from an encrypted backup: { backup, passphrase, mode: 'merge' | 'replace' }. */
  async function restoreBackup(body) {
    const mode = body.mode ?? 'merge';
    if (!['merge', 'replace'].includes(mode)) throw new HttpError(400, 'mode must be merge or replace');
    let doc;
    try {
      doc = await decryptBackup(body.backup, body.passphrase);
    } catch (e) {
      if (e instanceof BackupError) throw new HttpError(400, e.message);
      throw e;
    }
    // From here on nothing waits, so the restore is applied in one go. Everything that came
    // out of the file goes through the same checks as input typed into the dashboard.
    // Without a target list it is not one of ours, and "replace" would empty the monitor.
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.targets)) throw new HttpError(400, 'This backup file has an unexpected format');
    const list = doc.targets;
    if (list.length > 1000) throw new HttpError(400, 'At most 1000 targets per import');
    const replace = mode === 'replace';
    const { agentTokens, keys, ...result } = importTargets(list, { restore: true, replace });
    let removed = 0;
    if (replace) {
      for (const t of store.targets.filter((x) => !keys.has(targetKey(x)))) {
        store.targets = store.targets.filter((x) => x !== t);
        engine.removeTargetState(t.id);
        removed++;
      }
    }
    const settings = settingsFromBackup(doc.settings, store.settings, { keepSecrets: !replace });
    result.errors.push(...settings.errors);
    const settingsRestored = Object.keys(settings.patch).length > 0;
    if (settingsRestored) store.updateSettings(settings.patch);
    // Phones are subscribed to one key pair. Merging keeps this monitor's own devices working.
    let pushDevices = 0;
    const push = replace || !store.pushSubscriptions.length ? pushFromBackup(doc) : null;
    if (push) {
      store.vapid = push.vapid;
      store.pushSubscriptions = push.subs;
      notifier.init();
      pushDevices = push.subs.length;
    }
    store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: `Restored from an encrypted backup (${mode}: ${result.added.length} added${removed ? `, ${removed} removed` : ''})` });
    store.saveConfig();
    broadcast();
    engine.runCycle().catch((e) => log.warn(`[engine] post-restore cycle failed: ${errMsg(e)}`));
    return { ...result, restored: { settings: settingsRestored, channels: settings.channels, pushDevices, agentTokens, removed } };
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

    // Slack slash command and message buttons (authenticated by Slack's request signature).
    if ((pathname === '/api/slack/commands' || pathname === '/api/slack/actions') && method === 'POST') {
      if (!slack.enabled()) throw new HttpError(404, 'Not found');
      const raw = await readRaw(req, 256 * 1024);
      if (!slack.verify(req.headers, raw)) throw new HttpError(401, 'Invalid Slack signature');
      const form = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
      if (form.ssl_check) return send(res, 200, '');
      if (pathname === '/api/slack/commands') return send(res, 200, slack.command(form));
      let payload;
      try { payload = JSON.parse(form.payload); } catch { throw new HttpError(400, 'Invalid payload'); }
      slack.action(payload);
      return send(res, 200, ''); // the message itself is updated through the response_url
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
      // Clearing the cookie is not enough: a copy of it must stop working too.
      if (auth.revoke(sessionOf(req))) dropStaleStreams();
      return send(res, 200, { ok: true }, { 'set-cookie': auth.cookieHeader('', 0) });
    }
    if (pathname === '/api/session') {
      return send(res, 200, { authenticated: !!isAuthed(req), passkeys: passkeys().length > 0, passkeysAvailable: !!relyingParty(req) });
    }
    // Sign-in with a passkey (fingerprint, Face ID, security key): same limits as the password.
    if (pathname === '/api/passkeys/login/options' && method === 'POST') {
      if (!auth.allowAttempt(ip)) throw new HttpError(429, 'Too many attempts — try again in 15 minutes');
      const rp = needRelyingParty(req);
      if (!passkeys().length) throw new HttpError(404, 'No passkey is registered');
      const { options, challenge } = authenticationOptions({ rpId: rp.rpId, allowCredentialIds: passkeys().map((p) => ({ id: p.id, transports: p.transports })) });
      return send(res, 200, { options, token: loginChallenges.issue(challenge) });
    }
    if (pathname === '/api/passkeys/login' && method === 'POST') {
      if (!auth.allowAttempt(ip)) throw new HttpError(429, 'Too many attempts — try again in 15 minutes');
      const rp = needRelyingParty(req);
      const body = await readBody(req);
      if (!auth.allowAttempt(ip)) throw new HttpError(429, 'Too many attempts — try again in 15 minutes'); // parallel requests
      const pending = loginChallenges.take(body.token);
      if (!pending.challenge) {
        // No credential was tried. Nothing is counted: such a failure says nothing about who is
        // asking, and counting it would let anyone lock a real user out with made-up tokens.
        const busy = pending.reason === 'busy';
        log.warn(`[auth] failed passkey sign-in from ${ip}: ${busy ? 'too many sign-ins at once' : 'unknown, expired or already used challenge token'}`);
        throw new HttpError(busy ? 429 : 401, busy ? 'Too many sign-ins at once — try again in a few minutes' : PASSKEY_FAILED);
      }
      try {
        const id = body.response?.id;
        const cred = passkeys().find((p) => typeof id === 'string' && safeEqual(p.id, id));
        if (!cred) throw new Error('credential is not registered');
        const r = verifyAuthentication({
          response: body.response, expectedChallenge: pending.challenge, expectedOrigins: rp.origins, rpId: rp.rpId,
          credential: { credentialId: cred.id, publicKey: cred.publicKey, alg: cred.alg, signCount: cred.signCount },
        });
        cred.signCount = r.signCount;
        cred.lastUsedAt = Date.now();
        store.saveConfig();
      } catch (e) {
        // The reason stays in the log: it would only help someone who is guessing.
        auth.recordFailure(ip);
        log.warn(`[auth] failed passkey sign-in from ${ip}: ${errMsg(e)}`);
        throw new HttpError(401, PASSKEY_FAILED);
      }
      auth.clearFailures(ip);
      const s = auth.issue('admin');
      return send(res, 200, { ok: true, role: 'admin' }, { 'set-cookie': auth.cookieHeader(s.value, s.maxAge) });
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
      // The desktop app signs its own window in this way at every start: not worth an event each time.
      if (!cfg.standalone) store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: `New device signed in with a pairing code (${String(req.headers['user-agent'] || '').slice(0, 80)})` });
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
      res.session = sessionOf(req);
      sseClients.add(res);
      const wantsNotify = new URL(req.url, 'http://x').searchParams.get('notify') === '1';
      if (wantsNotify) notifyClients.add(res);
      res.ping = setInterval(() => {
        if (isAuthed(req)) push(res, ': ping\n\n');
        else endStream(res); // signed out everywhere or session expired
      }, 25000);
      req.on('close', () => endStream(res));
      res.on('close', () => endStream(res));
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
        // Becoming another target's twin is refused, as adding one is: imports and restores tell
        // targets apart by this identity, and of two that share it one would be lost.
        const key = targetKey(updated);
        if (key !== targetKey(t) && store.targets.some((x) => x !== t && targetKey(x) === key)) {
          throw new HttpError(409, t.type === 'masternode' ? `This ${updated.network} master node is already monitored`
            : t.type === 'server' ? 'Another server already has this name' : 'Another target already monitors this address');
        }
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
      dropStaleStreams();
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
      const body = await readBody(req, 6 * 1024 * 1024);
      if (body.backup !== undefined) return send(res, 200, await restoreBackup(body));
      const list = Array.isArray(body.targets) ? body.targets : [];
      if (!list.length) throw new HttpError(400, 'Nothing to import');
      if (list.length > 1000) throw new HttpError(400, 'At most 1000 targets per import');
      const result = importTargets(list);
      if (result.added.length) {
        store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: `Imported ${result.added.length} target(s)` });
        store.saveConfig();
        broadcast();
        engine.runCycle().catch((e) => log.warn(`[engine] post-import cycle failed: ${errMsg(e)}`));
      }
      return send(res, 200, result);
    }

    if (pathname === '/api/export' && method === 'POST') {
      const { passphrase } = await readBody(req);
      if (typeof passphrase !== 'string' || passphrase.length < 12) throw new HttpError(400, 'The passphrase must be at least 12 characters');
      if (passphrase.length > 256) throw new HttpError(400, 'The passphrase must be at most 256 characters');
      const envelope = await encryptBackup(backupDoc(store), passphrase);
      store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: 'Encrypted backup created' });
      return send(res, 200, envelope, { 'content-disposition': `attachment; filename="beldex-ops-monitor-backup-${envelope.exportedAt.slice(0, 10)}.json"` });
    }

    if (pathname === '/api/export' && method === 'GET') {
      const stamp = new Date().toISOString().slice(0, 10);
      return send(res, 200, exportDoc(store), { 'content-disposition': `attachment; filename="beldex-ops-monitor-${stamp}.json"` });
    }

    if (pathname === '/api/pair' && method === 'POST') {
      const { code, expiresAt } = newPairCode();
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
      const channel = ['webpush', 'desktop', 'ntfy', 'telegram', 'slack', 'webhook'].includes(body.channel) ? body.channel : null;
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
      // Sign-in tries the admin password first: the same one for both would make every read-only user an admin.
      if (auth.isViewerPassword(next)) throw new HttpError(400, 'Use a password different from the read-only password');
      auth.setPassword(next);
      auth.rotateSecret();
      dropStaleStreams();
      const s = auth.issue();
      return send(res, 200, { ok: true }, { 'set-cookie': auth.cookieHeader(s.value, s.maxAge) });
    }
    if (pathname === '/api/passkeys' && method === 'GET') {
      return send(res, 200, { passkeys: passkeys().map((p) => ({ id: p.id, label: p.label, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt || null })) });
    }
    if (pathname === '/api/passkeys/register/options' && method === 'POST') {
      const rp = needRelyingParty(req);
      if (passkeys().length >= MAX_PASSKEYS) throw new HttpError(400, `Too many passkeys (max ${MAX_PASSKEYS}) — remove one first`);
      if (!store.auth.passkeyUserId) { store.auth.passkeyUserId = randomToken(16); store.saveConfig(); }
      const { options, challenge } = registrationOptions({
        rpId: rp.rpId, rpName: 'Beldex Ops Monitor', userId: store.auth.passkeyUserId, userName: 'admin',
        excludeCredentialIds: passkeys().map((p) => ({ id: p.id, transports: p.transports })),
      });
      return send(res, 200, { options, token: challenges.issue({ kind: 'register', challenge }) });
    }
    if (pathname === '/api/passkeys/register' && method === 'POST') {
      const rp = needRelyingParty(req);
      const body = await readBody(req);
      const label = str(body.label, 60, 'label') || 'Passkey';
      const pending = challenges.take(body.token);
      if (!pending || pending.kind !== 'register') throw new HttpError(400, 'This request has expired — start again');
      let cred;
      try {
        cred = verifyRegistration({ response: body.response, expectedChallenge: pending.challenge, expectedOrigins: rp.origins, rpId: rp.rpId });
      } catch (e) {
        log.warn(`[auth] passkey registration failed: ${errMsg(e)}`);
        throw new HttpError(400, 'This passkey could not be verified');
      }
      if (passkeys().some((p) => p.id === cred.credentialId)) throw new HttpError(409, 'This passkey is already registered');
      if (passkeys().length >= MAX_PASSKEYS) throw new HttpError(400, `Too many passkeys (max ${MAX_PASSKEYS}) — remove one first`);
      const entry = { id: cred.credentialId, publicKey: cred.publicKey, alg: cred.alg, signCount: cred.signCount, label, createdAt: Date.now(), lastUsedAt: null, transports: cred.transports };
      passkeys().push(entry);
      store.saveConfig();
      store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: `Passkey added (${label})` });
      return send(res, 200, { ok: true, passkey: { id: entry.id, label, createdAt: entry.createdAt } });
    }
    m = /^\/api\/passkeys\/([A-Za-z0-9_-]{1,1400})$/.exec(pathname);
    if (m && method === 'DELETE') {
      const gone = passkeys().find((p) => p.id === m[1]);
      if (!gone) throw new HttpError(404, 'Passkey not found');
      store.auth.passkeys = passkeys().filter((p) => p !== gone);
      store.saveConfig();
      store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: `Passkey removed (${gone.label})` });
      return send(res, 200, { ok: true });
    }

    if (pathname === '/api/logout-all' && method === 'POST') {
      auth.rotateSecret();
      dropStaleStreams();
      return send(res, 200, { ok: true }, { 'set-cookie': auth.cookieHeader('', 0) });
    }

    throw new HttpError(404, 'Not found');
  }

  /** 200 while check cycles complete on time; for Docker, load balancers and uptime checks. */
  function health() {
    const interval = Math.max(15, Number(store.settings.intervals.checkSec) || DEFAULT_CHECK_SEC) * 1000;
    const age = Date.now() - (engine.lastCycleDone || engine.startedAt);
    const checks = cfg.noScheduler || age < interval + 5 * 60000;
    const storage = !Object.keys(store.saveErrors).length;
    return { ok: checks && storage, checks, storage };
  }

  async function handle(req, res) {
    // The desktop app's built-in monitor answers its own computer only. A web page elsewhere can still
    // reach 127.0.0.1 by pointing a name of its own there (DNS rebinding); the Host header gives that away.
    if (cfg.standalone && !LOCAL_HOST.test(String(req.headers.host || ''))) return send(res, 421, 'This monitor only answers on localhost');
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
        // After a refused upload the rest of the body is not read: the connection cannot be reused.
        if (!res.headersSent) send(res, status, { error: status >= 500 ? 'Server error' : e.message }, status === 413 ? { connection: 'close' } : {});
      }
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    if (pathname === '/.well-known/assetlinks.json') {
      if (!android.fingerprints.length) return send(res, 404, 'Not found');
      return send(res, 200, [{
        relation: ['delegate_permission/common.handle_all_urls'],
        target: { namespace: 'android_app', package_name: android.package, sha256_cert_fingerprints: android.fingerprints },
      }], { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' });
    }
    return serveStatic(req, res, pathname);
  }

  const server = http.createServer((req, res) => {
    // An 'error' event that nobody listens to ends the process. On a response there is nothing
    // to do about one anyway: the client is gone, or the response was closed while data was queued.
    res.on('error', () => {});
    req.on('error', () => {}); // a request cut off by its client; whoever reads the body hears of it too
    handle(req, res).catch((e) => {
      log.error(`[http] ${req.method} ${String(req.url).slice(0, 200)}: ${e?.stack || e}`);
      try {
        if (res.headersSent) res.destroy();
        else send(res, 500, 'Server error');
      } catch {
        res.destroy();
      }
    });
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 20000;

  return {
    server, store, engine, notifier, auth, telegram, slack,
    /** For a host process that owns this monitor (the desktop app): a pairing code to sign its own window in. */
    pair: () => newPairCode(),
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
        for (const r of [...sseClients]) endStream(r);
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
