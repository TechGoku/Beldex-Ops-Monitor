// Read-only access, status page, bulk actions, schedules, snooze, summary, metrics and reports.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { Notifier } from '../src/notify/index.js';
import { buildReport, coveredMs, metricSeries, recordMetrics, reportCsv } from '../src/records.js';
import { dayKey, scheduledUntil } from '../src/util.js';
import { niceTicks } from '../public/charts.js';

const quiet = { info() {}, warn() {}, error() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-feat-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const ADMIN = 'features-pass-1';
const VIEWER = 'viewer-pass-1';

async function startApp() {
  const app = createApp({ dataDir: tmpDir(), port: 0, host: '127.0.0.1', adminPassword: ADMIN, noScheduler: true, cookieSecure: false, publicUrl: '', log: quiet });
  const { port } = await app.start();
  cleanup.push(() => app.stop());
  const base = `http://127.0.0.1:${port}`;
  const client = async (password) => {
    let cookie = '';
    const call = async (p, method = 'GET', body = undefined) => {
      const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-bdxmon': '1', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, text, json, res };
    };
    if (password) {
      const r = await call('/api/login', 'POST', { password });
      assert.equal(r.status, 200);
      cookie = r.res.headers.get('set-cookie').split(';')[0];
      call.role = r.json.role;
    }
    return call;
  };
  return { app, base, client, admin: await client(ADMIN) };
}

function engineSetup() {
  const store = new Store(tmpDir());
  cleanup.push(() => store.close());
  store.settings.networks.mainnet.enabled = false;
  const notifier = new Notifier(store, { log: quiet });
  const sent = [];
  notifier.send = async (m) => { sent.push(m); return { delivered: true, results: {} }; };
  const engine = new Engine(store, notifier, { log: quiet });
  const add = (t) => { store.targets.push(t); return t; };
  return { store, engine, sent, add };
}
const bad = (severity = 'crit') => ({ scope: 'full', problems: [{ key: 'down', severity, message: 'down', immediate: true }], events: [], data: {} });
const good = (events = []) => ({ scope: 'full', problems: [], events, data: {} });
const at = (h, m = 0, day = 15) => new Date(2026, 5, day, h, m).getTime(); // June 2026, local time

// ---------------------------------------------------------------- read-only access

test('read-only sessions can look at everything, change nothing and see no secrets', async () => {
  const { app, client, admin } = await startApp();
  await admin('/api/settings', 'PUT', { networks: { mainnet: { rpcEndpoints: ['http://rpcuser:rpcpass@127.0.0.1:1'] } }, notify: { telegram: { chatId: '987654321' }, ntfy: { topic: 'secret-topic' } } });
  app.store.targets.push({ id: 't1', type: 'daemon', name: 'node', network: 'mainnet', url: 'http://user:hunter2@127.0.0.1:1', notes: 'private-note' });
  app.store.pushSubscriptions.push({ id: 'd1', label: 'my-phone', endpoint: 'https://push.example/x', createdAt: 1 });
  app.store.runtime.refs.mainnet = { height: 5, endpoints: { 'http://rpcuser:rpcpass@127.0.0.1:1': { ok: true } } };
  assert.equal((await admin('/api/viewer', 'POST', { password: 'short' })).status, 400);
  assert.equal((await admin('/api/viewer', 'POST', { password: ADMIN })).status, 400);
  assert.equal((await admin('/api/viewer', 'POST', { password: VIEWER })).status, 200);

  const viewer = await client(VIEWER);
  assert.equal(viewer.role, 'viewer');
  for (const p of ['/api/state', '/api/state?since=', '/api/report', '/api/report.csv', '/api/targets/t1/metrics', '/api/targets/t1/history']) {
    const r = await viewer(p);
    assert.equal(r.status, 200, p);
    for (const secret of ['rpcpass', 'hunter2', 'private-note', '987654321', 'secret-topic', 'my-phone', 'scrypt$']) assert.ok(!r.text.includes(secret), `${p} leaks ${secret}`);
  }
  assert.equal((await viewer('/api/state')).json.role, 'viewer');
  for (const [m, p, b] of [
    ['GET', '/api/export'], ['PUT', '/api/settings', {}], ['POST', '/api/targets', { type: 'tcp', name: 'x', host: 'h', port: 1 }],
    ['PATCH', '/api/targets/t1', { muted: true }], ['DELETE', '/api/targets/t1'], ['POST', '/api/targets/t1/check'], ['POST', '/api/targets/t1/metrics'],
    ['POST', '/api/bulk', { ids: ['t1'], action: 'delete' }], ['POST', '/api/viewer', { password: '' }], ['POST', '/api/pause', { minutes: 5 }],
    ['POST', '/api/pair'], ['POST', '/api/check-now'], ['POST', '/api/alerts/x/ack'], ['POST', '/api/alerts/ack-all'], ['POST', '/api/password', {}],
    ['POST', '/api/logout-all'], ['POST', '/api/notify/test', {}], ['POST', '/api/notify/summary'], ['POST', '/api/import', {}], ['POST', '/api/discover', {}],
    ['POST', '/api/push/subscribe', {}], ['DELETE', '/api/push/devices/d1'],
  ]) assert.equal((await viewer(p, m, b)).status, 403, `${m} ${p}`);
  assert.equal(app.store.targets.length, 1);

  await admin('/api/viewer', 'POST', { password: 'viewer-pass-2' });
  assert.equal((await viewer('/api/state')).status, 401, 'old read-only session ended');
  const second = await client('viewer-pass-2');
  await admin('/api/viewer', 'POST', { password: '' });
  assert.equal((await second('/api/state')).status, 401);
  const state = await admin('/api/state');
  assert.equal(state.json.role, 'admin');
  assert.match(state.text, /private-note/);
});

// ---------------------------------------------------------------- status page

test('the status page is off by default and exposes only what was published', async () => {
  const { app, client, admin } = await startApp();
  const anon = await client();
  for (const p of ['/status', '/status.html', '/api/public/status']) assert.equal((await anon(p)).status, 404, p);
  app.store.targets.push({ id: 'a', type: 'tcp', name: 'Shown', host: '10.1.2.3', port: 1, public: true, notes: 'n' }, { id: 'b', type: 'tcp', name: 'Hidden', host: 'h', port: 1 });
  app.engine.processResult(app.store.getTarget('a'), bad(), Date.now());
  await admin('/api/settings', 'PUT', { statusPage: { enabled: true, title: 'My nodes' } });
  assert.equal((await anon('/status')).status, 200);
  const { json, text } = await anon('/api/public/status');
  assert.equal(json.title, 'My nodes');
  assert.deepEqual(json.items.map((i) => [i.name, i.state]), [['Shown', 'down']]);
  assert.deepEqual(Object.keys(json.items[0]).sort(), ['daily', 'name', 'state', 'type', 'uptime']);
  assert.ok(!/10\.1\.2\.3|Hidden/.test(text));
  app.store.getTarget('a').maintenanceUntil = Date.now() + 60000;
  assert.equal((await anon('/api/public/status')).json.items[0].state, 'maintenance');
});

// ---------------------------------------------------------------- bulk, tags, schedule

test('bulk actions change only the selection and refuse bad input', async () => {
  const { app, admin } = await startApp();
  for (const id of ['a', 'b', 'c']) app.store.targets.push({ id, type: 'tcp', name: id, host: 'h', port: 1 });
  const bulk = (action, extra = {}, ids = ['a', 'b']) => admin('/api/bulk', 'POST', { ids, action, ...extra });
  const get = (id) => app.store.getTarget(id);
  assert.equal((await bulk('mute')).json.changed, 2);
  assert.deepEqual([get('a').muted, get('c').muted], [true, undefined]);
  await bulk('unmute'); await bulk('publish'); await bulk('tag', { tag: 'x' }); await bulk('tag', { tag: 'x' }); await bulk('maintenance', { minutes: 30 });
  assert.deepEqual([get('a').muted, get('a').public, get('a').tags], [false, true, ['x']]);
  assert.ok(get('b').maintenanceUntil > Date.now());
  await bulk('untag', { tag: 'x' }); await bulk('maintenance', { minutes: 0 });
  assert.deepEqual([get('a').tags, get('a').maintenanceUntil], [[], 0]);
  for (const [action, extra, ids] of [['nope'], ['constructor'], ['tag'], ['tag', { tag: '<b>' }], ['mute', {}, []], ['mute', {}, ['zzz']]]) {
    assert.equal((await bulk(action, extra, ids)).status, 400, action);
  }
  await bulk('delete');
  assert.deepEqual(app.store.targets.map((t) => t.id), ['c']);
});

test('tags and weekly schedule are validated', async () => {
  const { admin } = await startApp();
  const { json } = await admin('/api/targets', 'POST', { type: 'server', name: 's', tags: 'eu; team-a, eu' });
  assert.deepEqual(json.target.tags, ['eu', 'team-a']);
  const patch = (b) => admin(`/api/targets/${json.target.id}`, 'PATCH', b);
  const ok = await patch({ schedule: { days: [3, 1, 1, 9], start: '03:00', minutes: 60 } });
  assert.deepEqual(ok.json.target.schedule, { days: [1, 3], start: '03:00', minutes: 60 });
  assert.equal((await patch({ schedule: null })).json.target.schedule, null);
  for (const b of [{ tags: ['<x>'] }, { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }, { schedule: { days: [], start: '03:00', minutes: 60 } },
    { schedule: { days: [1], start: '25:00', minutes: 60 } }, { schedule: { days: [1], start: '03:00', minutes: 5000 } }]) {
    assert.equal((await patch(b)).status, 400, JSON.stringify(b));
  }
});

test('weekly maintenance crosses midnight, holds alerts and is left out of uptime', async () => {
  const day = new Date(at(12)).getDay();
  const s = { days: [day], start: '23:00', minutes: 120 };
  assert.equal(scheduledUntil(s, at(22, 59)), 0);
  assert.equal(scheduledUntil(s, at(23)), at(1, 0, 16));
  assert.equal(scheduledUntil(s, at(0, 59, 16)), at(1, 0, 16));
  assert.equal(scheduledUntil(s, at(1, 0, 16)), 0);
  assert.equal(scheduledUntil(s, at(23, 0, 16)), 0);
  assert.equal(scheduledUntil(null, at(23)), 0);

  const { store, engine, sent, add } = engineSetup();
  const t = add({ id: 't1', type: 'tcp', name: 'x', schedule: s });
  engine.processResult(t, good(), at(22));
  engine.processResult(t, bad(), at(23, 30));
  await engine.flushOutbox();
  assert.equal(sent.length, 0);
  assert.deepEqual(store.daily.t1, { [dayKey(at(22))]: [1, 1, 0] });
});

// ---------------------------------------------------------------- snooze, summary

test('a snoozed alert stays quiet, then comes back', async () => {
  const { store, engine, sent, add } = engineSetup();
  engine.processResult(add({ id: 't1', type: 'tcp', name: 'x' }), bad('warn'), Date.now());
  await engine.flushOutbox();
  engine.ack('t1:down', 'dashboard', 60);
  const a = store.alerts['t1:down'];
  engine.processReminders(Date.now() + 59 * 60000);
  await engine.flushOutbox();
  assert.deepEqual([sent.length, a.acked], [1, true]);
  engine.processReminders(Date.now() + 61 * 60000);
  engine.processReminders(Date.now() + 61 * 60000);
  await engine.flushOutbox();
  assert.deepEqual([sent.length, sent[1].kind, a.acked, a.snoozedUntil], [2, 'remind', false, null]);
});

test('the daily summary is sent once a day, not late and not while paused', async () => {
  const { store, engine, sent, add } = engineSetup();
  engine.processResult(add({ id: 't1', type: 'tcp', name: 'x' }), bad(), at(8));
  engine.outbox = [];
  const n = store.settings.notify;
  store.updateSettings({ notify: { minSeverity: 'crit' } });
  const run = async (t) => { engine.maybeSendSummary(t); await engine.flushOutbox(); return sent.length; };
  assert.equal(await run(at(9)), 0, 'off by default');
  store.updateSettings({ notify: { dailySummary: { enabled: true, time: '09:00' } } });
  assert.equal(await run(at(8, 59)), 0);
  assert.equal(await run(at(10, 1)), 0, 'an hour late: skipped');
  assert.equal(await run(at(9, 1)), 1);
  assert.equal(await run(at(9, 2)), 1);
  assert.match(sent[0].title, /1 critical/);
  assert.equal(await run(at(9, 0, 16)), 2);
  store.settings.notify.pausedUntil = Date.now() + 60000;
  assert.equal(await run(at(9, 0, 17)), 2);
  assert.ok(n);
});

// ---------------------------------------------------------------- metrics, reports, storage

test('metrics are averaged per half hour, skip gaps and stay bounded', () => {
  const { store, add } = engineSetup();
  const t = add({ id: 't1', type: 'daemon', name: 'x' });
  recordMetrics(store, t, { ms: 100, lag: 0, outgoing: 5 }, at(1, 1));
  recordMetrics(store, t, { ms: 300 }, at(1, 2));
  recordMetrics(store, t, { error: 'x' }, at(1, 3));
  const s = Object.fromEntries(metricSeries(store, t).map((x) => [x.key, x.points]));
  assert.deepEqual(s, { ms: [[at(1), 200]], lag: [[at(1), 0]], peers: [[at(1), 5]] });
  for (let i = 0; i < 400; i++) recordMetrics(store, t, { ms: i }, at(2) + i * 1800000);
  assert.equal(store.metrics.t1.length, 336);
  assert.equal(store.metrics.t1.at(-1)[2], 399);
});

test('report: uptime, overlapping incidents, rewards and safe CSV', () => {
  assert.equal(coveredMs([[0, 10], [5, 15], [6, 7], [20, 25]]), 20);
  const { store, engine, add } = engineSetup();
  const t = add({ id: 't1', type: 'masternode', name: '=HYPERLINK("x")', network: 'mainnet' });
  engine.processResult(t, bad(), at(10));
  engine.processResult(t, good(), at(11));
  engine.processResult(t, good([{ kind: 'reward', severity: 'info', message: 'r' }]), at(11, 30));
  store.incidents.push({ targetId: 't1', targetName: t.name, severity: 'crit', message: '-1', start: at(10, 30), end: at(11, 30) });
  engine.processResult(t, bad('warn'), at(12));
  const r = buildReport(store, 7, at(13));
  const row = r.targets[0];
  assert.equal(r.dates.length, 7);
  assert.equal(row.uptime, 0.75, 'only critical counts as down');
  assert.deepEqual(row.daily, [null, null, null, null, null, null, 0.75]);
  assert.deepEqual([row.incidents, row.downtimeSec, row.avgRecoverySec, row.rewards], [2, 5400, 3600, 1]);
  assert.equal(r.incidents[0].end, null, 'open alert is listed');
  assert.match(reportCsv(r, 'uptime'), /\r\n"'=HYPERLINK\(""x""\)",masternode,mainnet,,75,2,5400,3600,1,/);
  assert.match(reportCsv(r, 'incidents'), /,crit,'-1,/);
});

test('records survive a restart, go away with the target and are backfilled on upgrade', () => {
  const { store, engine, add } = engineSetup();
  const now = Date.now();
  const t = add({ id: 't1', type: 'tcp', name: 'x' });
  engine.processResult(t, { ...bad(), data: { ms: 5 } }, now - 1000);
  engine.processResult(t, good(), now);
  store.flushAll();
  const again = new Store(store.dataDir);
  assert.deepEqual([again.daily, again.metrics, again.incidents], [store.daily, store.metrics, store.incidents]);
  assert.equal(again.incidents.length, 1);
  engine.removeTargetState('t1');
  assert.deepEqual([store.daily, store.metrics, store.incidents], [{}, {}, []]);

  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ targets: [{ id: 't1', type: 'tcp', name: 'x' }] }));
  fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify({ t1: [[at(1), 0, 5, 5], [at(2), 3, 1, 5], [at(3), -1, 0, 0]] }));
  assert.deepEqual(new Store(dir).daily, { t1: { [dayKey(at(1))]: [6, 10, 0] } });
});

test('chart axes use round steps that cover the data', () => {
  assert.deepEqual(niceTicks(7), [0, 2, 4, 6, 8]);
  assert.deepEqual(niceTicks(100), [0, 25, 50, 75, 100]);
  assert.deepEqual(niceTicks(0), [0, 1]);
  for (const v of [0.03, 1, 3.3, 999, 12345]) assert.ok(niceTicks(v).at(-1) >= v);
});
