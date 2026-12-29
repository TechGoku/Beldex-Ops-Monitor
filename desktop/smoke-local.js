/*
 * Smoke tests for the monitor inside the app. Started by main.js for `--smoke-local[=scenario]`,
 * always in a throwaway profile: nothing is shown on screen, no login item or browser is touched.
 *
 *   --smoke-local            start the monitor, sign the window in with a pairing code, receive a
 *                            status update and a test notification, sign out and get signed in
 *                            again, survive a killed monitor, quit, find the data saved.
 *   --smoke-local=setup      the setup window: first start → on this computer → a hosted monitor
 *                            (BDX_SERVER + BDX_PASSWORD) → back to this computer.
 *   --smoke-local=lock       the fingerprint lock on Linux, with stand-in fprintd commands
 *                            (BDX_SMOKE_STUBS=test/stubs, as `npm run smoke:lock` sets it).
 *   --smoke-local=redirect   a monitor address that redirects to another site.
 *   --smoke-local=idle       start, sign in and keep running, to be ended from outside (a signal).
 *   --smoke-local=upgrade    a profile written before there were two modes (only a server address,
 *                            BDX_SERVER + BDX_PASSWORD) still opens that hosted monitor.
 *
 * Prints "SMOKE-LOCAL OK: …" and exits 0, or "SMOKE-LOCAL FAIL: <reason>" and exits 1.
 */
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { powerSaveBlocker } = require('electron');

module.exports = function smokeLocal(t) {
  const scenario = t.arg.includes('=') ? t.arg.slice(t.arg.indexOf('=') + 1) : 'basic';
  const { app } = t;
  const events = []; // everything main.js reported, in order
  let wake = [];
  let phase = 'starting';
  let over = false;

  const report = (type) => (detail) => {
    events.push({ type, detail });
    for (const w of wake.splice(0)) w();
  };
  t.watch({
    onStatus: report('status'), onNotify: report('notify'), onPair: report('pair'), onUnreachable: report('unreachable'), onShow: report('show'),
    onExternal: report('external'), onAutoStart: report('autostart'), onLockPrompt: report('lock:prompt'), onLockResult: report('lock:result'),
    onLockNotice: report('lock:notice'),
    onMonitor: (m) => report(`monitor:${m.event}`)(m),
  });

  // What the tray icon would show: main.js builds the real tooltip and menu for this stand-in.
  const tray = { tooltip: '', menu: null };
  t.tray = { setImage() {}, setToolTip(text) { tray.tooltip = text; }, setContextMenu(menu) { tray.menu = menu; } };
  const trayLabels = () => (tray.menu ? tray.menu.items.map((i) => i.label).filter(Boolean) : []);
  const trayItem = (label) => (tray.menu ? tray.menu.items.find((i) => i.label === label) : null);

  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const mark = () => events.length;
  const count = (type, from = 0) => events.slice(from).filter((e) => e.type === type).length;
  /** The position right after the first event of this type at or after `from` (to wait for what follows it). */
  const after = (type, from = 0) => { for (let i = from; i < events.length; i++) if (events[i].type === type) return i + 1; return events.length; };
  const step = (name) => { phase = name; console.log(`- ${name}`); };

  /** The first event of this type at or after `from` that passes `test`; waits for it up to `ms`. */
  async function wait(type, { from = 0, test = () => true, ms = 20000, what = type } = {}) {
    const until = Date.now() + ms;
    let at = from;
    for (;;) {
      for (; at < events.length; at++) if (events[at].type === type && test(events[at].detail)) return events[at].detail;
      const left = until - Date.now();
      if (left <= 0) throw new Error(`timeout waiting for ${what}`);
      await new Promise((resolve) => { wake.push(resolve); setTimeout(resolve, Math.min(left, 500)); });
    }
  }
  async function until(test, { ms = 15000, what = 'a condition' } = {}) {
    const end = Date.now() + ms;
    for (;;) {
      const v = await test();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
      await sleep(100);
    }
  }
  const check = (ok, what) => { if (!ok) throw new Error(what); };
  const js = (code, w = t.win) => w.webContents.executeJavaScript(code, true);
  const POST = (url, body) => `fetch(${JSON.stringify(url)}, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-bdxmon': '1' }, body: ${JSON.stringify(JSON.stringify(body))} })`;
  const savedCfg = () => JSON.parse(fs.readFileSync(t.cfgFile(), 'utf8'));
  const dataFiles = () => { try { return fs.readdirSync(t.localDataDir()).filter((f) => /\.json$/.test(f)).sort(); } catch { return []; } };

  async function fail(err) {
    if (over) return;
    over = true;
    console.log(`SMOKE-LOCAL FAIL: ${err && err.message ? err.message : err} (during: ${phase}; last events: ${events.slice(-6).map((e) => e.type).join(', ') || 'none'})`);
    try { await t.stopLocalMonitor(3000); } catch { /* ending anyway */ }
    app.exit(1);
  }

  /**
   * When the app quits (its real quit path stops the monitor and waits for it): the monitor has
   * ended cleanly and its data is on disk.
   */
  function verifyOnQuit(summary, { monitorRan = true } = {}) {
    // 'will-quit' and not 'quit': by then the monitor has been stopped, and the throwaway profile
    // (removed when the process ends, which Electron announces from its own 'quit' handler) is still there.
    app.once('will-quit', () => {
      if (over) return;
      over = true;
      try {
        if (monitorRan) {
          check(t.monitor.proc === null, 'the monitor was still running when the app quit');
          check(t.monitor.blocker === null, 'the request to keep the app running was not withdrawn');
          check(t.monitor.exitCode === 0, `the monitor did not stop cleanly (exit code ${t.monitor.exitCode})`);
          const file = path.join(t.localDataDir(), 'config.json');
          check(fs.existsSync(file), `no config.json in ${t.localDataDir()} after the monitor stopped`);
          const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
          check(saved && saved.auth && saved.auth.passwordHash && saved.settings, 'config.json in the data folder is not a saved monitor configuration');
        }
        console.log(`SMOKE-LOCAL OK: ${summary()}${monitorRan ? ` stop=clean data=${dataFiles().join(',')}` : ''}`);
      } catch (err) {
        console.log(`SMOKE-LOCAL FAIL: ${err.message} (during: ${phase})`);
        app.exit(1);
      }
    });
  }
  function quitAndVerify(summary, options) {
    step('quit: the app stops the monitor and waits for it');
    verifyOnQuit(summary, options);
    app.quit();
  }

  /** A test notification through the desktop channel, asked for until the page's live stream is connected. */
  async function testNotification() {
    const from = mark();
    for (let attempt = 1; attempt <= 10; attempt++) {
      const r = await js(`${POST('/api/notify/test', { channel: 'desktop' })}.then((r) => r.json())`);
      console.log('  test notification result:', JSON.stringify(r.results));
      if (!/^skipped/.test((r.results && r.results.desktop) || '')) break;
      await sleep(1000);
    }
    return wait('notify', { from, test: (n) => /Test notification/.test(n.title), what: 'the test notification' }); // the title carries a severity icon
  }

  /** Starts the monitor as a normal start does and waits until the window is signed in and reports. */
  async function startSignedIn() {
    const from = mark();
    const t0 = Date.now();
    t.start(true);
    const ready = await wait('monitor:ready', { from, ms: 30000, what: 'the monitor to start' });
    const readyMs = Date.now() - t0;
    const origin = t.cfg.server;
    check(origin === `http://localhost:${ready.port}`, `the window's origin is ${origin}, the monitor listens on port ${ready.port}`);
    const first = await wait('status', { from, test: (s) => !s.problem, ms: 30000, what: 'the first status from the dashboard' });
    check(new URL(t.win.webContents.getURL()).origin === origin, `the window shows ${t.win.webContents.getURL()}`);
    check(await t.sessionSignedIn(origin), 'the window is not signed in although the dashboard reported its status');
    check(t.monitor.blocker !== null && powerSaveBlocker.isStarted(t.monitor.blocker), 'the system is not asked to keep the app running while it monitors');
    return { origin, port: ready.port, readyMs, first, paired: count('pair', from) };
  }

  // ---------------------------------------------------------------- basic

  async function basic() {
    step('start: local mode in a throwaway profile');
    t.cfg = { ...t.loadCfg(), mode: 'local' }; // a kept profile brings its port and session back
    const hadPort = t.cfg.localPort || null;
    const s = await startSignedIn();
    console.log(`  monitor ready after ${s.readyMs} ms at ${s.origin}${hadPort ? ` (saved port ${hadPort})` : ''}; signed in ${s.paired ? 'with a pairing code' : 'with the saved session'}`);
    check(savedCfg().mode === 'local' && savedCfg().localPort === s.port && !('server' in savedCfg()), `config.json does not hold the mode and the port: ${JSON.stringify(savedCfg())}`);

    step('dashboard: bridge, standalone flag, landing page');
    const bridge = await js('({ desktop: !!window.bdxDesktop && window.bdxDesktop.isDesktop === true, lock: !!window.bdxDesktop && !!window.bdxDesktop.lock && typeof window.bdxDesktop.lock.get === "function" })');
    check(bridge.desktop && bridge.lock, `preload bridge incomplete: ${JSON.stringify(bridge)}`);
    const state = await js("fetch('/api/state', { credentials: 'same-origin' }).then((r) => r.json()).then((d) => ({ standalone: d.standalone, role: d.role, version: d.version, publicUrl: d.publicUrl, vapid: typeof d.vapidPublicKey === 'string' && d.vapidPublicKey.length > 40 }))");
    check(state.standalone === true && state.role === 'admin' && state.publicUrl === s.origin, `unexpected monitor state: ${JSON.stringify(state)}`);
    check(state.vapid, 'the monitor has no Web Push key: its web-push dependency did not work');
    // Files the monitor serves from next to its code (inside the app archive in a packaged build).
    const served = await js("Promise.all(['/agent/install-agent.sh', '/agent/beldex-agent.py', '/icons/icon-192.png', '/styles.css'].map((u) => fetch(u).then((r) => r.status))).then((a) => a.join())");
    check(served === '200,200,200,200', `the monitor does not serve its own files: ${served}`);
    const hash = await until(async () => { const h = await js('location.hash'); return /^#\/(pair|welcome)/.test(h) ? null : h || '#/'; }, { what: 'the window to leave the pairing page' });
    console.log(`  monitor ${state.version}, standalone=${state.standalone}, role=${state.role}; window on ${hash}`);
    const menu = trayLabels();
    check(menu[0] === 'Nothing monitored yet' && /monitoring on this computer$/.test(tray.tooltip), `tray: "${tray.tooltip}", first line "${menu[0]}"`);
    check(['The monitor runs on this computer', 'Open dashboard', 'Open alerts', 'Check now', 'Pause notifications', 'Start at login', 'Monitor location…', 'Quit'].every((l) => menu.includes(l)) && !menu.includes('Change server…'),
      `tray menu: ${menu.join(' | ')}`);
    console.log(`  tray: "${tray.tooltip}"; menu: ${menu.join(' | ')}`);

    step('notification: a test alert through the desktop channel');
    const note = await testNotification();

    step('sign out: the window is signed in again without a password');
    // The dashboard's own Sign out button: the page tells the app nothing about it.
    await js("location.hash = '#/settings'");
    let button = 'none';
    try { button = await until(() => js("(() => { const b = document.querySelector('button.signout'); if (!b) return ''; b.click(); return 'clicked'; })()"), { ms: 4000, what: 'the Sign out button' }); } catch { /* no such button in this dashboard */ }
    let from = mark();
    const outAt = Date.now();
    if (button !== 'clicked') check(await js(`${POST('/api/logout', {})}.then((r) => r.status)`) === 200, 'signing out failed');
    await wait('pair', { from, ms: 40000, what: 'a new pairing code after signing out' });
    const backMs = Date.now() - outAt;
    await wait('status', { from: after('pair', from), test: (x) => !x.problem, ms: 30000, what: 'the dashboard after signing in again' });
    check(await t.sessionSignedIn(s.origin), 'not signed in again after signing out');
    console.log(`  signed out with ${button === 'clicked' ? 'the dashboard\'s Sign out button' : 'a request to /api/logout'}; a new pairing code was asked for ${backMs} ms later`);

    step('crash: the monitor is killed and started again');
    from = mark();
    const { pid } = t.monitor.proc;
    const killedAt = Date.now();
    if (process.platform === 'win32') t.monitor.proc.kill(); else process.kill(pid, 'SIGKILL');
    const gone = await wait('monitor:exit', { from, what: 'the killed monitor to be noticed' });
    check(!gone.meant, 'the kill was taken for a requested stop');
    await wait('unreachable', { from, what: 'the "can\'t reach your monitor" page' });
    await until(() => /^file:.*offline\.html\?.*local=1/.test(t.win.webContents.getURL()) || t.monitor.state === 'ready', { ms: 5000, what: 'the window to show that page' });
    check(t.monitor.state === 'ready' || trayLabels()[0] === 'The monitor on this computer stopped — starting it again', `tray while the monitor is down: ${trayLabels()[0]}`);
    const again = await wait('monitor:ready', { from, ms: 30000, what: 'the monitor to be started again' });
    check(again.port === s.port && t.cfg.server === s.origin, `the address changed after the restart: ${t.cfg.server}`);
    await wait('status', { from: after('monitor:ready', from), test: (x) => !x.problem, ms: 30000, what: 'the dashboard after the restart' });
    const restartMs = Date.now() - killedAt;
    check(count('pair', from) === 0, 'the window had to be paired again after the restart: its session did not survive');

    const login = t.linuxAutostartEntry ? (t.linuxAutostartEntry() || '').split('\n').find((l) => l.startsWith('Exec=')) : '';
    if (process.platform === 'linux') console.log(`  a "Start at login" entry would be: ${login} (not written in a test)`);
    quitAndVerify(() => `origin=${s.origin} ready=${s.readyMs}ms signin=${s.paired ? 'pairing-code' : 'saved-session'} tray=${s.first.worst} targets=${s.first.total} notification="${note.title}" signout=signed-in-again restart=ok(${restartMs}ms,same-address,session-kept)`);
  }

  // ---------------------------------------------------------------- idle: left running, to be ended from outside

  async function idle() {
    step('start: local mode, then wait to be ended from outside');
    t.cfg = { ...t.loadCfg(), mode: 'local' };
    const s = await startSignedIn();
    verifyOnQuit(() => `idle origin=${s.origin} ended-from-outside`);
    console.log(`SMOKE-LOCAL idle: running app=${process.pid} monitor=${t.monitor.proc.pid} origin=${s.origin}`);
  }

  // ---------------------------------------------------------------- setup window

  async function setupScenario() {
    const server = t.normalizeServer(process.env.BDX_SERVER);
    const password = process.env.BDX_PASSWORD || '';
    const plainHttp = (() => { const u = new URL(server); return u.protocol === 'http:' && !/^(localhost|127\.|\[::1\])/.test(u.hostname); })();
    const ui = (code) => js(code, t.setupWin);
    const SNAPSHOT = `(() => {
      const vis = (id) => { const el = document.getElementById(id); return !!el && !el.hidden && el.offsetParent !== null; };
      return { title: document.getElementById('title').textContent, local: document.getElementById('mode-local').checked, remote: document.getElementById('mode-remote').checked,
        button: document.getElementById('go').textContent, disabled: document.getElementById('go').disabled, autostart: document.getElementById('autostart').checked,
        server: document.getElementById('server').value, hint: vis('hint'), kept: vis('local-kept'), leave: vis('leave-local'), http: vis('http-warning'),
        error: (vis('err') ? document.getElementById('err-text').textContent : '') || (vis('local-err') ? document.getElementById('local-err-text').textContent : '') };
    })()`;
    async function open() {
      t.openSetup();
      await until(() => t.setupWin && !t.setupWin.webContents.isLoading() && /setup\.html/.test(t.setupWin.webContents.getURL()), { what: 'the setup window' });
      await until(() => ui('document.readyState === "complete" && typeof window.bdxSetup === "object"'), { what: 'the setup page' });
      return ui(SNAPSHOT);
    }
    const closed = () => until(() => !t.setupWin, { ms: 30000, what: 'the setup window to close' });

    step('first start: nothing is chosen for the user');
    t.cfg = t.loadCfg();
    check(!t.cfg.server && t.cfg.mode !== 'local', 'the profile is not new');
    let s = await open();
    check(s.title === 'Where should your monitor run?' && !s.local && !s.remote && s.disabled && s.hint, `unexpected first screen: ${JSON.stringify(s)}`);

    step('choose "On this computer" with "Start at login" on');
    await ui('document.getElementById("mode-local").click()');
    s = await ui(SNAPSHOT);
    check(s.local && !s.disabled && s.autostart && s.button === 'Start monitoring on this computer' && !s.kept && !s.leave, `unexpected: ${JSON.stringify(s)}`);
    let from = mark();
    await ui('document.getElementById("go").click()');
    await closed();
    check((await wait('autostart', { from })) === true, 'start at login was not asked for');
    const ready1 = await wait('monitor:ready', { from, ms: 30000, what: 'the monitor to start' });
    await wait('status', { from, test: (x) => !x.problem, ms: 30000, what: 'the dashboard of the monitor in this app' });
    const localOrigin = t.cfg.server;
    check(localOrigin === `http://localhost:${ready1.port}` && await t.sessionSignedIn(localOrigin), 'not signed in to the monitor in this app');
    check(count('show', from) >= 1, 'the window was not shown after the setup');
    let saved = savedCfg();
    check(saved.mode === 'local' && saved.localPort === ready1.port && !('server' in saved), `config.json: ${JSON.stringify(saved)}`);

    step('"Monitor location…": this computer is selected; the monitor in this app cannot be entered as a server');
    s = await open();
    check(s.title === 'Monitor location' && s.local && s.button === 'Done' && s.autostart, `unexpected: ${JSON.stringify(s)}`);
    await ui('document.getElementById("mode-remote").click()');
    s = await ui(SNAPSHOT);
    check(s.remote && s.leave && s.button === 'Connect', `the note about the kept monitor is missing: ${JSON.stringify(s)}`);
    const type = (v) => ui(`(() => { const i = document.getElementById('server'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await type(`localhost:${ready1.port}`);
    await ui('document.getElementById("go").click()');
    s = await until(async () => { const x = await ui(SNAPSHOT); return x.error ? x : null; }, { what: 'the refusal of the app\'s own address' });
    check(/inside this app/.test(s.error) && t.monitor.state === 'ready', `unexpected answer: ${JSON.stringify(s)}`);

    step(`switch to the hosted monitor at ${server}${plainHttp ? ' (plain http: needs the explicit confirmation)' : ''}`);
    await type(server);
    from = mark();
    await ui('document.getElementById("go").click()');
    if (plainHttp) {
      s = await until(async () => { const x = await ui(SNAPSHOT); return x.http || x.error ? x : null; }, { what: 'the warning about plain http' });
      check(s.http && s.disabled && !s.leave && s.button === 'Connect without encryption' && savedCfg().mode === 'local', `unexpected: ${JSON.stringify(s)}`);
      await ui('document.getElementById("http-ok").click()');
      s = await ui(SNAPSHOT);
      check(!s.disabled, 'the button stayed disabled after ticking the box');
      await ui('document.getElementById("go").click()');
    }
    await closed();
    const stopped = await wait('monitor:exit', { from, what: 'the monitor in this app to stop' });
    check(stopped.meant && stopped.code === 0 && t.monitor.proc === null, `the monitor did not stop cleanly: ${JSON.stringify(stopped)}`);
    saved = savedCfg();
    check(saved.mode === 'remote' && saved.server === server && saved.localPort === ready1.port, `config.json: ${JSON.stringify(saved)}`);
    check(fs.existsSync(path.join(t.localDataDir(), 'config.json')), 'the data of the monitor in this app is gone');
    await until(() => t.win && !t.win.webContents.isLoading() && t.win.webContents.getURL().startsWith(`${server}/`), { what: 'the hosted dashboard' });
    check(await js(`${POST('/api/login', { password })}.then((r) => r.status)`) === 200, 'signing in to the hosted monitor failed (BDX_PASSWORD)');
    from = mark();
    t.win.webContents.reload();
    const hosted = await wait('status', { from, test: (x) => !x.problem, ms: 30000, what: 'the status of the hosted monitor' });
    check(count('pair', from) === 0, 'a pairing code was asked for in hosted mode');
    let menu = trayLabels();
    check(/critical · \d+ warning/.test(menu[0]) && !menu.includes('The monitor runs on this computer') && !/this computer/.test(tray.tooltip) && menu.includes('Monitor location…'), `tray in hosted mode: "${tray.tooltip}" / ${menu.join(' | ')}`);
    check(menu.includes('Connection is not encrypted (http://)') === plainHttp, `tray: the plain-http line is ${plainHttp ? 'missing' : 'shown for an address on this computer'}`);

    step('switch back: the monitor on this computer continues, "Start at login" off this time');
    s = await open();
    check(s.remote && s.server === server && s.button === 'Connect', `unexpected: ${JSON.stringify(s)}`);
    await ui('document.getElementById("mode-local").click()');
    s = await ui(SNAPSHOT);
    check(s.local && s.kept && s.autostart && s.button === 'Start monitoring on this computer', `unexpected: ${JSON.stringify(s)}`);
    await ui('document.getElementById("autostart").click()');
    from = mark();
    await ui('document.getElementById("go").click()');
    await closed();
    check((await wait('autostart', { from })) === false, 'start at login was not turned off');
    const ready2 = await wait('monitor:ready', { from, ms: 30000, what: 'the monitor to start again' });
    check(ready2.port === ready1.port && t.cfg.server === localOrigin, `the address changed: ${t.cfg.server}`);
    await wait('status', { from: after('monitor:ready', from), test: (x) => !x.problem, ms: 30000, what: 'the dashboard of the monitor in this app' });
    check(new URL(t.win.webContents.getURL()).origin === localOrigin && await t.sessionSignedIn(localOrigin), 'not signed in after switching back');
    saved = savedCfg();
    check(saved.mode === 'local' && saved.lastServer === server && !('server' in saved), `config.json: ${JSON.stringify(saved)}`);
    menu = trayLabels();
    check(menu.includes('The monitor runs on this computer') && !menu.includes('Connection is not encrypted (http://)'), `tray back in local mode: ${menu.join(' | ')}`);

    quitAndVerify(() => `setup first-start=no-default local=${localOrigin} hosted=${server}${plainHttp ? '(confirmed plain http)' : ''} targets=${hosted.total} back=same-address,data-kept`);
  }

  // ---------------------------------------------------------------- a profile from before there were two modes

  async function upgradeScenario() {
    const server = t.normalizeServer(process.env.BDX_SERVER);
    step('an older config.json: only the address of a hosted monitor');
    const before = `${JSON.stringify({ server, requireTouchID: false }, null, 2)}`;
    fs.writeFileSync(t.cfgFile(), before, { mode: 0o600 });
    t.cfg = t.loadCfg();
    check(t.cfg.mode === 'remote' && t.cfg.server === server, `read as ${JSON.stringify(t.cfg)}`);
    let from = mark();
    t.start(true);
    await until(() => t.win && !t.win.webContents.isLoading() && t.win.webContents.getURL().startsWith(`${server}/`), { what: 'the hosted dashboard' });
    check(t.monitor.proc === null && t.monitor.state === 'stopped' && t.monitor.blocker === null, 'a monitor was started in this app');
    check(await js(`${POST('/api/login', { password: process.env.BDX_PASSWORD || '' })}.then((r) => r.status)`) === 200, 'signing in failed (BDX_PASSWORD)');
    from = mark();
    t.win.webContents.reload();
    const st = await wait('status', { from, test: (x) => !x.problem, ms: 30000, what: 'the status of the hosted monitor' });
    const note = await testNotification();
    check(count('pair') === 0 && count('monitor:ready') === 0, 'the app tried to run or pair a monitor of its own');
    check(fs.readFileSync(t.cfgFile(), 'utf8') === before, 'config.json was rewritten without a change of settings');

    step('"Monitor location…" shows the hosted monitor as the current choice');
    t.openSetup();
    await until(() => t.setupWin && !t.setupWin.webContents.isLoading() && /setup\.html/.test(t.setupWin.webContents.getURL()), { what: 'the setup window' });
    const s = await js("({ title: document.getElementById('title').textContent, remote: document.getElementById('mode-remote').checked, server: document.getElementById('server').value, button: document.getElementById('go').textContent })", t.setupWin);
    check(s.title === 'Monitor location' && s.remote && s.server === server && s.button === 'Connect', `unexpected: ${JSON.stringify(s)}`);
    t.setupWin.destroy();
    quitAndVerify(() => `upgrade old-config=hosted origin=${server} tray=${st.worst} targets=${st.total} notification="${note.title}" no-local-monitor config-untouched`, { monitorRan: false });
  }

  // ---------------------------------------------------------------- fingerprint lock (Linux)
  //
  // BDX_SMOKE_STUBS names a folder with stand-ins for fprintd-list and fprintd-verify (test/stubs
  // in the repository). PATH is set to that folder alone, so the real commands and the real reader
  // cannot be reached. The stand-ins act on BDX_STUB_LIST (two | none | nodevice) and
  // BDX_STUB_VERIFY (match | no-match | slow-match | hang | …), which this test sets before each step.

  async function lockScenario() {
    check(process.platform === 'linux', 'the fingerprint lock is Linux only');
    const stubs = path.resolve(process.env.BDX_SMOKE_STUBS || '');
    check(process.env.BDX_SMOKE_STUBS && fs.existsSync(path.join(stubs, 'fprintd-verify')) && fs.existsSync(path.join(stubs, 'fprintd-list')), 'BDX_SMOKE_STUBS must name a folder with fprintd-verify and fprintd-list stand-ins');
    const empty = path.join(t.profile, 'no-fprintd');
    fs.mkdirSync(empty, { recursive: true });
    const reader = (list, verify, present = true) => { process.env.PATH = present ? stubs : empty; process.env.BDX_STUB_LIST = list; process.env.BDX_STUB_VERIFY = verify; };
    const lock = (call) => js(`window.bdxDesktop.lock.${call}.then((r) => JSON.stringify(r), (e) => 'rejected: ' + e.message)`);
    const is = (got, kind, enabled) => got === JSON.stringify({ kind, enabled });
    const key = () => savedCfg().requireFingerprint;

    reader('two', 'match');
    step('start the monitor in this app');
    t.cfg = { ...t.loadCfg(), mode: 'local' };
    await startSignedIn();

    step('dashboard switch and tray checkbox: offered when a finger is enrolled, off at first');
    let got = await lock('get()');
    check(is(got, 'fingerprint', false), `lock.get() → ${got}`);
    const box = () => trayItem('Require fingerprint to open');
    check(box() && box().type === 'checkbox' && box().checked === false, `tray menu: ${trayLabels().join(' | ')}`);

    step('the tray checkbox needs a match as well, and shows what was saved');
    let from0 = mark();
    reader('two', 'no-match');
    box().click(); // what a click on the menu item does
    await wait('lock:result', { from: from0, what: 'the check started from the tray' });
    await until(() => box() && box().checked === false, { what: 'the tray checkbox to be put back' });
    check(!key(), 'the tray checkbox turned the lock on after a finger that did not match');
    from0 = mark();
    reader('two', 'match');
    box().click();
    await until(() => key() === true && box().checked === true, { what: 'the lock to be turned on from the tray' });
    reader('two', 'match');
    box().click(); // and off again, with a match
    await until(() => key() === false && box().checked === false, { what: 'the lock to be turned off from the tray' });
    check(count('lock:prompt', from0) === 2, 'turning it on and off from the tray did not ask twice');

    step('turning it on needs a match');
    let from = mark();
    reader('two', 'no-match');
    got = await lock('set(true)');
    check(is(got, 'fingerprint', false) && !key(), `after a finger that did not match: ${got}`);
    check((await wait('lock:prompt', { from })) === 'enable' && (await wait('lock:result', { from })) === 'no-match', 'no check was made');
    reader('two', 'match');
    got = await lock('set(true)');
    check(is(got, 'fingerprint', true) && key() === true, `after a match: ${got}, config ${key()}`);

    step('locked: the window stays hidden without a match');
    from = mark();
    reader('two', 'no-match');
    await t.showWindow();
    check(count('show', from) === 0 && (await wait('lock:prompt', { from })) === 'open', 'the window was shown after a finger that did not match');

    step('locked: nothing on the reader for 30 seconds');
    from = mark();
    reader('two', 'hang');
    const t0 = Date.now();
    await t.showWindow();
    const waited = Date.now() - t0;
    check(count('show', from) === 0 && (await wait('lock:result', { from })) === 'timeout' && waited > 29000 && waited < 36000, `timeout handling: shown=${count('show', from)}, waited ${waited} ms`);

    step('locked: a match opens the window');
    from = mark();
    reader('two', 'match');
    await t.showWindow();
    check(count('show', from) === 1, 'the window was not shown after a match');

    step('an unlock prompt on screen is not the confirmation for turning the lock off');
    from = mark();
    reader('two', 'slow-match');
    const opening = t.showWindow(); // its check is running…
    await wait('lock:prompt', { from, test: (p) => p === 'open' });
    reader('two', 'no-match'); // …and the next one, for the setting, will not match
    const turningOff = t.setRequireLock(false);
    await Promise.all([opening, turningOff]);
    const prompts = events.slice(from).filter((e) => e.type === 'lock:prompt').map((e) => e.detail);
    const results = events.slice(from).filter((e) => e.type === 'lock:result').map((e) => e.detail);
    check(prompts.join() === 'open,disable' && results.join() === 'match,no-match' && key() === true && count('show', from) === 1, `prompts ${prompts}, results ${results}, config ${key()}`);

    step('reader gone: it stays locked and says how to get out');
    from = mark();
    reader('two', 'match', false);
    await t.showWindow();
    let notice = await wait('lock:notice', { from, what: 'the explanation' });
    check(count('show', from) === 0 && count('lock:prompt', from) === 0, 'the window was shown without a reader');
    check(/stays locked/.test(notice.message) && notice.detail.includes('"requireFingerprint"') && notice.detail.includes(t.cfgFile()), `the explanation does not name the way out: ${JSON.stringify(notice)}`);
    from = mark();
    await t.setRequireLock(false);
    notice = await wait('lock:notice', { from, what: 'the explanation when turning it off' });
    check(key() === true && t.lockState().kind === 'fingerprint' && t.lockState().enabled === true, 'the lock was turned off without a reader');
    check(box() && box().checked === true, 'the tray checkbox disappeared or cleared while the lock is on and the reader is gone');

    step('no finger enrolled any more: still locked');
    from = mark();
    reader('none', 'match');
    await t.showWindow();
    await wait('lock:notice', { from });
    check(count('show', from) === 0 && key() === true, 'the window was shown without an enrolled finger');

    step('reader back: turning it off needs a match too');
    reader('two', 'no-match');
    await t.setRequireLock(false);
    check(key() === true, 'turned off after a finger that did not match');
    reader('two', 'match');
    await t.setRequireLock(false);
    check(key() === false && t.lockState().enabled === false, 'not turned off after a match');
    from = mark();
    await t.showWindow();
    check(count('show', from) === 1 && count('lock:prompt', from) === 0, 'the window did not open freely with the lock off');
    reader('two', 'match', false);
    await t.setRequireLock(true); // nothing to lock with: refused, and the tray stops offering it
    check(key() === false && !box() && t.lockState().kind === null, `without a reader the lock is still offered: ${trayLabels().join(' | ')}`);
    reader('two', 'match');

    step('a page that is not the monitor cannot ask');
    const { BrowserWindow } = require('electron');
    const other = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true } });
    await other.loadFile(path.join(__dirname, 'offline.html'));
    const refused = await js("Promise.all([window.bdxDesktop.lock.get().then(() => 'answered', () => 'rejected'), window.bdxDesktop.lock.set(true).then(() => 'answered', () => 'rejected')]).then((r) => r.join())", other);
    other.destroy();
    check(refused === 'rejected,rejected' && key() === false, `another page got: ${refused}`);

    quitAndVerify(() => 'lock on=needs-match open=needs-match timeout=30s unlock-prompt-not-reused reader-gone=stays-locked,explained off=needs-match other-page=refused (stand-in fprintd commands; no real reader)');
  }

  // ---------------------------------------------------------------- a monitor address that redirects elsewhere

  async function redirectScenario() {
    const page = (title) => `<!doctype html><title>${title}</title><body>${title}</body>`;
    const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => resolve(s)); });
    const elsewhere = await listen((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page('elsewhere')); });
    const away = `http://127.0.0.1:${elsewhere.address().port}/elsewhere`;
    const monitor = await listen((req, res) => {
      if (req.url === '/') { res.writeHead(302, { location: away }); res.end(); return; }
      if (req.url === '/moved') { res.writeHead(302, { location: '/here' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.url === '/link' ? `${page('link')}<a id="out" href="${away}">out</a>` : page('here'));
    });
    const origin = `http://127.0.0.1:${monitor.address().port}`;

    step('the address redirects to another site: not shown in the app, opened in the browser instead');
    t.cfg = { mode: 'remote', server: origin };
    let from = mark();
    t.createWindow(false);
    check((await wait('external', { from, what: 'the redirect to be handed to the browser' })) === away, 'the redirect target was not handed to the browser');
    await sleep(500);
    check(!t.win.webContents.getURL().startsWith('http://127.0.0.1:' + elsewhere.address().port), `the window followed the redirect: ${t.win.webContents.getURL()}`);

    step('a redirect inside the monitor is followed');
    await t.win.loadURL(`${origin}/moved`);
    check(t.win.webContents.getURL() === `${origin}/here` && t.win.webContents.getTitle() === 'here', `the window shows ${t.win.webContents.getURL()}`);

    step('a link to another site still opens in the browser');
    await t.win.loadURL(`${origin}/link`);
    from = mark();
    await js('document.getElementById("out").click()');
    check((await wait('external', { from })) === away && t.win.webContents.getURL() === `${origin}/link`, `the window shows ${t.win.webContents.getURL()}`);

    monitor.close();
    elsewhere.close();
    quitAndVerify(() => 'redirect to-another-site=blocked,opened-in-browser inside-the-monitor=followed link-elsewhere=opened-in-browser', { monitorRan: false });
  }

  const run = { basic, setup: setupScenario, lock: lockScenario, redirect: redirectScenario, idle, upgrade: upgradeScenario }[scenario];
  const limit = { basic: 150000, setup: 180000, lock: 180000, redirect: 60000, idle: 120000, upgrade: 90000 }[scenario] || 60000;
  setTimeout(() => fail(new Error('timeout')), limit).unref();
  if (!run) { fail(new Error(`unknown scenario "${scenario}"`)); return; }
  console.log(`SMOKE-LOCAL ${scenario}: profile ${t.profile}${t.keptProfile ? ' (kept)' : ''}`);
  run().catch(fail);
};
