import fs from 'node:fs';
import path from 'node:path';
import { backfillDaily } from './records.js';
import { redactUrl } from './util.js';

export const NETWORKS = ['mainnet', 'testnet', 'devnet'];

// Public Beldex RPC nodes, as shipped by the official apps:
//   mainnet: Beldex-Coin/beldex-master-node-monitor assets/daemon_list.yml
//   testnet: Beldex-Coin/beldex-flutter-wallet assets/testnet_node_list.yml
export const DEFAULT_RPC_ENDPOINTS = [
  'http://publicnode1.rpcnode.stream:29095',
  'http://publicnode2.rpcnode.stream:29095',
  'http://publicnode3.rpcnode.stream:29095',
  'http://publicnode4.rpcnode.stream:29095',
  'http://publicnode5.rpcnode.stream:29095',
];

/*
 * Protocol facts (Beldex-Coin/beldex src/cryptonote_config.h), TARGET_BLOCK_TIME = 30s:
 *   mainnet: UPTIME_PROOF_FREQUENCY 1h,    UPTIME_PROOF_VALIDITY 2h05m, RPC 19091
 *   testnet: UPTIME_PROOF_FREQUENCY 10min, UPTIME_PROOF_VALIDITY 21min, RPC 29091
 *   devnet : uses the testnet proof timings,                            RPC 39091
 * Wallet address prefixes: mainnet "bx", testnet "9"/"A", devnet "dV".
 */
export const DEFAULT_NETWORKS = {
  mainnet: {
    enabled: true,
    rpcEndpoints: DEFAULT_RPC_ENDPOINTS,
    proofWarnMin: 75,
    proofCritMin: 125,
    explorerUrl: 'https://explorer.beldex.io',
  },
  testnet: {
    enabled: false,
    rpcEndpoints: ['http://154.53.58.114:29091'],
    proofWarnMin: 15,
    proofCritMin: 21,
    explorerUrl: 'https://testnet.beldex.dev',
  },
  devnet: {
    enabled: false,
    rpcEndpoints: [],
    proofWarnMin: 15,
    proofCritMin: 21,
    explorerUrl: '',
  },
};

/**
 * Seconds between check cycles on a new install, and wherever a saved value cannot be used.
 * Five minutes: a cycle asks public RPC nodes and connects to every monitored machine, and
 * with many targets doing that every minute looks like an attack to whoever is on the other
 * side. (Agent reports are evaluated when they arrive, whatever this is.)
 */
export const DEFAULT_CHECK_SEC = 300;

export const DEFAULT_SETTINGS = {
  blockTimeSec: 30,
  networks: DEFAULT_NETWORKS,
  intervals: {
    checkSec: DEFAULT_CHECK_SEC,
    networkSnapshotSec: 600,
  },
  thresholds: {
    failuresBeforeAlert: 2, // consecutive failing checks before an alert fires
    remindEveryMin: 60, // re-notify unacknowledged critical alerts
    heightLagWarn: 6,
    heightLagCrit: 30,
    stallMin: 10,
    explorerLagWarn: 10,
    explorerLagCrit: 60,
    peerWarnMin: 4,
    missedVotesWarn: 2,
    agentStaleMin: 3,
    diskWarnPct: 85,
    diskCritPct: 95,
    memWarnPct: 92,
    loadWarnPerCpu: 2.5,
    clockSkewWarnSec: 30,
    httpLatencyWarnMs: 4000,
    certWarnDays: 14,
    certCritDays: 3,
    servicePingStaleMin: 10, // admin RPC: last storage-server / belnet ping to beldexd
    portProbeMin: 5, // a master node's storage and quorumnet ports are tested at most once in this many minutes
  },
  notify: {
    minSeverity: 'warn', // info | warn | crit
    notifyRecovery: true,
    notifyRewards: false,
    pausedUntil: 0,
    quietHours: { enabled: false, start: '23:00', end: '07:00', allowCritical: true },
    webpush: { enabled: true },
    desktop: { enabled: true }, // desktop app (and open dashboards) via the live stream
    ntfy: { enabled: false, server: 'https://ntfy.sh', topic: '', token: '' },
    telegram: { enabled: false, botToken: '', chatId: '', commands: true },
    // Slack app: bot token to post, signing secret to verify slash commands and buttons.
    slack: { enabled: false, botToken: '', channel: '', signingSecret: '', commands: true },
    webhook: { enabled: false, url: '', format: 'discord' },
    dailySummary: { enabled: false, time: '09:00' },
  },
  statusPage: { enabled: false, title: '' }, // public page at /status; shows targets marked public
};

/** Thresholds for one network: global thresholds + that network's proof timing. */
export function thresholdsFor(settings, net) {
  const n = settings.networks[net] || settings.networks.mainnet;
  return {
    ...settings.thresholds,
    proofWarnMin: n.proofWarnMin,
    proofCritMin: n.proofCritMin,
    proofEvery: net === 'testnet' || net === 'devnet' ? 'every 10 min' : 'hourly',
  };
}

/** Settings written by v1.0 had a single network; fold them into `networks`. */
export function migrateSettings(raw) {
  const s = JSON.parse(JSON.stringify(raw || {}));
  if (s.rpcEndpoints || s.network || s.thresholds?.proofWarnMin != null) {
    const net = NETWORKS.includes(s.network) ? s.network : 'mainnet';
    s.networks = s.networks || {};
    s.networks[net] = { ...(s.networks[net] || {}), enabled: true };
    if (Array.isArray(s.rpcEndpoints)) s.networks[net].rpcEndpoints = s.rpcEndpoints;
    if (s.thresholds?.proofWarnMin != null) s.networks[net].proofWarnMin = s.thresholds.proofWarnMin;
    if (s.thresholds?.proofCritMin != null) s.networks[net].proofCritMin = s.thresholds.proofCritMin;
    delete s.rpcEndpoints;
    delete s.network;
    if (s.thresholds) { delete s.thresholds.proofWarnMin; delete s.thresholds.proofCritMin; }
  }
  return s;
}

function deepMerge(base, over) {
  if (Array.isArray(base)) return Array.isArray(over) ? over : base;
  if (base && typeof base === 'object') {
    const out = { ...base };
    if (over && typeof over === 'object' && !Array.isArray(over)) {
      for (const k of Object.keys(over)) {
        out[k] = k in base ? deepMerge(base[k], over[k]) : over[k];
      }
    }
    return out;
  }
  return over === undefined ? base : over;
}

function readJson(file, dflt) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return dflt;
    if (e.code) throw e; // permissions / I/O: starting with empty data would overwrite the real file
    // Keep a copy of an unreadable file rather than silently overwriting it.
    const bad = `${file}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(file, bad); } catch { /* ignore */ }
    console.error(`[store] could not parse ${file} (${e.message}); saved copy to ${bad}`);
    try {
      const prev = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'));
      console.error(`[store] restored the previous version from ${file}.bak`);
      return prev;
    } catch { /* no usable backup */ }
    return dflt;
  }
}

/**
 * Write to a temp file, then rename, so a crash leaves either the old or the new file.
 * `durable` also syncs to disk (survives a power cut) and keeps the previous version as
 * .bak. That blocks for tens of ms, so only the rarely written config uses it.
 */
function writeJsonAtomic(file, obj, { durable = false } = {}) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(obj));
      if (durable) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (durable && fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

/*
 * How long a change may wait before it is on disk. Timers are not reset by later
 * changes, so a steady stream of agent reports cannot postpone a save forever.
 */
const SAVE_MS = { config: 200, event: 1000, state: 10000, history: 5 * 60000, records: 60000, metrics: 10 * 60000 };

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.configFile = path.join(dataDir, 'config.json');
    this.stateFile = path.join(dataDir, 'state.json');
    this.historyFile = path.join(dataDir, 'history.json');
    const cfg = readJson(this.configFile, {});
    const st = readJson(this.stateFile, {});

    this.settings = deepMerge(DEFAULT_SETTINGS, migrateSettings(cfg.settings));
    this.targets = (Array.isArray(cfg.targets) ? cfg.targets : []).map((t) => (
      ['masternode', 'daemon', 'explorer'].includes(t.type) && !t.network ? { ...t, network: 'mainnet' } : t));
    this.vapid = cfg.vapid || null;
    this.pushSubscriptions = Array.isArray(cfg.pushSubscriptions) ? cfg.pushSubscriptions : [];
    this.auth = cfg.auth || {};
    this.telegramOffset = cfg.telegramOffset || 0;

    this.alerts = st.alerts && typeof st.alerts === 'object' ? st.alerts : {};
    this.events = Array.isArray(st.events) ? st.events : [];
    // Up to v1.1 the history was part of state.json.
    const hist = readJson(this.historyFile, null) || st.history;
    this.history = hist && typeof hist === 'object' ? hist : {};
    this.runtime = st.runtime && typeof st.runtime === 'object' ? st.runtime : {};

    this.recordsFile = path.join(dataDir, 'records.json');
    this.metricsFile = path.join(dataDir, 'metrics.json');
    const rec = readJson(this.recordsFile, null);
    this.daily = rec?.daily || {};
    this.incidents = Array.isArray(rec?.incidents) ? rec.incidents : [];
    this.metrics = readJson(this.metricsFile, null) || {};
    if (!rec) backfillDaily(this);
    this._timers = {}; // file -> { timer, at }
    this.saveErrors = {}; // file -> message, while the last write failed
    this.pruneOrphans();
    this.scrubCredentials();
  }

  /**
   * Up to v1.2 an endpoint's user:password could be saved along with it: in messages (RPC
   * errors named the endpoint), in the network summary (the endpoint it came from), in what
   * an agent reported (its local RPC address, a check named by its URL) and in the incident
   * list built from alerts. Viewers get most of that, so it is cleaned when the data is loaded.
   */
  scrubCredentials() {
    const clean = (v, depth = 0) => {
      if (typeof v === 'string') return redactUrl(v);
      if (!v || typeof v !== 'object' || depth > 8) return v;
      for (const k of Object.keys(v)) v[k] = clean(v[k], depth + 1);
      return v;
    };
    for (const m of [...this.events, ...Object.values(this.alerts), ...this.incidents]) if (typeof m?.message === 'string') m.message = redactUrl(m.message);
    for (const r of Object.values(this.runtime.results || {})) {
      if (typeof r?.error === 'string') r.error = redactUrl(r.error);
      for (const p of Array.isArray(r?.problems) ? r.problems : []) if (typeof p?.message === 'string') p.message = redactUrl(p.message);
      if (r) clean(r.data);
    }
    for (const s of Object.values(this.runtime.networkSummaries || {})) if (typeof s?.endpoint === 'string') s.endpoint = redactUrl(s.endpoint);
    for (const r of Object.values(this.runtime.reports || {})) if (r) clean(r.body);
  }

  /** Drop state of targets that no longer exist (an alert without a target could never clear). */
  pruneOrphans() {
    const ids = new Set(this.targets.map((t) => t.id));
    for (const [id, a] of Object.entries(this.alerts)) {
      if (a.targetId !== '_system' && !ids.has(a.targetId)) delete this.alerts[id];
    }
    for (const map of [this.history, this.daily, this.metrics, this.runtime.results, this.runtime.tracks, this.runtime.reports]) {
      for (const id of Object.keys(map || {})) if (id !== '_system' && !ids.has(id)) delete map[id];
    }
  }

  schedule(kind, ms) {
    const at = Date.now() + ms;
    const cur = this._timers[kind];
    if (cur && cur.at <= at) return;
    if (cur) clearTimeout(cur.timer);
    const flush = { config: () => this.flushConfig(), state: () => this.flushState(), history: () => this.flushHistory(), records: () => this.flushRecords(), metrics: () => this.flushMetrics() }[kind];
    const timer = setTimeout(flush, ms);
    timer.unref(); // a pending save must not keep the process alive; close() saves on shutdown
    this._timers[kind] = { at, timer };
  }

  saveConfig() { this.schedule('config', SAVE_MS.config); }

  saveState() {
    this.schedule('state', SAVE_MS.state);
    this.schedule('history', SAVE_MS.history);
    this.schedule('records', SAVE_MS.records);
    this.schedule('metrics', SAVE_MS.metrics);
  }

  /** Never throws: a full disk must not take the monitor down. Failed writes are retried. */
  write(kind, file, data, opts) {
    clearTimeout(this._timers[kind]?.timer);
    delete this._timers[kind];
    try {
      writeJsonAtomic(file, data, opts);
      delete this.saveErrors[kind];
      return true;
    } catch (e) {
      if (!this.saveErrors[kind]) console.error(`[store] cannot write ${file}: ${e.message} (will keep retrying)`);
      this.saveErrors[kind] = e.message;
      if (!this.closed) this.schedule(kind, 30000);
      return false;
    }
  }

  flushConfig() {
    return this.write('config', this.configFile, {
      settings: this.settings,
      targets: this.targets,
      vapid: this.vapid,
      pushSubscriptions: this.pushSubscriptions,
      auth: this.auth,
      telegramOffset: this.telegramOffset,
    }, { durable: true });
  }

  flushState() {
    // First save after an upgrade: move the history out before state.json loses it.
    if (!this._historySaved && !fs.existsSync(this.historyFile) && !this.flushHistory()) return false;
    this._historySaved = true;
    return this.write('state', this.stateFile, { alerts: this.alerts, events: this.events, runtime: this.runtime });
  }

  flushHistory() {
    return this.write('history', this.historyFile, this.history);
  }

  flushRecords() {
    return this.write('records', this.recordsFile, { daily: this.daily, incidents: this.incidents });
  }

  flushMetrics() {
    return this.write('metrics', this.metricsFile, this.metrics);
  }

  flushAll() {
    const ok = [this.flushConfig(), this.flushState(), this.flushHistory(), this.flushRecords(), this.flushMetrics()];
    return ok.every(Boolean);
  }

  /** Final save; no timers are left running. */
  close() {
    this.closed = true;
    const ok = this.flushAll();
    for (const t of Object.values(this._timers)) clearTimeout(t.timer);
    this._timers = {};
    return ok;
  }

  getTarget(id) {
    return this.targets.find((t) => t.id === id) || null;
  }

  addEvent(ev) {
    this.events.unshift({ ts: Date.now(), ...ev });
    if (this.events.length > 2000) this.events.length = 2000;
    this.schedule('state', SAVE_MS.event);
  }

  updateSettings(patch) {
    this.settings = deepMerge(this.settings, patch);
    this.saveConfig();
  }
}

export { deepMerge };
