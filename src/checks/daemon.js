import { rpcCall } from '../rpc.js';
import { errMsg, fmtDuration } from '../util.js';

/**
 * Evaluate a get_info result. Used for remote daemon targets and for the
 * local beldexd reported by an agent (which sees the admin-only fields).
 *
 * `track` is a mutable per-daemon object used for stall detection:
 *   { height, changedAt }
 */
export function evaluateDaemonInfo(info, { refHeight, now, th, network, track, keyPrefix = '', label = 'beldexd' }) {
  const problems = [];
  const p = (key, severity, message, extra = {}) => problems.push({ key: keyPrefix + key, severity, message, ...extra });
  const height = Number(info.height) || 0;

  const data = {
    height,
    targetHeight: info.target_height ?? null,
    nettype: info.nettype || (info.mainnet ? 'mainnet' : null),
    version: info.version || null,
    statusLine: info.status_line || null,
    offline: !!info.offline,
    outgoing: info.outgoing_connections_count ?? null,
    incoming: info.incoming_connections_count ?? null,
    freeSpace: info.free_space ?? null,
    dbSize: info.database_size ?? null,
    startTime: info.start_time ?? null,
    masterNode: info.master_node ?? null,
    lastStoragePing: info.last_storage_server_ping ?? null,
    lastBelnetPing: info.last_belnet_ping ?? null,
    txPool: info.tx_pool_size ?? null,
    lag: refHeight ? Math.max(0, refHeight - height) : null,
  };

  if (data.offline) p('offline', 'crit', `${label} reports it is offline`);
  if (network && data.nettype && data.nettype !== network) {
    p('nettype', 'warn', `${label} is on ${data.nettype}, expected ${network}`);
  }

  if (data.lag != null) {
    if (data.lag >= th.heightLagCrit) p('lag', 'crit', `${label} is ${data.lag} blocks behind the network (${height} vs ${refHeight})`);
    else if (data.lag >= th.heightLagWarn) p('lag', 'warn', `${label} is ${data.lag} blocks behind the network`);
  }

  if (track) {
    if (track.height !== height) {
      track.height = height;
      track.changedAt = now;
    }
    const stuckFor = (now - (track.changedAt || now)) / 1000;
    const othersMoved = refHeight == null || refHeight > height;
    if (stuckFor >= th.stallMin * 60 && othersMoved) {
      p('stalled', 'crit', `${label} height stuck at ${height} for ${fmtDuration(stuckFor)}`, { immediate: true });
    }
  }

  if (data.outgoing != null && data.outgoing + (data.incoming || 0) < th.peerWarnMin) {
    p('peers', 'warn', `${label} has only ${data.outgoing} outgoing / ${data.incoming ?? 0} incoming peers`);
  }

  if (data.freeSpace != null) {
    const gb = data.freeSpace / 1e9;
    if (gb < 3) p('free-space', 'crit', `${label} data disk nearly full: ${gb.toFixed(1)} GB free`);
    else if (gb < 10) p('free-space', 'warn', `${label} data disk low: ${gb.toFixed(1)} GB free`);
  }

  // Admin-only: master node companions must ping beldexd regularly.
  if (data.masterNode) {
    const nowSec = Math.floor(now / 1000);
    const limit = th.servicePingStaleMin * 60;
    for (const [field, key, name] of [['lastStoragePing', 'ss-ping', 'Storage server'], ['lastBelnetPing', 'belnet-ping', 'BelNet']]) {
      const ts = data[field];
      if (ts == null) continue;
      if (ts === 0) p(key, 'crit', `${name} has never pinged ${label} — it is not running or cannot reach the daemon`);
      else if (nowSec - ts > limit) p(key, 'crit', `${name} last pinged ${label} ${fmtDuration(nowSec - ts)} ago`);
    }
  }

  return { problems, data };
}

export async function checkDaemon(target, ctx) {
  const track = ctx.track(target.id);
  try {
    const { result, ms } = await rpcCall(target.url, 'get_info', undefined, { timeoutMs: 8000 });
    const { problems, data } = evaluateDaemonInfo(result, {
      refHeight: ctx.refHeight,
      now: ctx.now,
      th: ctx.th,
      network: ctx.net,
      track,
      label: 'Daemon',
    });
    data.ms = ms;
    const summary = `Height ${data.height.toLocaleString()}`
      + (data.lag != null ? (data.lag === 0 ? ' · synced' : ` · ${data.lag} behind`) : '')
      + (data.outgoing != null ? ` · ${data.outgoing + (data.incoming || 0)} peers` : '')
      + ` · ${ms} ms`;
    return { scope: 'full', problems, events: [], data, summary };
  } catch (e) {
    return {
      scope: 'full',
      problems: [{ key: 'unreachable', severity: 'crit', message: `RPC not responding — ${errMsg(e)}` }],
      events: [],
      data: { error: errMsg(e) },
      summary: 'Unreachable',
    };
  }
}
