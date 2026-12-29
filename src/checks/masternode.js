import { atomicToBdx, cmpVersion, fmtDuration, verStr, errMsg, redactUrl, mapLimit } from '../util.js';
import { tcpProbe } from './tcp.js';

export const PUBKEY_RE = /^[0-9a-f]{64}$/;

const NETWORK_FIELDS = {
  master_node_pubkey: true,
  active: true,
  funded: true,
  master_node_version: true,
  storage_server_version: true,
  belnet_version: true,
  last_reward_block_height: true,
  last_reward_transaction_index: true,
};

function mode(values) {
  const counts = new Map();
  for (const v of values) if (v) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null;
  let n = 0;
  for (const [v, c] of counts) if (c > n) { best = v; n = c; }
  return best;
}

/**
 * Network-wide snapshot: size, majority versions and the reward queue.
 * Rewards go to the active node that has waited longest (lowest
 * last_reward_block_height, then tx index), so a node's position in that
 * order approximates the number of blocks until its next reward.
 */
export async function fetchNetworkSnapshot(pool) {
  const { result, endpoint } = await pool.call('get_master_nodes', { fields: NETWORK_FIELDS }, { timeoutMs: 30000, maxBytes: 32 * 1024 * 1024 });
  const states = result.master_node_states || [];
  const active = states.filter((s) => s.active && s.funded);
  const queue = [...active].sort((a, b) =>
    (a.last_reward_block_height - b.last_reward_block_height)
    || (a.last_reward_transaction_index - b.last_reward_transaction_index));
  const rewardQueue = new Map();
  queue.forEach((s, i) => rewardQueue.set(s.master_node_pubkey, { pos: i, lastReward: s.last_reward_block_height }));
  return {
    fetchedAt: Date.now(),
    endpoint: redactUrl(endpoint), // part of the state every signed-in user gets
    height: result.height,
    hardfork: result.hardfork ?? null,
    total: states.length,
    active: active.length,
    decommissioned: states.filter((s) => s.funded && !s.active).length,
    awaiting: states.filter((s) => !s.funded).length,
    majority: {
      node: mode(active.map((s) => verStr(s.master_node_version))),
      storage: mode(active.map((s) => verStr(s.storage_server_version))),
      belnet: mode(active.map((s) => verStr(s.belnet_version))),
    },
    rewardQueue,
  };
}

const DISCOVER_FIELDS = {
  master_node_pubkey: true,
  active: true,
  funded: true,
  operator_address: true,
  contributors: true,
  public_ip: true,
  total_contributed: true,
  staking_requirement: true,
  requested_unlock_height: true,
};

export const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/**
 * Master nodes matching a wallet address (as operator or contributor) or a public IPv4.
 * Returns [{ pubkey, active, funded, role, ip, stake, contributed, required, unlocking }].
 */
export async function discoverMasternodes(pool, query) {
  const q = String(query || '').trim();
  const byIp = IPV4_RE.test(q);
  if (!byIp && !/^[1-9A-HJ-NP-Za-km-z]{90,110}$/.test(q)) {
    throw new Error('Enter a Beldex wallet address or an IPv4 address');
  }
  const { result } = await pool.call('get_master_nodes', { fields: DISCOVER_FIELDS }, { timeoutMs: 45000, maxBytes: 64 * 1024 * 1024 });
  const out = [];
  for (const s of result.master_node_states || []) {
    let role = null;
    let stake = 0;
    if (byIp) {
      if (s.public_ip === q) role = 'host';
    } else {
      const mine = (s.contributors || []).filter((c) => c.address === q);
      stake = mine.reduce((sum, c) => sum + Number(c.amount || 0), 0);
      if (s.operator_address === q) role = 'operator';
      else if (mine.length) role = 'contributor';
    }
    if (!role) continue;
    out.push({
      pubkey: s.master_node_pubkey,
      active: !!s.active,
      funded: !!s.funded,
      role,
      ip: s.public_ip || null,
      stake: atomicToBdx(stake),
      contributed: atomicToBdx(s.total_contributed),
      required: atomicToBdx(s.staking_requirement),
      unlocking: !!s.requested_unlock_height,
    });
  }
  return out;
}

function shortAddr(a) {
  return a && a.length > 16 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a || '';
}

function votesSummary(v, isPairs) {
  if (!v || typeof v !== 'object') return null;
  const voted = Array.isArray(v.voted) ? v.voted : [];
  const missed = Array.isArray(v.missed) ? v.missed : [];
  const h = (x) => (isPairs && Array.isArray(x) ? x[0] : x);
  return {
    voted: voted.length,
    missed: missed.length,
    missedHeights: missed.map(h).filter((x) => Number.isFinite(x)).slice(-10),
  };
}

function testsPair(t) {
  return Array.isArray(t) && t.length === 2 ? { ok: Number(t[0]) || 0, fail: Number(t[1]) || 0 } : null;
}

/** Estimate blocks until the next reward for an active node. */
export function estimateNextReward(state, height, network) {
  if (!network || !network.rewardQueue || !state.active || !state.funded) return null;
  const entry = network.rewardQueue.get(state.master_node_pubkey);
  if (!entry) return null;
  const sinceSnapshot = Math.max(0, height - (network.height || height));
  if (state.last_reward_block_height > entry.lastReward) {
    // Rewarded after the snapshot: back of the queue.
    return Math.max(1, network.active - (height - state.last_reward_block_height));
  }
  return Math.max(1, entry.pos - sinceSnapshot + 1);
}

/**
 * Pure evaluation of one node's chain state. Returns { problems, events, data, summary }.
 * `prev` is the previous `data` for this target (or undefined).
 */
export function evaluateMasternode(state, { height, now, th, network, prev, blockTimeSec = 30 }) {
  const problems = [];
  const events = [];
  const nowSec = Math.floor(now / 1000);
  const blocksToTime = (b) => fmtDuration(b * blockTimeSec);

  const proofTs = Number(state.last_uptime_proof || 0);
  const proofAgeSec = proofTs > 0 ? Math.max(0, nowSec - proofTs) : null;
  const reasons = state.last_decomm_reasons || state.decomm_reasons || null;
  const contributors = (state.contributors || []).map((c) => ({
    address: c.address,
    short: shortAddr(c.address),
    amount: atomicToBdx(c.amount),
    reserved: atomicToBdx(c.reserved || 0),
  }));
  const required = atomicToBdx(state.staking_requirement);
  const contributed = atomicToBdx(state.total_contributed);
  const nextRewardBlocks = estimateNextReward(state, height, network);

  const data = {
    pubkey: state.master_node_pubkey,
    active: !!state.active,
    funded: !!state.funded,
    operator: state.operator_address || null,
    ip: state.public_ip || null,
    storagePort: state.storage_port ?? null,
    storageLmqPort: state.storage_lmq_port ?? null,
    quorumnetPort: state.quorumnet_port ?? null,
    versions: {
      node: verStr(state.master_node_version),
      storage: verStr(state.storage_server_version),
      belnet: verStr(state.belnet_version),
    },
    lastProof: proofTs || null,
    proofAgeSec,
    storageReachable: typeof state.storage_server_reachable === 'boolean' ? state.storage_server_reachable : null,
    belnetReachable: typeof state.belnet_reachable === 'boolean' ? state.belnet_reachable : null,
    checkpointVotes: votesSummary(state.checkpoint_votes, false),
    posVotes: votesSummary(state.POS_votes, true),
    quorumnetTests: testsPair(state.quorumnet_tests),
    timesyncTests: testsPair(state.timesync_tests),
    decommissionCount: state.decommission_count ?? 0,
    earnedDowntimeBlocks: state.earned_downtime_blocks ?? 0,
    lastDecommReasons: reasons,
    lastRewardHeight: state.last_reward_block_height || 0,
    blocksSinceReward: state.last_reward_block_height ? Math.max(0, height - state.last_reward_block_height) : null,
    nextRewardBlocks,
    registrationHeight: state.registration_height ?? null,
    stateHeight: state.state_height ?? null,
    unlockHeight: state.requested_unlock_height || 0,
    stake: { required, contributed, reserved: atomicToBdx(state.total_reserved || 0), contributors },
    swarm: state.swarm || null,
    height,
  };

  if (!state.funded) {
    problems.push({
      key: 'awaiting-contributions', severity: 'info', immediate: true,
      message: `Awaiting contributions: ${contributed.toLocaleString()} / ${required.toLocaleString()} BDX staked`,
    });
  } else if (!state.active) {
    const why = reasons ? [...(reasons.all || []), ...(reasons.some || [])] : [];
    const left = state.earned_downtime_blocks || 0;
    problems.push({
      key: 'decommissioned', severity: 'crit', immediate: true,
      message: `Decommissioned${why.length ? ` (reason: ${why.join(', ')})` : ''}. `
        + `Deregistration in ~${left} blocks (~${blocksToTime(left)}) unless it recovers.`,
    });
  } else {
    if (proofAgeSec == null) {
      problems.push({ key: 'uptime-proof', severity: 'warn', message: 'No uptime proof received from this node yet' });
    } else if (proofAgeSec >= th.proofCritMin * 60) {
      problems.push({ key: 'uptime-proof', severity: 'crit', message: `Last uptime proof ${fmtDuration(proofAgeSec)} ago — network will treat the node as down` });
    } else if (proofAgeSec >= th.proofWarnMin * 60) {
      problems.push({ key: 'uptime-proof', severity: 'warn', message: `Last uptime proof ${fmtDuration(proofAgeSec)} ago (expected ${th.proofEvery || 'hourly'})` });
    }

    if (state.storage_server_reachable === false) {
      const since = state.storage_server_first_unreachable;
      problems.push({ key: 'storage-unreachable', severity: 'crit', message: `Storage server failing reachability tests${since ? ` since ${fmtDuration(nowSec - since)} ago` : ''}` });
    }
    if (state.belnet_reachable === false) {
      const since = state.belnet_first_unreachable;
      problems.push({ key: 'belnet-unreachable', severity: 'crit', message: `BelNet router failing reachability tests${since ? ` since ${fmtDuration(nowSec - since)} ago` : ''}` });
    }

    const cp = data.checkpointVotes;
    if (cp && cp.missed >= th.missedVotesWarn) {
      problems.push({ key: 'checkpoint-votes', severity: 'warn', message: `Missed ${cp.missed} of last ${cp.missed + cp.voted} checkpoint votes` });
    }
    const pv = data.posVotes;
    if (pv && pv.missed >= th.missedVotesWarn) {
      problems.push({ key: 'pos-votes', severity: 'warn', message: `Missed ${pv.missed} of last ${pv.missed + pv.voted} POS participations` });
    }
    const qt = data.quorumnetTests;
    if (qt && qt.fail > 0 && qt.fail >= qt.ok) {
      problems.push({ key: 'quorumnet', severity: 'warn', message: `Quorumnet port failing peer tests (${qt.fail} failed / ${qt.ok} ok)` });
    }
    const ts = data.timesyncTests;
    if (ts && ts.fail > 0 && ts.fail >= ts.ok) {
      problems.push({ key: 'timesync', severity: 'warn', message: `System clock out of sync per network tests (${ts.fail} failed / ${ts.ok} ok)` });
    }

    if (network && network.majority) {
      const behind = [];
      for (const [k, label] of [['node', 'beldexd'], ['storage', 'storage server'], ['belnet', 'belnet']]) {
        const mine = data.versions[k];
        const maj = network.majority[k];
        if (mine && maj && cmpVersion(mine, maj) < 0) behind.push(`${label} ${mine} < ${maj}`);
      }
      if (behind.length) {
        problems.push({ key: 'outdated', severity: 'warn', message: `Behind network majority: ${behind.join(', ')}` });
      }
    }
  }

  if (data.unlockHeight > 0) {
    const left = Math.max(0, data.unlockHeight - height);
    problems.push({
      key: 'unlocking', severity: 'info', immediate: true,
      message: `Unlock requested — stake unlocks at height ${data.unlockHeight} (~${blocksToTime(left)})`,
    });
  }

  // Edge-triggered events (compared with the previous check).
  if (prev && prev.pubkey === data.pubkey) {
    if (data.lastRewardHeight > (prev.lastRewardHeight || 0) && prev.lastRewardHeight) {
      events.push({ kind: 'reward', severity: 'info', message: `Block reward received at height ${data.lastRewardHeight}` });
    }
    if (prev.ip && data.ip && prev.ip !== data.ip) {
      events.push({ kind: 'change', severity: 'info', message: `Public IP changed ${prev.ip} → ${data.ip}` });
    }
    for (const k of ['node', 'storage', 'belnet']) {
      if (prev.versions?.[k] && data.versions[k] && prev.versions[k] !== data.versions[k]) {
        events.push({ kind: 'change', severity: 'info', message: `${k} version ${prev.versions[k]} → ${data.versions[k]}` });
      }
    }
  }

  let summary;
  if (!data.funded) summary = `Awaiting stake ${contributed}/${required} BDX`;
  else if (!data.active) summary = 'Decommissioned';
  else summary = `Active · proof ${proofAgeSec == null ? '—' : `${fmtDuration(proofAgeSec)} ago`}`
    + (nextRewardBlocks ? ` · reward ~${blocksToTime(nextRewardBlocks)}` : '');

  return { problems, events, data, summary };
}

/** Evaluation for a node missing from the list. */
export function evaluateMissing(pubkey, { height, prev, blockTimeSec = 30 }) {
  if (prev && prev.unlockHeight > 0 && height >= prev.unlockHeight - 2) {
    return {
      problems: [{ key: 'exited', severity: 'info', immediate: true, message: 'Stake unlocked — node has left the network' }],
      events: [],
      data: { pubkey, missing: true, exited: true, height },
      summary: 'Unlocked / exited',
    };
  }
  return {
    problems: [{ key: 'not-registered', severity: 'crit', message: 'Not in the master node list — deregistered or not registered' }],
    events: [],
    data: { pubkey, missing: true, height, wasActive: !!prev?.active },
    summary: 'Not registered',
  };
}

/*
 * Port tests are connections to other people's servers, so they are made sparingly. Each
 * node's two ports are tested at most once in `portProbeMin` minutes (in between, the last
 * result stands), a few nodes at a time, and with a short timeout. Without this, 96 nodes
 * meant 192 connections to 96 machines in one burst on every check cycle.
 */
export const PROBE_NODES_AT_ONCE = 8;
const PROBE_TIMEOUT_MS = 4000;
const DEFAULT_PORT_PROBE_MIN = 5;

// The limit holds for everything that tests ports at the same moment: the check cycles of
// all networks, "check now" on a node, a node that was just added.
let probing = 0;
const probeQueue = [];
async function withProbeSlot(fn) {
  if (probing >= PROBE_NODES_AT_ONCE) await new Promise((go) => probeQueue.push(go));
  else probing++;
  try {
    return await fn();
  } finally {
    const next = probeQueue.shift();
    if (next) next(); // the slot goes straight to whoever waited longest
    else probing--;
  }
}

/** The ports of a node that can be tested from outside: [key, label, port]. */
function probeTargets(data) {
  if (!data.ip || data.ip === '0.0.0.0') return [];
  const list = [];
  if (data.storagePort) list.push(['storage', 'Storage server', data.storagePort]);
  if (data.quorumnetPort) list.push(['quorumnet', 'Quorumnet', data.quorumnetPort]);
  return list;
}

function probePorts(ip, list, probe) {
  return Promise.all(list.map(async ([key, label, port]) => {
    try {
      const ms = await probe(ip, port, PROBE_TIMEOUT_MS);
      return { key, label, port, ok: true, ms };
    } catch (e) {
      return { key, label, port, ok: false, error: errMsg(e) };
    }
  }));
}

/** Put the result of a port test (a new one, or the last one) into a node's check result. */
function applyPorts(r, results) {
  r.data.ports = results;
  for (const p of results) {
    if (!p.ok) r.problems.push({ key: `port-${p.key}`, severity: 'warn', message: `${p.label} port ${r.data.ip}:${p.port} not reachable from monitor (${p.error})` });
  }
}

/**
 * Check all masternode targets with one RPC call.
 * Returns Map(targetId -> result).
 *
 * The last port test of a node is kept in its track ({ at, key, results, retry }), which is
 * saved with the rest of the state: a restart does not test everything at once either.
 * `ctx.forcePortProbe` tests now regardless (one node, on request); `ctx.tcpProbe` replaces
 * the TCP connection (tests).
 */
export async function checkMasternodes(targets, ctx) {
  const out = new Map();
  if (!targets.length) return out;
  const pubkeys = [...new Set(targets.map((t) => t.pubkey))];
  let result;
  try {
    ({ result } = await ctx.pool.call('get_master_nodes', { master_node_pubkeys: pubkeys }, { timeoutMs: 15000 }));
  } catch (e) {
    for (const t of targets) {
      out.set(t.id, { scope: 'partial', problems: [], events: [], data: ctx.prev(t.id) || {}, summary: 'Chain state unavailable', error: errMsg(e) });
    }
    return out;
  }
  const byKey = new Map((result.master_node_states || []).map((s) => [s.master_node_pubkey, s]));
  const height = result.height;
  const windowMs = Math.min(1440, Math.max(1, Number(ctx.th?.portProbeMin) || DEFAULT_PORT_PROBE_MIN)) * 60000;
  const due = [];
  for (const t of targets) {
    const prev = ctx.prev(t.id);
    const st = byKey.get(t.pubkey);
    const r = st
      ? evaluateMasternode(st, { height, now: ctx.now, th: ctx.th, network: ctx.network, prev, blockTimeSec: ctx.settings.blockTimeSec })
      : evaluateMissing(t.pubkey, { height, prev, blockTimeSec: ctx.settings.blockTimeSec });
    out.set(t.id, { scope: 'full', ...r });
    const list = st && t.probePorts !== false && r.data.active ? probeTargets(r.data) : [];
    if (!list.length) continue;
    const track = ctx.track ? ctx.track(t.id) : {};
    const key = [r.data.ip, ...list.map((p) => p[2])].join(':'); // what the kept result is about
    const last = track.ports && track.ports.key === key && Array.isArray(track.ports.results) ? track.ports : null;
    const age = last ? ctx.now - last.at : -1;
    // Inside the window the last result stands: an open alert neither clears nor fires again
    // because a check did not test. A failure that is new is tested once more at the next
    // check (`retry`), so that one lost connection is not what an alert is made of.
    if (last && !ctx.forcePortProbe && !last.retry && age >= 0 && age < windowMs) applyPorts(out.get(t.id), last.results);
    else due.push({ r: out.get(t.id), list, key, track, last });
  }
  await mapLimit(due, PROBE_NODES_AT_ONCE, ({ r, list, key, track, last }) => withProbeSlot(async () => {
    const results = await probePorts(r.data.ip, list, ctx.tcpProbe || tcpProbe);
    const failedBefore = new Set((last?.results || []).filter((p) => !p.ok).map((p) => p.key));
    track.ports = { at: ctx.now, key, results, retry: results.some((p) => !p.ok && !failedBefore.has(p.key)) };
    applyPorts(r, results);
  }));
  return out;
}
