// Security and robustness: secrets in messages, redirects, untrusted agent reports, sign-out, limits.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../src/server.js';
import { Store, DEFAULT_SETTINGS, thresholdsFor } from '../src/store.js';
import { Engine } from '../src/engine.js';
import { Notifier } from '../src/notify/index.js';
import { Auth } from '../src/auth.js';
import { rpcCall } from '../src/rpc.js';
import { checkHttp } from '../src/checks/http.js';
import { evaluateServer, sanitizeReport } from '../src/checks/server.js';
import { httpRequest, redactUrl } from '../src/util.js';

const quiet = { info() {}, warn() {}, error() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-hard-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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

test('the list of signed-out sessions drops expired entries and stays bounded', () => {
  const store = { auth: {}, saveConfig() {} };
  const auth = new Auth(store, { adminPassword: 'some-password-1', log: quiet });
  const viewerless = auth.issue('viewer').value;
  assert.equal(auth.revoke(viewerless), true, 'read-only sessions can sign out as well');
  store.auth.revoked = { old: Date.now() - 1, ...Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [`n${i}`, Date.now() + 1000 + i])) };
  const s = auth.issue().value;
  assert.equal(auth.verify(s), 'admin');
  assert.equal(auth.revoke(s), true);
  assert.equal(auth.verify(s), null);
  const list = store.auth.revoked;
  assert.equal(Object.keys(list).length, 2000);
  assert.ok(!('old' in list) && !('n0' in list) && 'n2499' in list, 'expired first, then those expiring soonest');
  assert.equal(auth.revoke('v1.1.x.bad'), false);
  assert.equal(auth.revoke(undefined), false);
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
