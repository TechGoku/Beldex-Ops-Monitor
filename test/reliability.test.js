// Failure modes: bad input, restarts, full disks, outages, slow or rate-limited channels.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { Notifier, TelegramCommands } from '../src/notify/index.js';
import { Auth } from '../src/auth.js';
import { RpcPool } from '../src/rpc.js';

const quiet = { info() {}, warn() {}, error() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-rel-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listen(handler) {
  const s = http.createServer(async (req, res) => {
    const c = []; for await (const d of req) c.push(d);
    handler(req, res, Buffer.concat(c).toString());
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { s.close(r); s.closeAllConnections(); }));
  return `http://127.0.0.1:${s.address().port}`;
}

async function startApp(opts = {}) {
  const app = createApp({ dataDir: tmpDir(), port: 0, host: '127.0.0.1', adminPassword: 'reliability-pass', noScheduler: true, cookieSecure: false, publicUrl: '', log: quiet, ...opts });
  const { port } = await app.start();
  cleanup.push(() => app.stop());
  const base = `http://127.0.0.1:${port}`;
  const headers = { 'content-type': 'application/json', 'x-bdxmon': '1' };
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ password: 'reliability-pass' }) });
  headers.cookie = login.headers.get('set-cookie').split(';')[0];
  return { app, base, headers, port };
}

/** Raw request: fetch() would normalise the path. */
const raw = (port, p, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers }, (r) => { r.resume(); r.on('end', () => resolve(r.statusCode)); }).on('error', reject);
});

function engineSetup() {
  const store = new Store(tmpDir());
  cleanup.push(() => store.close());
  const notifier = new Notifier(store, { log: quiet });
  const sent = [];
  notifier.send = async (m) => { sent.push(m); return { delivered: true, results: {} }; };
  const engine = new Engine(store, notifier, { log: quiet });
  const add = (t) => { store.targets.push(t); return t; };
  return { store, engine, sent, notifier, add };
}
const bad = (key = 'down') => ({ scope: 'full', problems: [{ key, severity: 'crit', message: 'down', immediate: true }], events: [], data: {} });
const good = { scope: 'full', problems: [], events: [], data: {} };

// ---------------------------------------------------------------- HTTP

test('malformed requests get a 4xx and never stop the server', async () => {
  const { base, headers, port } = await startApp();
  for (const p of ['/%', '/%E0%A4%A', '/agent/%', '/%00', '/..%2f..%2fpackage.json', '/agent/..%2fsrc%2fserver.js']) {
    const status = await raw(port, p);
    assert.ok(status >= 400 && status < 500, `${p} -> ${status}`);
  }
  assert.equal(await raw(port, '/api/session', { cookie: 'x=%; bdxmon_session=%' }), 200);
  const ack = await fetch(`${base}/api/alerts/__proto__/ack`, { method: 'POST', headers });
  assert.equal(ack.status, 404);
  assert.equal({}.acked, undefined, 'no prototype pollution');
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('static files revalidate with an ETag', async () => {
  const { base } = await startApp();
  const first = await fetch(`${base}/app.js`);
  await first.text();
  const again = await fetch(`${base}/app.js`, { headers: { 'if-none-match': first.headers.get('etag') } });
  assert.equal(again.status, 304);
});

test('parallel password guesses cannot get past the limit', async () => {
  const { base, headers } = await startApp();
  const guess = () => fetch(`${base}/api/login`, { method: 'POST', headers, body: '{"password":"nope"}' }).then((r) => r.status);
  const codes = await Promise.all(Array.from({ length: 20 }, guess));
  assert.equal(codes.filter((c) => c === 401).length, 8);
  assert.equal(codes.filter((c) => c === 429).length, 12);
});

test('a malformed agent report is refused and leaves the last good one in place', async () => {
  const { app, base, headers } = await startApp();
  const { target, token } = await (await fetch(`${base}/api/targets`, { method: 'POST', headers, body: JSON.stringify({ type: 'server', name: 's' }) })).json();
  const report = (body) => fetch(`${base}/api/agent/report`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).then((r) => r.status);
  assert.equal(await report({ host: { hostname: 'h' } }), 200);
  assert.equal(await report({ services: [null] }), 400);
  assert.equal(app.store.runtime.reports[target.id].body.host.hostname, 'h');
});

test('health turns 503 when data cannot be saved; metrics need their token', async () => {
  const { app, base, headers } = await startApp({ metricsToken: 'scrape-me' });
  await fetch(`${base}/api/targets`, { method: 'POST', headers, body: JSON.stringify({ type: 'server', name: 'a "quoted"\\name' }) });
  assert.equal((await fetch(`${base}/metrics`)).status, 401);
  const text = await (await fetch(`${base}/metrics`, { headers: { authorization: 'Bearer scrape-me' } })).text();
  assert.match(text, /bdxmon_target_status\{id="[^"]+",name="a \\"quoted\\"\\\\name",type="server",network=""\} -?\d/);
  app.store.saveErrors.state = 'ENOSPC';
  assert.equal((await fetch(`${base}/healthz`)).status, 503);
  delete app.store.saveErrors.state;
  const off = await startApp();
  assert.equal((await fetch(`${off.base}/metrics`)).status, 404);
});

test('incremental state sends only what changed and matches the full state', async () => {
  const { app, base, headers } = await startApp();
  const get = async (since) => (await fetch(`${base}/api/state${since == null ? '' : `?since=${since}`}`, { headers })).json();
  const add = (name) => app.store.targets.push({ id: `t_${name}`, type: 'daemon', name, network: 'mainnet', url: 'http://127.0.0.1:1' });
  add('a'); add('b');
  const one = await get('');
  assert.equal(one.full, true);
  assert.deepEqual(one.order, ['t_a', 't_b']);
  const idle = await get(one.cursor);
  assert.deepEqual([idle.full, idle.sections, idle.targets, idle.cursor], [false, {}, {}, one.cursor]);

  app.engine.processResult(app.store.getTarget('t_b'), good, Date.now());
  const two = await get(one.cursor);
  assert.deepEqual(Object.keys(two.targets), ['t_b']);
  app.store.targets.shift();
  const three = await get(two.cursor);
  assert.deepEqual(three.order, ['t_b']);

  const { targets, now, ...sections } = await get();
  assert.deepEqual({ ...one.sections, ...two.sections, ...three.sections }, sections);
  assert.deepEqual({ ...one.targets, ...two.targets, ...three.targets }.t_b, targets[0]);
  assert.equal((await get('other.5')).full, true, 'cursor from before a restart');
});

// ---------------------------------------------------------------- storage

test('history moves out of state.json on upgrade and survives', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ targets: [{ id: 't1', type: 'tcp', name: 'x' }] }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ history: { t1: [[1, 0, 1, 1]] } }));
  const s = new Store(dir);
  s.flushState(); // even if the process dies right after this
  assert.deepEqual(new Store(dir).history.t1, [[1, 0, 1, 1]]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'))).history, undefined);
  s.close();
});

test('a steady stream of changes cannot postpone saving', async () => {
  const s = new Store(tmpDir());
  const end = Date.now() + 500;
  while (Date.now() < end) { s.saveConfig(); await sleep(20); }
  assert.ok(fs.existsSync(s.configFile));
  s.close();
});

test('a failed write is reported, not thrown, and raises an alert', async () => {
  const { store, engine, sent } = engineSetup();
  store.settings.networks.mainnet.enabled = false;
  const real = store.stateFile;
  store.stateFile = path.join(store.dataDir, 'gone', 'state.json');
  assert.equal(store.flushState(), false);
  await engine.runCycle();
  assert.match(sent[0].body, /cannot save its data/);
  store.stateFile = real;
  assert.equal(store.flushState(), true);
  assert.deepEqual(store.saveErrors, {});
});

test('a corrupt config falls back to the previous version', () => {
  const dir = tmpDir();
  const s = new Store(dir);
  s.targets.push({ id: 't1', type: 'tcp', name: 'keep-me' });
  s.flushConfig(); s.flushConfig(); s.close();
  fs.writeFileSync(path.join(dir, 'config.json'), '{"targets": [');
  const orig = console.error; console.error = () => {};
  try { assert.equal(new Store(dir).targets[0].name, 'keep-me'); } finally { console.error = orig; }
});

test('a password changed in Settings survives a restart; a new ADMIN_PASSWORD wins', () => {
  const store = { auth: {}, saveConfig() {} };
  const boot = (adminPassword) => new Auth(store, { adminPassword, log: quiet });
  boot('from-env-1').setPassword('changed-in-ui');
  assert.ok(boot('from-env-1').checkPassword('changed-in-ui'));
  const secret = store.auth.sessionSecret;
  assert.ok(boot('from-env-2').checkPassword('from-env-2'));
  assert.notEqual(store.auth.sessionSecret, secret, 'sessions are signed out');
});

// ---------------------------------------------------------------- engine

test('a target deleted while its check runs leaves nothing behind', () => {
  const { store, engine, add } = engineSetup();
  const t = add({ id: 't1', type: 'tcp', name: 'x' });
  store.targets = [];
  engine.removeTargetState('t1');
  engine.processResult(t, bad(), Date.now());
  assert.deepEqual([store.alerts, engine.rt.results, store.history], [{}, {}, {}]);
});

test('monitor downtime does not count as agent silence', async () => {
  const { store, engine, sent, add } = engineSetup();
  store.settings.networks.mainnet.enabled = false;
  add({ id: 's1', type: 'server', name: 'srv' });
  engine.rt.reports.s1 = { receivedAt: Date.now() - 3600e3, body: {} };
  await engine.runCycle();
  assert.equal(sent.length, 0, 'just started: give agents time to report');
  engine.watchingSince = Date.now() - 4 * 60000;
  await engine.runCycle();
  assert.match(sent[0].body, /No report for/);
});

test('agents with a long interval are not called silent between reports', () => {
  const { engine, add } = engineSetup();
  const t = add({ id: 's1', type: 'server', name: 'srv' });
  engine.watchingSince = 0;
  const now = Date.now();
  engine.rt.reports.s1 = { receivedAt: now - 400e3, body: { interval: 300 } };
  assert.equal(engine.isSilent(t, now), false);
  engine.rt.reports.s1.body.interval = 60;
  assert.equal(engine.isSilent(t, now), true);
});

test('a large outage becomes one digest, and so does the recovery', async () => {
  const { store, engine, sent, add } = engineSetup();
  const ts = Array.from({ length: 20 }, (_, i) => add({ id: `t${i}`, type: 'tcp', name: `node-${i}` }));
  for (const t of ts) engine.processResult(t, bad(), 1000);
  await engine.flushOutbox();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, '20 alerts: 20 critical');
  assert.match(sent[0].body, /and 5 more$/);
  assert.ok(Object.values(store.alerts).every((a) => a.notifiedAt), 'every alert counts as notified');
  for (const t of ts) engine.processResult(t, good, 2000);
  await engine.flushOutbox();
  assert.equal(sent[1].title, '20 alerts recovered');
});

test('slow delivery: no duplicates, and "recovered" stays behind "fired"', async () => {
  const { engine, notifier, add } = engineSetup();
  const order = [];
  notifier.send = async (m) => { if (m.kind === 'fire') await sleep(80); order.push(m.kind); return { delivered: true }; };
  const t = add({ id: 't1', type: 'tcp', name: 'x' });
  engine.processResult(t, bad(), 1000);
  const first = engine.flushOutbox();
  engine.processPendingNotifications(1001); // a cycle running meanwhile
  engine.processResult(t, good, 1002);
  await Promise.all([first, engine.flushOutbox()]);
  assert.deepEqual(order, ['fire', 'resolve']);
});

test('one lying RPC endpoint cannot make everything look behind', async () => {
  const { store, engine } = engineSetup();
  const node = (height) => listen((_q, res) => res.end(JSON.stringify({ result: { status: 'OK', height, nettype: 'mainnet' } })));
  const eps = [await node(9_000_000), await node(1000), await node(1001)];
  store.settings.networks.mainnet.rpcEndpoints = eps;
  await engine.refreshReference('mainnet', Date.now());
  assert.equal(engine.rt.refs.mainnet.height, 1001);
  assert.equal(engine.rt.refs.mainnet.endpoints[eps[0]].ok, false);
  assert.equal(engine.pool('mainnet').ordered().at(-1), eps[0], 'asked last');
});

test('rpc pool prefers healthy endpoints over the last one used', () => {
  const pool = new RpcPool(() => ['a', 'b', 'c'], (e) => (e === 'b' ? 2 : 0));
  pool.preferred = 'b';
  assert.deepEqual(pool.ordered(), ['a', 'c', 'b']);
});

// ---------------------------------------------------------------- channels

test('ntfy: message format, token, and one retry when rate limited', async () => {
  const hits = [];
  const server = await listen((req, res, body) => {
    hits.push({ auth: req.headers.authorization, ...JSON.parse(body) });
    res.writeHead(hits.length === 1 ? 429 : 200); res.end('{}');
  });
  const { store } = engineSetup();
  store.updateSettings({ notify: { webpush: { enabled: false }, desktop: { enabled: false }, ntfy: { enabled: true, server, topic: 'ops', token: 'tk' } } });
  const r = await new Notifier(store, { publicUrl: 'https://m.example', log: quiet }).send({ title: 'T', body: 'B', severity: 'crit', url: '#/alerts' });
  assert.deepEqual(r, { delivered: true, results: { ntfy: 'ok' } });
  assert.equal(hits.length, 2);
  assert.deepEqual(hits[1], { auth: 'Bearer tk', topic: 'ops', title: 'T', message: 'B', priority: 5, tags: ['rotating_light'], click: 'https://m.example/#/alerts' });
});

test('telegram: alerts are escaped; commands work only from the configured chat', async () => {
  const sent = [];
  const updates = [
    { update_id: 7, message: { chat: { id: 666 }, text: '/pause 60' } },
    { update_id: 8, message: { chat: { id: 42 }, text: '/ack@bdxbot' } },
    { update_id: 9, message: { chat: { id: 42 }, text: '/status' } },
  ];
  let asked = 0;
  const telegramBase = await listen((req, res, body) => {
    const reply = (result) => res.end(JSON.stringify({ ok: true, result }));
    if (req.url === '/bot1:abc/sendMessage') { sent.push(JSON.parse(body)); reply({}); }
    else if (req.url === '/bot1:abc/getUpdates' && asked++ === 0) reply(updates);
    else setTimeout(() => reply([]), 50);
  });
  const { store, engine, add } = engineSetup();
  store.updateSettings({ notify: { webpush: { enabled: false }, desktop: { enabled: false }, telegram: { enabled: true, botToken: '1:abc', chatId: '42' } } });
  const n = new Notifier(store, { log: quiet, telegramBase });
  await n.send({ title: '<b>x</b> & y', body: 'down', severity: 'crit' });
  assert.match(sent[0].text, /&lt;b&gt;x&lt;\/b&gt; &amp; y/);
  assert.equal(sent[0].chat_id, '42');

  engine.processResult(add({ id: 't1', type: 'tcp', name: 'node<1>' }), bad(), Date.now());
  const loop = new TelegramCommands(n, engine.telegramHandlers(), quiet);
  loop.start();
  for (let i = 0; i < 100 && sent.length < 3; i++) await sleep(20);
  loop.stop();
  assert.equal(store.settings.notify.pausedUntil, 0, 'stranger ignored');
  assert.match(sent[1].text, /Acknowledged 1 alert/);
  assert.match(sent[2].text, /node&lt;1&gt;.*\(ack\)/s);
  assert.equal(store.telegramOffset, 10);
});
