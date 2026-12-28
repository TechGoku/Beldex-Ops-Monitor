import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseBigSafe, rpcUrl } from '../src/rpc.js';
import { evaluateMasternode, evaluateMissing, estimateNextReward } from '../src/checks/masternode.js';
import { evaluateDaemonInfo } from '../src/checks/daemon.js';
import { extractHeight } from '../src/checks/http.js';
import { evaluateServer } from '../src/checks/server.js';
import { DEFAULT_SETTINGS, thresholdsFor, migrateSettings } from '../src/store.js';
import { inQuietHours } from '../src/notify/index.js';

// Shape captured from a live mainnet get_master_nodes response (identifiers anonymised).
const FIXTURE = JSON.parse(fs.readFileSync(new URL('./fixtures/mn-state.json', import.meta.url)));
const th = thresholdsFor(DEFAULT_SETTINGS, 'mainnet');
const NOW = 1796853405000;
const HEIGHT = 5998462;

function mn(over = {}) {
  return { ...structuredClone(FIXTURE), last_uptime_proof: NOW / 1000 - 20 * 60, ...over };
}
const keys = (r) => r.problems.map((p) => p.key).sort();

test('parseBigSafe keeps 64-bit integers exact', () => {
  const j = parseBigSafe('{"result":{"swarm_id":13835058055282163710,"portions_for_operator":18446744073709551612,"height":5998462,"list":[12345678901234567890]}}');
  assert.equal(j.result.swarm_id, '13835058055282163710');
  assert.equal(j.result.portions_for_operator, '18446744073709551612');
  assert.equal(j.result.height, 5998462);
  assert.deepEqual(j.result.list, ['12345678901234567890']);
  assert.throws(() => parseBigSafe('<html>502</html>'), /Invalid JSON-RPC/);
});

test('rpcUrl normalises host:port', () => {
  assert.equal(rpcUrl('publicnode1.rpcnode.stream:29095'), 'http://publicnode1.rpcnode.stream:29095/json_rpc');
  assert.equal(rpcUrl('https://x.example/'), 'https://x.example/json_rpc');
});

test('healthy active node has no problems', () => {
  const r = evaluateMasternode(mn(), { height: HEIGHT, now: NOW, th, network: null });
  assert.deepEqual(r.problems, []);
  assert.equal(r.data.active, true);
  assert.equal(r.data.stake.required, 10000);
  assert.equal(r.data.storageReachable, null, 'public nodes omit reachability: must be unknown, not false');
  assert.match(r.summary, /^Active/);
});

test('uptime proof thresholds follow protocol timing', () => {
  const warn = evaluateMasternode(mn({ last_uptime_proof: NOW / 1000 - 80 * 60 }), { height: HEIGHT, now: NOW, th });
  assert.equal(warn.problems[0].key, 'uptime-proof');
  assert.equal(warn.problems[0].severity, 'warn');
  const crit = evaluateMasternode(mn({ last_uptime_proof: NOW / 1000 - 130 * 60 }), { height: HEIGHT, now: NOW, th });
  assert.equal(crit.problems[0].severity, 'crit');
});

test('decommissioned node is critical immediately with reasons and countdown', () => {
  const r = evaluateMasternode(mn({ active: false, earned_downtime_blocks: 240, last_decomm_reasons: { all: ['uptime', 'storage'] } }), { height: HEIGHT, now: NOW, th });
  assert.deepEqual(keys(r), ['decommissioned']);
  const p = r.problems[0];
  assert.equal(p.severity, 'crit');
  assert.equal(p.immediate, true);
  assert.match(p.message, /uptime, storage/);
  assert.match(p.message, /240 blocks \(~2h 0m\)/);
});

test('reachability, votes, tests and versions', () => {
  const r = evaluateMasternode(mn({
    storage_server_reachable: false,
    belnet_reachable: true,
    checkpoint_votes: { voted: [1, 2, 3], missed: [4, 5] },
    POS_votes: { voted: [[1, 0]], missed: [[2, 0], [3, 1]] },
    timesync_tests: [1, 5],
    master_node_version: [7, 0, 2],
  }), { height: HEIGHT, now: NOW, th, network: { majority: { node: '7.0.4', storage: '2.4.1', belnet: '0.9.8' } } });
  assert.deepEqual(keys(r), ['checkpoint-votes', 'outdated', 'pos-votes', 'storage-unreachable', 'timesync']);
  assert.match(r.problems.find((p) => p.key === 'outdated').message, /beldexd 7\.0\.2 < 7\.0\.4/);
  assert.equal(r.data.posVotes.missed, 2);
  assert.deepEqual(r.data.posVotes.missedHeights, [2, 3]);
});

test('awaiting contributions and unlocking are info', () => {
  const a = evaluateMasternode(mn({ funded: false, active: false, total_contributed: 2500e9 }), { height: HEIGHT, now: NOW, th });
  assert.deepEqual(keys(a), ['awaiting-contributions']);
  assert.equal(a.problems[0].severity, 'info');
  const u = evaluateMasternode(mn({ requested_unlock_height: HEIGHT + 120 }), { height: HEIGHT, now: NOW, th });
  assert.deepEqual(keys(u), ['unlocking']);
  assert.match(u.problems[0].message, /~1h 0m/);
});

test('missing node: deregistered vs. finished unlock', () => {
  const gone = evaluateMissing('ab'.repeat(32), { height: HEIGHT, prev: { active: true, unlockHeight: 0 } });
  assert.equal(gone.problems[0].key, 'not-registered');
  assert.equal(gone.problems[0].severity, 'crit');
  const exited = evaluateMissing('ab'.repeat(32), { height: HEIGHT, prev: { unlockHeight: HEIGHT - 3 } });
  assert.equal(exited.problems[0].key, 'exited');
  assert.equal(exited.problems[0].severity, 'info');
});

test('edge events: reward, IP and version change', () => {
  const prev = evaluateMasternode(mn({ last_reward_block_height: 100 }), { height: HEIGHT, now: NOW, th }).data;
  const r = evaluateMasternode(mn({ last_reward_block_height: 200, public_ip: '203.0.113.9', belnet_version: [0, 9, 9] }), { height: HEIGHT, now: NOW, th, prev });
  const kinds = r.events.map((e) => e.kind).sort();
  assert.deepEqual(kinds, ['change', 'change', 'reward']);
});

test('next reward estimate from queue position', () => {
  const st = mn();
  const network = { height: HEIGHT - 10, active: 3800, rewardQueue: new Map([[st.master_node_pubkey, { pos: 100, lastReward: st.last_reward_block_height }]]) };
  assert.equal(estimateNextReward(st, HEIGHT, network), 91);
  const rewarded = { ...st, last_reward_block_height: HEIGHT - 5 };
  assert.equal(estimateNextReward(rewarded, HEIGHT, network), 3795);
});

test('daemon: lag, stall, peers and companion pings', () => {
  const track = {};
  const base = { height: 1000, nettype: 'mainnet', outgoing_connections_count: 1, incoming_connections_count: 0, master_node: true, last_storage_server_ping: NOW / 1000 - 30, last_belnet_ping: 0 };
  let r = evaluateDaemonInfo(base, { refHeight: 1040, now: NOW, th, network: 'mainnet', track });
  assert.deepEqual(r.problems.map((p) => p.key).sort(), ['belnet-ping', 'lag', 'peers']);
  assert.equal(r.problems.find((p) => p.key === 'lag').severity, 'crit');
  r = evaluateDaemonInfo(base, { refHeight: 1040, now: NOW + 11 * 60000, th, network: 'mainnet', track });
  assert.ok(r.problems.some((p) => p.key === 'stalled'));
  // Whole network halted at the same height: not this daemon's fault.
  const t2 = {};
  evaluateDaemonInfo({ height: 5 }, { refHeight: 5, now: NOW, th, network: 'mainnet', track: t2 });
  r = evaluateDaemonInfo({ height: 5 }, { refHeight: 5, now: NOW + 30 * 60000, th, network: 'mainnet', track: t2 });
  assert.ok(!r.problems.some((p) => p.key === 'stalled'));
});

test('explorer height extraction (live theme and repo template)', () => {
  assert.equal(extractHeight('<span class="topbar-item dim-item" title="Current chain height">Height: <span class="topbar-price">5998462</span></span>'), 5998462);
  assert.equal(extractHeight('<span class="bel-label"><label>Height</label> <br><span class="bel-number">1,234,567</span></span>'), 1234567);
  assert.equal(extractHeight('<b>Tip 777777</b>', 'Tip (\\d+)'), 777777);
  assert.equal(extractHeight('<p>nothing</p>'), null);
});

test('server agent evaluation', () => {
  const tracks = {};
  const ctx = { now: NOW, th, settings: DEFAULT_SETTINGS, refHeight: 2000, refFor: () => 2000, prev: () => ({}), track: (id) => (tracks[id] = tracks[id] || {}) };
  const report = {
    receivedAt: NOW,
    body: {
      role: 'exitnode', time: NOW / 1000 + 45,
      host: { cpus: 2, load: [1, 6, 1], mem: { total: 100, available: 5 }, disks: [{ mount: '/', pct: 96, free: 1e9, total: 4e10 }], ntp_synced: false },
      services: [{ name: 'belnet.service', state: 'failed', sub: 'failed', restarts: 3 }],
      containers: [{ name: 'exit', status: 'exited' }],
      beldexd: [{ rpc: 'http://127.0.0.1:19091', ok: false, error: 'refused' }],
      belnet: { dns_ok: false, dns_error: 'timed out', iface: 'exit0', iface_exists: true, iface_up: false, exit: true, ip_forward: false },
      http: [{ name: 'local', ok: false, status: 502 }],
    },
  };
  const r = evaluateServer({ id: 's1', role: 'exitnode' }, report, ctx);
  assert.deepEqual(r.problems.map((p) => p.key).sort(), [
    'beldexd:19091:down', 'belnet-dns', 'belnet-iface', 'clock', 'ctr:exit', 'disk:/', 'ip-forward', 'load', 'local-http:local', 'memory', 'ntp', 'svc:belnet.service',
  ]);
  assert.equal(r.scope, 'full');
  // Restart counter increase becomes an event on the next report.
  report.body.services[0].restarts = 5;
  report.receivedAt = NOW + 60000;
  const r2 = evaluateServer({ id: 's1', role: 'exitnode' }, report, { ...ctx, now: NOW + 60000 });
  assert.ok(r2.events.some((e) => e.kind === 'restart'));
  // Silence -> partial + critical.
  const r3 = evaluateServer({ id: 's1' }, report, { ...ctx, now: NOW + 60000 + 10 * 60000 });
  assert.equal(r3.scope, 'partial');
  assert.equal(r3.problems[0].key, 'agent-silent');
});

test('quiet hours across midnight', () => {
  const qh = { enabled: true, start: '23:00', end: '07:00' };
  const at = (h, m = 0) => { const d = new Date(2026, 0, 1, h, m); return d; };
  assert.equal(inQuietHours(qh, at(23, 30)), true);
  assert.equal(inQuietHours(qh, at(3)), true);
  assert.equal(inQuietHours(qh, at(7)), false);
  assert.equal(inQuietHours(qh, at(12)), false);
  assert.equal(inQuietHours({ ...qh, enabled: false }, at(3)), false);
});

test('v1.0 single-network settings migrate into per-network profiles', () => {
  const m = migrateSettings({ network: 'testnet', rpcEndpoints: ['http://x:29091'], thresholds: { proofWarnMin: 5, proofCritMin: 9, diskWarnPct: 80 } });
  assert.deepEqual(m.networks.testnet, { enabled: true, rpcEndpoints: ['http://x:29091'], proofWarnMin: 5, proofCritMin: 9 });
  assert.equal(m.network, undefined);
  assert.equal(m.rpcEndpoints, undefined);
  assert.deepEqual(m.thresholds, { diskWarnPct: 80 });
  const t = thresholdsFor({ ...DEFAULT_SETTINGS }, 'testnet');
  assert.equal(t.proofWarnMin, 15);
  assert.equal(t.proofCritMin, 21);
});

