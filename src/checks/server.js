import { evaluateDaemonInfo } from './daemon.js';
import { fmtDuration, redactUrl } from '../util.js';

// ------------------------------------------------------------------ report schema

const ROLES = ['masternode', 'exitnode', 'explorer', 'server'];
const NAME = 120;
const MESSAGE = 300;
const LIMITS = { disks: 64, services: 200, containers: 100, beldexd: 16, http: 50 };

class ReportError extends Error {}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** Finite number (numeric strings are accepted), else null. */
function num(v) {
  if (typeof v === 'string' && v.trim() !== '') v = Number(v);
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
const nonNeg = (v) => { const n = num(v); return n != null && n >= 0 ? n : null; };
function bool(v) {
  if (v === true || v === 1 || v === 'true') return true;
  if (v === false || v === 0 || v === 'false') return false;
  return null;
}
/**
 * Printable text of at most `max` characters, else null. An address inside it loses its
 * `user:password@` (before the text is cut, so no half of a password is left behind): a
 * check's name is often its URL, and an error message often quotes one.
 */
function text(v, max) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = redactUrl(String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ')).trim();
  return s ? s.slice(0, max) : null;
}
/** Copy of `o` without the fields that are null (keeps stored reports small). */
function compact(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));
}
function section(body, key, kind) {
  const v = body[key];
  if (v == null) return null;
  if (kind === 'list' ? !Array.isArray(v) : !isObj(v)) throw new ReportError(`${key} must be ${kind === 'list' ? 'a list' : 'an object'}`);
  return v;
}
/**
 * Entries of a list section as [entry, name, index]. Each must be an object, and have the
 * text field that names it when `nameField` is given.
 */
function entries(parent, key, nameField = null) {
  const list = section(parent, key, 'list');
  if (!list) return null;
  return list.slice(0, LIMITS[key]).map((e, i) => {
    if (!isObj(e)) throw new ReportError(`${key}[${i}] must be an object`);
    const name = nameField ? text(e[nameField], NAME) : null;
    if (nameField && name == null) throw new ReportError(`${key}[${i}].${nameField} is missing`);
    return [e, name, i];
  });
}

const INFO_NUMBERS = ['height', 'target_height', 'outgoing_connections_count', 'incoming_connections_count', 'free_space',
  'database_size', 'start_time', 'last_storage_server_ping', 'last_belnet_ping', 'tx_pool_size'];

function cleanHost(h) {
  const load = Array.isArray(h.load) && h.load.length >= 3 ? h.load.slice(0, 3).map(nonNeg) : null;
  const mem = isObj(h.mem) ? { total: nonNeg(h.mem.total), available: nonNeg(h.mem.available), swap_total: nonNeg(h.mem.swap_total), swap_free: nonNeg(h.mem.swap_free) } : null;
  const disks = (entries(h, 'disks', 'mount') || []).map(([d, mount]) => {
    const total = nonNeg(d.total); const used = nonNeg(d.used); const free = nonNeg(d.free);
    let pct = num(d.pct);
    if (pct == null && used != null && free != null && used + free > 0) pct = Math.round((1000 * used) / (used + free)) / 10;
    return pct == null ? null : compact({ mount, total, used, free, pct: Math.min(100, Math.max(0, pct)) });
  }).filter(Boolean); // a disk without a usable fill level tells us nothing
  const net = isObj(h.net) && text(h.net.iface, 32) ? compact({ iface: text(h.net.iface, 32), rx_bytes: nonNeg(h.net.rx_bytes), tx_bytes: nonNeg(h.net.tx_bytes) }) : null;
  const cpus = nonNeg(h.cpus);
  return compact({
    hostname: text(h.hostname, NAME),
    os: text(h.os, NAME),
    kernel: text(h.kernel, NAME),
    uptime_sec: nonNeg(h.uptime_sec),
    cpus: cpus ? Math.round(cpus) : null,
    load: load && load.every((x) => x != null) ? load : null,
    mem: mem && mem.total > 0 && mem.available != null ? compact(mem) : null,
    disks: Array.isArray(h.disks) ? disks : null,
    net,
    ntp_synced: bool(h.ntp_synced),
    reboot_required: bool(h.reboot_required),
  });
}

function cleanDaemon(d, rpc) {
  const out = { rpc, ok: bool(d.ok) === true };
  const error = text(d.error, MESSAGE);
  if (error) out.error = error;
  if (isObj(d.info)) {
    const i = d.info;
    out.info = compact({
      ...Object.fromEntries(INFO_NUMBERS.map((k) => [k, num(i[k])])),
      status: text(i.status, 40), nettype: text(i.nettype, 20), version: text(i.version, 40), status_line: text(i.status_line, MESSAGE),
      offline: bool(i.offline), mainnet: bool(i.mainnet), master_node: bool(i.master_node),
    });
  }
  if (isObj(d.mn)) {
    const pubkey = text(d.mn.pubkey, 64);
    out.mn = compact({
      pubkey: pubkey && /^[0-9a-f]{64}$/.test(pubkey) ? pubkey : null,
      active: bool(d.mn.active), funded: bool(d.mn.funded), registered: bool(d.mn.registered), error: text(d.mn.error, MESSAGE),
    });
  }
  return out;
}

function cleanBelnet(b) {
  return compact({
    dns_server: text(b.dns_server, NAME), exit: bool(b.exit), iface: text(b.iface, 32),
    dns_ok: bool(b.dns_ok), address: text(b.address, NAME), dns_ms: nonNeg(b.dns_ms), dns_error: text(b.dns_error, MESSAGE),
    iface_exists: bool(b.iface_exists), iface_up: bool(b.iface_up), rx_bytes: nonNeg(b.rx_bytes), tx_bytes: nonNeg(b.tx_bytes),
    ip_forward: bool(b.ip_forward),
  });
}

/**
 * An agent report reduced to the fields and types the agent (agent/beldex-agent.py) sends.
 * Reports come from other machines and end up in alerts, notifications and the dashboard,
 * so nothing is stored as received.
 *
 * Throws when the structure is wrong: a section of the wrong kind, or a list entry that is
 * not an object or has no name. Dropping such an entry could hide a failed service, and a
 * sender like that is broken or not our agent; the caller keeps the last good report.
 * Everything else is repaired quietly: numbers sent as text are converted, values of the
 * wrong type and unknown fields are left out, long text and long lists are cut, and
 * credentials are removed from every address, wherever in the text it stands. Sanitising
 * a sanitised report changes nothing.
 */
export function sanitizeReport(body) {
  if (!isObj(body)) throw new ReportError('report must be an object');
  const host = section(body, 'host', 'object');
  const belnet = section(body, 'belnet', 'object');
  const errors = section(body, 'errors', 'object');
  const interval = num(body.interval);
  const out = compact({
    agent_version: text(body.agent_version, 40),
    role: ROLES.includes(body.role) ? body.role : null,
    interval: interval != null && interval > 0 ? Math.min(86400, Math.max(10, Math.round(interval))) : null,
    time: nonNeg(body.time),
    errors: errors && Object.fromEntries(Object.entries(errors).slice(0, 16)
      .map(([k, v]) => [text(k, 40), text(v, MESSAGE)]).filter(([k, v]) => k && v && k !== '__proto__')),
    host: host && cleanHost(host),
    services: entries(body, 'services', 'name')?.map(([s, name]) => compact({
      name, state: text(s.state, 40) || 'unknown', sub: text(s.sub, 60), restarts: nonNeg(s.restarts),
    })),
    containers: entries(body, 'containers', 'name')?.map(([c, name]) => compact({
      name, status: text(c.status, 40), health: text(c.health, 40), restarts: nonNeg(c.restarts),
    })),
    beldexd: entries(body, 'beldexd', 'rpc')?.map(([d, rpc]) => cleanDaemon(d, rpc)),
    http: entries(body, 'http')?.map(([h, , i]) => compact({
      name: text(h.name, NAME) || text(h.url, NAME) || `check ${i + 1}`,
      url: text(h.url, MESSAGE),
      ok: bool(h.ok) === true, status: nonNeg(h.status), error: text(h.error, MESSAGE), ms: nonNeg(h.ms),
    })),
  });
  if (belnet) out.belnet = cleanBelnet(belnet);
  return out;
}

// ------------------------------------------------------------------ evaluation

function rate(cur, prev, dtSec) {
  if (cur == null || prev == null || !(dtSec > 0) || cur < prev) return null;
  return (cur - prev) / dtSec;
}

/** Seconds without a report before a server counts as silent (slow agents get 2.5 intervals). */
export function silentAfterSec(report, th) {
  const every = Number(report?.body?.interval) || 0;
  return Math.max(th.agentStaleMin * 60, Math.min(every, 3600) * 2.5);
}

/**
 * Evaluate the most recent agent report for a server target.
 * `report` is the stored report ({ receivedAt, body }) or null.
 * `track` is mutable per-target runtime used for rates and restart counts.
 */
export function evaluateServer(target, report, ctx) {
  const th = ctx.th;
  const now = ctx.now;
  if (!report) {
    return {
      scope: 'full',
      problems: [{ key: 'agent-missing', severity: 'info', immediate: true, message: 'No agent report yet — install the agent on this server' }],
      events: [],
      data: { waiting: true },
      summary: 'Waiting for agent',
    };
  }

  const ageSec = (now - report.receivedAt) / 1000;
  if (ageSec > silentAfterSec(report, th)) {
    return {
      scope: 'partial',
      problems: [{ key: 'agent-silent', severity: 'crit', immediate: true, message: `No report for ${fmtDuration(ageSec)} — server down, network issue or agent stopped` }],
      events: [],
      data: { ...ctx.prev(target.id), lastReportAgeSec: ageSec },
      summary: `Silent for ${fmtDuration(ageSec)}`,
    };
  }

  const b = report.body || {};
  const host = b.host || {};
  const problems = [];
  const events = [];
  const track = ctx.track(target.id);
  const P = (key, severity, message, extra) => problems.push({ key, severity, message, ...extra });

  // Resources
  const disks = Array.isArray(host.disks) ? host.disks : [];
  for (const d of disks) {
    if (d.pct >= th.diskCritPct) P(`disk:${d.mount}`, 'crit', `Disk ${d.mount} ${d.pct.toFixed(0)}% full${d.free != null ? ` (${(d.free / 1e9).toFixed(1)} GB free)` : ''}`);
    else if (d.pct >= th.diskWarnPct) P(`disk:${d.mount}`, 'warn', `Disk ${d.mount} ${d.pct.toFixed(0)}% full`);
  }
  let memPct = null;
  if (host.mem && host.mem.total) {
    memPct = 100 * (1 - host.mem.available / host.mem.total);
    if (memPct >= th.memWarnPct) P('memory', 'warn', `Memory ${memPct.toFixed(0)}% used`);
  }
  const load5 = Array.isArray(host.load) ? host.load[1] : null;
  if (load5 != null && host.cpus && load5 / host.cpus >= th.loadWarnPerCpu) {
    P('load', 'warn', `High load: ${load5.toFixed(2)} on ${host.cpus} CPUs`);
  }

  // Clock: master nodes are tested for time sync by the network.
  const skewSec = b.time ? b.time - report.receivedAt / 1000 : null;
  if (skewSec != null && Math.abs(skewSec) > th.clockSkewWarnSec) {
    P('clock', 'warn', `System clock off by ${skewSec.toFixed(0)}s — enable NTP (MN timesync tests may fail)`);
  }
  if (host.ntp_synced === false) P('ntp', 'warn', 'NTP is not synchronised');
  if (host.reboot_required) P('reboot-required', 'info', 'System reboot required (pending updates)');

  // systemd services
  const prevRestarts = track.restarts || {};
  const restarts = {};
  for (const s of Array.isArray(b.services) ? b.services : []) {
    if (s.state !== 'active') {
      P(`svc:${s.name}`, 'crit', `Service ${s.name} is ${s.state}${s.sub ? ` (${s.sub})` : ''}`);
    }
    if (Number.isFinite(s.restarts)) {
      restarts[s.name] = s.restarts;
      if (prevRestarts[s.name] != null && s.restarts > prevRestarts[s.name]) {
        events.push({ kind: 'restart', severity: 'warn', message: `Service ${s.name} restarted (${s.restarts - prevRestarts[s.name]}× since last report)` });
      }
    }
  }
  track.restarts = restarts;

  // Docker containers
  for (const c of Array.isArray(b.containers) ? b.containers : []) {
    if (c.status !== 'running') P(`ctr:${c.name}`, 'crit', `Container ${c.name} is ${c.status || 'missing'}`);
    else if (c.health === 'unhealthy') P(`ctr:${c.name}`, 'crit', `Container ${c.name} is unhealthy`);
  }

  // Local beldexd (admin RPC)
  const daemons = [];
  track.daemons = track.daemons || {};
  for (const d of Array.isArray(b.beldexd) ? b.beldexd : []) {
    const port = (() => { try { return new URL(d.rpc).port || 'rpc'; } catch { return 'rpc'; } })();
    const prefix = `beldexd:${port}:`;
    if (!d.ok) {
      P(`${prefix}down`, 'crit', `Local beldexd (${d.rpc}) not responding — ${d.error || 'no response'}`);
      daemons.push({ rpc: d.rpc, error: d.error || 'no response' });
      continue;
    }
    track.daemons[port] = track.daemons[port] || {};
    // Compare against the network this daemon says it is on (mainnet/testnet/devnet).
    const info = d.info || {};
    const net = info.nettype || (info.mainnet === false ? 'testnet' : 'mainnet');
    const ev = evaluateDaemonInfo(info, {
      refHeight: ctx.refFor ? ctx.refFor(net) : ctx.refHeight, now, th, network: null,
      track: track.daemons[port], keyPrefix: prefix, label: `beldexd:${port}`,
    });
    problems.push(...ev.problems);
    daemons.push({ rpc: d.rpc, ...ev.data, nettype: net, mn: d.mn || null });
  }

  // BelNet (exit node / MN router)
  let belnet = null;
  if (b.belnet) {
    const bn = b.belnet;
    const dt = track.lastReportAt ? (report.receivedAt - track.lastReportAt) / 1000 : null;
    belnet = {
      ...bn,
      rxRate: rate(bn.rx_bytes, track.belnetRx, dt),
      txRate: rate(bn.tx_bytes, track.belnetTx, dt),
    };
    track.belnetRx = bn.rx_bytes;
    track.belnetTx = bn.tx_bytes;
    if (bn.dns_ok === false) P('belnet-dns', 'crit', `BelNet not answering DNS on ${bn.dns_server || '127.3.2.1'} — ${bn.dns_error || 'router down?'}`);
    else if (bn.dns_ok && !bn.address) P('belnet-address', 'warn', 'BelNet DNS answered but returned no .bdx address');
    if (bn.iface) {
      if (bn.iface_exists === false) P('belnet-iface', 'crit', `Tunnel interface ${bn.iface} does not exist`);
      else if (bn.iface_up === false) P('belnet-iface', 'crit', `Tunnel interface ${bn.iface} is down`);
    }
    if (bn.exit && bn.ip_forward === false) P('ip-forward', 'crit', 'IP forwarding is disabled — exit traffic cannot be routed');
    if (track.belnetAddress && bn.address && track.belnetAddress !== bn.address) {
      events.push({ kind: 'change', severity: 'warn', message: `BelNet address changed ${track.belnetAddress} → ${bn.address}` });
    }
    if (bn.address) track.belnetAddress = bn.address;
  }

  // Local HTTP checks (e.g. explorer behind nginx)
  for (const h of Array.isArray(b.http) ? b.http : []) {
    if (!h.ok) P(`local-http:${h.name}`, 'crit', `Local check ${h.name} failed — ${h.error || `HTTP ${h.status}`}`);
  }

  const dtNet = track.lastReportAt ? (report.receivedAt - track.lastReportAt) / 1000 : null;
  const net = host.net ? {
    ...host.net,
    rxRate: rate(host.net.rx_bytes, track.netRx, dtNet),
    txRate: rate(host.net.tx_bytes, track.netTx, dtNet),
  } : null;
  if (host.net) { track.netRx = host.net.rx_bytes; track.netTx = host.net.tx_bytes; }
  track.lastReportAt = report.receivedAt;

  const data = {
    role: b.role || target.role || 'server',
    agentVersion: b.agent_version || null,
    lastReportAgeSec: ageSec,
    hostname: host.hostname || null,
    os: host.os || null,
    kernel: host.kernel || null,
    uptimeSec: host.uptime_sec ?? null,
    cpus: host.cpus ?? null,
    load: host.load || null,
    memPct,
    mem: host.mem || null,
    disks,
    net,
    skewSec,
    ntpSynced: host.ntp_synced ?? null,
    services: b.services || [],
    containers: b.containers || [],
    daemons,
    belnet,
    http: b.http || [],
    mnPubkeys: daemons.map((d) => d.mn && d.mn.pubkey).filter(Boolean),
    mnNodes: daemons.filter((d) => d.mn && d.mn.pubkey).map((d) => ({ pubkey: d.mn.pubkey, network: d.nettype })),
    nettypes: [...new Set(daemons.map((d) => d.nettype).filter(Boolean))],
  };

  const parts = [];
  if (memPct != null) parts.push(`mem ${memPct.toFixed(0)}%`);
  const worstDisk = disks.reduce((m, d) => Math.max(m, d.pct || 0), 0);
  if (disks.length) parts.push(`disk ${worstDisk.toFixed(0)}%`);
  if (load5 != null) parts.push(`load ${load5.toFixed(2)}`);
  if (belnet && belnet.address) parts.push('belnet ✓');
  const svcUp = data.services.filter((s) => s.state === 'active').length;
  if (data.services.length) parts.push(`${svcUp}/${data.services.length} services`);

  return { scope: 'full', problems, events, data, summary: parts.join(' · ') || 'Reporting' };
}
