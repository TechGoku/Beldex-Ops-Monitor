/*
 * monitor-host.js with a stand-in server (test/fake-monitor): what it passes to the server, both
 * loopback listeners, pairing codes, stopping, and what happens when things go wrong.
 * An Electron main script (monitor-host.js needs a utility process); throwaway profile, no window.
 *
 *   electron test/monitor-host.test.js
 */
'use strict';

const { app, utilityProcess } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-hosttest-'));
app.setPath('userData', path.join(dir, 'profile'));
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left for the OS */ } });
app.on('window-all-closed', () => {});

// The real monitor-host.js, laid out like the packaged app: next to a monitor/ folder (here the stand-in).
const HOST = path.join(dir, 'app', 'monitor-host.js');
fs.mkdirSync(path.join(dir, 'app', 'monitor', 'src'), { recursive: true });
fs.copyFileSync(path.join(__dirname, '..', 'monitor-host.js'), HOST);
fs.copyFileSync(path.join(__dirname, 'fake-monitor', 'package.json'), path.join(dir, 'app', 'monitor', 'package.json'));
fs.copyFileSync(path.join(__dirname, 'fake-monitor', 'src', 'server.js'), path.join(dir, 'app', 'monitor', 'src', 'server.js'));

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const get = (host, port) => new Promise((resolve) => {
  http.get({ host, port, path: '/', family: host.includes(':') ? 6 : 4 }, (res) => { let body = ''; res.on('data', (d) => { body += d; }); res.on('end', () => resolve(body)); })
    .on('error', (err) => resolve(`error ${err.code}`));
});
let failures = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failures += 1; };

function fork(mode, { args, port, env = {} } = {}) {
  const data = path.join(dir, `data-${mode}-${Math.random().toString(36).slice(2, 8)}`);
  const child = utilityProcess.fork(HOST, args || ['--data-dir', data, '--port', String(port)], { stdio: 'pipe', env: { ...process.env, FAKE_MODE: mode, ...env } });
  const h = { child, messages: [], out: '', exit: null, waiters: [] };
  const wake = () => { for (const w of h.waiters.splice(0)) w(); };
  child.stdout.on('data', (d) => { h.out += d; });
  child.stderr.on('data', (d) => { h.out += d; });
  child.on('message', (m) => { h.messages.push(m); wake(); });
  h.exited = new Promise((resolve) => { child.once('exit', (code) => { h.exit = code; wake(); resolve(code); }); });
  h.until = async (test, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = test();
      if (v) return v;
      if (Date.now() > end) return null;
      await new Promise((resolve) => { h.waiters.push(resolve); setTimeout(resolve, 200); });
    }
  };
  h.msg = (type) => h.until(() => h.messages.find((m) => m.type === type));
  h.calls = () => { try { return fs.readFileSync(path.join(data, 'calls.log'), 'utf8').trim().split('\n'); } catch { return []; } };
  return h;
}

app.whenReady().then(async () => {
  // Variables of the desktop session that the server would read must not reach it.
  let port = await freePort();
  let h = fork('ok', { port, env: { PORT: '1', HOST: '0.0.0.0', ADMIN_PASSWORD: 'from-the-session', DATA_DIR: '/nonexistent', NO_SCHEDULER: '1', PUBLIC_URL: 'https://elsewhere.example' } });
  const ready = await h.msg('ready');
  ok(ready && ready.port === port, `ready message with the port: ${JSON.stringify(ready)}`);
  const made = h.calls()[0] || '';
  ok(made.includes(`"port":${port},"host":"127.0.0.1","publicUrl":"http://localhost:${port}","standalone":true,"cookieSecure":false,"trustProxy":false,"log":"info+warn+error"`), `createApp options: ${made}`);
  ok(made.endsWith('serverEnvLeft=[]'), 'PORT, HOST, ADMIN_PASSWORD, DATA_DIR… of the session are removed before the server is loaded');
  ok(await get('127.0.0.1', port) === 'fake monitor via 127.0.0.1', `answers on 127.0.0.1:${port}`);
  const v6 = await get('::1', port);
  ok(v6 === 'fake monitor via ::1' || v6 === 'error EADDRNOTAVAIL', `answers on [::1]:${port} (or this computer has no IPv6): ${v6}`);
  h.child.postMessage({ type: 'pair' });
  h.child.postMessage({ type: 'pair' });
  await h.until(() => h.messages.filter((m) => m.type === 'pair').length === 2);
  const pairs = JSON.stringify(h.messages.filter((m) => m.type === 'pair'));
  ok(pairs === '[{"type":"pair","code":"code-1"},{"type":"pair","code":"code-2"}]', `pairing codes, one per request: ${pairs}`);
  h.child.postMessage('garbage');
  h.child.postMessage({ type: 'unknown' });
  h.child.postMessage(null);
  h.child.postMessage({ type: 'stop' });
  ok(await h.exited === 0 && h.calls().slice(-2).join() === 'stop,stopped', `stop: the server was stopped, exit code ${h.exit}`);
  ok(await get('127.0.0.1', port) === 'error ECONNREFUSED' && /^error E/.test(await get('::1', port)), 'both listeners are closed after stop');
  ok(!h.out.includes('MUST-NOT-APPEAR') && h.out.includes('[fake] a warning line'), 'the generated-password announcement is not printed, warnings are');

  port = await freePort();
  h = fork('throw-later', { port });
  await h.msg('ready');
  const thrown = await h.msg('error');
  ok(thrown && thrown.message === 'boom' && await h.exited === 1 && h.calls().includes('store.close'), `uncaught exception: saved (store.close), reported ${JSON.stringify(thrown)}, exit code ${h.exit}`);

  port = await freePort();
  h = fork('reject-later', { port });
  await h.msg('ready');
  await sleep(900);
  ok(h.exit === null && /unhandled rejection/.test(h.out), 'unhandled rejection: logged, keeps running');
  h.child.postMessage({ type: 'stop' });
  ok(await h.exited === 0, `…and stops cleanly afterwards (exit code ${h.exit})`);

  port = await freePort();
  let other = net.createServer();
  await new Promise((resolve) => { other.listen(port, '127.0.0.1', resolve); });
  h = fork('ok', { port });
  let failed = await h.msg('error');
  ok(failed && failed.code === 'EADDRINUSE' && await h.exited === 1 && !h.messages.some((m) => m.type === 'ready') && h.calls().includes('store.close'), `port taken on 127.0.0.1: ${JSON.stringify(failed)}, exit code ${h.exit}`);
  await new Promise((resolve) => { other.close(resolve); });

  port = await freePort();
  other = net.createServer();
  const hasV6 = await new Promise((resolve) => { other.once('error', () => resolve(false)); other.listen({ port, host: '::1', ipv6Only: true }, () => resolve(true)); });
  if (hasV6) {
    h = fork('ok', { port });
    failed = await h.msg('error');
    ok(failed && failed.code === 'EADDRINUSE' && await h.exited === 1 && !h.messages.some((m) => m.type === 'ready'), `port taken on ::1 only: ${JSON.stringify(failed)}, exit code ${h.exit}, never reports ready`);
    await new Promise((resolve) => { other.close(resolve); });
  } else console.log('skip port taken on ::1 only: this computer has no IPv6');

  port = await freePort();
  h = fork('pair-fails', { port });
  await h.msg('ready');
  h.child.postMessage({ type: 'pair' });
  const refused = await h.msg('pair');
  ok(refused && refused.code === null && /Too many open pairing codes/.test(refused.message), `a pairing code that cannot be made is answered, not swallowed: ${JSON.stringify(refused)}`);
  h.child.postMessage({ type: 'stop' });
  await h.exited;

  port = await freePort();
  h = fork('slow-start', { port });
  await h.until(() => h.calls().includes('start (slow)'));
  h.child.postMessage({ type: 'stop' }); // asked to stop while it is still starting
  await h.exited;
  ok(h.exit === 0 && !h.messages.some((m) => m.type === 'ready') && h.calls().includes('stopped'), `stop while starting: exit code ${h.exit}, never reports ready`);

  h = fork('ok', { args: ['--data-dir', 'relative/path', '--port', '70000'] });
  failed = await h.msg('error');
  ok(failed && /needs --data-dir/.test(failed.message) && await h.exited === 1, `bad arguments: ${JSON.stringify(failed)}, exit code ${h.exit}`);

  console.log(failures ? `HOST TESTS FAILED: ${failures}` : 'HOST TESTS OK');
  app.exit(failures ? 1 : 0);
}).catch((err) => { console.log(`HOST TESTS FAILED: ${err.stack || err}`); app.exit(1); });
setTimeout(() => { console.log('HOST TESTS FAILED: timeout'); app.exit(1); }, 90000);
