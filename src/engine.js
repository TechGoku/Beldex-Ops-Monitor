import { RpcPool, rpcCall } from './rpc.js';
import { checkMasternodes, fetchNetworkSnapshot, discoverMasternodes } from './checks/masternode.js';
import { checkDaemon } from './checks/daemon.js';
import { checkHttp } from './checks/http.js';
import { checkTcp } from './checks/tcp.js';
import { evaluateServer, sanitizeReport, silentAfterSec } from './checks/server.js';
import { NETWORKS, DEFAULT_CHECK_SEC, thresholdsFor } from './store.js';
import { SEV, errMsg, fmtDuration, mapLimit, httpRequest, dayKey, maintenanceEnd } from './util.js';
import { recordDay, recordIncident, recordMetrics, recordReward, buildReport } from './records.js';
import { escHtml, escMrkdwn } from './notify/index.js';

export const SYSTEM_ID = '_system';
const SYSTEM_TARGET = { id: SYSTEM_ID, type: 'system', name: 'Monitor' };
const STATUS_CODE = { unknown: -1, ok: 0, info: 1, warn: 2, crit: 3 };
const BUCKET_MS = 5 * 60 * 1000;
const DIGEST_ABOVE = 5; // more than this many messages at once are combined into one
const DIGEST_LINES = 15;
const SEND_CONCURRENCY = 4;
const HISTORY_BUCKETS = 7 * 24 * 12; // 7 days of 5-minute buckets
const SEV_LABEL = { crit: 'CRITICAL', warn: 'WARNING', info: 'INFO', ok: 'OK' };
export const NET_LABEL = { mainnet: 'Mainnet', testnet: 'Testnet', devnet: 'Devnet' };
const CHAT_ROOM = 3500; // Telegram refuses messages over 4096 characters, and then nothing is answered at all
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** At most `max` whole lines that fit into `room` characters, then how many were left out. */
function fitLines(lines, room, max) {
  const out = [];
  let used = 0;
  for (const l of lines) {
    if (out.length >= max || used + l.length + 1 > room) break;
    out.push(l);
    used += l.length + 1;
  }
  if (out.length < lines.length) out.push(`… and ${lines.length - out.length} more`);
  return out;
}
// How each chat platform writes bold and italic, and what it needs escaped.
const CHAT = {
  telegram: { label: 'Telegram', b: (s) => `<b>${s}</b>`, i: (s) => `<i>${s}</i>`, esc: escHtml },
  slack: { label: 'Slack', b: (s) => `*${s}*`, i: (s) => `_${s}_`, esc: escMrkdwn },
};

export function statusOf(problems, scope) {
  if (!problems.length) return scope === 'partial' ? 'unknown' : 'ok';
  return problems.reduce((s, p) => ((SEV[p.severity] ?? 0) > (SEV[s] ?? 0) ? p.severity : s), 'ok');
}

const netOf = (t) => (NETWORKS.includes(t.network) ? t.network : 'mainnet');

/** One message standing in for many of the same kind. */
function digest(kind, list) {
  const sorted = [...list].sort((a, b) => (SEV[b.severity] ?? 0) - (SEV[a.severity] ?? 0));
  const count = (sev) => list.filter((m) => m.severity === sev).length;
  const title = kind === 'resolve' ? `${list.length} alerts recovered`
    : kind === 'event' ? `${list.length} events`
      : `${list.length} alerts: ${['crit', 'warn', 'info'].filter(count).map((s) => `${count(s)} ${s === 'crit' ? 'critical' : s === 'warn' ? 'warning' : 'info'}`).join(', ')}`;
  const lines = sorted.slice(0, DIGEST_LINES).map((m) => `• ${m.title}: ${m.body}`.slice(0, 180));
  if (list.length > DIGEST_LINES) lines.push(`… and ${list.length - DIGEST_LINES} more`);
  return {
    title, body: lines.join('\n'), severity: sorted[0].severity, kind: 'digest',
    url: kind === 'event' ? '#/events' : '#/alerts', tag: `digest:${kind}`,
    alertIds: list.map((m) => m.alertId).filter(Boolean),
    onDelivered: () => { for (const m of list) m.onDelivered?.(); },
  };
}

export class Engine {
  constructor(store, notifier, { log = console, onUpdate = () => {}, heartbeatUrl = '', tcpProbe = null } = {}) {
    this.store = store;
    this.heartbeatUrl = heartbeatUrl;
    this.tcpProbe = tcpProbe; // tests only: stands in for the TCP connection of a port test
    this.notifier = notifier;
    this.log = log;
    this.onUpdate = onUpdate;
    this.pools = {};
    this.snapshots = {}; // network -> snapshot (with reward queue), memory only
    this.pending = new Map();
    this.running = false;
    this.timer = null;
    this.outbox = [];
    this.inFlight = new Map(); // alert id -> promise of the message being delivered
    this.startedAt = Date.now();
    this.watchingSince = this.startedAt; // reports could not arrive before this
    this.lastCycleDone = null; // memory only: used by the health check
    const rt = this.store.runtime;
    rt.results = rt.results || {};
    rt.tracks = rt.tracks || {};
    rt.reports = rt.reports || {};
    rt.refs = rt.refs || {};
    rt.networkSummaries = rt.networkSummaries || {};
    delete rt.ref; // v1.0 single-network fields
    delete rt.networkSummary;
    rt.lastCycle = rt.lastCycle || null;
  }

  get rt() { return this.store.runtime; }
  get th() { return this.store.settings.thresholds; }

  start() {
    const tick = async () => {
      const began = Date.now();
      try {
        await this.runCycle();
      } catch (e) {
        this.log.error(`[engine] cycle failed: ${e.stack || e}`);
      }
      if (this.stopped) return;
      const sec = Math.max(15, Number(this.store.settings.intervals.checkSec) || DEFAULT_CHECK_SEC);
      // Counted from start to start, so checks keep their rhythm however long one takes: with
      // the default interval that is one result in every 5-minute slot of the history, instead
      // of a slot without one each time the delay has added up. Never less than 15 s of rest.
      this.timer = setTimeout(tick, Math.max(15000, sec * 1000 - (Date.now() - began)));
    };
    tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  track(id) {
    this.rt.tracks[id] = this.rt.tracks[id] || {};
    return this.rt.tracks[id];
  }

  pool(net) {
    if (!this.pools[net]) this.pools[net] = new RpcPool(
      () => this.store.settings.networks[net]?.rpcEndpoints || [],
      // Ask nodes that are down, on another network or far behind only as a last resort.
      (ep) => {
        const ref = this.rt.refs[net];
        const s = ref?.endpoints?.[ep];
        if (!s) return 0;
        if (!s.ok) return 2;
        return ref.height - s.height >= this.th.heightLagWarn ? 1 : 0;
      },
    );
    return this.pools[net];
  }

  /** Networks to poll: enabled ones, plus any a target or an agent's daemon is on. */
  activeNetworks() {
    const s = this.store.settings;
    const used = new Set();
    for (const t of this.store.targets) {
      if (['masternode', 'daemon', 'explorer'].includes(t.type)) used.add(netOf(t));
      if (t.type === 'server') for (const n of this.rt.results[t.id]?.data?.nettypes || []) used.add(n);
    }
    return NETWORKS.filter((n) => s.networks[n]?.enabled || used.has(n));
  }

  ctx(now, net = 'mainnet') {
    return {
      now,
      net,
      th: thresholdsFor(this.store.settings, net),
      settings: this.store.settings,
      refHeight: this.rt.refs[net]?.height ?? null,
      refFor: (n) => this.rt.refs[n]?.height ?? null,
      network: this.snapshots[net] || null,
      pool: this.pool(net),
      prev: (id) => this.rt.results[id]?.data,
      track: (id) => this.track(id),
      tcpProbe: this.tcpProbe,
    };
  }

  isSuppressed(target, now = Date.now()) {
    if (!target || target.id === SYSTEM_ID) return false;
    return !!target.muted || maintenanceEnd(target, now) > 0;
  }

  // ---------------------------------------------------------------- reference

  async refreshReference(net, now) {
    const eps = this.store.settings.networks[net]?.rpcEndpoints || [];
    const label = NET_LABEL[net];
    const statuses = {};
    const heights = [];
    await Promise.all(eps.map(async (ep) => {
      try {
        const { result, ms } = await rpcCall(ep, 'get_info', undefined, { timeoutMs: 8000 });
        const nettype = result.nettype || (result.mainnet ? 'mainnet' : 'unknown');
        if (!Number.isSafeInteger(result.height) || result.height <= 0) throw new Error('no valid height in get_info');
        statuses[ep] = { ok: nettype === net, height: result.height, ms, nettype, version: result.version || null };
        if (nettype === net) heights.push(result.height);
      } catch (e) {
        statuses[ep] = { ok: false, error: errMsg(e) };
      }
    }));
    const ref = (this.rt.refs[net] = this.rt.refs[net] || { height: null, at: 0, changedAt: 0, endpoints: {} });
    ref.endpoints = statuses;
    const problems = [];
    const P = (key, severity, message, extra = {}) => problems.push({ key: `${net}:${key}`, severity, message: `${label}: ${message}`, ...extra });
    if (heights.length) {
      heights.sort((a, b) => b - a);
      let h = heights[0];
      // One node far ahead of all the others is on a fork or lying: do not judge everything by it.
      if (heights.length >= 3 && heights[0] - heights[1] > Math.max(1, this.th.heightLagCrit)) {
        h = heights[1];
        const odd = Object.keys(statuses).find((ep) => statuses[ep].ok && statuses[ep].height === heights[0]);
        statuses[odd].ok = false;
        statuses[odd].error = `height ${heights[0]} does not match the other endpoints`;
      }
      if (h !== ref.height) { ref.height = h; ref.changedAt = now; }
      ref.at = now;
      const stuck = (now - (ref.changedAt || now)) / 1000;
      if (stuck >= this.th.stallMin * 60) {
        P('network-stall', 'crit', `chain height has not advanced from ${h} for ${fmtDuration(stuck)} on any RPC endpoint`, { immediate: true });
      }
    } else if (eps.length) {
      const wrong = Object.values(statuses).find((x) => x.nettype && x.nettype !== net);
      P('rpc', 'crit', wrong ? `RPC endpoints are on ${wrong.nettype}, not ${net} — check Settings` : 'cannot reach any RPC endpoint — chain checks paused');
    } else {
      P('rpc', 'warn', 'no RPC endpoints configured (Settings → Networks)', { immediate: true });
    }
    const down = Object.values(statuses).filter((x) => !x.ok).length;
    if (heights.length && down > 0) P('rpc-partial', 'info', `${down} of ${eps.length} RPC endpoints unavailable`);
    return problems;
  }

  async maybeRefreshNetwork(net, now) {
    const every = (Number(this.store.settings.intervals.networkSnapshotSec) || 600) * 1000;
    const snap = this.snapshots[net];
    if (snap && now - snap.fetchedAt < every) return;
    if (!this.store.targets.some((t) => t.type === 'masternode' && netOf(t) === net)) return;
    try {
      this.snapshots[net] = await fetchNetworkSnapshot(this.pool(net));
      const { rewardQueue, ...summary } = this.snapshots[net];
      this.rt.networkSummaries[net] = summary;
    } catch (e) {
      this.log.warn(`[engine] ${net} snapshot failed: ${errMsg(e)}`);
    }
  }

  /** Find master nodes by operator/contributor wallet address or public IP. */
  async discover(query, nets = null) {
    const list = nets || NETWORKS.filter((n) => (this.store.settings.networks[n]?.rpcEndpoints || []).length);
    const tracked = new Set(this.store.targets.filter((t) => t.type === 'masternode').map((t) => `${netOf(t)}:${t.pubkey}`));
    const out = { matches: [], errors: {} };
    await Promise.all(list.map(async (net) => {
      try {
        const found = await discoverMasternodes(this.pool(net), query);
        for (const m of found) out.matches.push({ ...m, network: net, tracked: tracked.has(`${net}:${m.pubkey}`) });
      } catch (e) {
        out.errors[net] = errMsg(e);
      }
    }));
    out.matches.sort((a, b) => NETWORKS.indexOf(a.network) - NETWORKS.indexOf(b.network) || Number(b.active) - Number(a.active));
    return out;
  }

  // ---------------------------------------------------------------- checks

  async runCheck(target, ctx) {
    switch (target.type) {
      case 'daemon': return checkDaemon(target, ctx);
      case 'explorer':
      case 'http': return checkHttp(target, ctx);
      case 'tcp': return checkTcp(target, ctx);
      case 'server': return evaluateServer(target, this.rt.reports[target.id] || null, ctx);
      default: return { scope: 'partial', problems: [], events: [], data: {}, summary: `Unknown type ${target.type}` };
    }
  }

  /** One cycle at a time: whoever asks while one is running waits for that one. */
  runCycle() {
    this.cycle ??= this.cycleOnce().finally(() => { this.cycle = null; });
    return this.cycle;
  }

  async cycleOnce() {
    this.running = true;
    const started = Date.now();
    try {
      const now = Date.now();
      // After a suspend or a long stall no reports could arrive either: start waiting afresh.
      const gapSec = (now - (this.lastCycleDone || now)) / 1000;
      if (gapSec > (Number(this.store.settings.intervals.checkSec) || DEFAULT_CHECK_SEC) + this.th.agentStaleMin * 60) this.watchingSince = now;
      const nets = this.activeNetworks();
      const sysProblems = [];
      await Promise.all(nets.map(async (net) => {
        sysProblems.push(...await this.refreshReference(net, now));
        await this.maybeRefreshNetwork(net, now);
      }));
      const targets = [...this.store.targets];

      await Promise.all(nets.map(async (net) => {
        const mnTargets = targets.filter((t) => t.type === 'masternode' && netOf(t) === net);
        if (!mnTargets.length) return;
        const mnResults = await checkMasternodes(mnTargets, this.ctx(now, net));
        for (const t of mnTargets) this.processResult(t, mnResults.get(t.id), now);
        if ([...mnResults.values()].every((r) => r.scope === 'partial')) {
          const err = [...mnResults.values()][0]?.error;
          sysProblems.push({ key: `${net}:mn-query`, severity: 'crit', message: `${NET_LABEL[net]}: master node query failed — ${err || 'unknown error'}` });
        }
      }));

      const others = targets.filter((t) => t.type !== 'masternode');
      await mapLimit(others, 8, async (t) => {
        // Agent reports are evaluated when they arrive; the cycle only catches silence.
        if (t.type === 'server') {
          if (!this.isSilent(t, now) && this.rt.reports[t.id]) return;
        }
        let r;
        try {
          r = await this.runCheck(t, this.ctx(now, netOf(t)));
        } catch (e) {
          r = { scope: 'partial', problems: [], events: [], data: {}, summary: 'Check error', error: errMsg(e) };
        }
        this.processResult(t, r, now);
      });

      // Drop state of networks no longer polled.
      for (const n of Object.keys(this.rt.refs)) if (!nets.includes(n)) { delete this.rt.refs[n]; delete this.rt.networkSummaries[n]; delete this.snapshots[n]; }

      const saveErr = Object.values(this.store.saveErrors)[0];
      if (saveErr) sysProblems.push({ key: 'storage', severity: 'crit', immediate: true, message: `Monitor cannot save its data — ${saveErr}` });

      this.processResult(SYSTEM_TARGET, { scope: 'full', problems: sysProblems, events: [], data: {}, summary: '' }, now);
      this.processPendingNotifications(now);
      this.processReminders(now);
      this.maybeSendSummary(now);
      this.lastCycleDone = Date.now();
      this.rt.lastCycle = { at: now, ms: Date.now() - started, networks: nets };
      await this.flushOutbox();
      this.store.saveState();
      this.onUpdate();
      if (this.heartbeatUrl) {
        httpRequest(this.heartbeatUrl, { timeoutMs: 10000 }).catch((e) => this.log.warn(`[engine] heartbeat failed: ${errMsg(e)}`));
      }
    } finally {
      this.running = false;
    }
  }

  /** True when the agent has been quiet too long, not counting time the monitor itself was down. */
  isSilent(t, now) {
    const rep = this.rt.reports[t.id];
    if (!rep) return false;
    return (now - Math.max(rep.receivedAt, this.watchingSince)) / 1000 > silentAfterSec(rep, this.th);
  }

  /** Check one target immediately (button in the UI). */
  async checkTarget(id) {
    const t = this.store.getTarget(id);
    if (!t) return null;
    const now = Date.now();
    const net = netOf(t);
    // An agent pushes its reports; re-reading the last one adds nothing (and would zero the rates).
    if (t.type === 'server' && this.rt.reports[id] && this.rt.results[id] && !this.isSilent(t, now)) return this.rt.results[id];
    if (['masternode', 'daemon', 'explorer'].includes(t.type) && this.rt.refs[net]?.height == null) {
      await this.refreshReference(net, now); // first target on a new network
    }
    const ctx = this.ctx(now, net);
    ctx.forcePortProbe = true; // asked for by a person, for this one node: test its ports now, whenever they were last tested
    const r = t.type === 'masternode' ? (await checkMasternodes([t], ctx)).get(t.id) : await this.runCheck(t, ctx);
    this.processResult(t, r, now);
    await this.flushOutbox();
    this.store.saveState();
    this.onUpdate();
    return this.rt.results[t.id];
  }

  /** Store and evaluate an agent report. Throws (and keeps the last good one) when it is unusable. */
  ingestReport(target, body) {
    const now = Date.now();
    const report = { receivedAt: now, body: sanitizeReport(body) };
    const r = evaluateServer(target, report, this.ctx(now, 'mainnet'));
    this.rt.reports[target.id] = report;
    this.processResult(target, r, now);
    this.flushOutbox().then(() => this.onUpdate());
    this.store.saveState();
  }

  // ---------------------------------------------------------------- alerts

  processResult(target, r, now) {
    if (!r) return;
    // Deleted while its check was running: recording it would leave an alert nobody can clear.
    if (target.id !== SYSTEM_ID && this.store.getTarget(target.id) !== target) return;
    const problems = r.problems || [];
    const scope = r.scope || 'full';
    const suppressed = this.isSuppressed(target, now);
    const seen = new Set();
    const prefix = `${target.id}:`;

    for (const p of problems) {
      const id = prefix + p.key;
      seen.add(id);
      const a = this.store.alerts[id];
      if (a) {
        a.message = p.message;
        a.lastSeen = now;
        a.targetName = target.name;
        if ((SEV[p.severity] ?? 0) > (SEV[a.severity] ?? 0)) {
          a.severity = p.severity;
          a.acked = false;
          a.snoozedUntil = null;
          this.store.addEvent({ type: 'escalate', targetId: target.id, targetName: target.name, severity: p.severity, message: p.message, alertId: id });
          a.notifiedAt = null; // re-deliver at the new severity
          if (!suppressed) this.queueAlertNotification(a, 'escalate', now);
        } else if (p.severity !== a.severity) {
          a.severity = p.severity;
        }
        continue;
      }
      const count = (this.pending.get(id) || 0) + 1;
      const need = p.immediate ? 1 : Math.max(1, Number(this.th.failuresBeforeAlert) || 1);
      if (count < need) {
        this.pending.set(id, count);
        continue;
      }
      this.pending.delete(id);
      const alert = {
        id, targetId: target.id, targetName: target.name, targetType: target.type, key: p.key,
        severity: p.severity, message: p.message, since: now, lastSeen: now,
        acked: false, notifiedAt: null, lastNotifiedAt: null, notifyCount: 0,
      };
      this.store.alerts[id] = alert;
      this.store.addEvent({ type: 'fire', targetId: target.id, targetName: target.name, severity: p.severity, message: p.message, alertId: id });
      if (!suppressed) this.queueAlertNotification(alert, 'fire', now);
    }

    if (scope === 'full') {
      for (const id of [...this.pending.keys()]) {
        if (id.startsWith(prefix) && !seen.has(id)) this.pending.delete(id);
      }
      for (const a of Object.values(this.store.alerts)) {
        if (a.targetId !== target.id || seen.has(a.id)) continue;
        delete this.store.alerts[a.id];
        if (target.id !== SYSTEM_ID) recordIncident(this.store, a, now);
        const lasted = fmtDuration((now - a.since) / 1000);
        this.store.addEvent({ type: 'resolve', targetId: target.id, targetName: target.name, severity: 'ok', message: `Resolved after ${lasted}: ${a.message}`, alertId: a.id });
        if ((a.notifiedAt != null || this.inFlight.has(a.id)) && this.store.settings.notify.notifyRecovery && !suppressed) {
          this.outbox.push({
            title: `${target.name} recovered`,
            body: `${a.message} — resolved after ${lasted}`,
            severity: 'ok', kind: 'resolve',
            // Recoveries pass the severity gate of the alert they close.
            gateSeverity: a.severity,
            url: `#/t/${target.id}`, tag: a.id, alertId: a.id, targetId: target.id,
          });
        }
      }
    }

    for (const ev of r.events || []) {
      this.store.addEvent({ type: ev.kind || 'event', targetId: target.id, targetName: target.name, severity: ev.severity || 'info', message: ev.message });
      if (ev.kind === 'reward') recordReward(this.store, target.id, now);
      const allowed = ev.kind !== 'reward' || this.store.settings.notify.notifyRewards;
      if (allowed && !suppressed) {
        this.outbox.push({
          title: ev.kind === 'reward' ? `${target.name}: reward received` : `${target.name}`,
          body: ev.message, severity: ev.severity || 'info', kind: 'event',
          url: `#/t/${target.id}`, tag: `${target.id}:ev:${ev.kind}`, targetId: target.id,
          gateSeverity: ev.kind === 'reward' ? 'warn' : undefined,
        });
      }
    }

    const status = statusOf(problems, scope);
    this.rt.results[target.id] = {
      status,
      summary: r.summary || '',
      problems,
      data: r.data || {},
      scope,
      error: r.error || null,
      checkedAt: now,
    };
    if (target.id === SYSTEM_ID) return;
    this.recordHistory(target.id, status, now);
    // Planned maintenance doesn't count against long-term uptime.
    if (status !== 'unknown' && !maintenanceEnd(target, now)) recordDay(this.store, target.id, status !== 'crit', now);
    if (scope === 'full') recordMetrics(this.store, target, r.data, now);
  }

  queueAlertNotification(a, kind, now) {
    const label = SEV_LABEL[a.severity] || a.severity;
    const title = kind === 'escalate' ? `${a.targetName} escalated to ${label}`
      : kind === 'remind' ? `${a.targetName} still ${label} (${fmtDuration((now - a.since) / 1000)})`
        : `${a.targetName} ${label}`;
    this.outbox.push({
      title, body: a.message, severity: a.severity, kind,
      url: `#/t/${a.targetId}`, tag: a.id, alertId: a.id, targetId: a.targetId,
      onDelivered: () => {
        a.notifiedAt = a.notifiedAt ?? now;
        a.lastNotifiedAt = now;
        a.notifyCount = (a.notifyCount || 0) + 1;
      },
    });
  }

  /** Alerts held back by pause / quiet hours / maintenance get sent once allowed. */
  processPendingNotifications(now) {
    for (const a of Object.values(this.store.alerts)) {
      if (a.notifiedAt != null || a.acked) continue;
      if (this.inFlight.has(a.id) || this.outbox.some((m) => m.alertId === a.id)) continue;
      const target = a.targetId === SYSTEM_ID ? SYSTEM_TARGET : this.store.getTarget(a.targetId);
      if (this.isSuppressed(target, now)) continue;
      if (!this.notifier.shouldDeliver({ severity: a.severity }, now).ok) continue;
      this.queueAlertNotification(a, 'fire', now);
    }
  }

  processReminders(now) {
    for (const a of Object.values(this.store.alerts)) {
      if (!a.snoozedUntil || a.snoozedUntil > now) continue;
      const target = a.targetId === SYSTEM_ID ? SYSTEM_TARGET : this.store.getTarget(a.targetId);
      if (this.isSuppressed(target, now) || this.inFlight.has(a.id)) continue;
      a.snoozedUntil = null;
      a.acked = false;
      a.lastNotifiedAt = now; // the regular reminder starts over
      this.queueAlertNotification(a, 'remind', now);
    }
    const every = Number(this.th.remindEveryMin) || 0;
    if (!every) return;
    for (const a of Object.values(this.store.alerts)) {
      if (a.severity !== 'crit' || a.acked || a.lastNotifiedAt == null) continue;
      if (now - a.lastNotifiedAt < every * 60000 || this.inFlight.has(a.id)) continue;
      const target = a.targetId === SYSTEM_ID ? SYSTEM_TARGET : this.store.getTarget(a.targetId);
      if (this.isSuppressed(target, now)) continue;
      this.queueAlertNotification(a, 'remind', now);
    }
  }

  /** Once a day at the chosen time; skipped (not sent late) if the monitor was off then. */
  maybeSendSummary(now) {
    const cfg = this.store.settings.notify.dailySummary;
    const today = dayKey(now);
    if (!cfg.enabled || this.rt.lastSummary === today) return;
    const [h, m] = cfg.time.split(':').map(Number);
    const d = new Date(now);
    const late = now - new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime();
    if (late < 0 || late > 3600000) return;
    this.rt.lastSummary = today;
    this.outbox.push(this.summaryMessage(now));
  }

  summaryMessage(now) {
    const since = now - 86400000;
    const c = { ok: 0, warn: 0, crit: 0, unknown: 0 };
    for (const t of this.store.targets) {
      const s = this.rt.results[t.id]?.status || 'unknown';
      c[s === 'info' ? 'ok' : s]++;
    }
    const worst = this.store.targets.map((t) => [t, this.uptime(t.id, since)]).filter(([, u]) => u != null && u < 0.9999).sort((a, b) => a[1] - b[1]).slice(0, 5);
    const rewards = this.store.events.filter((e) => e.type === 'reward' && e.ts >= since).length;
    const incidents = buildReport(this.store, 2, now).incidents.filter((i) => i.severity === 'crit' && (i.end ?? now) >= since).length;
    const open = Object.values(this.store.alerts).filter((a) => a.severity !== 'info');
    return {
      title: c.crit ? `Daily summary: ${c.crit} critical` : c.warn ? `Daily summary: ${c.warn} warning` : 'Daily summary: all good',
      body: [
        `${c.ok} healthy · ${c.warn} warning · ${c.crit} critical${c.unknown ? ` · ${c.unknown} unknown` : ''}`,
        `Last 24 h: ${incidents} critical incident(s), ${rewards} block reward(s)`,
        ...worst.map(([t, u]) => `• ${t.name}: ${(u * 100).toFixed(1)}% uptime`),
        open.length ? `${open.length} open alert(s)` : null,
      ].filter(Boolean).join('\n'),
      severity: c.crit ? 'crit' : c.warn ? 'warn' : 'ok', kind: 'summary', always: true, url: '#/reports', tag: 'summary',
    };
  }

  /**
   * Deliver everything queued. Many messages at once (an outage, a restarted network)
   * become one digest per kind, so chat rate limits don't swallow the important ones
   * and the check cycle isn't held up.
   */
  async flushOutbox() {
    const paused = this.store.settings.notify.pausedUntil > Date.now();
    const batch = this.outbox.splice(0).filter((msg) => (msg.always ? !paused :
      this.notifier.shouldDeliver(msg.gateSeverity ? { ...msg, severity: msg.gateSeverity } : msg).ok));
    const single = batch.filter((m) => m.kind === 'summary');
    const groups = { problem: [], resolve: [], event: [] };
    for (const m of batch) if (m.kind !== 'summary') (groups[m.kind] || groups.problem).push(m);
    const messages = Object.entries(groups).flatMap(([kind, list]) => (list.length > DIGEST_ABOVE ? [digest(kind, list)] : list)).concat(single);
    // Register before the first await so a parallel flush sees every message.
    const jobs = messages.map((msg) => {
      const ids = msg.alertIds || (msg.alertId ? [msg.alertId] : []);
      const before = ids.map((id) => this.inFlight.get(id)).filter(Boolean);
      let finish;
      const done = new Promise((r) => { finish = r; });
      for (const id of ids) this.inFlight.set(id, done);
      return { msg, ids, before, done, finish };
    });
    await mapLimit(jobs, SEND_CONCURRENCY, async ({ msg, ids, before, done, finish }) => {
      try {
        await Promise.all(before); // keep "fired" ahead of "recovered" for the same alert
        const res = await this.notifier.send({ ...msg, force: true });
        if (res.delivered && msg.onDelivered) msg.onDelivered();
      } catch (e) {
        this.log.warn(`[engine] notify failed: ${errMsg(e)}`);
      } finally {
        for (const id of ids) if (this.inFlight.get(id) === done) this.inFlight.delete(id);
        finish();
      }
    });
  }

  /** Acknowledge; with `snoozeMin` the alert comes back after that time if it is still a problem. */
  ack(id, by = 'dashboard', snoozeMin = 0) {
    const a = Object.hasOwn(this.store.alerts, id) ? this.store.alerts[id] : null;
    if (!a || (a.acked && !snoozeMin)) return !!a;
    a.acked = true;
    a.snoozedUntil = snoozeMin ? Date.now() + snoozeMin * 60000 : null;
    a.ackedAt = Date.now();
    this.store.addEvent({ type: 'ack', targetId: a.targetId, targetName: a.targetName, severity: a.severity, message: `${snoozeMin ? `Snoozed for ${fmtDuration(snoozeMin * 60)}` : 'Acknowledged'} via ${by}: ${a.message}`, alertId: id });
    this.store.saveState();
    this.onUpdate();
    return true;
  }

  ackAll(by = 'dashboard') {
    let n = 0;
    for (const a of Object.values(this.store.alerts)) {
      if (!a.acked) { this.ack(a.id, by); n++; }
    }
    return n;
  }

  removeTargetState(id) {
    for (const a of Object.values(this.store.alerts)) if (a.targetId === id) delete this.store.alerts[a.id];
    for (const k of [...this.pending.keys()]) if (k.startsWith(`${id}:`)) this.pending.delete(k);
    delete this.rt.results[id];
    delete this.rt.tracks[id];
    delete this.rt.reports[id];
    delete this.store.history[id];
    delete this.store.daily[id];
    delete this.store.metrics[id];
    this.store.incidents = this.store.incidents.filter((i) => i.targetId !== id);
    this.store.saveState();
  }

  // ---------------------------------------------------------------- history

  recordHistory(id, status, now) {
    const code = STATUS_CODE[status] ?? -1;
    const start = Math.floor(now / BUCKET_MS) * BUCKET_MS;
    const h = (this.store.history[id] = this.store.history[id] || []);
    let last = h[h.length - 1];
    if (!last || last[0] !== start) {
      last = [start, code, 0, 0];
      h.push(last);
      if (h.length > HISTORY_BUCKETS) h.splice(0, h.length - HISTORY_BUCKETS);
    }
    last[1] = Math.max(last[1], code);
    if (code >= 0 && code < STATUS_CODE.crit) last[2]++; // a warning is not downtime
    if (code >= 0) last[3]++;
  }

  uptime(id, sinceMs) {
    const h = this.store.history[id] || [];
    let ok = 0;
    let total = 0;
    for (const [t, , o, n] of h) if (t + BUCKET_MS > sinceMs) { ok += o; total += n; }
    return total ? ok / total : null;
  }

  // ---------------------------------------------------------------- chat bots

  /** What the chat bots can ask and do; one implementation, formatted per platform. */
  chatHandlers(platform = 'telegram') {
    const f = CHAT[platform];
    const counts = () => {
      const c = { ok: 0, info: 0, warn: 0, crit: 0, unknown: 0 };
      for (const t of this.store.targets) c[this.rt.results[t.id]?.status || 'unknown']++;
      return c;
    };
    const alertLines = () => Object.values(this.store.alerts)
      .sort((a, b) => (SEV[b.severity] - SEV[a.severity]) || a.since - b.since)
      // Cut before escaping, so no entity or tag is ever cut in half.
      .map((a) => `${{ crit: '🔴', warn: '🟠', info: '🔵' }[a.severity] || '•'} ${f.b(f.esc(clip(String(a.targetName), 60)))}: ${f.esc(clip(String(a.message), 300))}${a.acked ? ` ${f.i('(ack)')}` : ''}`);
    return {
      status: () => {
        const c = counts();
        const paused = this.store.settings.notify.pausedUntil > Date.now();
        const lines = [
          `${f.b('Beldex Ops Monitor')}${paused ? ` — ${f.i('notifications paused')}` : ''}`,
          `🟢 ${c.ok + c.info}  🟠 ${c.warn}  🔴 ${c.crit}${c.unknown ? `  ⚪ ${c.unknown}` : ''}  (${this.store.targets.length} targets)`,
          ...Object.entries(this.rt.refs).map(([n, r]) => {
            const sum = this.rt.networkSummaries[n];
            return `${NET_LABEL[n]}: height ${r.height?.toLocaleString() ?? '—'}${sum ? ` · ${sum.active.toLocaleString()} active MNs` : ''}`;
          }),
        ];
        const al = alertLines();
        if (al.length) lines.push('', ...fitLines(al, CHAT_ROOM - lines.join('\n').length, 15));
        return lines.join('\n');
      },
      alerts: () => {
        const al = alertLines();
        return al.length ? fitLines(al, CHAT_ROOM, 30).join('\n') : '✅ No open alerts';
      },
      ackAll: () => `Acknowledged ${this.ackAll(platform)} alert(s)`,
      /** One alert, as the buttons under a message do. False when it is no longer open. */
      ack: (id, snoozeMin = 0) => this.ack(id, platform, snoozeMin),
      pause: (min) => {
        const m = Math.min(Math.max(1, Math.round(min)), 7 * 24 * 60);
        this.store.settings.notify.pausedUntil = Date.now() + m * 60000;
        this.store.saveConfig();
        this.store.addEvent({ type: 'system', targetId: SYSTEM_ID, targetName: 'Monitor', severity: 'info', message: `Notifications paused for ${fmtDuration(m * 60)} via ${f.label}` });
        this.onUpdate();
        return `⏸ Notifications paused for ${fmtDuration(m * 60)}`;
      },
      resume: () => {
        this.store.settings.notify.pausedUntil = 0;
        this.store.saveConfig();
        this.onUpdate();
        return '▶️ Notifications resumed';
      },
      checkNow: () => this.runCycle(),
      /** `cmd` turns a command name into what the user types on that platform. */
      help: (cmd = (c) => `/${c}`) => [
        f.b('Beldex Ops Monitor'),
        ...[['status', 'overview'], ['alerts', 'open alerts'], ['ack', 'acknowledge all'], ['pause [min]', 'pause notifications'], ['resume', 'resume'], ['check', 'run checks now']]
          .map(([c, what]) => `${cmd(c)} — ${what}`),
      ].join('\n'),
    };
  }

  telegramHandlers() {
    return this.chatHandlers('telegram');
  }
}
