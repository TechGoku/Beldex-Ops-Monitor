import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createApp } from '../src/server.js';

const require = createRequire(import.meta.url);
const ece = require('http_ece');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/mn-state.json')));
const quiet = { info() {}, warn() {}, error: (...a) => console.error(...a) };

const H = 6000000;
const PK_OK = 'a1'.repeat(32);
const PK_DECOMM = 'b2'.repeat(32);
const PK_TEST = 'c3'.repeat(32);
const OPERATOR = `bx${'7Q'.repeat(47)}7`; // base58-shaped fake wallet address
const TESTNET_WALLET = `9${'zK'.repeat(47)}z`;
const TH = 4000000;
let testDaemonUrl;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-it-'));
const servers = [];
const webhookHits = [];
const pushHits = [];
let app; let base; let cookie; let daemonUrl; let dnsPort; let closedPort;

function listen(server, host = '127.0.0.1') {
  servers.push(server);
  return new Promise((r) => server.listen(0, host, () => r(server.address().port)));
}
// Async (the monitor runs in this process, so a sync spawn would deadlock).
function runAgent(args, env = process.env) {
  return new Promise((resolve) => {
    const p = spawn('python3', ['-I', path.join(ROOT, 'agent/beldex-agent.py'), ...args], { env });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
function readAll(req) {
  return new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
}

function mnState(pk, over) {
  return {
    ...structuredClone(FIXTURE), master_node_pubkey: pk, public_ip: '127.0.0.1', operator_address: OPERATOR,
    last_uptime_proof: Math.floor(Date.now() / 1000) - 600, last_reward_block_height: H - 50, ...over,
  };
}

before(async () => {
  // Free port that is closed (for a failing port probe).
  const probe = http.createServer();
  closedPort = await listen(probe);
  await new Promise((r) => probe.close(r));
  servers.splice(servers.indexOf(probe), 1);

  // Fake beldexd JSON-RPC
  const daemon = http.createServer(async (req, res) => {
    const body = JSON.parse((await readAll(req)).toString() || '{}');
    const now = Math.floor(Date.now() / 1000);
    let result;
    if (body.method === 'get_info') {
      result = { status: 'OK', height: H, mainnet: true, nettype: 'mainnet', version: '7.0.4', outgoing_connections_count: 8, incoming_connections_count: 4, master_node: true, last_storage_server_ping: now - 20, last_belnet_ping: now - 20, free_space: 50e9 };
    } else if (body.method === 'get_master_nodes') {
      const all = [
        mnState(PK_OK, { storage_port: daemonPort, quorumnet_port: closedPort }),
        mnState(PK_DECOMM, { active: false, earned_downtime_blocks: 300, last_decomm_reasons: { all: ['uptime'] } }),
        ...Array.from({ length: 5 }, (_, i) => mnState(String(i).repeat(64), { last_reward_block_height: H - 3000 + i })),
      ];
      const want = body.params?.master_node_pubkeys;
      result = { status: 'OK', height: H - 1, master_node_states: want ? all.filter((s) => want.includes(s.master_node_pubkey)) : all };
    } else if (body.method === 'get_master_node_status') {
      result = { status: 'OK', master_node_state: { master_node_pubkey: PK_OK, active: true, funded: true, registration_height: 1 } };
    } else {
      res.writeHead(200); res.end(JSON.stringify({ error: { code: -32601, message: 'Method not found' } })); return;
    }
    // Emit a raw 64-bit swarm id like the real daemon does.
    const json = JSON.stringify({ id: '0', jsonrpc: '2.0', result }).replace(/"swarm_id":"(\d+)"/g, '"swarm_id":$1');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(json);
  });
  const daemonPort = await listen(daemon);
  daemonUrl = `http://127.0.0.1:${daemonPort}`;

  // Fake testnet daemon: one node whose uptime proof is 18 min old (late on testnet, fine on mainnet)
  testDaemonUrl = `http://127.0.0.1:${await listen(http.createServer(async (req, res) => {
    const body = JSON.parse((await readAll(req)).toString() || '{}');
    let result;
    if (body.method === 'get_info') result = { status: 'OK', height: TH, mainnet: false, nettype: 'testnet' };
    else if (body.method === 'get_master_nodes') {
      const st = mnState(PK_TEST, { last_uptime_proof: Math.floor(Date.now() / 1000) - 18 * 60, operator_address: `9${'aB'.repeat(47)}a`, last_reward_block_height: TH - 5 });
      st.contributors = [{ address: st.operator_address, amount: 6000e9 }, { address: TESTNET_WALLET, amount: 4000e9 }];
      const want = body.params?.master_node_pubkeys;
      result = { status: 'OK', height: TH - 1, master_node_states: want && !want.includes(PK_TEST) ? [] : [st] };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: '0', jsonrpc: '2.0', result }));
  }))}`;

  // Fake explorer, 15 blocks behind
  const explorerPort = await listen(http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><span title="Current chain height">Height: <span class="topbar-price">${H - 15}</span></span></html>`);
  }));
  // Fake webhook
  const hookPort = await listen(http.createServer(async (req, res) => {
    webhookHits.push(JSON.parse((await readAll(req)).toString()));
    res.writeHead(204); res.end();
  }));
  // Fake push service (HTTPS, self-signed)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem')], { stdio: 'ignore' });
  const pushPort = await listen(https.createServer({ key: fs.readFileSync(path.join(tmp, 'k.pem')), cert: fs.readFileSync(path.join(tmp, 'c.pem')) }, async (req, res) => {
    pushHits.push({ headers: req.headers, body: await readAll(req) });
    res.writeHead(201); res.end();
  }));
  // Fake BelNet DNS: answers CNAME localhost.bdx -> testexitaddr.bdx
  const dns = dgram.createSocket('udp4');
  dns.on('message', (msg, rinfo) => {
    const qEnd = msg.indexOf(0, 12) + 5;
    const question = msg.subarray(12, qEnd);
    const name = Buffer.concat([...'testexitaddr.bdx'.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
    const header = Buffer.from([msg[0], msg[1], 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
    const answer = Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 5, 0, 1, 0, 0, 0, 60]), Buffer.from([0, name.length]), name]);
    dns.send(Buffer.concat([header, question, answer]), rinfo.port, rinfo.address);
  });
  await new Promise((r) => dns.bind(0, '127.0.0.1', r));
  dnsPort = dns.address().port;
  servers.push({ close: (cb) => { dns.close(); cb && cb(); } });

  app = createApp({
    dataDir: path.join(tmp, 'data'), port: 0, host: '127.0.0.1', adminPassword: 'integration-pass-123',
    noScheduler: true, cookieSecure: false, publicUrl: '', log: quiet,
    pushAgent: new https.Agent({ rejectUnauthorized: false }),
  });
  const addr = await app.start();
  base = `http://127.0.0.1:${addr.port}`;
  app.store.updateSettings({ networks: { mainnet: { rpcEndpoints: [daemonUrl] } } });

  test.explorerUrl = `http://127.0.0.1:${explorerPort}/`;
  test.hookUrl = `http://127.0.0.1:${hookPort}/hook`;
  test.pushUrl = `https://127.0.0.1:${pushPort}/push/abc`;
});

after(async () => {
  await app.stop();
  for (const s of servers) await new Promise((r) => s.close(r));
});

async function call(p, { method = 'GET', body, headers = {}, auth = true } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', 'x-bdxmon': '1', ...(auth && cookie ? { cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}

test('auth, CSRF header and static security headers', async () => {
  assert.equal((await call('/api/state', { auth: false })).status, 401);
  assert.equal((await call('/api/login', { method: 'POST', body: { password: 'nope' } })).status, 401);
  const noHeader = await fetch(`${base}/api/login`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  assert.equal(noHeader.status, 403);
  const ok = await call('/api/login', { method: 'POST', body: { password: 'integration-pass-123' } });
  assert.equal(ok.status, 200);
  cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(ok.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await call('/api/state')).status, 200);

  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await fetch(`${base}/agent/beldex-agent.py`)).status, 200);
  assert.equal((await fetch(`${base}/%2e%2e/src/server.js`)).status, 404);
  assert.equal((await fetch(`${base}/agent/%2e%2e/src/server.js`)).status, 404);
});

test('input validation', async () => {
  assert.equal((await call('/api/targets', { method: 'POST', body: { type: 'masternode', name: 'x', pubkey: 'zz' } })).status, 400);
  assert.equal((await call('/api/targets', { method: 'POST', body: { type: 'explorer', name: 'x', url: 'javascript:alert(1)' } })).status, 400);
  assert.equal((await call('/api/targets', { method: 'POST', body: { type: 'bogus', name: 'x' } })).status, 400);
  assert.equal((await call('/api/settings', { method: 'PUT', body: { intervals: { checkSec: 1 } } })).status, 400);
  assert.equal((await call('/api/settings', { method: 'PUT', body: { notify: { telegram: { botToken: 'bad token' } } } })).status, 400);
  assert.equal((await call('/api/push/subscribe', { method: 'POST', body: { subscription: { endpoint: 'http://insecure/x', keys: { p256dh: 'a', auth: 'b' } } } })).status, 400);
});

const ids = {};
let agentToken;
const ecdh = crypto.createECDH('prime256v1');
ecdh.generateKeys();
const authSecret = crypto.randomBytes(16);

test('add targets, subscribe push, enable webhook', async () => {
  const add = async (body) => {
    const r = await call('/api/targets', { method: 'POST', body });
    assert.equal(r.status, 201, r.text);
    return r.json;
  };
  ids.mnOk = (await add({ type: 'masternode', name: 'MN-OK', pubkey: PK_OK })).target.id;
  ids.mnBad = (await add({ type: 'masternode', name: 'MN-DECOMM', pubkey: PK_DECOMM })).target.id;
  assert.equal((await call('/api/targets', { method: 'POST', body: { type: 'masternode', name: 'dup', pubkey: PK_OK } })).status, 409);
  ids.daemon = (await add({ type: 'daemon', name: 'RPC', url: daemonUrl.replace('http://', '') })).target.id;
  ids.explorer = (await add({ type: 'explorer', name: 'Explorer', url: test.explorerUrl })).target.id;
  const srv = await add({ type: 'server', name: 'Exit-1', role: 'exitnode' });
  ids.server = srv.target.id;
  agentToken = srv.token;
  assert.ok(agentToken && agentToken.length > 20);
  assert.equal(srv.target.tokenHash, undefined, 'token hash never leaves the server');

  const sub = await call('/api/push/subscribe', {
    method: 'POST',
    body: { subscription: { endpoint: test.pushUrl, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: authSecret.toString('base64url') } }, label: 'Test phone' },
  });
  assert.equal(sub.status, 200, sub.text);
  const s = await call('/api/settings', { method: 'PUT', body: { notify: { minSeverity: 'warn', webhook: { enabled: true, url: test.hookUrl, format: 'json' } } } });
  assert.equal(s.status, 200, s.text);
  assert.equal(s.json.settings.notify.webhook.url, '', 'secret redacted');
  assert.equal(s.json.settings.notify.webhook.urlSet, true);
});

test('agent reports from the real python agent', async () => {
  const cfg = path.join(tmp, 'agent.json');
  fs.writeFileSync(cfg, JSON.stringify({
    monitor_url: base, token: agentToken, role: 'exitnode', services: [], extra_services: ['bdxmon-test-missing-unit.service'],
    beldexd_rpc: [daemonUrl], belnet: { dns: `127.0.0.1:${dnsPort}`, iface: 'lo', exit: true },
  }));
  for (let i = 0; i < 2; i++) {
    const r = await runAgent(['--config', cfg, '--test']);
    assert.equal(r.status, 0, r.stderr);
  }
  const bad = await runAgent(['--config', cfg, '--test'], { ...process.env, BELDEX_AGENT_TOKEN: 'wrong' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /HTTP 401/);
});

test('check cycles produce the right states, alerts and notifications', async () => {
  await app.engine.runCycle();
  await app.engine.runCycle();
  const { json: st } = await call('/api/state');
  const byId = Object.fromEntries(st.targets.map((t) => [t.id, t]));

  const ok = byId[ids.mnOk].result;
  assert.deepEqual(ok.problems.map((p) => p.key), ['port-quorumnet']);
  assert.equal(ok.data.ports.find((p) => p.key === 'storage').ok, true);
  assert.ok(ok.data.nextRewardBlocks > 0);
  assert.equal(st.networks.mainnet.majority.node, '7.0.4');

  assert.equal(byId[ids.mnBad].result.status, 'crit');
  assert.match(byId[ids.mnBad].result.problems[0].message, /Decommissioned \(reason: uptime\)/);
  assert.equal(byId[ids.daemon].result.status, 'ok');
  assert.equal(byId[ids.explorer].result.status, 'warn');
  assert.equal(byId[ids.explorer].result.data.lag, 15);

  const srv = byId[ids.server].result;
  assert.equal(srv.data.belnet.address, 'testexitaddr.bdx');
  assert.equal(srv.data.daemons[0].mn.pubkey, PK_OK);
  assert.ok(srv.problems.some((p) => p.key === 'svc:bdxmon-test-missing-unit.service' && p.severity === 'crit'));
  assert.equal(st.system.status, 'ok');

  const alertKeys = st.alerts.map((a) => a.id).sort();
  assert.ok(alertKeys.includes(`${ids.mnBad}:decommissioned`));
  assert.ok(alertKeys.includes(`${ids.explorer}:lag`));
  assert.ok(alertKeys.includes(`${ids.server}:svc:bdxmon-test-missing-unit.service`));

  // Webhook got the decommission alert
  assert.ok(webhookHits.some((h) => h.kind === 'fire' && /Decommissioned/.test(h.body) && h.title.includes('MN-DECOMM')), JSON.stringify(webhookHits));

  // Push service got real encrypted payloads we can decrypt with the device keys
  assert.ok(pushHits.length >= 3, `push hits: ${pushHits.length}`);
  const hit = pushHits.find((h) => h.headers.urgency === 'high');
  assert.ok(hit, 'critical alerts are sent with high urgency');
  assert.equal(hit.headers['content-encoding'], 'aes128gcm');
  assert.match(hit.headers.authorization, /^vapid t=/);
  const payloads = pushHits.map((h) => JSON.parse(ece.decrypt(h.body, { version: 'aes128gcm', privateKey: ecdh, authSecret }).toString()));
  const decomm = payloads.find((p) => p.title.includes('MN-DECOMM'));
  assert.ok(decomm, JSON.stringify(payloads.map((p) => p.title)));
  assert.equal(decomm.severity, 'crit');
  assert.equal(decomm.url, `#/t/${ids.mnBad}`);
  assert.equal(decomm.alertId, `${ids.mnBad}:decommissioned`);
});

test('acknowledge, maintenance, recovery and delete', async () => {
  const id = `${ids.mnBad}:decommissioned`;
  assert.equal((await call(`/api/alerts/${encodeURIComponent(id)}/ack`, { method: 'POST' })).status, 200);
  let { json: st } = await call('/api/state');
  assert.equal(st.alerts.find((a) => a.id === id).acked, true);

  const m = await call(`/api/targets/${ids.explorer}/maintenance`, { method: 'POST', body: { minutes: 30 } });
  assert.equal(m.json.target.maintenance, true);

  // Remove the missing unit -> the server recovers on the next report.
  const before = webhookHits.length;
  app.engine.ingestReport(app.store.getTarget(ids.server), { ...app.store.runtime.reports[ids.server].body, services: [] });
  await new Promise((r) => setTimeout(r, 200));
  ({ json: st } = await call('/api/state'));
  assert.ok(!st.alerts.some((a) => a.id.startsWith(`${ids.server}:svc:`)));
  assert.ok(webhookHits.slice(before).some((h) => h.kind === 'resolve'), 'recovery notification sent');

  assert.equal((await call(`/api/targets/${ids.mnBad}`, { method: 'DELETE' })).status, 200);
  ({ json: st } = await call('/api/state'));
  assert.ok(!st.alerts.some((a) => a.targetId === ids.mnBad));
});

test('test notification endpoint reports per-channel results', async () => {
  const r = await call('/api/notify/test', { method: 'POST', body: {} });
  assert.equal(r.json.results.webpush, 'sent to 1 device(s)');
  assert.equal(r.json.results.webhook, 'ok');
});

test('mainnet and testnet are monitored side by side with their own rules', async () => {
  const s = await call('/api/settings', { method: 'PUT', body: { networks: { testnet: { enabled: true, rpcEndpoints: [testDaemonUrl] } } } });
  assert.equal(s.status, 200, s.text);
  const r = await call('/api/targets', { method: 'POST', body: { type: 'masternode', name: 'TN-1', network: 'testnet', pubkey: PK_TEST, probePorts: false } });
  assert.equal(r.status, 201, r.text);
  ids.testnet = r.json.target.id;
  // Same pubkey on another network is a different node.
  assert.equal((await call('/api/targets', { method: 'POST', body: { type: 'masternode', name: 'dup', network: 'testnet', pubkey: PK_TEST } })).status, 409);
  assert.equal((await call('/api/targets', { method: 'POST', body: { type: 'masternode', name: 'x', network: 'stagenet', pubkey: PK_TEST } })).status, 400);

  await app.engine.runCycle();
  await app.engine.runCycle();
  const { json: st } = await call('/api/state');
  assert.equal(st.refs.mainnet.height, H);
  assert.equal(st.refs.testnet.height, TH);
  assert.deepEqual(st.activeNetworks, ['mainnet', 'testnet']);
  const tn = st.targets.find((t) => t.id === ids.testnet);
  assert.equal(tn.network, 'testnet');
  // 18 min without a proof: warning on testnet (10-min proofs), not on mainnet (hourly).
  assert.deepEqual(tn.result.problems.map((p) => [p.key, p.severity]), [['uptime-proof', 'warn']]);
  assert.equal(tn.result.data.height, TH - 1);
});

test('discover master nodes by wallet address (operator or contributor) and by IP', async () => {
  let r = await call('/api/discover', { method: 'POST', body: { query: OPERATOR } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.matches.map((m) => m.network), Array(7).fill('mainnet'));
  assert.equal(r.json.matches.find((m) => m.pubkey === PK_OK).tracked, true);
  assert.equal(r.json.matches.find((m) => m.pubkey === '0'.repeat(64)).tracked, false);

  r = await call('/api/discover', { method: 'POST', body: { query: TESTNET_WALLET } });
  assert.deepEqual(r.json.matches.map((m) => [m.network, m.role, m.stake]), [['testnet', 'contributor', 4000]]);

  r = await call('/api/discover', { method: 'POST', body: { query: '127.0.0.1', networks: ['testnet'] } });
  assert.deepEqual(r.json.matches.map((m) => m.pubkey), [PK_TEST]);
  assert.equal((await call('/api/discover', { method: 'POST', body: {} })).status, 400);
});

test('bulk import skips duplicates, reports errors and returns agent tokens', async () => {
  const r = await call('/api/import', {
    method: 'POST',
    body: {
      targets: [
        { type: 'masternode', name: 'again', pubkey: PK_OK }, // duplicate (mainnet default)
        { type: 'masternode', name: 'MN-Z', pubkey: '0'.repeat(64) },
        { type: 'masternode', name: 'bad', pubkey: 'nothex' },
        { type: 'explorer', name: 'TN explorer', network: 'testnet', url: test.explorerUrl },
        { type: 'server', name: 'Exit-2', role: 'exitnode', tokenHash: 'ignored', id: 'evil' },
        { type: 'tcp', name: 'port', host: '127.0.0.1', port: closedPort },
        { type: 'tcp', name: 'port again', host: '127.0.0.1', port: closedPort },
      ],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.added.map((a) => a.name), ['MN-Z', 'TN explorer', 'Exit-2', 'port']);
  assert.deepEqual(r.json.skipped.map((x) => x.index), [0, 6]);
  assert.deepEqual(r.json.errors.map((x) => x.index), [2]);
  assert.equal(r.json.tokens.length, 1);
  assert.notEqual(r.json.tokens[0].id, 'evil');
  const agent = await fetch(`${base}/api/agent/report`, { method: 'POST', headers: { authorization: `Bearer ${r.json.tokens[0].token}`, 'content-type': 'application/json' }, body: '{"host":{}}' });
  assert.equal(agent.status, 200, 'imported server token works');
  assert.equal((await call('/api/import', { method: 'POST', body: { targets: [] } })).status, 400);
});

test('export contains targets and safe settings only', async () => {
  const r = await call('/api/export');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="beldex-ops-monitor-/);
  const doc = r.json;
  assert.equal(doc.app, 'beldex-ops-monitor');
  assert.ok(doc.targets.some((t) => t.type === 'masternode' && t.network === 'testnet' && t.pubkey === PK_TEST));
  assert.ok(doc.targets.every((t) => !('tokenHash' in t) && !('id' in t)));
  assert.equal(JSON.stringify(doc).includes(test.hookUrl), false, 'webhook URL (a secret) is not exported');
  assert.equal(doc.settings.networks.testnet.rpcEndpoints[0], testDaemonUrl);
  // Round trip: importing the export into the same monitor adds nothing new.
  const again = await call('/api/import', { method: 'POST', body: { targets: doc.targets.filter((t) => t.type !== 'server') } });
  assert.equal(again.json.added.length, 0);
});

test('phone pairing: one-time code signs a device in', async () => {
  const p = await call('/api/pair', { method: 'POST' });
  assert.equal(p.status, 200);
  assert.ok(p.json.code.length >= 20);
  assert.equal((await call('/api/pair', { method: 'POST', auth: false })).status, 401, 'only a signed-in device can create codes');
  const redeem = await call('/api/pair/redeem', { method: 'POST', auth: false, body: { code: p.json.code } });
  assert.equal(redeem.status, 200, redeem.text);
  const phoneCookie = redeem.headers.get('set-cookie').split(';')[0];
  const st = await fetch(`${base}/api/state`, { headers: { cookie: phoneCookie } });
  assert.equal(st.status, 200);
  assert.equal((await call('/api/pair/redeem', { method: 'POST', auth: false, body: { code: p.json.code } })).status, 401, 'codes are single-use');
});

test('desktop app channel: notifications over the live stream', async () => {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream?notify=1`, { headers: { cookie }, signal: ctrl.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  await new Promise((r) => setTimeout(r, 100));
  const t = await call('/api/notify/test', { method: 'POST', body: { channel: 'desktop' } });
  assert.equal(t.json.results.desktop, 'sent to 1 app(s)');
  let buf = '';
  const deadline = Date.now() + 3000;
  while (!buf.includes('event: notify') && Date.now() < deadline) {
    const { value } = await reader.read();
    buf += Buffer.from(value).toString();
  }
  ctrl.abort();
  const line = buf.split('\n').find((l) => l.startsWith('data: {'));
  const payload = JSON.parse(line.slice(6));
  assert.match(payload.title, /Test notification/);
  await new Promise((r) => setTimeout(r, 100));
  const none = await call('/api/notify/test', { method: 'POST', body: { channel: 'desktop' } });
  assert.equal(none.json.results.desktop, 'skipped: no desktop app connected');
});

