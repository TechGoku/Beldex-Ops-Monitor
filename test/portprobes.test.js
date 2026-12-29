// The default check interval, and how sparingly a master node's ports are tested from outside.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { Store, DEFAULT_SETTINGS, DEFAULT_CHECK_SEC, thresholdsFor } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { Notifier } from '../src/notify/index.js';
import { checkMasternodes, PROBE_NODES_AT_ONCE } from '../src/checks/masternode.js';
import { tcpProbe } from '../src/checks/tcp.js';

const quiet = { info() {}, warn() {}, error() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-probe-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIN = 60000;
const pk = (i) => i.toString(16).padStart(2, '0').repeat(32);

/** A TCP port that accepts and counts connections, and a port nothing listens on. */
async function ports() {
  let connections = 0;
  const server = net.createServer((sock) => { connections++; sock.on('error', () => {}); sock.end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => server.close(r)));
  const spare = net.createServer();
  await new Promise((r) => spare.listen(0, '127.0.0.1', r));
  const closed = spare.address().port;
  await new Promise((r) => spare.close(r));
  // The listening side hears of a connection a moment after the connecting side does, and later still on a
  // busy machine: give the count time to reach what is expected before comparing. When nothing more is
  // expected, a short pause lets a straggler show itself.
  const count = async (expected) => {
    for (let i = 0; i < 400 && connections < expected; i++) await sleep(5);
    await sleep(15);
    return connections;
  };
  return { open: server.address().port, closed, count };
}

/** What beldexd says about one healthy, active node whose ports are `storage` and `quorumnet` on this machine. */
const nodeState = (i, storage, quorumnet, now = Date.now()) => ({
  master_node_pubkey: pk(i), active: true, funded: true, public_ip: '127.0.0.1', storage_port: storage, quorumnet_port: quorumnet,
  last_uptime_proof: Math.floor(now / 1000), staking_requirement: 1e13, total_contributed: 1e13, contributors: [],
});

// ---------------------------------------------------------------- the default interval

test('a new monitor checks every five minutes; one that saved another interval keeps it', async () => {
  assert.equal(DEFAULT_CHECK_SEC, 300);
  assert.equal(DEFAULT_SETTINGS.intervals.checkSec, 300);
  const fresh = new Store(tmpDir());
  assert.equal(fresh.settings.intervals.checkSec, 300);
  assert.equal(fresh.settings.thresholds.portProbeMin, 5);
  fresh.close();
  // Every monitor writes its whole settings when it first starts, so an install made with 1.2 or
  // an earlier 1.3 has 60 saved, and keeps checking every minute until that is changed in Settings.
  const saved = tmpDir();
  fs.writeFileSync(path.join(saved, 'config.json'), JSON.stringify({ settings: { intervals: { checkSec: 60, networkSnapshotSec: 600 }, thresholds: { diskWarnPct: 70 } } }));
  const old = new Store(saved);
  assert.deepEqual([old.settings.intervals.checkSec, old.settings.thresholds.diskWarnPct, old.settings.thresholds.portProbeMin], [60, 70, 5], 'kept, and the new threshold has its default');
  old.close();
  // A configuration without any interval (edited by hand) gets the default.
  const bare = tmpDir();
  fs.writeFileSync(path.join(bare, 'config.json'), JSON.stringify({ settings: { thresholds: { diskWarnPct: 70 } } }));
  const edited = new Store(bare);
  assert.equal(edited.settings.intervals.checkSec, 300);
  edited.close();

  const app = createApp({ dataDir: tmpDir(), port: 0, host: '127.0.0.1', adminPassword: 'probe-test-pass-1', noScheduler: true, cookieSecure: false, publicUrl: '', log: quiet });
  const { port } = await app.start();
  cleanup.push(() => app.stop());
  const base = `http://127.0.0.1:${port}`;
  const headers = { 'content-type': 'application/json', 'x-bdxmon': '1' };
  headers.cookie = (await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ password: 'probe-test-pass-1' }) })).headers.get('set-cookie').split(';')[0];
  const state = await (await fetch(`${base}/api/state`, { headers })).json();
  assert.deepEqual([state.settings.intervals.checkSec, state.settings.thresholds.portProbeMin], [300, 5]);
  const { token } = await (await fetch(`${base}/api/targets`, { method: 'POST', headers, body: JSON.stringify({ type: 'server', name: 's' }) })).json();
  const report = await fetch(`${base}/api/agent/report`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' });
  assert.deepEqual(await report.json(), { ok: true, interval: 300 });

  // Minutes between port tests: from 1 to a day.
  const put = (thresholds) => fetch(`${base}/api/settings`, { method: 'PUT', headers, body: JSON.stringify({ thresholds }) }).then((r) => r.status);
  for (const bad of [0, -5, 0.5, 1441, 1e6, 'often']) assert.equal(await put({ portProbeMin: bad }), 400, String(bad));
  for (const good of [1, 30, 1440, '15']) assert.equal(await put({ portProbeMin: good }), 200, String(good));
  assert.equal(app.store.settings.thresholds.portProbeMin, 15);
  assert.equal(await put({ diskWarnPct: 0, heightLagCrit: 1e6 }), 200, 'the other thresholds keep their range');

  // The health check allows for the interval: a cycle may be the interval plus five minutes old.
  const running = createApp({ dataDir: tmpDir(), port: 0, host: '127.0.0.1', adminPassword: 'probe-test-pass-1', noScheduler: false, cookieSecure: false, publicUrl: '', log: quiet });
  running.store.updateSettings({ networks: { mainnet: { enabled: false } } }); // nothing to check: its cycles ask nobody
  const addr = await running.start();
  cleanup.push(() => running.stop());
  const health = async () => (await fetch(`http://127.0.0.1:${addr.port}/healthz`)).status;
  for (let i = 0; i < 100 && !running.engine.lastCycleDone; i++) await sleep(20);
  assert.ok(running.engine.lastCycleDone, 'the first cycle ran');
  running.engine.lastCycleDone = Date.now() - 9 * MIN;
  assert.equal(await health(), 200, 'nine minutes after a cycle, with five-minute cycles');
  running.engine.lastCycleDone = Date.now() - 11 * MIN;
  assert.equal(await health(), 503);
  running.store.updateSettings({ intervals: { checkSec: 60 } });
  running.engine.lastCycleDone = Date.now() - 5.5 * MIN;
  assert.equal(await health(), 200);
  running.engine.lastCycleDone = Date.now() - 6.5 * MIN;
  assert.equal(await health(), 503);
  running.store.settings.intervals.checkSec = 'broken';
  running.engine.lastCycleDone = Date.now() - 9 * MIN;
  assert.equal(await health(), 200, 'a value that cannot be used counts as the default');
});

// ---------------------------------------------------------------- port tests, one function at a time

test('port tests: once per window, the last result stands in between, and a new failure is confirmed before it counts', async () => {
  const th = thresholdsFor(DEFAULT_SETTINGS, 'mainnet');
  const tracks = {};
  const calls = [];
  const down = new Set();
  const t0 = 1_800_000_000_000;
  const states = [nodeState(1, 1001, 1002, t0)];
  const target = { id: 't1', type: 'masternode', pubkey: pk(1) };
  const run = async (now, extra = {}) => {
    calls.length = 0;
    const ctx = {
      now, th, settings: DEFAULT_SETTINGS, network: null, prev: () => undefined, track: (id) => (tracks[id] = tracks[id] || {}),
      pool: { call: async () => ({ result: { height: 100, master_node_states: states } }) },
      tcpProbe: async (ip, port, timeoutMs) => { calls.push([ip, port, timeoutMs]); if (down.has(port)) throw new Error('refused'); return 3; },
      ...extra,
    };
    const r = (await checkMasternodes([target], ctx)).get('t1');
    return { tested: calls.map((c) => c[1]), problems: r.problems.map((p) => p.key), ports: r.data.ports.map((p) => [p.key, p.ok]), r };
  };

  let c = await run(t0);
  assert.deepEqual([c.tested, c.problems, c.ports], [[1001, 1002], [], [['storage', true], ['quorumnet', true]]]);
  assert.deepEqual(calls, [['127.0.0.1', 1001, 4000], ['127.0.0.1', 1002, 4000]], 'a short timeout');
  assert.deepEqual(tracks.t1.ports, { at: t0, key: '127.0.0.1:1001:1002', results: c.r.data.ports, retry: false });
  // Inside the window nothing is connected to, and the result is still shown.
  for (const later of [1000, MIN, 5 * MIN - 1]) {
    c = await run(t0 + later);
    assert.deepEqual([c.tested, c.problems, c.ports], [[], [], [['storage', true], ['quorumnet', true]]], `${later} ms later`);
  }
  // A port that went down is not noticed before the next test...
  down.add(1002);
  assert.deepEqual((await run(t0 + 4 * MIN)).problems, []);
  // ...which is five minutes after the last one. A failure that is new is tested again at the very next check:
  c = await run(t0 + 5 * MIN);
  assert.deepEqual([c.tested, c.problems, tracks.t1.ports.retry], [[1001, 1002], ['port-quorumnet'], true]);
  assert.match(c.r.problems[0].message, /^Quorumnet port 127\.0\.0\.1:1002 not reachable from monitor \(refused\)$/);
  c = await run(t0 + 6 * MIN);
  assert.deepEqual([c.tested, c.problems, tracks.t1.ports.retry], [[1001, 1002], ['port-quorumnet'], false], 'seen twice: two real tests stand behind the alert');
  // From then on the failure stands until the next test, so the alert stays as it is.
  for (const m of [7, 8, 10, 10.99]) assert.deepEqual([(c = await run(t0 + m * MIN)).tested, c.problems, c.ports], [[], ['port-quorumnet'], [['storage', true], ['quorumnet', false]]], `minute ${m}`);
  c = await run(t0 + 11 * MIN);
  assert.deepEqual([c.tested, c.problems, tracks.t1.ports.retry], [[1001, 1002], ['port-quorumnet'], false], 'still down: no second confirmation');
  // Recovery is seen at the next test.
  down.clear();
  assert.deepEqual((await run(t0 + 12 * MIN)).problems, ['port-quorumnet']);
  assert.deepEqual([(c = await run(t0 + 16 * MIN)).tested, c.problems], [[1001, 1002], []]);

  // One lost connection: reported once, tested again, gone. With "2 failing checks before an alert" nobody is paged.
  down.add(1001);
  assert.deepEqual([(c = await run(t0 + 21 * MIN)).problems, tracks.t1.ports.retry], [['port-storage'], true]);
  down.clear();
  assert.deepEqual([(c = await run(t0 + 22 * MIN)).tested, c.problems, tracks.t1.ports.retry], [[1001, 1002], [], false]);
  assert.deepEqual((await run(t0 + 23 * MIN)).tested, []);

  // Asked for one node by a person: tested now.
  assert.deepEqual((await run(t0 + 23 * MIN, { forcePortProbe: true })).tested, [1001, 1002]);
  // The node moved to another address or port: the old result says nothing about it.
  states[0] = nodeState(1, 1001, 1003, t0);
  assert.deepEqual([(c = await run(t0 + 24 * MIN)).tested, tracks.t1.ports.key], [[1001, 1003], '127.0.0.1:1001:1003']);
  // The clock was set back: a result "from the future" is not trusted.
  assert.deepEqual((await run(t0 + 20 * MIN)).tested, [1001, 1003]);
  // The window follows the threshold, within one minute and one day.
  const at = tracks.t1.ports.at;
  const window = async (portProbeMin, afterMin) => (await run(at + afterMin * MIN, { th: { ...th, portProbeMin } })).tested.length > 0;
  assert.deepEqual([await window(1, 0.99), await window(30, 29), await window(0, 4.9), await window(1e9, 1439), await window('x', 4.9)], [false, false, false, false, false]);
  assert.equal(await window(30, 30), true);
  // Switched off for the target, an inactive node, a node without an address: no connection at all.
  for (const [t, s] of [[{ ...target, probePorts: false }, states[0]], [target, { ...states[0], active: false }], [target, { ...states[0], public_ip: '0.0.0.0' }], [target, { ...states[0], storage_port: 0, quorumnet_port: 0 }]]) {
    calls.length = 0;
    const r = (await checkMasternodes([t], { now: t0 + 90 * MIN, th, settings: DEFAULT_SETTINGS, network: null, prev: () => undefined, track: () => ({}), forcePortProbe: true,
      pool: { call: async () => ({ result: { height: 100, master_node_states: [s] } }) }, tcpProbe: async () => { calls.push(1); return 1; } })).get('t1');
    assert.deepEqual([calls.length, r.data.ports], [0, undefined]);
  }
});

// ---------------------------------------------------------------- with an engine, real connections and many nodes

test('port tests with 20 nodes: a few at a time, nothing new inside the window, an open alert stays open, one node can be tested on request', async () => {
  const tcp = await ports();
  const N = 20;
  // Node 0's quorumnet port is closed; the others are fine. A 21st node has its port tests switched off.
  const states = Array.from({ length: N + 1 }, (_, i) => nodeState(i, tcp.open, i === 0 ? tcp.closed : tcp.open));
  const rpc = http.createServer(async (req, res) => {
    const chunks = []; for await (const d of req) chunks.push(d);
    const { method } = JSON.parse(Buffer.concat(chunks).toString());
    res.end(JSON.stringify({ result: method === 'get_info' ? { status: 'OK', height: 1000, nettype: 'mainnet' } : { status: 'OK', height: 1000, master_node_states: states } }));
  });
  await new Promise((r) => rpc.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { rpc.close(r); rpc.closeAllConnections(); }));

  const dir = tmpDir();
  const store = new Store(dir);
  cleanup.push(() => store.close());
  store.updateSettings({ networks: { mainnet: { rpcEndpoints: [`http://127.0.0.1:${rpc.address().port}`] } }, notify: { webpush: { enabled: false }, desktop: { enabled: false } } });
  for (let i = 0; i <= N; i++) store.targets.push({ id: `mn${i}`, type: 'masternode', name: `MN ${i}`, network: 'mainnet', pubkey: pk(i), ...(i === N ? { probePorts: false } : {}) });
  // The real connection, watched: how many are open at the same moment, and with which timeout.
  const seen = { now: 0, most: 0, timeouts: new Set() };
  const watched = async (host, port, timeoutMs) => {
    seen.most = Math.max(seen.most, ++seen.now);
    seen.timeouts.add(timeoutMs);
    try {
      const ms = await tcpProbe(host, port, timeoutMs);
      await sleep(10); // long enough for the others to pile up, if anything let them
      return ms;
    } finally {
      seen.now--;
    }
  };
  const engine = new Engine(store, new Notifier(store, { log: quiet }), { log: quiet, tcpProbe: watched });
  const fired = () => store.events.filter((e) => e.type === 'fire' && /^mn\d+:port-/.test(e.alertId)).map((e) => e.alertId);
  const withPorts = () => store.targets.filter((t) => store.runtime.results[t.id]?.data.ports?.length === 2).length;

  // Every connection the listener gets is counted: `opened(n)` is the total after n more.
  let total = 0;
  const opened = (n) => (total += n);

  // Before: all 40 connections were opened at once, on every cycle.
  await engine.runCycle();
  assert.equal(await tcp.count(opened(2 * N - 1)), total, 'every node tested once (one port of one node is closed)');
  assert.ok(seen.most <= 2 * PROBE_NODES_AT_ONCE, `at most ${PROBE_NODES_AT_ONCE} nodes at a time, got ${seen.most} connections at once`);
  assert.ok(seen.most > 2, 'but not one after the other either');
  assert.deepEqual([...seen.timeouts], [4000]);
  assert.deepEqual([withPorts(), store.runtime.results[`mn${N}`].data.ports, fired()], [N, undefined, []]);

  // The failure is new, so that node (and only that one) is tested once more; then the alert is raised.
  await engine.runCycle();
  assert.equal(await tcp.count(opened(1)), total, 'node 0\'s open port (its closed one refuses)');
  assert.deepEqual(fired(), ['mn0:port-quorumnet']);
  const alert = store.alerts['mn0:port-quorumnet'];
  assert.match(alert.message, new RegExp(`^Quorumnet port 127\\.0\\.0\\.1:${tcp.closed} not reachable from monitor`));

  // Inside the window: no connection at all, every node still shows its ports, and the alert neither clears nor fires again.
  for (let i = 0; i < 2; i++) {
    const before = alert.lastSeen;
    await sleep(5);
    await engine.runCycle();
    assert.equal(await tcp.count(opened(0)), total, `cycle ${i + 3}`);
    assert.deepEqual([withPorts(), fired(), store.alerts['mn0:port-quorumnet'] === alert, alert.lastSeen > before], [N, ['mn0:port-quorumnet'], true, true]);
  }
  assert.deepEqual(store.events.filter((e) => e.type === 'resolve'), []);

  // "Check now" on one node tests that node, whenever it was last tested...
  const result = await engine.checkTarget('mn7');
  assert.deepEqual([await tcp.count(opened(2)), result.data.ports.map((p) => p.ok)], [total, [true, true]]);
  // ...and when it is asked for many nodes at once, they still take their turn.
  seen.most = 0;
  await Promise.all(Array.from({ length: 12 }, (_, i) => engine.checkTarget(`mn${i + 1}`)));
  assert.equal(await tcp.count(opened(24)), total);
  assert.ok(seen.most <= 2 * PROBE_NODES_AT_ONCE && seen.most > 2, `${seen.most} connections at once`);
  // A restart tests nobody: the results were saved with the rest of the state.
  assert.equal(store.flushAll(), true);
  const reloaded = new Store(dir);
  cleanup.push(() => reloaded.close());
  assert.equal(reloaded.runtime.tracks.mn3.ports.results.length, 2);
  const restarted = new Engine(reloaded, new Notifier(reloaded, { log: quiet }), { log: quiet, tcpProbe: watched });
  await restarted.runCycle();
  assert.equal(await tcp.count(opened(0)), total);
  assert.ok(reloaded.alerts['mn0:port-quorumnet'], 'and the alert is still open there');

  // Once the window has passed, every node is tested again: still a few at a time, and the known failure is not confirmed twice.
  for (const t of Object.values(store.runtime.tracks)) if (t.ports) t.ports.at -= 5 * MIN;
  seen.most = 0;
  await engine.runCycle();
  assert.equal(await tcp.count(opened(2 * N - 1)), total);
  assert.ok(seen.most <= 2 * PROBE_NODES_AT_ONCE && seen.most > 2, `${seen.most} connections at once`);
  await engine.runCycle();
  assert.equal(await tcp.count(opened(0)), total);
  assert.deepEqual(fired(), ['mn0:port-quorumnet']);

  // The port comes back (the node now announces a port that is open): seen at the next check, and the alert clears.
  states[0] = nodeState(0, tcp.open, tcp.open);
  await engine.runCycle();
  assert.equal(await tcp.count(opened(2)), total);
  assert.deepEqual([store.alerts['mn0:port-quorumnet'], store.events.filter((e) => e.type === 'resolve').map((e) => e.alertId)], [undefined, ['mn0:port-quorumnet']]);
});
