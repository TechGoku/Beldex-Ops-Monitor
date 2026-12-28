import { evaluateDaemonInfo } from './daemon.js';
import { fmtDuration } from '../util.js';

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
    if (d.pct >= th.diskCritPct) P(`disk:${d.mount}`, 'crit', `Disk ${d.mount} ${d.pct.toFixed(0)}% full (${(d.free / 1e9).toFixed(1)} GB free)`);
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
