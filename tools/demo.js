// Demo with simulated nodes: `npm run demo`. Uses a throwaway data directory, contacts no
// Beldex nodes and sends no notifications. Prints a one-time sign-in link.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { randomToken, dayKey } from '../src/util.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const PORT = Number(process.env.DEMO_PORT || 8788);
const PASSWORD = randomToken(12);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-demo-'));
const app = createApp({
  dataDir, port: PORT, host: '127.0.0.1', adminPassword: PASSWORD, publicUrl: '', cookieSecure: false,
  noScheduler: true, demo: true, trustProxy: false, heartbeatUrl: '', metricsToken: '',
  log: { info() {}, warn: console.warn, error: console.error },
});
const { store, engine } = app;
const MIN = 60000; const DAY = 86400000;
const now0 = Date.now();
const rnd = (a, b) => a + Math.random() * (b - a);
const wave = (t, period, a, b) => a + (b - a) * (0.5 + 0.5 * Math.sin((t / period) * 2 * Math.PI));
let height = 6042800;

store.settings.notify.webpush.enabled = false;
store.settings.notify.desktop.enabled = false;
store.settings.networks.testnet.enabled = true;
store.settings.statusPage = { enabled: true, title: 'Demo node status' };

const T = (id, type, name, extra) => { store.targets.push({ id, type, name, createdAt: now0 - 60 * DAY, ...extra }); };
const pk = (c) => c.repeat(64);
T('d_mn1', 'masternode', 'MN-01', { network: 'mainnet', pubkey: pk('a'), tags: ['frankfurt'], public: true });
T('d_mn2', 'masternode', 'MN-02', { network: 'mainnet', pubkey: pk('b'), tags: ['frankfurt'], public: true });
T('d_mn3', 'masternode', 'MN-03', { network: 'mainnet', pubkey: pk('c'), tags: ['helsinki'], public: true });
T('d_tn1', 'masternode', 'TN-01', { network: 'testnet', pubkey: pk('d'), tags: ['helsinki'] });
T('d_rpc', 'daemon', 'Own RPC node', { network: 'mainnet', url: 'http://192.0.2.10:19091', tags: ['frankfurt'] });
T('d_exp', 'explorer', 'Block explorer', { network: 'mainnet', url: 'https://explorer.example.com', public: true });
T('d_exit', 'server', 'Exit-01', { role: 'exitnode', tags: ['helsinki'], public: true, schedule: { days: [0], start: '03:00', minutes: 60 } });
T('d_host', 'server', 'MN host 1', { role: 'masternode', tags: ['frankfurt'] });
T('d_ss', 'tcp', 'Storage port MN-01', { host: '192.0.2.10', port: 22021, tags: ['frankfurt'] });

const VERSIONS = { node: '7.0.4', storage: '2.5.0', belnet: '0.9.9' };
const lastReward = { d_mn1: 1500, d_mn2: 700, d_mn3: 2300, d_tn1: 90 }; // blocks ago
function result(t, now) {
  const seed = t.id.length + t.id.charCodeAt(t.id.length - 1);
  if (t.type === 'masternode') {
    const every = t.network === 'testnet' ? 10 : 60;
    const age = ((now / MIN + seed * 7) % every) * 60;
    const decomm = t.id === 'd_mn3' && now > now0 - 50 * MIN;
    const h = t.network === 'testnet' ? 4001200 : height;
    return {
      problems: decomm ? [{ key: 'decommissioned', severity: 'crit', immediate: true, message: 'Decommissioned (reason: uptime). Deregistration in ~2,780 blocks (~23h 10m) unless it recovers.' }] : [],
      data: {
        pubkey: t.pubkey, active: !decomm, funded: true, ip: '192.0.2.10', height: h, proofAgeSec: age, lastProof: Math.floor(now / 1000 - age), versions: VERSIONS,
        storageReachable: true, belnetReachable: !decomm, checkpointVotes: { voted: 8, missed: 0 }, posVotes: { voted: 8, missed: 0 },
        decommissionCount: decomm ? 1 : 0, earnedDowntimeBlocks: decomm ? 2780 : 2880, lastRewardHeight: h - lastReward[t.id], blocksSinceReward: lastReward[t.id],
        nextRewardBlocks: decomm ? null : 2600 - lastReward[t.id], registrationHeight: h - 170000, unlockHeight: 0,
        stake: { required: 10000, contributed: 10000, reserved: 10000, contributors: [] },
      },
      summary: decomm ? 'Decommissioned' : `Active · proof ${Math.floor(age / 60)}m ago`,
    };
  }
  if (t.type === 'server') {
    const disk = t.id === 'd_exit' ? 87 - ((now0 - now) / DAY) * 1.6 : 61 - ((now0 - now) / DAY) * 0.4;
    const mem = wave(now + seed * 1e6, DAY, 42, 63) + rnd(-2, 2);
    const load = +Math.max(0.05, wave(now, DAY / 2, 0.4, 1.7) + rnd(-0.2, 0.2)).toFixed(2);
    const net = wave(now, DAY, 1.2e6, 9e6) * rnd(0.85, 1.15);
    return {
      problems: disk >= 85 ? [{ key: 'disk:/', severity: 'warn', message: `Disk / ${disk.toFixed(0)}% full` }] : [],
      data: {
        role: t.role, agentVersion: VERSION, hostname: t.name.toLowerCase().replaceAll(' ', '-'), os: 'Ubuntu 24.04 LTS', kernel: '6.8.0', uptimeSec: 41 * 86400, cpus: 4,
        load: [load, load, load], memPct: mem, mem: { total: 16e9, available: 16e9 * (1 - mem / 100), swap_total: 0, swap_free: 0 },
        disks: [{ mount: '/', total: 5e11, used: 5e9 * disk, free: 5e9 * (100 - disk), pct: +disk.toFixed(1) }],
        net: { iface: 'eth0', rxRate: net * 0.55, txRate: net * 0.45 }, ntpSynced: true, skewSec: 0.1,
        services: (t.role === 'exitnode' ? ['belnet.service'] : ['beldexd.service', 'beldex-storage-server.service', 'belnet.service']).map((name) => ({ name, state: 'active', sub: 'running', restarts: 0 })),
        containers: [], daemons: [], http: [], mnPubkeys: [], mnNodes: [], nettypes: [], belnet: null,
      },
      summary: `mem ${mem.toFixed(0)}% · disk ${disk.toFixed(0)}% · load ${load.toFixed(2)}`,
    };
  }
  const slow = t.type === 'explorer' && now > now0 - 1.4 * DAY && now < now0 - 1.25 * DAY;
  const ms = Math.round((t.type === 'tcp' ? rnd(18, 34) : t.type === 'daemon' ? rnd(60, 140) : rnd(180, 420)) * (slow ? 14 : 1));
  const lag = Math.random() < 0.1 ? 1 : 0;
  return {
    problems: slow && ms > 4000 ? [{ key: 'slow', severity: 'warn', message: `Slow response: ${ms} ms` }] : [],
    data: { ms, height, lag, outgoing: 8, incoming: Math.round(rnd(18, 32)), version: '7.0.4', nettype: 'mainnet', status: 200, certDaysLeft: 61 },
    summary: t.type === 'tcp' ? `Open · ${ms} ms` : `Height ${height.toLocaleString()} · ${lag ? '1 behind' : 'synced'} · ${ms} ms`,
  };
}

function step(now) {
  store.runtime.refs = {
    mainnet: { height, at: now, changedAt: now, endpoints: {} }, testnet: { height: 4001200, at: now, changedAt: now, endpoints: {} },
  };
  for (const t of store.targets) if (t.id.startsWith('d_') && t.type === 'server') store.runtime.reports[t.id] = { receivedAt: now, body: { interval: 60 } };
  for (const t of store.targets) if (t.id.startsWith('d_')) engine.processResult(t, { scope: 'full', events: [], ...result(t, now) }, now);
}

// Seven days through the real alert engine, then older days filled in directly.
const realNow = Date.now;
for (let t = now0 - 7 * DAY; t < now0; t += 10 * MIN) {
  Date.now = () => t; // events get the simulated time
  step(t);
}
Date.now = realNow;
step(now0);
engine.outbox.length = 0;
for (const t of store.targets) {
  for (let d = 60; d > 7; d--) {
    const ts = now0 - d * DAY;
    const bad = Math.random() < 0.06 ? Math.round(rnd(5, 90)) : 0;
    store.daily[t.id][dayKey(ts)] = [1440 - bad, 1440, 0];
    if (bad) store.incidents.push({ targetId: t.id, targetName: t.name, severity: 'crit', message: t.type === 'server' ? 'No report — server down, network issue or agent stopped' : 'Not reachable (simulated outage)', start: ts, end: ts + bad * MIN });
  }
  if (t.type === 'masternode') for (const k of Object.keys(store.daily[t.id])) if (Math.random() < 0.8) store.daily[t.id][k][2] = 1;
}
store.incidents.sort((a, b) => b.end - a.end);
store.runtime.networkSummaries = Object.fromEntries([['mainnet', height, 2874], ['testnet', 4001200, 41]].map(([n, h, active]) => [n, { height: h, active, total: active + 6, decommissioned: 4, awaiting: 2, majority: VERSIONS }]));
store.runtime.lastCycle = { at: now0, ms: 640, networks: ['mainnet', 'testnet'] };

await app.start().catch((e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. Try: DEMO_PORT=8799 npm run demo` : e);
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
});
const base = `http://127.0.0.1:${PORT}`;
const headers = { 'content-type': 'application/json', 'x-bdxmon': '1' };
const login = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
headers.cookie = login.headers.get('set-cookie').split(';')[0];
const { code } = await (await fetch(`${base}/api/pair`, { method: 'POST', headers, body: '{}' })).json();

setInterval(() => {
  height++;
  step(Date.now());
  engine.outbox.length = 0;
  store.runtime.lastCycle = { ...store.runtime.lastCycle, at: Date.now() };
  engine.onUpdate();
}, 15000);

console.log(`Demo with simulated data is running.

  Open (signs you in, works once, 10 min):  ${base}/#/pair/${code}
  Password for later sign-ins:              ${PASSWORD}
  Public status page:                       ${base}/status

Stop with Ctrl+C; the demo data is deleted.`);
const quit = async () => { await app.stop(); fs.rmSync(dataDir, { recursive: true, force: true }); process.exit(0); };
process.on('SIGINT', quit);
process.on('SIGTERM', quit);
