// Security and robustness: secrets in messages, redirects, untrusted agent reports, sign-out, limits.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../src/server.js';
import { Store, DEFAULT_SETTINGS, thresholdsFor } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { Notifier } from '../src/notify/index.js';
import { Auth } from '../src/auth.js';
import { rpcCall } from '../src/rpc.js';
import { checkHttp, extractHeight } from '../src/checks/http.js';
import { evaluateServer, sanitizeReport } from '../src/checks/server.js';
import { httpRequest, redactUrl, isPrivateAddress } from '../src/util.js';

const quiet = { info() {}, warn() {}, error() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-hard-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond) => { for (let i = 0; i < 150 && !cond(); i++) await sleep(20); return cond(); };
const PASS = 'hardening-pass-1';
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version;

async function listen(handler, tls = null) {
  const onRequest = async (req, res) => {
    const c = []; for await (const d of req) c.push(d);
    handler(req, res, Buffer.concat(c).toString());
  };
  const s = tls ? https.createServer(tls, onRequest) : http.createServer(onRequest);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => { s.close(r); s.closeAllConnections(); }));
  return `${tls ? 'https' : 'http'}://127.0.0.1:${s.address().port}`;
}

async function closedPort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

async function startApp(opts = {}) {
  const app = createApp({ dataDir: tmpDir(), port: 0, host: '127.0.0.1', adminPassword: PASS, noScheduler: true, cookieSecure: false, publicUrl: '', log: quiet, ...opts });
  const { port } = await app.start();
  cleanup.push(() => app.stop());
  const base = `http://127.0.0.1:${port}`;
  const login = async (password = PASS) => {
    const headers = { 'content-type': 'application/json', 'x-bdxmon': '1' };
    const r = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ password }) });
    assert.equal(r.status, 200);
    headers.cookie = r.headers.get('set-cookie').split(';')[0];
    return headers;
  };
  return { app, base, port, login, headers: await login() };
}

function engineSetup() {
  const store = new Store(tmpDir());
  cleanup.push(() => store.close());
  store.updateSettings({ notify: { webpush: { enabled: false }, desktop: { enabled: false } } });
  const notifier = new Notifier(store, { log: quiet });
  const engine = new Engine(store, notifier, { log: quiet });
  return { store, engine, notifier };
}

const th = thresholdsFor(DEFAULT_SETTINGS, 'mainnet');
const httpCtx = (over = {}) => ({ th, now: Date.now(), refHeight: null, ...over });

// ---------------------------------------------------------------- credentials in messages

test('redactUrl removes user:password from URLs and from text containing them', () => {
  assert.equal(redactUrl('http://user:pa55@host:19091/json_rpc'), 'http://host:19091/json_rpc');
  assert.equal(redactUrl('https://token@host/x?y=1'), 'https://host/x?y=1');
  assert.equal(redactUrl('http://u:p@ss@host/'), 'http://host/', 'an unencoded @ in the password');
  assert.equal(redactUrl('failed — http://a:b@h1:1: refused; http://c:d@h2:2: timeout'), 'failed — http://h1:1: refused; http://h2:2: timeout');
  for (const same of ['http://host/a@b', 'http://host:1/', 'mail me@example.com', '']) assert.equal(redactUrl(same), same);
  assert.equal(redactUrl(null), '');
});

test('RPC credentials never reach viewers, alerts, the event log or notifications', async () => {
  const hooks = [];
  const hook = await listen((_q, res, body) => { hooks.push(body); res.writeHead(204); res.end(); });
  const daemon = await listen((req, res, body) => {
    const { method } = JSON.parse(body);
    const result = method === 'get_info' ? { status: 'OK', height: 1000, nettype: 'mainnet' }
      : { status: 'OK', height: 1000, master_node_states: [] };
    res.end(JSON.stringify({ result }));
  });
  const withCreds = (u) => u.replace('http://', 'http://rpcuser:s3cr3t-rpc@');
  const dead = `http://rpcuser:s3cr3t-rpc@127.0.0.1:${await closedPort()}`;
  const { app, base, headers, login } = await startApp();
  const put = (body) => fetch(`${base}/api/settings`, { method: 'PUT', headers, body: JSON.stringify(body) });
  assert.equal((await put({ networks: { mainnet: { rpcEndpoints: [withCreds(daemon)] } }, notify: { webpush: { enabled: false }, desktop: { enabled: false }, webhook: { enabled: true, url: `${hook}/h`, format: 'json' } } })).status, 200);
  assert.equal((await fetch(`${base}/api/viewer`, { method: 'POST', headers, body: JSON.stringify({ password: 'viewer-pass-123' }) })).status, 200);
  const viewer = await login('viewer-pass-123');
  app.store.targets.push({ id: 'mn1', type: 'masternode', name: 'MN', network: 'mainnet', pubkey: 'a'.repeat(64) });
  const viewerState = async () => (await fetch(`${base}/api/state`, { headers: viewer })).text();

  // Working endpoint: the network summary names the endpoint it came from.
  await app.engine.runCycle();
  assert.equal(app.store.runtime.networkSummaries.mainnet.endpoint, daemon);
  assert.ok(!(await viewerState()).includes('s3cr3t-rpc'));

  // Every endpoint down: the failure text lists them.
  assert.equal((await put({ networks: { mainnet: { rpcEndpoints: [dead, withCreds(daemon).replace(/:\d+$/, `:${await closedPort()}`)] } } })).status, 200);
  await app.engine.runCycle();
  await app.engine.runCycle();
  const alert = app.store.alerts['_system:mainnet:mn-query'];
  assert.match(alert.message, /All RPC endpoints failed — http:\/\/127\.0\.0\.1:\d+: /);
  assert.equal(app.store.runtime.results.mn1.error.includes('127.0.0.1'), true);
  const everything = [await viewerState(), JSON.stringify(app.store.alerts), JSON.stringify(app.store.events), JSON.stringify(app.store.runtime.results), hooks.join('\n')];
  for (const text of everything) assert.ok(!/s3cr3t-rpc|rpcuser/.test(text), text.slice(0, 300));
  assert.ok(hooks.some((h) => /master node query failed/.test(h)), 'the notification was sent');
  // The admin still sees which endpoints are configured.
  assert.ok((await (await fetch(`${base}/api/state`, { headers })).text()).includes('s3cr3t-rpc'));
});

test('messages saved by an older version are cleaned when the data is loaded', () => {
  const dir = tmpDir();
  const leak = 'All RPC endpoints failed — http://u:hunter2@10.0.0.1:19091: timeout';
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    alerts: { '_system:mainnet:mn-query': { id: '_system:mainnet:mn-query', targetId: '_system', message: leak } },
    events: [{ ts: 1, message: leak }],
    runtime: { results: { _system: { error: leak, problems: [{ key: 'x', message: leak }] } } },
  }));
  const s = new Store(dir);
  assert.ok(!JSON.stringify([s.alerts, s.events, s.runtime]).includes('hunter2'));
  assert.match(s.events[0].message, /http:\/\/10\.0\.0\.1:19091: timeout/);
  s.close();
});

// ---------------------------------------------------------------- redirects

test('HTTP checks follow redirects to the page they lead to', async () => {
  const agents = [];
  const final = await listen((req, res) => {
    agents.push(req.headers['user-agent']);
    setTimeout(() => res.end('<html>Height: <span class="topbar-price">123456</span> all good</html>'), 30);
  });
  const site = await listen((req, res) => {
    const to = (location, status = 302) => { res.writeHead(status, { location }); res.end('moved'); };
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/a') setTimeout(() => to('/b', 301), 30);
    else if (url.pathname === '/b') to(`${final}/page#top`);
    else if (url.pathname === '/loop1') to('/loop2');
    else if (url.pathname === '/loop2') to('/loop1', 307);
    else if (url.pathname === '/many') to(`/many?n=${Number(url.searchParams.get('n') || 0) + 1}`);
    else if (url.pathname === '/ftp') to('ftp://files.example/x');
    else if (url.pathname === '/bare') { res.writeHead(302); res.end(); }
    else res.end('plain');
  });
  const check = (pathname, extra = {}) => checkHttp({ type: 'http', url: `${site}${pathname}`, ...extra }, httpCtx());

  const ok = await check('/a', { contains: 'all good' });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual([ok.data.status, ok.data.redirects, ok.data.finalUrl], [200, 2, `${final}/page`]);
  assert.ok(ok.data.ms >= 55, `time is the sum of all hops (${ok.data.ms} ms)`);
  assert.match(ok.summary, /^HTTP 200 · \d+ ms · 2 redirects$/);
  assert.equal(agents[0], `beldex-ops-monitor/${VERSION}`, 'the version comes from package.json');

  // Before: a 301 was "healthy" without looking at the page, or a false alarm with `contains`.
  const missing = await check('/a', { contains: 'not there' });
  assert.deepEqual(missing.problems.map((p) => p.key), ['content']);
  const explorer = await checkHttp({ type: 'explorer', url: `${site}/a` }, httpCtx({ refHeight: 123460 }));
  assert.deepEqual([explorer.data.height, explorer.data.lag, explorer.problems.length], [123456, 4, 0]);

  // A redirect the admin asked for is checked as such, not followed.
  const pinned = await check('/a', { expectStatus: 301 });
  assert.deepEqual([pinned.problems, pinned.data.status, pinned.data.redirects, pinned.data.finalUrl], [[], 301, 0, `${site}/a`]);
  assert.deepEqual((await check('/a', { expectStatus: 200 })).problems, []);

  const loop = await check('/loop1');
  assert.deepEqual(loop.problems.map((p) => [p.key, p.severity]), [['redirect', 'crit']]);
  assert.match(loop.problems[0].message, /^Redirect loop: .*\/loop2 → .*\/loop1$/);
  assert.equal(loop.summary, 'Redirect loop');
  const many = await check('/many');
  assert.match(many.problems[0].message, /^Too many redirects \(more than 5\), last to .*\/many\?n=6$/);
  assert.equal(many.problems[0].key, 'redirect');
  assert.match((await check('/ftp')).problems[0].message, /^Redirects to an unsupported address: ftp:\/\/files\.example\/x$/);
  assert.deepEqual((await check('/bare')).data.status, 302, 'a 3xx without Location is just a response');

  // Credentials in the address do not show up in what viewers get.
  const auth = await checkHttp({ type: 'http', url: `${site.replace('http://', 'http://user:pw123@')}/a` }, httpCtx());
  assert.equal(auth.data.finalUrl, `${final}/page`);
  const direct = await checkHttp({ type: 'http', url: `${site.replace('http://', 'http://user:pw123@')}/plain` }, httpCtx());
  assert.deepEqual([direct.data.redirects, direct.data.finalUrl], [0, `${site}/plain`]);
});

test('redirects: the certificate is the final page\'s, and credentials stay with their site', async () => {
  const dir = tmpDir();
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1',
    '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
  const seen = [];
  const secure = await listen((req, res) => { seen.push(['tls', req.headers.authorization]); res.end('secure'); },
    { key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) });
  const plain = await listen((req, res) => {
    seen.push([req.url, req.headers.authorization]);
    if (req.url === '/in') { res.writeHead(302, { location: `${plain}/same` }); res.end(); }
    else if (req.url === '/same') { res.writeHead(308, { location: `${secure}/` }); res.end(); }
  });
  const r = await checkHttp({ type: 'http', url: `${plain}/in`, insecure: true }, httpCtx());
  assert.equal(r.data.cert.subject, '127.0.0.1');
  assert.deepEqual(r.problems.map((p) => p.key), ['cert'], 'expires in two days');
  const strict = await checkHttp({ type: 'http', url: `${plain}/in` }, httpCtx());
  assert.deepEqual(strict.problems.map((p) => p.key), ['unreachable'], 'an untrusted certificate behind a redirect is still refused');

  seen.length = 0;
  const res = await httpRequest(`${plain.replace('http://', 'http://u:p@')}/in`, { maxRedirects: 5, insecure: true, headers: { Authorization: 'Bearer t', cookie: 'c=1' } });
  assert.deepEqual([res.status, res.body, res.redirects], [200, 'secure', 2]);
  assert.deepEqual(seen, [['/in', 'Bearer t'], ['/same', 'Bearer t'], ['tls', undefined]]);
});

test('RPC calls and notification delivery do not follow redirects', async () => {
  let hits = 0;
  const elsewhere = await listen((_q, res) => { hits++; res.end(JSON.stringify({ result: { status: 'OK', height: 5 } })); });
  const moved = await listen((_q, res) => { res.writeHead(302, { location: `${elsewhere}/` }); res.end(); });
  await assert.rejects(rpcCall(moved, 'get_info'), /HTTP 302 from get_info/);
  const { store, notifier } = engineSetup();
  store.updateSettings({ notify: { webhook: { enabled: true, url: `${moved}/hook`, format: 'json' } } });
  const r = await notifier.send({ title: 'T', body: 'B', severity: 'crit' });
  assert.match(r.results.webhook, /^error: HTTP 302/);
  assert.equal((await httpRequest(moved)).status, 302, 'off unless asked for');
  assert.equal(hits, 0);
});

// ---------------------------------------------------------------- agent reports

test('agent reports are reduced to the known fields and types', () => {
  const clean = sanitizeReport({
    agent_version: '1.1.0', role: 'exitnode', interval: '60', time: 1700000000.5, errors: { host: 'x'.repeat(500), __proto__: 'p' },
    surprise: { deep: [1, 2, 3] },
    host: {
      hostname: 'h\n1', os: 'Ubuntu', kernel: 7, uptime_sec: '3600', cpus: 4, load: 'high', evil: '<script>',
      mem: { total: '1000', available: 250, swap_total: null, extra: 1 },
      disks: [{ mount: '/', total: 100, used: 10, free: '90', pct: '10', inode: 5 }, { mount: '/data', used: 30, free: 70 }, { mount: '/x', pct: 'full' }],
      net: { iface: 'eth0', rx_bytes: 1, tx_bytes: Infinity },
      ntp_synced: 'yes', reboot_required: true,
    },
    services: [{ name: 'beldexd.service', state: 'active', sub: 'running', restarts: '2', pid: 1 }, { name: 'n'.repeat(300) }],
    containers: [{ name: 'db', status: 'running', health: {}, restarts: null }],
    beldexd: [{ rpc: 'http://admin:rpcpw@127.0.0.1:19091', ok: 'true', info: { height: '5000', nettype: 'mainnet', master_node: true, free_space: 'lots', hax: {} }, mn: { pubkey: 'A'.repeat(64), active: true } },
      { rpc: 'http://127.0.0.1:29091', ok: 0, error: 'e'.repeat(999) }],
    belnet: { dns_ok: true, address: 'abc.bdx', dns_ms: '12', iface: 'exit0', iface_up: 'maybe', exit: 1, rx_bytes: -5, other: 1 },
    http: [{ url: 'http://u:p@127.0.0.1:8000/', ok: true, status: 200, ms: 12.5 }, { name: 'named', ok: 'nope' }],
  });
  assert.deepEqual(clean, {
    agent_version: '1.1.0', role: 'exitnode', interval: 60, time: 1700000000.5, errors: { host: 'x'.repeat(300) },
    host: {
      hostname: 'h 1', os: 'Ubuntu', kernel: '7', uptime_sec: 3600, cpus: 4,
      mem: { total: 1000, available: 250 },
      disks: [{ mount: '/', total: 100, used: 10, free: 90, pct: 10 }, { mount: '/data', used: 30, free: 70, pct: 30 }],
      net: { iface: 'eth0', rx_bytes: 1 },
      reboot_required: true,
    },
    services: [{ name: 'beldexd.service', state: 'active', sub: 'running', restarts: 2 }, { name: 'n'.repeat(120), state: 'unknown' }],
    containers: [{ name: 'db', status: 'running' }],
    beldexd: [{ rpc: 'http://127.0.0.1:19091', ok: true, info: { height: 5000, nettype: 'mainnet', master_node: true }, mn: { active: true } },
      { rpc: 'http://127.0.0.1:29091', ok: false, error: 'e'.repeat(300) }],
    http: [{ name: 'http://127.0.0.1:8000/', url: 'http://127.0.0.1:8000/', ok: true, status: 200, ms: 12.5 }, { name: 'named', ok: false }],
    belnet: { dns_ok: true, address: 'abc.bdx', dns_ms: 12, iface: 'exit0', exit: true },
  });
  assert.deepEqual(sanitizeReport(clean), clean, 'sanitising twice changes nothing');
  assert.deepEqual(sanitizeReport({}), {});
  assert.deepEqual(sanitizeReport({ host: null, belnet: null, services: null }), {});

  // Lists are capped.
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const big = sanitizeReport({
    host: { disks: many(100, (i) => ({ mount: `/m${i}`, pct: 1 })) }, services: many(500, (i) => ({ name: `s${i}` })),
    containers: many(500, (i) => ({ name: `c${i}` })), beldexd: many(50, (i) => ({ rpc: `http://127.0.0.1:${i + 1}` })), http: many(500, () => ({})),
  });
  assert.deepEqual([big.host.disks.length, big.services.length, big.containers.length, big.beldexd.length, big.http.length], [64, 200, 100, 16, 50]);

  // A wrong structure is an error, not something to guess around.
  for (const bad of [null, [], 'x', { host: 'x' }, { host: [] }, { host: { disks: {} } }, { host: { disks: ['/'] } }, { host: { disks: [{ pct: 5 }] } },
    { services: {} }, { services: [null] }, { services: ['a'] }, { services: [{ state: 'failed' }] }, { containers: [[]] }, { containers: [{ name: {} }] },
    { beldexd: 5 }, { beldexd: [{ ok: true }] }, { belnet: 'up' }, { belnet: [] }, { http: 'x' }, { http: [1] }, { errors: [] }]) {
    assert.throws(() => sanitizeReport(bad), /must be|is missing/, JSON.stringify(bad));
  }
});

test('a sanitised report with odd values evaluates and never breaks the dashboard\'s assumptions', () => {
  const tracks = {};
  const ctx = { now: Date.now(), th, settings: DEFAULT_SETTINGS, refHeight: null, refFor: () => null, prev: () => ({}), track: (id) => (tracks[id] = tracks[id] || {}) };
  const body = sanitizeReport({
    host: { load: 'high', cpus: 'four', mem: { total: 'x' }, disks: [{ mount: '/', pct: '97' }], net: { iface: {} } },
    services: [{ name: 's', state: 5 }], beldexd: [{ rpc: 'nonsense', ok: true, info: 'x' }], belnet: { dns_ok: 'no' }, http: [{ ok: false, status: 'x' }],
  });
  const r = evaluateServer({ id: 's1' }, { receivedAt: ctx.now, body }, ctx);
  assert.deepEqual(r.problems.map((p) => p.key).sort(), ['disk:/', 'local-http:check 1', 'svc:s']);
  assert.match(r.problems.find((p) => p.key === 'disk:/').message, /^Disk \/ 97% full$/);
  const d = r.data;
  assert.deepEqual([d.load, d.mem, d.memPct, d.cpus, d.net], [null, null, null, null, null]);
  assert.ok(d.disks.every((x) => typeof x.pct === 'number') && d.services.every((s) => typeof s.name === 'string'));
});

test('agent endpoint: values are repaired, a wrong structure is refused and changes nothing', async () => {
  const { app, base, headers } = await startApp();
  const { target, token } = await (await fetch(`${base}/api/targets`, { method: 'POST', headers, body: JSON.stringify({ type: 'server', name: 's' }) })).json();
  const report = (body) => fetch(`${base}/api/agent/report`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).then((r) => r.status);
  const stored = () => app.store.runtime.reports[target.id].body;

  // Used to be stored as sent, and the dashboard then failed on pct.toFixed() / load.join().
  assert.equal(await report({ host: { hostname: 'h', load: 'high', disks: [{ mount: '/', pct: '10', free: 5e9, total: 1e10 }] }, beldexd: [{ rpc: 'http://u:pw@127.0.0.1:19091', ok: false, error: 'refused' }], junk: 'x' }), 200);
  assert.deepEqual(stored(), { host: { hostname: 'h', disks: [{ mount: '/', total: 1e10, free: 5e9, pct: 10 }] }, beldexd: [{ rpc: 'http://127.0.0.1:19091', ok: false, error: 'refused' }] });
  const state = await (await fetch(`${base}/api/state`, { headers })).json();
  const { result } = state.targets.find((t) => t.id === target.id);
  assert.deepEqual([result.data.load, result.data.disks[0].pct, result.data.daemons[0].rpc], [null, 10, 'http://127.0.0.1:19091']);
  assert.match(result.problems[0].message, /^Local beldexd \(http:\/\/127\.0\.0\.1:19091\) not responding/);

  for (const bad of [{ host: 'x' }, { services: 'all' }, { services: [{ state: 'failed' }] }, { host: { disks: [null] } }]) assert.equal(await report(bad), 400, JSON.stringify(bad));
  assert.equal(await fetch(`${base}/api/agent/report`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '[1]' }).then((r) => r.status), 400);
  assert.equal(stored().host.hostname, 'h', 'the last good report is kept');
});

// ---------------------------------------------------------------- sessions

test('signing out ends that session for good, and only that one', async () => {
  const { app, base, login, headers: first } = await startApp();
  const second = await login();
  const status = (h, p = '/api/state') => fetch(base + p, { headers: h }).then((r) => { r.body?.cancel(); return r.status; });
  const ctrl = new AbortController();
  const stream = await fetch(`${base}/api/stream`, { headers: first, signal: ctrl.signal });
  const otherStream = await fetch(`${base}/api/stream`, { headers: second, signal: ctrl.signal });
  assert.equal(stream.status, 200);
  const endsWithin = (res, ms) => {
    const reader = res.body.getReader();
    const ended = (async () => { for (;;) if ((await reader.read()).done) return true; })().catch(() => true);
    return Promise.race([ended, sleep(ms).then(() => false)]);
  };

  const out = await fetch(`${base}/api/logout`, { method: 'POST', headers: first });
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  // The browser forgets the cookie; a copy of it (stolen, or a script that kept it) is refused too.
  assert.equal(await status(first), 401);
  assert.equal(await status(second), 200);
  assert.equal(await endsWithin(stream, 2000), true, 'its live stream is closed at once');
  assert.equal(await endsWithin(otherStream, 300), false, 'other devices stay connected');
  ctrl.abort();

  // Remembered across a restart, for as long as the session would have lasted.
  app.store.flushConfig();
  const saved = JSON.parse(fs.readFileSync(app.store.configFile)).auth;
  assert.equal(Object.keys(saved.revoked).length, 1);
  const cookieValue = first.cookie.split('=')[1];
  const again = new Auth({ auth: saved, saveConfig() {} }, { log: quiet });
  assert.equal(again.verify(cookieValue), null);
  assert.equal(again.verify(second.cookie.split('=')[1]), 'admin');

  // Signing out with garbage or twice is harmless and stores nothing.
  await fetch(`${base}/api/logout`, { method: 'POST', headers: first });
  await fetch(`${base}/api/logout`, { method: 'POST', headers: { ...first, cookie: 'bdxmon_session=v1.9999999999999.forged.sig' } });
  assert.equal(Object.keys(app.store.auth.revoked).length, 1);
  // "Sign out everywhere" makes the list pointless: every old cookie is invalid anyway.
  assert.equal((await fetch(`${base}/api/logout-all`, { method: 'POST', headers: second })).status, 200);
  assert.deepEqual(app.store.auth.revoked, {});
  assert.equal(await status(second), 401);
});

test('the list of signed-out sessions drops expired entries and never forgets one that is still valid', () => {
  const warnings = [];
  const store = { auth: {}, saveConfig() {} };
  const auth = new Auth(store, { adminPassword: 'some-password-1', log: { ...quiet, warn: (m) => warnings.push(m) } });
  const viewerless = auth.issue('viewer').value;
  assert.equal(auth.revoke(viewerless), true, 'read-only sessions can sign out as well');
  const kept = auth.issue().value; // an admin session that is signed out, and of which someone kept a copy
  assert.equal(auth.revoke(kept), true);
  assert.equal(auth.revoke(kept), true, 'twice is one entry');
  store.auth.revoked = { old: Date.now() - 1, ...store.auth.revoked, ...Object.fromEntries(Array.from({ length: 1997 }, (_, i) => [`n${i}`, Date.now() + 60000 + i])) };
  const s = auth.issue().value;
  assert.equal(auth.verify(s), 'admin');
  assert.equal(auth.revoke(s), true);
  assert.equal(auth.verify(s), null);
  assert.equal(Object.keys(store.auth.revoked).length, 2000, 'full, and the expired entry is gone');
  assert.ok(!('old' in store.auth.revoked) && 'n0' in store.auth.revoked);
  assert.deepEqual(warnings, []);

  // One more than the list holds. Before, the entry that expired soonest was dropped to make room, and
  // that session worked again: 2001 sign-ins and sign-outs with the read-only password brought a
  // signed-out admin session back to life.
  const others = [auth.issue().value, auth.issue().value];
  assert.equal(auth.revoke(auth.issue().value), true);
  assert.equal(auth.verify(kept), null, 'still signed out');
  assert.deepEqual(others.map((v) => auth.verify(v)), [null, null], 'and so is everyone: a new session key instead of a forgotten sign-out');
  assert.deepEqual(store.auth.revoked, {}, 'nothing signed with the old key is valid, so nothing has to be remembered');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /more than 2000 signed-out sessions/);
  assert.equal(auth.verify(auth.issue().value), 'admin', 'signing in again works');
  assert.equal(auth.revoke('v1.1.x.bad'), false);
  assert.equal(auth.revoke(undefined), false);
});

test('signing out when that list is full ends every session rather than reviving one', async () => {
  const { app, base, login, headers } = await startApp();
  const status = (h) => fetch(`${base}/api/export`, { headers: h }).then((r) => { r.body?.cancel(); return r.status; });
  const out = (h) => fetch(`${base}/api/logout`, { method: 'POST', headers: h }).then((r) => r.status);
  const stolen = await login();
  assert.equal(await out(stolen), 200);
  assert.equal(await status(stolen), 401);
  Object.assign(app.store.auth.revoked, Object.fromEntries(Array.from({ length: 1998 }, (_, i) => [`n${i}`, Date.now() + 86400000 * 31 + i])));
  for (let i = 0; i < 3; i++) assert.equal(await out(await login()), 200);
  assert.equal(await status(stolen), 401, 'the copy of the signed-out cookie stays useless');
  assert.equal(await status(headers), 401, 'every device has to sign in again');
  assert.equal(await status(await login()), 200);
});

// ---------------------------------------------------------------- limits and small things

test('an oversized request body gets a 413 the client can read', async () => {
  const { base, headers } = await startApp();
  const big = JSON.stringify({ password: 'x'.repeat(300 * 1024) });
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers, body: big });
  assert.equal(r.status, 413);
  assert.deepEqual(await r.json(), { error: 'Body too large' });
  assert.equal(r.headers.get('connection'), 'close');
  // One large chunk right at the start is caught too, and the server keeps working.
  const one = await fetch(`${base}/api/settings`, { method: 'PUT', headers, body: `{"x":"${'y'.repeat(70 * 1024)}"}` });
  assert.equal(one.status, 413);
  assert.equal((await fetch(`${base}/api/state`, { headers })).status, 200);
});

test('a JSON body that is not an object is a 400, not a server error', async () => {
  const errors = [];
  const { base, headers } = await startApp({ log: { ...quiet, error: (m) => errors.push(m) } });
  for (const [p, method] of [['/api/login', 'POST'], ['/api/pair/redeem', 'POST'], ['/api/settings', 'PUT'], ['/api/pause', 'POST'], ['/api/export', 'POST'], ['/api/import', 'POST']]) {
    for (const body of ['null', '5', '"text"', 'true']) {
      const r = await fetch(base + p, { method, headers, body });
      assert.deepEqual([r.status, await r.json()], [400, { error: 'The request body must be a JSON object' }], `${method} ${p} ${body}`);
    }
  }
  assert.equal((await fetch(`${base}/api/pause`, { method: 'POST', headers, body: '{bad' })).status, 400);
  assert.equal((await fetch(`${base}/api/pause`, { method: 'POST', headers })).status, 200, 'no body at all is an empty object, as before');
  assert.deepEqual(errors, []);
});

test('"check now" waits for a cycle that is already running', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let calls = 0;
  const slow = await listen(async (_q, res) => { calls++; await gate; res.end(JSON.stringify({ result: { status: 'OK', height: 77, nettype: 'mainnet' } })); });
  const { app, base, headers } = await startApp();
  app.store.updateSettings({ networks: { mainnet: { rpcEndpoints: [slow] } } });
  const running = app.engine.runCycle();
  await sleep(50);
  let answered = false;
  const now = fetch(`${base}/api/check-now`, { method: 'POST', headers }).then((r) => { answered = true; return r.status; });
  const viaChat = app.engine.chatHandlers('slack').checkNow();
  await sleep(150);
  assert.equal(answered, false, 'used to answer at once, before any result existed');
  assert.equal(app.store.runtime.lastCycle, null);
  release();
  assert.equal(await now, 200);
  await Promise.all([running, viaChat]);
  assert.equal(app.store.runtime.refs.mainnet.height, 77);
  assert.equal(calls, 1, 'one cycle served all three callers');
  await app.engine.runCycle();
  assert.equal(calls, 2, 'the next request starts a new one');
});

test('chat webhooks cannot be made to ping everyone by a host or service name', async () => {
  const hits = [];
  const hook = await listen((_q, res, body) => { hits.push(JSON.parse(body)); res.writeHead(204); res.end(); });
  const { store, notifier } = engineSetup();
  const msg = { title: '@everyone <!channel> down', body: 'Service <@U1> & co is failed @here', severity: 'crit' };
  store.updateSettings({ notify: { webhook: { enabled: true, url: hook, format: 'discord' } } });
  await notifier.send(msg);
  assert.deepEqual(hits[0], { content: '🔴 **@everyone <!channel> down**\nService <@U1> & co is failed @here', allowed_mentions: { parse: [] } });
  store.updateSettings({ notify: { webhook: { format: 'slack' } } });
  await notifier.send(msg);
  assert.deepEqual(hits[1], { text: '🔴 *@everyone &lt;!channel&gt; down*\nService &lt;@U1&gt; &amp; co is failed @here' });
});

test('chat bot answers stay within what Telegram accepts, however many alerts are open', () => {
  const { store, engine } = engineSetup();
  for (let i = 0; i < 40; i++) {
    const t = { id: `t${i}`, type: 'tcp', name: `node-${i} <&>` };
    store.targets.push(t);
    engine.processResult(t, { scope: 'full', problems: [{ key: 'down', severity: 'crit', message: `<b>&${'x'.repeat(600)}`, immediate: true }], events: [], data: {} }, 1000 + i);
  }
  for (const platform of ['telegram', 'slack']) {
    const h = engine.chatHandlers(platform);
    for (const text of [h.alerts(), h.status()]) {
      // Used to be up to 30 lines of any length: over 4096 characters Telegram rejects the message, so /alerts got no answer in a big outage.
      assert.ok(text.length <= 3600, `${platform}: ${text.length} characters`);
      assert.match(text, /\n… and \d+ more$/);
      assert.ok(!/&(?!amp;|lt;|gt;)/.test(text) && !/<(?!\/?[bi]>)/.test(text), 'cut before escaping: no broken entity or tag');
    }
    assert.match(h.alerts().split('\n')[0], /^🔴 (<b>|\*)node-0 &lt;&amp;&gt;(<\/b>|\*): &lt;b&gt;&amp;x{295}…$/);
  }
  // A handful of short alerts is listed in full, as before.
  const small = engineSetup();
  small.store.targets.push({ id: 'a', type: 'tcp', name: 'a' });
  small.engine.processResult(small.store.targets[0], { scope: 'full', problems: [{ key: 'down', severity: 'warn', message: 'slow', immediate: true }], events: [], data: {} }, 1);
  assert.equal(small.engine.chatHandlers('telegram').alerts(), '🟠 <b>a</b>: slow');
});

test('a host process can sign its own window in with a pairing code, and says when it is standalone', async () => {
  const { app, base, headers } = await startApp({ standalone: true });
  const { code, expiresAt } = app.pair();
  assert.ok(expiresAt > Date.now());
  const anon = { 'content-type': 'application/json', 'x-bdxmon': '1' };
  const r = await fetch(`${base}/api/pair/redeem`, { method: 'POST', headers: anon, body: JSON.stringify({ code }) });
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const state = await (await fetch(`${base}/api/state`, { headers: { cookie } })).json();
  assert.equal(state.role, 'admin');
  assert.equal(state.standalone, true);
  assert.equal((await fetch(`${base}/api/pair/redeem`, { method: 'POST', headers: anon, body: JSON.stringify({ code }) })).status, 401, 'single use');
  // The dashboard's own button uses the same codes and the same cap.
  assert.equal((await fetch(`${base}/api/pair`, { method: 'POST', headers, body: '{}' })).status, 200);
  const hosted = await startApp();
  assert.equal((await (await fetch(`${hosted.base}/api/state`, { headers: hosted.headers })).json()).standalone, false);
});

test('a standalone monitor answers only when it is addressed as this computer', async () => {
  const { app, port, headers } = await startApp({ standalone: true, publicUrl: 'http://localhost:1' });
  const get = (host, path = '/api/session') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { host } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
  });
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'LOCALHOST']) assert.equal(await get(host), 200, host);
  // A page on another site that points its own name at 127.0.0.1 still sends its own name here.
  for (const host of ['evil.example', `evil.example:${port}`, `localhost.evil.example:${port}`, `127.0.0.1.evil.example`]) assert.equal(await get(host), 421, host);
  assert.equal(await get('evil.example', '/healthz'), 421);
  // Its address opens only inside the app, so messages to chats carry no link to it.
  assert.equal(app.notifier.absUrl('#/alerts'), null);
  // The app's own sign-ins are not logged as new devices.
  const before = app.store.events.length;
  const r = await fetch(`http://127.0.0.1:${port}/api/pair/redeem`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bdxmon': '1' }, body: JSON.stringify({ code: app.pair().code }) });
  assert.equal(r.status, 200);
  assert.equal(app.store.events.length, before);
  assert.ok(headers.cookie);
});

// ---------------------------------------------------------------- live streams and clients that go away

test('a live stream that is signed out while its client has stopped reading does not take the server down', async () => {
  const { app, base, port, login, headers } = await startApp();
  const mine = await login();
  let stream = null; // the server's side of the stream below, to see what it holds back
  app.server.on('request', (req, res) => { if (req.url.startsWith('/api/stream')) stream = res; });
  const sock = net.connect({ host: '127.0.0.1', port });
  cleanup.push(() => sock.destroy());
  sock.on('error', () => {});
  await new Promise((r) => sock.once('connect', r));
  sock.pause(); // a phone that went to sleep, a frozen tab: connected, but taking nothing
  sock.write(`GET /api/stream?notify=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${mine.cookie}\r\n\r\n`);
  assert.ok(await until(() => stream));
  // Alerts keep going out to it until the connection is full and the rest waits in the server.
  const pad = 'x'.repeat(256 * 1024);
  const backedUp = async () => { for (let i = 0; i < 5; i++) { if (!stream.writableLength) return false; await sleep(20); } return true; };
  for (let i = 0; i < 200 && !(await backedUp()); i++) app.notifier.live.emit({ pad });
  assert.ok(stream.writableLength > 0 && !stream.destroyed, 'the stream holds data its client does not take');

  const fatal = [];
  const onFatal = (e) => fatal.push(String(e));
  process.on('uncaughtException', onFatal); // in production: log, save, exit(1)
  try {
    // Signing out ends that session's streams. Before, the stream was ended but stayed in the list with
    // its unsent data, and the next thing written to it was an error nobody handled.
    assert.equal((await fetch(`${base}/api/logout`, { method: 'POST', headers: mine })).status, 200);
    assert.equal(stream.destroyed, true);
    assert.equal(app.notifier.live.count(), 0, 'gone from the list at once, not when the connection closes');
    app.notifier.live.emit({ title: 'next alert' });
    assert.equal((await fetch(`${base}/api/pause`, { method: 'POST', headers, body: '{"minutes":0}' })).status, 200); // "update" to every stream, 250 ms later
    await sleep(400);
  } finally {
    process.removeListener('uncaughtException', onFatal);
  }
  assert.deepEqual(fatal, []);
  assert.equal((await fetch(`${base}/api/state`, { headers })).status, 200, 'still serving');

  // A stream that is simply too far behind is dropped the same way, and a stream that keeps up is not touched.
  const ctrl = new AbortController();
  const healthy = await fetch(`${base}/api/stream`, { headers, signal: ctrl.signal });
  let got = '';
  const reader = healthy.body.getReader();
  const reading = (async () => { try { for (;;) { const { done, value } = await reader.read(); if (done) return; got += Buffer.from(value).toString(); } } catch { /* aborted below */ } })();
  const slow = net.connect({ host: '127.0.0.1', port });
  cleanup.push(() => slow.destroy());
  slow.on('error', () => {});
  await new Promise((r) => slow.once('connect', r));
  slow.pause();
  stream = null;
  slow.write(`GET /api/stream?notify=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${headers.cookie}\r\n\r\n`);
  assert.ok(await until(() => stream && app.notifier.live.count() === 1));
  for (let i = 0; i < 400 && !stream.destroyed; i++) { app.notifier.live.emit({ pad }); await sleep(5); }
  assert.equal(stream.destroyed, true, 'more than 1 MB behind');
  assert.equal(app.notifier.live.count(), 0);
  assert.equal((await fetch(`${base}/api/pause`, { method: 'POST', headers, body: '{"minutes":0}' })).status, 200);
  assert.ok(await until(() => got.includes('event: update')), 'the other stream still gets its updates');
  ctrl.abort();
  await reading;
});

test('clients that leave before the answer, and broken requests, are not the server\'s problem', async () => {
  const errors = [];
  const { app, base, port, headers } = await startApp({ log: { ...quiet, error: (m) => errors.push(m) } });
  const { token } = await (await fetch(`${base}/api/targets`, { method: 'POST', headers, body: JSON.stringify({ type: 'server', name: 's' }) })).json();
  const fatal = [];
  const onFatal = (e) => fatal.push(String(e));
  process.on('uncaughtException', onFatal);
  process.on('unhandledRejection', onFatal);
  try {
    const hangUp = (request, afterMs) => new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port }, () => { s.write(request); setTimeout(() => { s.destroy(); resolve(); }, afterMs); });
      s.on('error', () => resolve());
    });
    const body = JSON.stringify({ host: { hostname: 'h' } });
    const report = `POST /api/agent/report HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    for (const afterMs of [0, 1, 5]) {
      await Promise.all([
        hangUp('GET /styles.css HTTP/1.1\r\nHost: x\r\n\r\n', afterMs), // a download cut short
        hangUp('GET /app.js HTTP/1.1\r\nHost: x\r\nIf-None-Match: "x"\r\n\r\n', afterMs),
        hangUp(report, afterMs), // an agent that hangs up before the answer
        hangUp(report.slice(0, -5), afterMs), // ... or in the middle of its report
        hangUp(`GET /api/stream?notify=1 HTTP/1.1\r\nHost: x\r\nCookie: ${headers.cookie}\r\n\r\n`, afterMs),
        hangUp('POST /api/slack/commands HTTP/1.1\r\nHost: x\r\nContent-Length: 500\r\n\r\ntext=', afterMs),
        hangUp('GET /%E0%A4%A HTTP/1.1\r\nHost: x\r\n\r\n', afterMs),
      ]);
    }
    await sleep(200);
  } finally {
    process.removeListener('uncaughtException', onFatal);
    process.removeListener('unhandledRejection', onFatal);
  }
  assert.deepEqual(fatal, []);
  assert.equal((await fetch(`${base}/styles.css`)).status, 200);
  assert.equal((await fetch(`${base}/api/state`, { headers })).status, 200);
  assert.ok(await until(() => app.notifier.live.count() === 0), 'streams whose client left are forgotten');
  assert.ok(errors.every((m) => /aborted/.test(m)), errors.join('\n').slice(0, 300));
});

// ---------------------------------------------------------------- the plain export

test('the plain export has no credentials in its addresses, and is still a list that can be imported', async () => {
  const src = await startApp();
  const call = async (app, p, method = 'GET', body = undefined) => {
    const r = await fetch(app.base + p, { method, headers: app.headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, text, json: JSON.parse(text) };
  };
  const dead = `127.0.0.1:${await closedPort()}`;
  assert.equal((await call(src, '/api/settings', 'PUT', { networks: {
    mainnet: { rpcEndpoints: [`http://rpcuser:rpc-pw-1@${dead}`, `http://other:rpc-pw-2@${dead}`, `http://${dead}/plain`], explorerUrl: 'https://exu:explorer-pw@explorer.example' },
  } })).status, 200);
  for (const t of [
    { type: 'daemon', name: 'Daemon', url: `http://duser:daemon-pw@${dead}`, notes: 'rack 4' },
    { type: 'http', name: 'Site', url: `http://huser:site-pw@${dead}/health?x=1`, contains: 'ok' },
    { type: 'tcp', name: 'Port', host: '127.0.0.1', port: 9 },
  ]) assert.equal((await call(src, '/api/targets', 'POST', t)).status, 201);

  // The dashboard calls this file "without secrets". It had every one of these passwords in it.
  const plain = await call(src, '/api/export');
  assert.equal(plain.status, 200);
  for (const secret of ['rpc-pw-1', 'rpc-pw-2', 'explorer-pw', 'daemon-pw', 'site-pw', 'rpcuser', 'duser', 'huser', 'exu']) assert.ok(!plain.text.includes(secret), secret);
  assert.deepEqual(plain.json.targets.map((t) => [t.name, t.url]), [['Daemon', `http://${dead}`], ['Site', `http://${dead}/health?x=1`], ['Port', undefined]]);
  assert.deepEqual(plain.json.settings.networks.mainnet.rpcEndpoints, [`http://${dead}`, `http://${dead}/plain`], 'the same node twice is listed once');
  assert.equal(plain.json.settings.networks.mainnet.explorerUrl, 'https://explorer.example');
  assert.deepEqual([plain.json.targets[0].notes, plain.json.targets[1].contains, plain.json.targets[2].port], ['rack 4', 'ok', 9], 'everything else is as before');
  // The monitor itself keeps them.
  assert.equal(src.app.store.targets[0].url, `http://duser:daemon-pw@${dead}`);
  assert.equal(src.app.store.settings.networks.mainnet.rpcEndpoints.length, 3);

  // Another monitor takes the list (and the settings, if asked to), simply without the passwords.
  const dst = await startApp();
  dst.app.store.updateSettings({ networks: { mainnet: { rpcEndpoints: [`http://${dead}`] } } });
  const r = await call(dst, '/api/import', 'POST', { targets: plain.json.targets });
  assert.deepEqual([r.status, r.json.added.map((a) => a.name), r.json.errors], [200, ['Daemon', 'Site', 'Port'], []]);
  assert.equal((await call(dst, '/api/settings', 'PUT', plain.json.settings)).status, 200);
  // Into the monitor it came from, nothing is added a second time: an address is the same target with or without its password.
  const back = await call(src, '/api/import', 'POST', { targets: plain.json.targets });
  assert.deepEqual([back.json.added, back.json.skipped.map((x) => x.reason)], [[], ['already monitored', 'already monitored', 'already monitored']]);
  assert.equal((await call(src, '/api/targets', 'POST', { type: 'http', name: 'Again', url: `http://someone:else@${dead}/health?x=1` })).status, 409);
});

// ---------------------------------------------------------------- redirects into the monitor's own network

test('private addresses are told from public ones, in every notation', () => {
  const priv = ['127.0.0.1', '127.255.255.254', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255', '0.0.0.0', '0.1.2.3',
    '::', '::1', '0:0:0:0:0:0:0:1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.1.2.3', '::ffff:a9fe:a9fe', '::ffff:192.168.0.9', '::10.0.0.1', '64:ff9b::7f00:1', '64:ff9b::10.0.0.1',
    'fe80::1', 'fe80::1%eth0', 'febf::1', 'fec0::1', 'fc00::1', 'fd12:3456:789a::1'];
  const pub = ['1.1.1.1', '8.8.8.8', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.0', '169.253.255.255', '169.255.0.0', '172.15.255.255', '172.32.0.0',
    '192.167.255.255', '192.169.0.0', '223.255.255.255', '2001:4860:4860::8888', '2606:4700:4700::1111', '[2001:db8::1]', '::ffff:8.8.8.8', '::ffff:808:808', '64:ff9b::8.8.8.8', 'fe00::1', '2002:7f00:1::1'];
  assert.deepEqual(priv.filter((a) => !isPrivateAddress(a)), [], 'private');
  assert.deepEqual(pub.filter((a) => isPrivateAddress(a)), [], 'public');
  // What is not an address cannot be shown to be public.
  for (const junk of ['', 'localhost', 'example.com', '999.1.1.1', '1.2.3', '12345', null, undefined, {}]) assert.equal(isPrivateAddress(junk), true, String(junk));
});

test('a site on the internet cannot redirect the monitor into the network it runs in', async () => {
  const inside = [];
  const internal = await listen((req, res) => { inside.push(req.url); res.end('{"height": 424242} internal-only'); });
  const internalPort = new URL(internal).port;
  let location = '';
  const hops = [];
  const site = await listen((req, res) => {
    hops.push(req.url);
    if (req.url === '/ok') return res.end('fine');
    if (req.url === '/again') { res.writeHead(307, { location: '/first' }); return res.end(); }
    res.writeHead(302, { location });
    return res.end();
  });
  const sitePort = new URL(site).port;
  // Every test server is on 127.0.0.1, so names stand in: "outside.test" is a site on the internet,
  // "inside.test" a machine next to the monitor, "mixed.test" a name with an address of each kind.
  const names = { 'outside.test': ['127.0.0.1'], 'inside.test': ['127.0.0.1'], 'mixed.test': ['127.0.0.1', '::1'] };
  const asked = [];
  const lookup = (host, options, cb) => {
    asked.push([host, options.all]);
    const list = (names[host] || []).map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    if (!list.length) return cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }));
    return options.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
  };
  const isPrivate = (address, host) => (host === 'outside.test' || (host === 'mixed.test' && address === '127.0.0.1') ? false : isPrivateAddress(address));
  const check = (url, extra = {}) => checkHttp({ type: 'http', url, ...extra }, httpCtx({ lookup, isPrivate, refHeight: 500000 }));
  const refused = async (to, shown = to) => {
    location = to;
    inside.length = 0;
    const r = await check(`http://outside.test:${sitePort}/first`, { type: 'explorer', contains: 'internal-only' });
    assert.deepEqual(r.problems, [{ key: 'redirect', severity: 'crit', message: `Redirects to a private address: ${shown}` }], to);
    assert.deepEqual([r.summary, r.data, inside], ['Redirect to a private address', { error: `Redirects to a private address: ${shown}` }, []], to);
  };

  // Before: followed. The request reached the internal service, and the check reported what it read
  // there ("Height 424,242", whether the page contains a text, how long it took).
  await refused(`http://127.0.0.1:${internalPort}/admin/stop?now=1`);
  await refused(`http://inside.test:${internalPort}/admin`); // a name that resolves to a private address
  await refused(`http://mixed.test:${internalPort}/admin`); // ... or to one among others
  await refused(`http://[::ffff:127.0.0.1]:${internalPort}/x`, `http://[::ffff:7f00:1]:${internalPort}/x`);
  await refused(`http://[::1]:${internalPort}/x`);
  await refused(`http://2130706433:${internalPort}/x`, `http://127.0.0.1:${internalPort}/x`); // other ways to write 127.0.0.1
  await refused(`http://0x7f.1:${internalPort}/x`, `http://127.0.0.1:${internalPort}/x`);
  await refused(`http://user:secret@127.0.0.1:${internalPort}/x`, `http://127.0.0.1:${internalPort}/x`); // and no password in the message
  await refused(`http://0.0.0.0:${internalPort}/x`);
  // ... also at the end of a longer way round.
  location = `http://127.0.0.1:${internalPort}/late`;
  inside.length = 0;
  const late = await check(`http://outside.test:${sitePort}/again`);
  assert.deepEqual([late.problems.map((p) => p.message), inside], [[`Redirects to a private address: http://127.0.0.1:${internalPort}/late`], []]);
  // A name with a private address among its own is not a private target: it may not redirect inwards either.
  const mixed = await check(`http://mixed.test:${sitePort}/first`);
  assert.match(mixed.problems[0].message, /^Redirects to a private address/);

  // Redirects that stay outside work as before.
  location = '/ok';
  assert.deepEqual([(await check(`http://outside.test:${sitePort}/first`, { contains: 'fine' })).problems, hops.slice(-2)], [[], ['/first', '/ok']]);
  location = `http://outside.test:${sitePort}/ok`;
  const out = await check(`http://outside.test:${sitePort}/first`);
  assert.deepEqual([out.problems, out.data.redirects, out.data.finalUrl], [[], 1, `http://outside.test:${sitePort}/ok`]);
  // And a target that is itself inside may redirect inside: that is the admin's own network being monitored.
  for (const [own, ctx] of [[`http://inside.test:${sitePort}/first`, { lookup, isPrivate }], [`http://127.0.0.1:${sitePort}/first`, { lookup, isPrivate }], [`http://127.0.0.1:${sitePort}/first`, {}]]) {
    location = `http://127.0.0.1:${internalPort}/page`;
    inside.length = 0;
    const r = await checkHttp({ type: 'explorer', url: own }, httpCtx({ ...ctx, refHeight: 424242 }));
    assert.deepEqual([r.problems, r.data.height, inside], [[], 424242, ['/page']], own);
  }
  assert.ok(asked.length > 10 && asked.every(([, all]) => all === true), 'every address of a name is asked for and checked');
  // Without redirects to follow, nothing changes: RPC calls and notifications go where they are sent.
  assert.equal((await httpRequest(`${internal}/direct`)).status, 200);
});

// ---------------------------------------------------------------- pages made to be slow to read

test('a page built to stall the height patterns is read in no time, and only its beginning is read at all', async () => {
  // Each of these took minutes to hours at 8 MB before: a tag that never closes, repeated, made the
  // patterns look for its end across the whole page from every starting point.
  const shapes = ['height<', 'Height:<span ', '<label>Height</label>bel-number ', 'height<a>     ', '"height" : ', 'Height: <span>12'];
  const t0 = Date.now();
  for (const unit of shapes) assert.equal(extractHeight(unit.repeat(Math.ceil((8 * 1024 * 1024) / unit.length))), null, unit);
  const took = Date.now() - t0;
  assert.ok(took < 5000, `${took} ms for six 8 MB pages`);

  // The real pages are read as before.
  assert.equal(extractHeight('<span title="Current chain height">Height: <span class="topbar-price">5998462</span></span>'), 5998462);
  assert.equal(extractHeight('<span class="bel-label"><label>Height</label> <br><span class="bel-number">1,234,567</span></span>'), 1234567);
  assert.equal(extractHeight('{"status":"OK","height": 424242}'), 424242);
  assert.equal(extractHeight('block height <b><i>5,000,123</i></b>'), 5000123);
  assert.equal(extractHeight(`Height: <span ${'data-x="1" '.repeat(20)}>777777</span>`), 777777, 'a long tag is still a tag');
  // The height is at the top of an explorer page. Past the first 512 KB nothing is looked at, with the admin's own pattern too.
  const filler = '<p>block</p>'.repeat(50000); // 600 KB
  assert.equal(extractHeight(`${filler.slice(0, 500000)}Height: <span>123456</span>`), 123456);
  assert.equal(extractHeight(`${filler}Height: <span>123456</span>`), null);
  assert.equal(extractHeight(`${filler.slice(0, 500000)}Tip 777777`, 'Tip (\\d+)'), 777777);
  assert.equal(extractHeight(`${filler}Tip 777777`, 'Tip (\\d+)'), null);

  // Through a check: the page of an explorer (or of wherever it redirects to) cannot hold the monitor up.
  const hostile = await listen((_q, res) => res.end('height<'.repeat(900000))); // 6.3 MB
  const started = Date.now();
  const r = await checkHttp({ type: 'explorer', url: hostile }, httpCtx({ refHeight: 1000 }));
  assert.deepEqual(r.problems.map((p) => p.key), ['height-parse']);
  assert.ok(Date.now() - started < 5000);
});

// ---------------------------------------------------------------- what 1.2 left in the data files

test('credentials saved by an older version are cleaned everywhere a viewer can read them', async () => {
  const dir = tmpDir();
  const EP = 'http://rpcuser:old-rpc-pw@127.0.0.1:9';
  const AGENT = 'http://agent:old-agent-pw@127.0.0.1:19091';
  const now = Date.now();
  const down = `Local beldexd (${AGENT}) not responding — refused`;
  // As 1.2 wrote them: the network summary named its endpoint as configured, and what an agent sent was kept as received.
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    alerts: {}, events: [],
    runtime: {
      networkSummaries: { mainnet: { fetchedAt: now - 3600e3, endpoint: EP, height: 100, total: 5, active: 5, decommissioned: 0, awaiting: 0, majority: {} } },
      refs: { mainnet: { height: 100, at: now, changedAt: now, endpoints: { [EP]: { ok: true, height: 100 } } } },
      results: { t_srv: { status: 'crit', summary: '', scope: 'full', checkedAt: now, error: null, problems: [{ key: 'beldexd:19091:down', severity: 'crit', message: down }],
        data: { daemons: [{ rpc: AGENT, error: 'refused' }], http: [{ name: 'http://c:old-check-pw@127.0.0.1:8000/', ok: false }], services: [], containers: [], lastReportAgeSec: 5 } } },
      reports: { t_srv: { receivedAt: now - 5000, body: { interval: 60, beldexd: [{ rpc: AGENT, ok: false, error: 'refused' }] } } },
      tracks: {},
    },
  }));
  fs.writeFileSync(path.join(dir, 'records.json'), JSON.stringify({ daily: {}, incidents: [{ targetId: 't_srv', targetName: 'SRV', severity: 'crit', message: down, start: now - 7200e3, end: now - 3600e3 }] }));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    settings: { networks: { mainnet: { enabled: true, rpcEndpoints: [EP] } } }, targets: [{ id: 't_srv', type: 'server', name: 'SRV', role: 'server', tokenHash: 'x'.repeat(64) }],
  }));

  const { app, base, headers, login } = await startApp({ dataDir: dir });
  assert.equal((await fetch(`${base}/api/viewer`, { method: 'POST', headers, body: JSON.stringify({ password: 'viewer-pass-123' }) })).status, 200);
  const viewer = await login('viewer-pass-123');
  const get = async (p) => (await fetch(base + p, { headers: viewer })).text();
  // Before: the summary kept the RPC password until a new one could be fetched (never, without a master node
  // target on that network), and the incident list kept its messages for 90 days.
  const seen = [await get('/api/state'), await get('/api/state?since=0'), await get('/api/report?days=90'), await get('/api/report.csv?kind=incidents&days=90')];
  for (const text of seen) assert.ok(!/old-rpc-pw|old-agent-pw|old-check-pw|rpcuser/.test(text), text.slice(0, 200));
  assert.match(seen[2], /Local beldexd \(http:\/\/127\.0\.0\.1:19091\) not responding/, 'the message itself is kept');
  const { store } = app;
  assert.equal(store.runtime.networkSummaries.mainnet.endpoint, 'http://127.0.0.1:9');
  assert.deepEqual([store.runtime.results.t_srv.data.daemons[0].rpc, store.runtime.results.t_srv.data.http[0].name, store.runtime.reports.t_srv.body.beldexd[0].rpc, store.incidents[0].message],
    ['http://127.0.0.1:19091', 'http://127.0.0.1:8000/', 'http://127.0.0.1:19091', 'Local beldexd (http://127.0.0.1:19091) not responding — refused']);
  assert.equal(store.runtime.results.t_srv.data.lastReportAgeSec, 5, 'what is not text is left alone');
  // The configuration is the admin's and stays as it is.
  assert.deepEqual(store.settings.networks.mainnet.rpcEndpoints, [EP]);
  assert.deepEqual(Object.keys(store.runtime.refs.mainnet.endpoints), [EP], 'the per-endpoint status is for the admin only');
  // And it is cleaned on disk the next time the data is saved.
  store.flushAll();
  for (const f of ['state.json', 'records.json']) assert.ok(!/old-agent-pw|old-check-pw/.test(fs.readFileSync(path.join(dir, f), 'utf8')), f);
});

// ---------------------------------------------------------------- credentials in what agents and viewers exchange

test('what an agent reports is stripped of credentials in every text, not only in the fields that are addresses', async () => {
  const clean = sanitizeReport({
    host: { hostname: 'h', os: 'image from http://u:OSPW@registry/' },
    services: [{ name: 'svc', state: 'failed', sub: 'see http://u:SUBPW@h/' }],
    containers: [{ name: 'c', status: 'exited http://u:CPW@h/' }],
    beldexd: [{ rpc: 'http://auser:RPCPW@127.0.0.1:19091', ok: false, error: 'refused by http://auser:ERRPW@127.0.0.1:19091', mn: { error: 'status from http://a:MNPW@h/ failed' } }],
    belnet: { dns_ok: false, dns_error: 'no answer from http://a:DNSPW@h/' },
    // The agent sends a check's address as its name when it was given none.
    http: [{ name: 'http://cuser:NAMEPW@127.0.0.1:8000/', url: 'http://cuser:URLPW@127.0.0.1:8000/', ok: false, error: 'HTTP 500' }, { url: 'http://cuser:URLPW@127.0.0.1:8001/', ok: false, error: 'boom http://x:HERRPW@127.0.0.1/' }],
    errors: { http: 'failed for http://e:ERRSPW@h/' },
  });
  assert.ok(!/PW|user\b/.test(JSON.stringify(clean)), JSON.stringify(clean));
  assert.deepEqual(clean.http, [{ name: 'http://127.0.0.1:8000/', url: 'http://127.0.0.1:8000/', ok: false, error: 'HTTP 500' }, { name: 'http://127.0.0.1:8001/', url: 'http://127.0.0.1:8001/', ok: false, error: 'boom http://127.0.0.1/' }]);
  assert.deepEqual(clean.beldexd, [{ rpc: 'http://127.0.0.1:19091', ok: false, error: 'refused by http://127.0.0.1:19091', mn: { error: 'status from http://h/ failed' } }]);
  assert.deepEqual(sanitizeReport(clean), clean);
  // A password longer than the field is removed before the text is cut, so no half of it is left.
  assert.equal(sanitizeReport({ http: [{ name: `http://u:${'p'.repeat(500)}@host/x`, ok: false }] }).http[0].name, 'http://host/x');
  // Half a megabyte of what used to be the slow case for this takes no time.
  const t0 = Date.now();
  sanitizeReport({ host: { hostname: 'a.'.repeat(250000) }, services: [{ name: '://'.repeat(100000), state: `x://${'a'.repeat(400000)}` }] });
  assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);

  // End to end: the alert, what a viewer gets, the notification.
  const hooks = [];
  const hook = await listen((_q, res, body) => { hooks.push(body); res.writeHead(204); res.end(); });
  const { app, base, headers, login } = await startApp();
  app.store.updateSettings({ thresholds: { failuresBeforeAlert: 1 }, notify: { minSeverity: 'info', webpush: { enabled: false }, desktop: { enabled: false }, webhook: { enabled: true, url: `${hook}/h`, format: 'json' } } });
  const { target, token } = await (await fetch(`${base}/api/targets`, { method: 'POST', headers, body: JSON.stringify({ type: 'server', name: 's' }) })).json();
  const sent = await fetch(`${base}/api/agent/report`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({
    beldexd: [{ rpc: 'http://auser:RPCPW@127.0.0.1:19091', ok: false, error: 'refused by http://auser:ERRPW@127.0.0.1:19091' }],
    http: [{ name: 'http://cuser:NAMEPW@127.0.0.1:8000/', url: 'http://cuser:URLPW@127.0.0.1:8000/', ok: false, error: 'boom http://x:HERRPW@127.0.0.1/' }],
  }) });
  assert.equal(sent.status, 200);
  assert.equal((await fetch(`${base}/api/viewer`, { method: 'POST', headers, body: JSON.stringify({ password: 'viewer-pass-123' }) })).status, 200);
  const viewer = await login('viewer-pass-123');
  assert.ok(await until(() => hooks.some((h) => /Local check/.test(h)) && hooks.some((h) => /Local beldexd/.test(h))), 'both alerts were sent');
  for (const text of [await (await fetch(`${base}/api/state`, { headers: viewer })).text(), JSON.stringify(app.store.alerts), JSON.stringify(app.store.events), hooks.join('\n')]) {
    assert.ok(!/RPCPW|ERRPW|NAMEPW|URLPW|HERRPW|auser|cuser/.test(text), text.slice(0, 300));
  }
  assert.equal(app.store.alerts[`${target.id}:local-http:http://127.0.0.1:8000/`].message, 'Local check http://127.0.0.1:8000/ failed — boom http://127.0.0.1/');
});

test('viewers get neither the explorer address\'s credentials nor the node the network figures came from', async () => {
  const daemon = await listen((req, res, body) => {
    const { method } = JSON.parse(body);
    res.end(JSON.stringify({ result: method === 'get_info' ? { status: 'OK', height: 1000, nettype: 'mainnet' } : { status: 'OK', height: 1000, master_node_states: [] } }));
  });
  const { app, base, headers, login } = await startApp();
  const put = await fetch(`${base}/api/settings`, { method: 'PUT', headers, body: JSON.stringify({ networks: { mainnet: { rpcEndpoints: [daemon.replace('http://', 'http://rpcuser:s3cr3t-rpc@')], explorerUrl: 'https://exu:explorer-pw@explorer.example/blocks' } } }) });
  assert.equal(put.status, 200);
  assert.equal((await fetch(`${base}/api/viewer`, { method: 'POST', headers, body: JSON.stringify({ password: 'viewer-pass-123' }) })).status, 200);
  const viewer = await login('viewer-pass-123');
  app.store.targets.push({ id: 'mn1', type: 'masternode', name: 'MN', network: 'mainnet', pubkey: 'a'.repeat(64), probePorts: false });
  await app.engine.runCycle();
  const state = async (h) => { const text = await (await fetch(`${base}/api/state`, { headers: h })).text(); return { text, json: JSON.parse(text) }; };

  const admin = await state(headers);
  assert.equal(admin.json.networks.mainnet.endpoint, daemon, 'the admin sees which node answered');
  assert.equal(admin.json.settings.networks.mainnet.explorerUrl, 'https://exu:explorer-pw@explorer.example/blocks');
  const seen = await state(viewer);
  // Before: the explorer address went out as saved, and the summary named the RPC node (the README says viewers get no RPC addresses).
  assert.ok(!/explorer-pw|exu|s3cr3t-rpc|rpcuser/.test(seen.text));
  assert.equal(seen.json.settings.networks.mainnet.explorerUrl, 'https://explorer.example/blocks', 'still a link to the explorer');
  assert.deepEqual(seen.json.settings.networks.mainnet.rpcEndpoints, []);
  assert.ok(!('endpoint' in seen.json.networks.mainnet) && !seen.text.includes(new URL(daemon).host), seen.text.slice(0, 200));
  assert.deepEqual([seen.json.networks.mainnet.height, seen.json.networks.mainnet.total, seen.json.networks.mainnet.active], [1000, 0, 0], 'the figures themselves are there');
  // The incremental state is cut the same way.
  const delta = await (await fetch(`${base}/api/state?since=0`, { headers: viewer })).text();
  assert.ok(!/explorer-pw|"endpoint"/.test(delta));
});

// ---------------------------------------------------------------- targets and passwords that must stay apart

test('a target cannot be renamed or re-addressed onto another one', async () => {
  const src = await startApp();
  src.app.store.updateSettings({ networks: { mainnet: { enabled: false } } }); // no RPC calls from this test, here or after the restore
  const call = async (app, p, method, body) => {
    const r = await fetch(app.base + p, { method, headers: app.headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const dead = `127.0.0.1:${await closedPort()}`;
  const a = (await call(src, '/api/targets', 'POST', { type: 'server', name: 'node-a' })).json;
  const b = (await call(src, '/api/targets', 'POST', { type: 'server', name: 'node-b' })).json;
  const one = (await call(src, '/api/targets', 'POST', { type: 'http', name: 'one', url: `http://${dead}/one` })).json.target;
  const two = (await call(src, '/api/targets', 'POST', { type: 'http', name: 'two', url: `http://${dead}/two` })).json.target;
  const patch = (id, body) => call(src, `/api/targets/${id}`, 'PATCH', body);

  // Before: accepted. Two servers with one name are one target to an export, an import and a restore,
  // which kept the first and dropped the second: its agent was refused by the restored monitor.
  let r = await patch(b.target.id, { name: 'Node-A' });
  assert.deepEqual([r.status, r.json], [409, { error: 'Another server already has this name' }]);
  r = await patch(two.id, { url: `http://user:pw@${dead}/one` });
  assert.deepEqual([r.status, r.json], [409, { error: 'Another target already monitors this address' }]);
  assert.deepEqual(src.app.store.targets.map((t) => t.name), ['node-a', 'node-b', 'one', 'two'], 'nothing was changed');
  assert.equal(src.app.store.targets[3].url, `http://${dead}/two`);
  // Everything that leaves the identity alone, or moves it to a free one, works as before.
  assert.equal((await patch(b.target.id, { name: 'node-c', notes: 'renamed' })).status, 200);
  assert.equal((await patch(a.target.id, { name: 'NODE-A', notes: 'same server, other spelling' })).status, 200);
  assert.equal((await patch(one.id, { url: `http://user:pw@${dead}/one`, name: 'two' })).status, 200, 'its own address with credentials; names of checks may repeat');
  assert.equal((await patch(two.id, { url: `http://${dead}/three` })).status, 200);
  // Twins made by an older version can still be edited, and renamed apart.
  src.app.store.targets.push({ id: 't_twin', type: 'server', name: 'node-c', role: 'server', createdAt: 1 });
  assert.equal((await patch('t_twin', { notes: 'the other node-c' })).status, 200);
  assert.equal((await patch('t_twin', { name: 'NODE-A' })).status, 409);
  assert.equal((await patch('t_twin', { name: 'node-d' })).status, 200);

  // So a backup restores every server, each agent with its own token.
  const backup = (await call(src, '/api/export', 'POST', { passphrase: 'a long passphrase' })).json;
  const dst = await startApp();
  const restored = await call(dst, '/api/import', 'POST', { backup, passphrase: 'a long passphrase', mode: 'replace' });
  assert.deepEqual([restored.json.added.length, restored.json.skipped, restored.json.restored.agentTokens], [5, [], 2]);
  for (const token of [a.token, b.token]) {
    assert.equal((await fetch(`${dst.base}/api/agent/report`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' })).status, 200);
  }
});

test('the admin password and the read-only password cannot be the same, whichever is set last', async () => {
  const { base, headers, login } = await startApp();
  const post = (p, body) => fetch(base + p, { method: 'POST', headers, body: JSON.stringify(body) });
  const VIEW = 'shared-with-the-team-1';
  assert.equal((await post('/api/viewer', { password: PASS })).status, 400, 'this direction was refused already');
  assert.equal((await post('/api/viewer', { password: VIEW })).status, 200);
  // Before: accepted. Sign-in tries the admin password first, so from then on the read-only password signed in as admin.
  const r = await post('/api/password', { current: PASS, next: VIEW });
  assert.deepEqual([r.status, await r.json()], [400, { error: 'Use a password different from the read-only password' }]);
  const viewer = await login(VIEW);
  assert.equal((await (await fetch(`${base}/api/state`, { headers: viewer })).json()).role, 'viewer');
  assert.equal((await fetch(`${base}/api/export`, { headers: viewer })).status, 403);
  assert.equal((await login()).cookie !== undefined, true, 'the admin password is unchanged');
  assert.equal((await post('/api/password', { current: PASS, next: 'another-admin-pass-1' })).status, 200);

  // ADMIN_PASSWORD is applied when the monitor starts. If it is the read-only password, read-only access is switched off.
  const warnings = [];
  const log = { ...quiet, warn: (m) => warnings.push(m) };
  const store = new Store(tmpDir());
  cleanup.push(() => store.close());
  new Auth(store, { adminPassword: 'first-admin-pass-1', log }).setViewerPassword(VIEW);
  assert.equal(new Auth(store, { adminPassword: 'first-admin-pass-1', log }).roleFor(VIEW), 'viewer');
  const auth = new Auth(store, { adminPassword: VIEW, log });
  assert.deepEqual([auth.roleFor(VIEW), store.auth.viewerHash, warnings.length], ['admin', null, 1]);
  assert.match(warnings[0], /read-only access was switched off/);
  // An ADMIN_PASSWORD that is no longer in force (the password was changed in Settings since) does not take it away.
  auth.setPassword('changed-in-settings-1');
  auth.setViewerPassword(VIEW);
  const later = new Auth(store, { adminPassword: VIEW, log });
  assert.deepEqual([later.roleFor(VIEW), later.roleFor('changed-in-settings-1'), warnings.length], ['viewer', 'admin', 1]);
});
