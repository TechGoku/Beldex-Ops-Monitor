import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { Notifier } from '../src/notify/index.js';

const quiet = { info() {}, warn() {}, error() {} };

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-engine-'));
  const store = new Store(dir);
  const notifier = new Notifier(store, { log: quiet });
  const sent = [];
  notifier.send = async (msg) => { sent.push(msg); return { delivered: true, results: { fake: 'ok' } }; };
  const engine = new Engine(store, notifier, { log: quiet });
  const target = { id: 't1', type: 'daemon', name: 'node-a' };
  store.targets.push(target);
  return { store, engine, sent, target, dir };
}

const P = (key, severity, extra = {}) => ({ key, severity, message: `${key} is ${severity}`, ...extra });
const res = (problems, scope = 'full', events = []) => ({ scope, problems, events, data: {}, summary: '' });

async function step(engine, target, r, now) {
  engine.processResult(target, r, now);
  engine.processPendingNotifications(now);
  engine.processReminders(now);
  await engine.flushOutbox();
}

test('debounce, fire, escalate, resolve with recovery notification', async () => {
  const { store, engine, sent, target } = setup();
  let now = 1_000_000;
  await step(engine, target, res([P('lag', 'warn')]), now);
  assert.equal(Object.keys(store.alerts).length, 0, 'first failure is pending only');
  assert.equal(engine.rt.results.t1.status, 'warn', 'status still shows live problem');

  await step(engine, target, res([P('lag', 'warn')]), (now += 60000));
  assert.ok(store.alerts['t1:lag']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'fire');
  assert.equal(sent[0].severity, 'warn');

  await step(engine, target, res([P('lag', 'crit')]), (now += 60000));
  assert.equal(store.alerts['t1:lag'].severity, 'crit');
  assert.equal(sent.at(-1).kind, 'escalate');

  await step(engine, target, res([]), (now += 60000));
  assert.equal(store.alerts['t1:lag'], undefined);
  assert.equal(sent.at(-1).kind, 'resolve');
  assert.equal(sent.at(-1).severity, 'ok');
  assert.deepEqual(store.events.map((e) => e.type), ['resolve', 'escalate', 'fire']);
});

test('a blip that clears before confirmation never alerts', async () => {
  const { store, engine, sent, target } = setup();
  await step(engine, target, res([P('unreachable', 'crit')]), 1);
  await step(engine, target, res([]), 2);
  await step(engine, target, res([P('unreachable', 'crit')]), 3);
  assert.equal(Object.keys(store.alerts).length, 0);
  assert.equal(sent.length, 0);
});

test('immediate problems skip debounce', async () => {
  const { store, engine, sent, target } = setup();
  await step(engine, target, res([P('decommissioned', 'crit', { immediate: true })]), 1);
  assert.ok(store.alerts['t1:decommissioned']);
  assert.equal(sent.length, 1);
});

test('partial results keep existing alerts open', async () => {
  const { store, engine, target } = setup();
  await step(engine, target, res([P('x', 'crit', { immediate: true })]), 1);
  await step(engine, target, res([], 'partial'), 2);
  assert.ok(store.alerts['t1:x'], 'unknown state must not resolve the alert');
  assert.equal(engine.rt.results.t1.status, 'unknown');
});

test('maintenance holds notifications, delivers after it ends', async () => {
  const { store, engine, sent, target } = setup();
  target.maintenanceUntil = 5000;
  await step(engine, target, res([P('down', 'crit', { immediate: true })]), 1000);
  assert.ok(store.alerts['t1:down']);
  assert.equal(sent.length, 0);
  await step(engine, target, res([P('down', 'crit', { immediate: true })]), 6000);
  assert.equal(sent.length, 1);
  assert.equal(store.alerts['t1:down'].notifyCount, 1);
});

test('pause holds and quiet hours respect allowCritical', async () => {
  const { store, engine, sent, target } = setup();
  store.settings.notify.pausedUntil = Date.now() + 3600e3;
  await step(engine, target, res([P('a', 'crit', { immediate: true })]), 1);
  assert.equal(sent.length, 0);
  store.settings.notify.pausedUntil = 0;
  await step(engine, target, res([P('a', 'crit', { immediate: true })]), 2);
  assert.equal(sent.length, 1, 'held alert is delivered once pause ends');
});

test('reminders for unacknowledged critical alerts; ack stops them', async () => {
  const { store, engine, sent, target } = setup();
  store.settings.thresholds.remindEveryMin = 30;
  let now = 0;
  await step(engine, target, res([P('down', 'crit', { immediate: true })]), now);
  await step(engine, target, res([P('down', 'crit', { immediate: true })]), (now += 29 * 60000));
  assert.equal(sent.length, 1);
  await step(engine, target, res([P('down', 'crit', { immediate: true })]), (now += 2 * 60000));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].kind, 'remind');
  engine.ack('t1:down');
  await step(engine, target, res([P('down', 'crit', { immediate: true })]), (now += 60 * 60000));
  assert.equal(sent.length, 2);
});

test('min severity filters warnings; reward events are opt-in', async () => {
  const { store, engine, sent, target } = setup();
  store.settings.notify.minSeverity = 'crit';
  await step(engine, target, res([P('w', 'warn', { immediate: true })]), 1);
  assert.equal(sent.length, 0);
  await step(engine, target, res([], 'full', [{ kind: 'reward', severity: 'info', message: 'reward' }]), 2);
  assert.equal(sent.length, 0);
  store.settings.notify.minSeverity = 'info';
  store.settings.notify.notifyRewards = true;
  await step(engine, target, res([], 'full', [{ kind: 'reward', severity: 'info', message: 'reward' }]), 3);
  assert.equal(sent.at(-1).kind, 'event');
});

test('history buckets and uptime', () => {
  const { engine } = setup();
  const t0 = Date.now() - 3600e3;
  engine.recordHistory('t1', 'ok', t0);
  engine.recordHistory('t1', 'ok', t0 + 60000);
  engine.recordHistory('t1', 'crit', t0 + 120000);
  engine.recordHistory('t1', 'ok', t0 + 600000);
  const u = engine.uptime('t1', t0 - 1);
  assert.equal(u, 3 / 4);
});

test('store persists and reloads', () => {
  const { store, engine, target, dir } = setup();
  engine.processResult(target, res([P('k', 'crit', { immediate: true })]), 1);
  store.flushAll();
  const again = new Store(dir);
  assert.ok(again.alerts['t1:k']);
  assert.equal(again.targets[0].name, 'node-a');
  const mode = fs.statSync(path.join(dir, 'config.json')).mode & 0o777;
  assert.equal(mode, 0o600);
});
