/*
 * Beldex Ops Monitor — desktop app (Windows, macOS, Linux).
 *
 * Shows a monitor's dashboard in a window that lives in the system tray. The monitor is either
 * run by this app itself ("On this computer": monitor-host.js, nothing to host) or is one the
 * user hosts on a server. The dashboard (via preload.js) streams alerts and status to this
 * process, which shows native notifications and colours the tray icon.
 */
const {
  app, BrowserWindow, Tray, Menu, Notification, dialog, nativeImage, nativeTheme, shell, ipcMain, session, net, systemPreferences,
  utilityProcess, powerSaveBlocker, screen,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const tcp = require('node:net');
const fingerprint = require('./fingerprint.js');

const APP_ID = 'io.beldex.opsmonitor';
const SMOKE = process.argv.includes('--smoke'); // test against a hosted monitor (BDX_SERVER + BDX_PASSWORD)
const SMOKE_LOCAL = process.argv.find((a) => /^--smoke-local(=|$)/.test(a)) || null; // test the monitor inside the app (smoke-local.js)
// A test run shows nothing on screen and leaves the real profile, login items and browser alone.
const TEST = SMOKE || !!SMOKE_LOCAL;
const START_HIDDEN = process.argv.includes('--hidden');
const ICON_DIR = path.join(__dirname, 'icons');
const appIcon = () => nativeImage.createFromPath(path.join(ICON_DIR, 'icon-512.png'));

// A test signs in to a throwaway monitor: keep its cookies, cache and data out of the real profile.
// BDX_SMOKE_PROFILE (only with --smoke-local) names a folder to use and keep instead, to test a second start.
const KEPT_PROFILE = SMOKE_LOCAL && process.env.BDX_SMOKE_PROFILE && path.resolve(process.env.BDX_SMOKE_PROFILE) !== path.resolve(app.getPath('userData'))
  ? path.resolve(process.env.BDX_SMOKE_PROFILE) : null;
const SMOKE_DIR = !TEST ? null : KEPT_PROFILE || fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-smoke-'));
if (SMOKE_DIR) {
  fs.mkdirSync(SMOKE_DIR, { recursive: true });
  app.setPath('userData', SMOKE_DIR);
  // Removed at the very end, but Chromium writes a few files back while it shuts down, so every
  // run also clears what earlier runs left (older than ten minutes: not a run in progress).
  if (!KEPT_PROFILE) process.on('exit', () => { try { fs.rmSync(SMOKE_DIR, { recursive: true, force: true }); } catch { /* left for the OS to clean */ } });
  try {
    for (const name of fs.readdirSync(os.tmpdir())) {
      const dir = path.join(os.tmpdir(), name);
      if (/^bdxmon-smoke-/.test(name) && dir !== SMOKE_DIR && Date.now() - fs.statSync(dir).mtimeMs > 600000) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch { /* not ours to remove, or already gone */ }
}

const NO_STATUS = () => ({ worst: 'unknown', counts: {}, total: 0, openAlerts: 0, paused: false, alerts: [] });

let win = null;
let setupWin = null;
let tray = null;
let quitting = false;
let toldAboutTray = false;
let reloadTimer = null;
const liveNotifications = new Set(); // a Notification that is garbage-collected loses its click handler
let status = NO_STATUS();

// What a test watches: { onStatus, onNotify, … }. Null outside tests.
let smokeState = null;
const probe = (name, detail) => { if (smokeState && typeof smokeState[name] === 'function') smokeState[name](detail); };

// ------------------------------------------------------------------ config
//
// config.json in the app's data folder:
//   mode                'local': this app runs the monitor. 'remote': a server the user hosts.
//                       Files written before there were two modes have no mode: those are 'remote'.
//   server              remote: the monitor's origin. Not saved in local mode, where it is
//                       http://localhost:<localPort> and set when the monitor starts.
//   localPort           the port of the monitor on this computer, kept so its address stays the same.
//   lastServer          the hosted monitor used before "on this computer" (fills in the setup window).
//   requireTouchID, requireFingerprint
//                       the window lock (macOS, Linux). Removing the key is the way out when the reader is gone.
//   toldQuitStops       the "Quit stops the monitor too" question has been answered once.

const cfgFile = () => path.join(app.getPath('userData'), 'config.json');
function loadCfg() {
  let c = null;
  try { c = JSON.parse(fs.readFileSync(cfgFile(), 'utf8')); } catch { /* first start, or unreadable */ }
  if (!c || typeof c !== 'object' || Array.isArray(c)) c = {};
  c.mode = c.mode === 'local' ? 'local' : 'remote';
  if (c.mode === 'local') delete c.server;
  return c;
}
function saveCfg(c) {
  const out = { ...c };
  if (out.mode === 'local') delete out.server; // the address of the monitor in this app follows from localPort
  fs.mkdirSync(path.dirname(cfgFile()), { recursive: true });
  // Written next to the file and renamed, so a crash leaves the old settings or the new ones.
  const tmp = `${cfgFile()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, cfgFile());
}
let cfg = {};

const isLocal = () => cfg.mode === 'local';
/** Whether it is settled where the monitor runs. Until then there is only the setup window. */
const configured = () => isLocal() || !!cfg.server;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** True when everything sent to this origin, the admin password included, would travel unencrypted. */
function isPlainHttp(origin) {
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' && !isLoopbackHost(u.hostname);
  } catch { return false; }
}

function normalizeServer(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Enter the address of your monitor.');
  const invalid = new Error('That does not look like an address. Example: https://monitor.example.com');
  if (/\s/.test(raw)) throw invalid;
  let u;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) u = new URL(raw);
    else {
      u = new URL(`https://${raw}`);
      // A monitor on this computer (development, SSH tunnel) has no certificate.
      if (isLoopbackHost(u.hostname)) u = new URL(`http://${raw}`);
    }
  } catch { throw invalid; }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Use an address that starts with https://');
  if (!/^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)$/i.test(u.hostname)) throw invalid;
  return u.origin;
}

// ------------------------------------------------------------------ windows

function fromServer(frameOrUrl) {
  try {
    const url = typeof frameOrUrl === 'string' ? frameOrUrl : frameOrUrl?.url;
    return !!cfg.server && new URL(url).origin === cfg.server;
  } catch { return false; }
}

/** The saved http:// monitor now answering at https:// on the same host. */
function httpsUpgrade(url) {
  if (isLocal()) return false;
  try {
    const now = new URL(url);
    const saved = new URL(cfg.server);
    return saved.protocol === 'http:' && now.protocol === 'https:' && now.hostname === saved.hostname;
  } catch { return false; }
}

/** Everything that is not the monitor opens in the normal browser. */
function openExternal(url) {
  if (TEST) { probe('onExternal', url); return; }
  shell.openExternal(url);
}

// ------------------------------------------------------------------ window lock: Touch ID (macOS), fingerprint (Linux)
//
// Electron has a native biometric prompt on macOS only (Touch ID). On Linux the app asks fprintd,
// the system's fingerprint service, through its own fprintd-verify command (fingerprint.js).
// Windows Hello has no Electron API, so nothing is added there: use the dashboard's own passkey
// sign-in (WebAuthn), which the page offers when the system supports it.
// The lock keeps the window from being opened by someone at an unlocked computer; it does not
// encrypt anything, and the dashboard's own sign-in stays as it is.
//
// Nothing in the app turns the lock off without a successful check. When the reader is gone for
// good, the way out is manual and deliberate: quit the app, remove the key named below from
// config.json, start the app again. The app says so whenever it cannot ask the reader.

const LOCK = process.platform === 'darwin' ? { kind: 'touchid', key: 'requireTouchID', menu: 'Require Touch ID to open', reader: 'Touch ID' }
  : process.platform === 'linux' ? { kind: 'fingerprint', key: 'requireFingerprint', menu: 'Require fingerprint to open', reader: 'The fingerprint reader' }
    : null;
const LOCK_PROMPT = {
  touchid: {
    open: 'unlock Beldex Ops Monitor',
    enable: 'require Touch ID to open Beldex Ops Monitor',
    disable: 'stop requiring Touch ID for Beldex Ops Monitor',
  },
  fingerprint: {
    open: 'Touch the fingerprint reader to open Beldex Ops Monitor',
    enable: 'Touch the fingerprint reader to turn on “Require fingerprint to open”',
    disable: 'Touch the fingerprint reader to turn off “Require fingerprint to open”',
  },
};

const lockOn = () => !!(LOCK && cfg[LOCK.key]);

// Linux: fprintd-verify is installed and a finger is enrolled. fprintd is asked for that, so the
// answer is kept; it is asked again before every check and when the dashboard wants to know.
let fingerprintReady = false;
let fingerprintWhy = '';
let fingerprintAskedAt = 0;
async function refreshLock(maxAgeMs = 0) {
  if (!LOCK || LOCK.kind !== 'fingerprint') return;
  if (maxAgeMs && Date.now() - fingerprintAskedAt < maxAgeMs) return;
  const was = fingerprintReady;
  const r = await fingerprint.available();
  fingerprintReady = r.available;
  fingerprintWhy = r.available ? '' : r.detail;
  fingerprintAskedAt = Date.now();
  if (was !== fingerprintReady) updateTray();
}

/** Whether the reader can be asked right now. */
function lockUsable() {
  if (!LOCK) return false;
  if (LOCK.kind === 'fingerprint') return fingerprintReady;
  try { return systemPreferences.canPromptTouchID(); } catch { return false; }
}

/** What the dashboard and the tray show: the kind is null when this computer has nothing to lock with. */
const lockState = () => ({ kind: LOCK && (lockOn() || lockUsable()) ? LOCK.kind : null, enabled: lockOn() });

let lockNotice = null;
/**
 * The requirement is on (or about to change) and the reader cannot be asked. The lock stays as
 * it is: this says so, why, and the one documented way out. It does not open anything.
 */
function explainLockUnavailable(why) {
  const reason = LOCK.kind === 'touchid'
    ? 'Touch ID cannot be used right now. On a Mac with the lid closed, open the lid or use a keyboard with Touch ID; a finger also has to be enrolled in System Settings.'
    : `The fingerprint reader cannot be used right now${why ? ` (${why})` : ''}. It may be unplugged, the fingerprint service (fprintd) may not be running, or no finger is enrolled.`;
  const text = lockOn() ? {
    message: `${LOCK.reader} is not available, so Beldex Ops Monitor stays locked`,
    detail: [
      reason,
      'The window stays locked until the check works again. Alerts keep arriving as notifications.',
      `If the reader will not come back: quit Beldex Ops Monitor, open this file in a text editor, remove the line with "${LOCK.key}", and start the app again.\n${cfgFile()}`,
    ].join('\n\n'),
  } : { message: `${LOCK.reader} is not available`, detail: `${reason}\n\nThe setting was not changed.` };
  probe('onLockNotice', text);
  if (TEST || lockNotice) return;
  lockNotice = dialog.showMessageBox({ type: 'warning', title: 'Beldex Ops Monitor', buttons: ['OK'], noLink: true, ...text })
    .catch(() => {}).finally(() => { lockNotice = null; });
}

/** Linux: waits for a finger, with a small prompt that can cancel. Resolves true only on a match. */
async function fingerprintCheck(purpose) {
  for (;;) {
    const cancel = new AbortController(); // Cancel in the prompt ends the check
    const done = new AbortController(); // the end of the check closes the prompt
    const check = fingerprint.verify({ signal: cancel.signal });
    probe('onLockPrompt', purpose);
    if (!TEST) {
      dialog.showMessageBox({
        type: 'info', title: 'Beldex Ops Monitor', message: LOCK_PROMPT.fingerprint[purpose], detail: 'Waiting for your finger…',
        buttons: ['Cancel'], defaultId: 0, cancelId: 0, noLink: true, icon: appIcon(), signal: done.signal,
      }).then(() => cancel.abort(), () => cancel.abort());
    }
    const r = await check;
    done.abort();
    probe('onLockResult', r.reason);
    if (r.ok) return true;
    if (r.reason === 'cancelled') return false;
    if (r.reason !== 'no-match' && r.reason !== 'timeout') {
      // The reader went away, is in use, or fprintd refused: say so, and find out what is there now.
      explainLockUnavailable(r.detail);
      refreshLock().catch(() => {});
      return false;
    }
    if (TEST) return false;
    const again = await dialog.showMessageBox({
      type: 'warning', title: 'Beldex Ops Monitor',
      message: r.reason === 'no-match' ? 'That fingerprint was not recognised' : 'No fingerprint was read',
      detail: r.reason === 'no-match' ? 'Try again with a finger that is enrolled on this computer.' : 'Nothing touched the reader for 30 seconds.',
      buttons: ['Try again', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true,
    }).catch(() => ({ response: 1 }));
    if (again.response !== 0) return false;
  }
}

let lockChain = Promise.resolve(); // one prompt on screen at a time
/**
 * A check of its own, every time: it starts after any prompt that is already on screen and is
 * never answered by that one. Resolves true only after a successful Touch ID or fingerprint match.
 */
function newLockCheck(purpose) {
  const run = lockChain.then(() => (LOCK.kind === 'touchid'
    ? systemPreferences.promptTouchID(LOCK_PROMPT.touchid[purpose]).then(() => true, () => false)
    : fingerprintCheck(purpose)));
  lockChain = run.then(() => {}, () => {});
  return run;
}

let unlocking = null; // shared by requests to open the window, and by nothing else
/** Resolves true when the window may be shown. An already visible window needs no second prompt. */
function unlocked() {
  if (!lockOn()) return Promise.resolve(true);
  if (win && !win.isDestroyed() && win.isVisible()) return Promise.resolve(true);
  unlocking ??= (async () => {
    await refreshLock();
    if (!lockUsable()) {
      // Fail closed: the setting stays in force while the reader is unavailable.
      explainLockUnavailable(fingerprintWhy);
      return false;
    }
    return newLockCheck('open');
  })().finally(() => { unlocking = null; });
  return unlocking;
}

/** The tray checkbox and the dashboard's switch both end up here. */
async function setRequireLock(on) {
  if (!LOCK || lockOn() === !!on) { updateTray(); return; }
  await refreshLock();
  if (!lockUsable()) {
    explainLockUnavailable(fingerprintWhy);
    updateTray();
    return;
  }
  // Turning it on checks that it works; turning it off needs the finger it protects.
  const ok = await newLockCheck(on ? 'enable' : 'disable');
  if (ok) {
    cfg[LOCK.key] = !!on;
    try { saveCfg(cfg); } catch (err) { console.error(`Could not save the settings: ${err.message}`); }
  }
  updateTray(); // also puts the checkbox back when the prompt was cancelled
}

async function showWindow(hash) {
  if (!configured()) { openSetup(); return; } // nothing chosen yet: there is no dashboard to show
  const route = typeof hash === 'string' && /^#\/[\w/%-]*$/.test(hash) ? hash : '';
  // A new window opens on that page (it cannot receive messages yet). It is created before the
  // lock is asked so that alerts keep arriving even when that is cancelled.
  const fresh = !win || win.isDestroyed();
  if (fresh) createWindow(false, route);
  if (!(await unlocked())) return; // stays hidden
  if (!win || win.isDestroyed()) return;
  if (!fresh && route) win.webContents.send('bdx:navigate', route);
  probe('onShow', route);
  if (TEST) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const windowBackground = () => (nativeTheme.shouldUseDarkColors ? '#0f0f0f' : '#f3f4f5');

/** Loads the dashboard. With the monitor in this app that includes signing the window in (see below). */
function loadDashboard(route = '') {
  if (!win || win.isDestroyed()) return;
  if (isLocal()) { loadLocalDashboard(route); return; }
  win.loadURL(`${cfg.server}/${route}`).catch(() => {}); // a failure arrives as 'did-fail-load'
}

function scheduleReload(ms) {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => loadDashboard(), ms);
}

// Instead of an empty window: say what is wrong and that the app keeps trying.
function showUnreachable(reason) {
  if (!win || win.isDestroyed() || SMOKE) return;
  const query = { server: cfg.server || '', reason: String(reason || '').slice(0, 200) };
  if (isLocal()) query.local = '1';
  probe('onUnreachable', query.reason);
  win.loadFile(path.join(__dirname, 'offline.html'), { query }).catch(() => {});
}

function createWindow(show = true, route = '') {
  clearTimeout(reloadTimer);
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 500,
    show: show && !TEST,
    title: 'Beldex Ops Monitor',
    icon: appIcon(),
    backgroundColor: windowBackground(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false, // keep receiving alerts while hidden in the tray
      spellcheck: false,
    },
  });
  const thisWin = win;
  loadDashboard(route);

  // Stay inside the monitor; everything else opens in the normal browser.
  win.webContents.on('will-navigate', (e, url) => {
    if (!fromServer(url)) { e.preventDefault(); if (/^https?:/i.test(url)) openExternal(url); }
  });
  // The same for a page that the monitor's address redirects to. The one exception is a monitor
  // that moved from http:// to https:// on the same host, which 'did-navigate' follows for good.
  win.webContents.on('will-redirect', (e, legacyUrl) => {
    const url = e.url || legacyUrl;
    if (e.isMainFrame === false || fromServer(url) || httpsUpgrade(url)) return;
    e.preventDefault();
    if (/^https?:/i.test(url)) openExternal(url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = aborted (navigation replaced)
    if (/^file:/i.test(url)) return; // the "cannot reach" page itself
    setTray('unknown', isLocal() ? `The monitor on this computer does not answer (${desc})` : `Cannot reach ${cfg.server} (${desc})`);
    showUnreachable(desc);
    scheduleReload(15000);
  });
  win.webContents.on('did-navigate', (_e, url, code) => {
    // A monitor saved as http:// that now redirects to https:// on the same host: follow it for good.
    // Otherwise the page's origin no longer matches and its alerts and status would be ignored.
    if (httpsUpgrade(url) && code < 400) {
      cfg.server = new URL(url).origin;
      if (!TEST) saveCfg(cfg);
      updateTray();
    }
    // The proxy answers 502/503 while the monitor restarts; that page would never recover by itself.
    if (code < 500) return;
    setTray('unknown', `${cfg.server} answered HTTP ${code}`);
    showUnreachable(`HTTP ${code}`);
    scheduleReload(15000);
  });
  // With the monitor in this app nobody has a password to type: whatever brought the dashboard
  // up (a reload, the retry after an outage), a signed-out window is signed in again.
  win.webContents.on('did-finish-load', () => {
    if (!isLocal() || signingIn) return;
    const url = thisWin.webContents.getURL();
    if (!fromServer(url) || /#\/pair\//.test(url)) return;
    const origin = cfg.server;
    sessionSignedIn(origin).then((yes) => { if (!yes && origin === cfg.server && win === thisWin) signInAgain(); }, () => {});
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    if (quitting || details.reason === 'clean-exit') return;
    setTray('unknown', 'Dashboard crashed — reloading');
    scheduleReload(3000);
  });
  win.on('close', (e) => {
    if (quitting || TEST) return;
    e.preventDefault();
    thisWin.hide();
    if (!toldAboutTray && Notification.isSupported()) {
      toldAboutTray = true;
      const n = new Notification({
        title: 'Beldex Ops Monitor is still running',
        body: isLocal() ? 'It keeps checking your nodes and alerting you. Use the tray icon to open it or quit.' : 'Alerts keep coming. Use the tray icon to open it or quit.',
        icon: appIcon(),
      });
      keepUntilClosed(n);
      n.on('click', () => showWindow());
      n.show();
    }
  });
  win.on('closed', () => { if (win === thisWin) { win = null; clearTimeout(reloadTimer); } });
}

function keepUntilClosed(n) {
  liveNotifications.add(n);
  if (liveNotifications.size > 50) liveNotifications.delete(liveNotifications.values().next().value);
  const drop = () => liveNotifications.delete(n);
  n.on('close', drop);
  n.on('click', drop);
  n.on('failed', drop);
}

function openSetup(error) {
  if (setupWin) { if (!TEST) { if (setupWin.isMinimized()) setupWin.restore(); setupWin.show(); setupWin.focus(); } return; }
  setupWin = new BrowserWindow({
    width: 540,
    height: Math.max(520, Math.min(720, screen.getPrimaryDisplay().workAreaSize.height - 60)), // the page scrolls on a small screen
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: !TEST,
    title: 'Monitor location',
    icon: appIcon(),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1c1c1e' : '#f5f5f7',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'setup-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
    },
  });
  // A local page with nowhere to go.
  setupWin.webContents.on('will-navigate', (e) => e.preventDefault());
  setupWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const local = isLocal();
  setupWin.loadFile(path.join(__dirname, 'setup.html'), {
    query: {
      mode: configured() ? cfg.mode : '', // empty on the first start: nothing is chosen for the user
      server: (local ? cfg.lastServer : cfg.server) || '',
      autostart: !local || getAutoStart() ? '1' : '0', // on unless the user turned it off
      kept: !local && fs.existsSync(path.join(localDataDir(), 'config.json')) ? '1' : '', // a monitor was run here before
      error: error || '',
    },
  }).catch(() => {});
  setupWin.on('closed', () => {
    setupWin = null;
    if (!configured()) app.quit();
  });
}

// ------------------------------------------------------------------ the monitor on this computer (local mode)
//
// monitor-host.js runs the monitor service as a child process of this app. Its data lives in
// <app data folder>/monitor, it listens on this computer only, and the window is signed in with
// one-time pairing codes that the child hands to this process: nobody sees a password.

const PREFERRED_PORT = 8787;
const RESTART_AFTER_MS = [1000, 2000, 5000, 15000, 30000, 60000];
const START_TIMEOUT_MS = 20000;
const localDataDir = () => path.join(app.getPath('userData'), 'monitor');
const localMonitor = {
  proc: null, // the child process
  state: 'stopped', // 'starting', 'ready', 'stopping', 'stopped'
  starting: null,
  stopping: null,
  startTimer: null,
  restartTimer: null,
  restarts: 0,
  readyAt: 0,
  error: '', // why it last failed, in the child's words
  exitCode: null,
  blocker: null, // powerSaveBlocker id
  waiting: [], // requests for a pairing code that the child has not answered yet
};

/** Resolves true when nothing on this computer listens on the port, at either loopback address. */
function portFree(port) {
  const tryListen = (host) => new Promise((resolve) => {
    const s = tcp.createServer();
    // A computer without IPv6 has nothing listening on ::1.
    s.once('error', (err) => resolve(host === '::1' && (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')));
    s.listen({ host, port, exclusive: true, ipv6Only: host === '::1' }, () => s.close(() => resolve(true)));
  });
  return tryListen('127.0.0.1').then((free) => free && tryListen('::1'));
}

function anyFreePort() {
  return new Promise((resolve, reject) => {
    const s = tcp.createServer();
    s.once('error', reject);
    s.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/**
 * The port the monitor listens on: the one it had before (cookies, saved preferences and
 * passkeys are tied to the address), else 8787, else one the system hands out.
 */
async function pickLocalPort(saved) {
  for (const port of new Set([saved, PREFERRED_PORT])) {
    if (Number.isInteger(port) && port >= 1024 && port <= 65535 && await portFree(port)) return port;
  }
  for (let i = 0; i < 20; i++) {
    const port = await anyFreePort();
    if (await portFree(port)) return port;
  }
  throw new Error('no free port on this computer');
}

/** Ends the child for good. kill() asks politely (SIGTERM), which a stuck process may never answer. */
function forceStop(child) {
  const { pid } = child;
  try { child.kill(); } catch { /* already gone */ }
  if (process.platform === 'win32' || !pid) return;
  setTimeout(() => { if (child.pid === pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } } }, 1500);
}

function startLocalMonitor() {
  if (localMonitor.proc || localMonitor.starting) return localMonitor.starting || Promise.resolve();
  clearTimeout(localMonitor.restartTimer);
  localMonitor.state = 'starting';
  // Checks have to keep running while the window is closed and nobody is at the computer.
  if (localMonitor.blocker === null) localMonitor.blocker = powerSaveBlocker.start('prevent-app-suspension');
  updateTray();
  localMonitor.starting = (async () => {
    const port = await pickLocalPort(cfg.localPort);
    if (!isLocal() || quitting) { localMonitor.state = 'stopped'; return; }
    cfg.server = `http://localhost:${port}`; // every origin check in this file now means the monitor in this app
    if (port !== cfg.localPort) {
      cfg.localPort = port;
      try { saveCfg(cfg); } catch (err) { console.error(`Could not save the settings: ${err.message}`); }
    }
    const child = utilityProcess.fork(path.join(__dirname, 'monitor-host.js'), ['--data-dir', localDataDir(), '--port', String(port)], { serviceName: 'Beldex Ops Monitor service' });
    localMonitor.proc = child;
    localMonitor.error = '';
    localMonitor.startTimer = setTimeout(() => {
      localMonitor.error = `it did not start within ${START_TIMEOUT_MS / 1000} seconds`;
      forceStop(child);
    }, START_TIMEOUT_MS);
    child.on('message', (message) => onMonitorMessage(child, message));
    child.once('exit', (code) => onMonitorExit(child, code));
  })().catch((err) => {
    localMonitor.error = String(err.message || err).slice(0, 200);
    onMonitorExit(null, null);
  }).finally(() => { localMonitor.starting = null; });
  return localMonitor.starting;
}

function onMonitorMessage(child, message) {
  if (child !== localMonitor.proc || !message || typeof message !== 'object') return;
  if (message.type === 'ready') {
    clearTimeout(localMonitor.startTimer);
    if (localMonitor.state !== 'starting') return; // already asked to stop
    localMonitor.state = 'ready';
    localMonitor.readyAt = Date.now();
    localMonitor.error = '';
    if (status.problem) status = NO_STATUS();
    watchSignOut(cfg.server);
    probe('onMonitor', { event: 'ready', port: message.port });
    updateTray();
    if (quitting) return;
    if (!win || win.isDestroyed()) createWindow(false); // loads as soon as it exists
    else loadLocalDashboard();
  } else if (message.type === 'error') {
    localMonitor.error = String(message.message || 'unknown error').slice(0, 200);
  } else if (message.type === 'pair') {
    const next = localMonitor.waiting.shift();
    if (!next) return;
    clearTimeout(next.timer);
    if (typeof message.code === 'string' && message.code) next.resolve(message.code);
    else next.reject(new Error(String(message.message || 'no pairing code').slice(0, 200)));
  }
}

function onMonitorExit(child, code) {
  if (child !== localMonitor.proc) return;
  clearTimeout(localMonitor.startTimer);
  const meant = localMonitor.state === 'stopping';
  localMonitor.proc = null;
  localMonitor.state = 'stopped';
  localMonitor.exitCode = code;
  for (const w of localMonitor.waiting.splice(0)) { clearTimeout(w.timer); w.reject(new Error('the monitor stopped')); }
  probe('onMonitor', { event: 'exit', code, meant });
  if (meant || quitting || !isLocal()) { updateTray(); return; }
  // It ended on its own: say so and start it again, a little later every time it happens in a row.
  const why = localMonitor.error || (code === null ? 'it could not be started' : `it ended unexpectedly (code ${code})`);
  console.error(`The monitor on this computer stopped: ${why}`);
  status = { ...NO_STATUS(), problem: 'The monitor on this computer stopped — starting it again' };
  updateTray();
  showUnreachable(why);
  if (localMonitor.readyAt && Date.now() - localMonitor.readyAt > 60000) localMonitor.restarts = 0;
  const wait = RESTART_AFTER_MS[Math.min(localMonitor.restarts++, RESTART_AFTER_MS.length - 1)];
  localMonitor.readyAt = 0;
  clearTimeout(localMonitor.restartTimer);
  localMonitor.restartTimer = setTimeout(() => { if (isLocal() && !quitting) startLocalMonitor(); }, wait);
}

/**
 * Asks the child to save everything and end, and waits for that. Resolves true when it ended
 * by itself in time, false when it had to be ended.
 */
function stopLocalMonitor(timeoutMs = 5000) {
  clearTimeout(localMonitor.restartTimer);
  clearTimeout(signInTimer);
  wantedRoute = '';
  afterSignIn = '';
  if (localMonitor.blocker !== null) { powerSaveBlocker.stop(localMonitor.blocker); localMonitor.blocker = null; }
  if (app.isReady()) watchSignOut(null);
  localMonitor.stopping ??= (async () => {
    if (localMonitor.starting) await localMonitor.starting; // a child that is being started has to exist before it can be stopped
    const child = localMonitor.proc;
    if (!child) { localMonitor.state = 'stopped'; return true; }
    localMonitor.state = 'stopping';
    return new Promise((resolve) => {
      const timer = setTimeout(() => { forceStop(child); resolve(false); }, timeoutMs);
      child.once('exit', () => { clearTimeout(timer); resolve(true); });
      try { child.postMessage({ type: 'stop' }); } catch { forceStop(child); }
    });
  })().finally(() => { localMonitor.stopping = null; });
  return localMonitor.stopping;
}

/** A one-time code that signs one window in, from the child. It is only ever put into the address loaded below. */
function pairingCode() {
  return new Promise((resolve, reject) => {
    const child = localMonitor.proc;
    if (!child || localMonitor.state !== 'ready') { reject(new Error('the monitor is not running')); return; }
    const entry = { resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      const i = localMonitor.waiting.indexOf(entry);
      if (i >= 0) localMonitor.waiting.splice(i, 1);
      reject(new Error('the monitor did not answer'));
    }, 5000);
    localMonitor.waiting.push(entry);
    try { child.postMessage({ type: 'pair' }); } catch { /* it just ended: the timer answers */ }
  });
}

/** Whether the window's session is signed in to the monitor at `origin`. Sends its cookies there, nothing else. */
async function sessionSignedIn(origin) {
  const res = await session.defaultSession.fetch(`${origin}/api/session`, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(5000) });
  const json = await res.json();
  return !!json && json.authenticated === true;
}

let signingIn = null; // a sign-in of the window that is under way
let wantedRoute = ''; // the page asked for while the monitor was not ready yet
let afterSignIn = ''; // where to go once the pairing page has signed the window in
let signInTimer = null;
let pairedAt = []; // when pairing codes were asked for, to slow down if signing in keeps failing

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** No wait for the first tries; after that the gaps grow, so a sign-in that keeps failing cannot spin. */
function pairingWait() {
  const now = Date.now();
  pairedAt = pairedAt.filter((t) => now - t < 10 * 60000);
  return pairedAt.length < 3 ? 0 : Math.min(60000, 5000 * 2 ** (pairedAt.length - 3));
}

/**
 * Shows the dashboard of the monitor in this app. A window that is not signed in gets a pairing
 * code from the monitor and loads <origin>/#/pair/<code>: the dashboard redeems it and receives
 * a 30-day session cookie, exactly as a phone does that scans the pairing QR code.
 */
function loadLocalDashboard(route = '') {
  if (route) wantedRoute = route;
  if (!win || win.isDestroyed() || localMonitor.state !== 'ready') return; // loaded when the monitor reports ready
  if (signingIn) return;
  const target = win;
  const origin = cfg.server;
  const stale = () => target.isDestroyed() || target !== win || origin !== cfg.server || localMonitor.state !== 'ready';
  signingIn = (async () => {
    clearTimeout(signInTimer);
    let signedIn = false;
    try { signedIn = await sessionSignedIn(origin); } catch { /* the load below reports a monitor that does not answer */ }
    if (stale()) return;
    if (signedIn) {
      const go = wantedRoute;
      wantedRoute = '';
      afterSignIn = '';
      await target.loadURL(`${origin}/${go}`).catch(() => {});
      return;
    }
    const wait = pairingWait();
    if (wait) await sleep(wait);
    if (stale()) return;
    pairedAt.push(Date.now());
    const code = await pairingCode();
    if (stale()) return;
    probe('onPair');
    afterSignIn = wantedRoute || '#/';
    wantedRoute = '';
    // The dashboard redeems a pairing code when it starts. A window that already shows the
    // dashboard would only move to another #page of the same document, so it is started again there.
    const alreadyThere = target.webContents.getURL().split('#')[0] === `${origin}/`;
    await Promise.race([target.loadURL(`${origin}/#/pair/${code}`).catch(() => {}), sleep(5000)]);
    if (stale()) return;
    if (alreadyThere) target.webContents.reload();
    // The dashboard reports its first status as soon as it is in. If that does not come, look again.
    signInTimer = setTimeout(() => { if (afterSignIn && !stale()) signInAgain(); }, 20000);
  })().catch((err) => {
    if (stale()) return;
    console.error(`Could not sign the window in: ${err.message}`);
    signInTimer = setTimeout(() => { if (!stale()) loadLocalDashboard(); }, 10000);
  }).finally(() => { signingIn = null; });
}

/** The dashboard says it is signed out (or was found so): sign it in again, back on the page it was on. */
function signInAgain() {
  if (!isLocal() || !win || win.isDestroyed()) return;
  let route = afterSignIn && afterSignIn !== '#/' ? afterSignIn : '';
  try {
    const { hash } = new URL(win.webContents.getURL());
    if (/^#\/[\w/%-]*$/.test(hash) && !/^#\/(pair|welcome)\b/.test(hash)) route = hash;
  } catch { /* no page yet */ }
  loadLocalDashboard(route);
}

// The dashboard reports a session that ended (expired, "sign out everywhere"). Its own Sign out
// button does not, and would leave a password form nobody has a password for. So the app sees
// the sign-out request go by and signs the window in again; and it looks now and then, whatever happened.
function watchSignOut(origin) {
  const { webRequest } = session.defaultSession;
  if (!origin) { webRequest.onCompleted(null); return; }
  webRequest.onCompleted({ urls: [`${origin}/api/logout*`] }, (details) => {
    if (details.method === 'POST' && isLocal() && origin === cfg.server) setTimeout(signInAgain, 250);
  });
}
setInterval(() => {
  if (!isLocal() || signingIn || localMonitor.state !== 'ready' || !win || win.isDestroyed() || !fromServer(win.webContents.getURL())) return;
  const origin = cfg.server;
  sessionSignedIn(origin).then((yes) => { if (!yes && origin === cfg.server) signInAgain(); }, () => {});
}, 20000).unref();

// ------------------------------------------------------------------ tray

function setTray(worst, tooltip) {
  if (!tray) return;
  tray.setImage(nativeImage.createFromPath(path.join(ICON_DIR, `tray-${worst}.png`)));
  tray.setToolTip(tooltip);
}

const PAUSE = (minutes) => () => win && win.webContents.send('bdx:command', { type: 'pause', minutes });

async function quitFromTray() {
  // Quitting also ends the monitor in this app. That is not obvious the first time.
  if (isLocal() && !cfg.toldQuitStops) {
    const r = await dialog.showMessageBox({
      type: 'question',
      title: 'Beldex Ops Monitor',
      message: 'Quit and stop monitoring?',
      detail: 'The monitor runs inside this app. After you quit, nothing is checked and no alerts are sent until you start Beldex Ops Monitor again.\n\nTo keep monitoring, close the window instead: the app stays in the tray.',
      buttons: ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }).catch(() => ({ response: 1 }));
    if (r.response !== 0) return;
    cfg.toldQuitStops = true;
    try { saveCfg(cfg); } catch (err) { console.error(`Could not save the settings: ${err.message}`); }
  }
  quitting = true;
  app.quit();
}

function updateTray() {
  if (!tray) return;
  const count = (k) => Number((status.counts || {})[k]) || 0;
  const local = isLocal();
  const line = !configured() ? 'Not set up yet' : status.problem ? status.problem
    : local && localMonitor.state !== 'ready' ? 'Starting the monitor on this computer…'
      : status.total ? `${count('crit')} critical · ${count('warn')} warning · ${count('ok') + count('info')} ok`
        : 'Nothing monitored yet';
  setTray(['ok', 'warn', 'crit'].includes(status.worst) ? status.worst : 'unknown',
    `Beldex Ops — ${line}${status.paused ? ' (notifications paused)' : ''}${local ? ' · monitoring on this computer' : ''}`);
  const autostart = getAutoStart();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: line, enabled: false },
    ...(status.alerts || []).slice(0, 5).map((a) => ({ label: String(a).slice(0, 70), enabled: false })),
    ...(local ? [{ label: 'The monitor runs on this computer', enabled: false }] : []),
    ...(isPlainHttp(cfg.server) ? [{ label: 'Connection is not encrypted (http://)', enabled: false }] : []),
    { type: 'separator' },
    { label: 'Open dashboard', click: () => showWindow('#/') },
    { label: `Open alerts${status.openAlerts ? ` (${status.openAlerts})` : ''}`, click: () => showWindow('#/alerts') },
    { label: 'Check now', click: () => win && win.webContents.send('bdx:command', { type: 'check' }) },
    status.paused
      ? { label: 'Resume notifications', click: () => win && win.webContents.send('bdx:command', { type: 'resume' }) }
      : { label: 'Pause notifications', submenu: [{ label: '1 hour', click: PAUSE(60) }, { label: '4 hours', click: PAUSE(240) }, { label: '24 hours', click: PAUSE(1440) }] },
    { type: 'separator' },
    { label: 'Start at login', type: 'checkbox', checked: autostart, click: (item) => { setAutoStart(item.checked); updateTray(); } },
    ...(LOCK && (lockOn() || lockUsable())
      ? [{ label: LOCK.menu, type: 'checkbox', checked: lockOn(), click: (item) => { setRequireLock(item.checked); } }]
      : []),
    { label: 'Monitor location…', click: () => openSetup() },
    { label: 'Quit', click: () => { quitFromTray(); } },
  ]));
}

// ------------------------------------------------------------------ start at login

// The desktop's own folder for login entries: $XDG_CONFIG_HOME/autostart, ~/.config/autostart by default.
const linuxAutostartFile = () => path.join(app.getPath('appData'), 'autostart', 'beldex-ops-monitor.desktop');

// Started from a checkout (npm start) the program is Electron itself, which has to be told which app to run.
const LOGIN_ARGS = app.isPackaged ? ['--hidden'] : [app.getAppPath(), '--hidden'];
let testAutoStart = false; // what a test asked for; nothing is registered with the system

/**
 * Whether this start should stay in the tray. Windows and Linux start the app with --hidden at
 * login; macOS login items carry no arguments, so there the system is asked how the app was opened.
 */
function startedAtLogin() {
  if (START_HIDDEN) return true;
  if (process.platform !== 'darwin') return false;
  try { return !!app.getLoginItemSettings().wasOpenedAtLogin; } catch { return false; }
}

function getAutoStart() {
  if (TEST) return testAutoStart;
  if (process.platform === 'linux') return fs.existsSync(linuxAutostartFile());
  // Windows only reports the entry when asked with the arguments it was registered with.
  return app.getLoginItemSettings({ args: LOGIN_ARGS }).openAtLogin;
}

/**
 * One argument of a Desktop Entry `Exec=` line (Desktop Entry Specification, "The Exec key"):
 * quoted, with " ` $ and \ escaped inside the quotes, % doubled so it is not read as a field
 * code, and then every backslash doubled again because Exec is a value of type string.
 */
function desktopExecArg(arg) {
  const quoted = String(arg).replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%');
  return `"${quoted.replace(/\\/g, '\\\\')}"`;
}

function linuxAutostartEntry() {
  const exe = process.env.APPIMAGE || process.execPath;
  if (/[\r\n]/.test(exe)) return null; // cannot be written on one Exec line
  // An AppImage that was started with --appimage-extract-and-run (no FUSE on this system) runs
  // from an unpacked copy; at login it has to be started the same way or it would not start at all.
  const unpacked = process.env.APPIMAGE && /[\\/]appimage_extracted_[^\\/]+[\\/]?$/.test(process.env.APPDIR || '') ? ' --appimage-extract-and-run' : '';
  const args = LOGIN_ARGS.map((a) => (a.startsWith('--') ? a : desktopExecArg(a))).join(' ');
  if (/[\r\n]/.test(args)) return null;
  return `[Desktop Entry]\nType=Application\nName=Beldex Ops Monitor\nExec=${desktopExecArg(exe)}${unpacked} ${args}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`;
}

function setAutoStart(on) {
  if (TEST) { testAutoStart = !!on; probe('onAutoStart', !!on); return; }
  if (process.platform === 'linux') {
    const file = linuxAutostartFile();
    try {
      if (!on) { fs.rmSync(file, { force: true }); return; }
      const entry = linuxAutostartEntry();
      if (!entry) return;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, entry);
    } catch (err) {
      console.error(`Could not update ${file}: ${err.message}`);
    }
    return;
  }
  app.setLoginItemSettings({ openAtLogin: on, args: LOGIN_ARGS });
}

// An AppImage that was renamed, moved or replaced by a newer download would leave "start at
// login" pointing at a file that is gone.
function refreshAutoStart() {
  if (TEST || process.platform !== 'linux' || !app.isPackaged) return;
  try {
    const file = linuxAutostartFile();
    const entry = linuxAutostartEntry();
    if (entry && fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== entry) fs.writeFileSync(file, entry);
  } catch { /* keep the old entry */ }
}

// ------------------------------------------------------------------ IPC from the dashboard

ipcMain.on('bdx:notify', (e, p) => {
  if (!fromServer(e.senderFrame) || !p || typeof p !== 'object') return;
  const title = String(p.title || 'Beldex Ops Monitor').slice(0, 120);
  const body = String(p.body || '').slice(0, 400);
  if (TEST) { probe('onNotify', { title, body }); return; }
  if (!Notification.isSupported()) return;
  const crit = p.severity === 'crit';
  const n = new Notification({ title, body, icon: appIcon(), urgency: crit ? 'critical' : 'normal', timeoutType: crit ? 'never' : 'default' });
  keepUntilClosed(n);
  n.on('click', () => showWindow(typeof p.url === 'string' ? p.url : '#/'));
  n.show();
});

ipcMain.on('bdx:status', (e, s) => {
  if (!fromServer(e.senderFrame) || !s || typeof s !== 'object') return;
  status = {
    worst: String(s.worst || 'unknown'),
    problem: s.problem ? String(s.problem).slice(0, 100) : null,
    counts: s.counts && typeof s.counts === 'object' ? s.counts : {},
    total: Number(s.total) || 0,
    openAlerts: Number(s.openAlerts) || 0,
    paused: !!s.paused,
    alerts: Array.isArray(s.alerts) ? s.alerts.map(String) : [],
  };
  if (isLocal()) {
    if (/^Signed out\b/.test(status.problem || '')) {
      status.problem = 'Signing in to the monitor on this computer…'; // nobody has to open anything: the app does it
      signInAgain();
    } else if (!status.problem && afterSignIn) {
      // Signed in through the pairing page, which leaves the window on the welcome screen for
      // phones: go to the page that was wanted.
      const go = wantedRoute || afterSignIn;
      wantedRoute = '';
      afterSignIn = '';
      clearTimeout(signInTimer);
      if (win && !win.isDestroyed()) win.webContents.send('bdx:navigate', go);
    }
  }
  probe('onStatus', status);
  updateTray();
});

// The dashboard's own switch for the window lock (Settings → Sign-in and security). It runs the
// same code as the tray checkbox: changing it needs a successful check in this process.
ipcMain.handle('bdx:lock-get', async (e) => {
  if (!fromServer(e.senderFrame)) throw new Error('Not allowed from this page.');
  await refreshLock(30000);
  return lockState();
});
ipcMain.handle('bdx:lock-set', async (e, on) => {
  if (!fromServer(e.senderFrame)) throw new Error('Not allowed from this page.');
  await setRequireLock(on === true);
  return lockState();
});

function probeError(err) {
  const m = String(err && err.message || err);
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return 'no answer within 10 seconds';
  if (/ERR_NAME_NOT_RESOLVED/.test(m)) return 'that name could not be found';
  if (/ERR_CONNECTION_REFUSED/.test(m)) return 'the connection was refused';
  if (/ERR_(CONNECTION_TIMED_OUT|TIMED_OUT|ADDRESS_UNREACHABLE|NETWORK_UNREACHABLE)/.test(m)) return 'no answer from that address';
  if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/.test(m)) return 'this computer is offline';
  if (/ERR_CERT_|ERR_SSL_/.test(m)) return 'its HTTPS certificate is not valid';
  if (/ERR_UNSAFE_PORT/.test(m)) return 'that port cannot be used';
  if (err instanceof SyntaxError || /JSON/.test(m)) return 'something else answers at that address';
  return m.replace(/^net::/, '').slice(0, 120);
}

/**
 * Asks `${server}/api/session` whether a Beldex Ops Monitor lives there and resolves with the
 * origin that answered, which differs from `server` when the address redirects (http → https,
 * or to its canonical name). Sends nothing secret: no cookies, no password.
 */
function probeMonitor(server) {
  return new Promise((resolve, reject) => {
    let answeredAt = `${server}/api/session`;
    let hops = 0;
    let settled = false;
    const req = net.request({ url: answeredAt, redirect: 'manual', useSessionCookies: false });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) { try { req.abort(); } catch { /* already over */ } reject(err); } else resolve(value);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), 10000);
    req.on('redirect', (_status, _method, redirectUrl) => {
      if (++hops > 5 || !/^https?:\/\//i.test(redirectUrl)) { finish(new Error('it redirects somewhere this app cannot follow')); return; }
      answeredAt = redirectUrl;
      req.followRedirect();
    });
    req.on('response', (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size <= 65536) chunks.push(c); });
      res.on('error', (err) => finish(err));
      res.on('end', () => {
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!json || typeof json.authenticated !== 'boolean') throw new SyntaxError('not a monitor');
          finish(null, new URL(answeredAt).origin);
        } catch (err) { finish(err); }
      });
    });
    req.on('error', (err) => finish(err));
    req.end();
  });
}

// ------------------------------------------------------------------ setup window: where the monitor runs

/** "On this computer": the monitor runs inside this app from now on. */
async function useLocalMonitor(autostart) {
  const wasLocal = isLocal();
  const next = { ...cfg, mode: 'local' };
  if (!wasLocal) {
    if (cfg.server) next.lastServer = cfg.server;
    delete next.server; // set again when the monitor starts
  }
  try { saveCfg(next); } catch (err) { return { ok: false, error: `Could not save the settings (${err.message}).` }; }
  cfg = next;
  setAutoStart(autostart);
  setupWin.destroy();
  if (!wasLocal) {
    if (win) { win.destroy(); win = null; } // it showed the hosted monitor
    status = NO_STATUS();
  }
  startLocalMonitor();
  updateTray();
  showWindow('#/');
  return { ok: true };
}

/** "On a server I host": today's behaviour. A monitor that ran in this app is stopped; its data stays where it is. */
async function useHostedMonitor(input, confirmedHttp) {
  let server;
  try { server = normalizeServer(input); } catch (err) { return { ok: false, error: err.message }; }
  // The monitor in this app answers at an address like that too, and would be stopped by connecting "to it".
  const asked = new URL(server);
  if (isLocal() && isLoopbackHost(asked.hostname) && Number(asked.port) === cfg.localPort) {
    return { ok: false, error: 'That is the monitor inside this app. Choose “On this computer” to keep using it.' };
  }
  try {
    // Saving the typed address when it redirects would leave the dashboard on another origin
    // than the one this app trusts, and its alerts would be ignored.
    server = await probeMonitor(server);
  } catch (err) {
    return { ok: false, error: `Could not reach a Beldex Ops Monitor at ${server} — ${probeError(err)}.` };
  }
  // Plain http to another machine: the user has to say yes to exactly this address first.
  if (isPlainHttp(server) && confirmedHttp !== server) return { ok: false, needsHttpConfirm: true, server };
  if (!setupWin || setupWin.isDestroyed()) return { ok: false, error: 'The window was closed.' };
  const wasLocal = isLocal();
  const changed = wasLocal || cfg.server !== server;
  const next = { ...cfg, mode: 'remote', server };
  try { saveCfg(next); } catch (err) { return { ok: false, error: `Could not save the settings (${err.message}).` }; }
  cfg = next;
  setupWin.destroy();
  if (changed && win) { win.destroy(); win = null; }
  if (wasLocal) await stopLocalMonitor(); // saves first; everything stays in the app's data folder for a later return
  if (changed) status = NO_STATUS();
  updateTray();
  showWindow('#/');
  return { ok: true };
}

ipcMain.handle('bdx:setup-save', async (e, choice) => {
  if (!setupWin || setupWin.isDestroyed() || e.sender !== setupWin.webContents) return { ok: false, error: 'Not allowed from this window.' };
  const c = choice && typeof choice === 'object' ? choice : {};
  if (c.mode === 'local') return useLocalMonitor(c.autostart !== false);
  if (c.mode === 'remote') return useHostedMonitor(c.server, typeof c.confirmedHttp === 'string' ? c.confirmedHttp : null);
  return { ok: false, error: 'Choose where your monitor runs.' };
});

// ------------------------------------------------------------------ smoke test (CI / verification)

async function runSmoke() {
  // BDX_SERVER + BDX_PASSWORD: sign in, receive a status update and a test notification, exit.
  cfg = { mode: 'remote', server: normalizeServer(process.env.BDX_SERVER) };
  const done = (code, msg) => { console.log(msg); app.exit(code); };
  const timer = setTimeout(() => done(1, `SMOKE FAIL: timeout (${JSON.stringify(smokeState.seen)})`), 30000);
  smokeState = {
    seen: { status: null, notify: null },
    onStatus(s) {
      if (this.seen.status || s.problem) return;
      this.seen.status = s;
      // Ask the server for a test notification through the desktop channel,
      // retrying until the page's live stream has connected.
      const ask = async (attempt) => {
        const r = await win.webContents.executeJavaScript(`fetch('/api/notify/test', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-bdxmon': '1' }, body: JSON.stringify({ channel: 'desktop' }) }).then((r) => r.json())`);
        console.log('test notification result:', JSON.stringify(r.results));
        if (/^skipped/.test(r.results?.desktop || '') && attempt < 10) setTimeout(() => ask(attempt + 1), 1000);
      };
      ask(1);
    },
    onNotify(n) {
      this.seen.notify = n;
      clearTimeout(timer);
      done(0, `SMOKE OK: tray=${this.seen.status.worst} targets=${this.seen.status.total} notification="${n.title}"`);
    },
  };
  createWindow(false);
  win.webContents.once('did-finish-load', async () => {
    const r = await win.webContents.executeJavaScript(`fetch('/api/login', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-bdxmon': '1' }, body: JSON.stringify({ password: ${JSON.stringify(process.env.BDX_PASSWORD || '')} }) }).then((r) => r.status)`);
    if (r !== 200) return done(1, `SMOKE FAIL: login HTTP ${r}`);
    const bridged = await win.webContents.executeJavaScript('!!window.bdxDesktop && window.bdxDesktop.isDesktop');
    console.log('preload bridge present:', bridged);
    win.loadURL(`${cfg.server}/`);
  });
}

/** What smoke-local.js drives: the same functions a normal start uses, and a few of its values. */
function testBench() {
  return {
    app, session, arg: SMOKE_LOCAL, profile: SMOKE_DIR, keptProfile: !!KEPT_PROFILE,
    get cfg() { return cfg; },
    set cfg(c) { cfg = c; },
    get win() { return win; },
    get setupWin() { return setupWin; },
    get status() { return status; },
    // A test has no tray icon. A stand-in object here receives the tooltip and the menu a real one would get.
    set tray(standIn) { tray = standIn; updateTray(); },
    monitor: localMonitor,
    watch(hooks) { smokeState = hooks; },
    loadCfg, cfgFile, localDataDir, start, openSetup, showWindow, createWindow, unlocked, lockState, setRequireLock, sessionSignedIn,
    stopLocalMonitor, linuxAutostartEntry, normalizeServer, getAutoStart,
  };
}

// ------------------------------------------------------------------ lifecycle

/** Brings up what was chosen in the setup window: the monitor in this app if that is the mode, and the window. */
function start(hidden) {
  if (isLocal()) startLocalMonitor();
  if (lockOn()) {
    createWindow(false); // keeps receiving alerts; shown only after Touch ID or the fingerprint
    if (!hidden) showWindow();
  } else createWindow(!hidden);
}

if (!TEST && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.setAppUserModelId(APP_ID);

  app.whenReady().then(() => {
    // Transport security is Chromium's: certificates are verified as in Chrome (no override here),
    // and its TLS 1.3 offers the hybrid post-quantum key exchange X25519MLKEM768 by default, which
    // the bundled Caddy proxy (2.10 or newer) accepts. Nothing to configure in this app.
    //
    // The dashboard needs no browser permissions except copying to the clipboard. Passkey sign-in
    // (WebAuthn) is not a permission and is not affected by this handler.
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'clipboard-sanitized-write'));
    if (SMOKE) { runSmoke(); return; }
    if (SMOKE_LOCAL) { require('./smoke-local.js')(testBench()); return; }

    cfg = loadCfg();
    tray = new Tray(nativeImage.createFromPath(path.join(ICON_DIR, 'tray-unknown.png')));
    tray.on('click', () => (win && !win.isDestroyed() && win.isVisible() ? win.hide() : showWindow()));
    refreshAutoStart();
    refreshLock().catch(() => {}); // adds "Require fingerprint to open" to the tray menu when there is a reader
    updateTray();
    if (!configured()) openSetup();
    else start(startedAtLogin());
  });

  // The monitor in this app saves everything when it is asked to stop: give it the time before
  // the app ends (it takes a moment; five seconds is the limit).
  let monitorStopped = false;
  let stoppingForQuit = false;
  app.on('before-quit', (e) => {
    quitting = true;
    if (monitorStopped || (!localMonitor.proc && !localMonitor.starting)) return;
    e.preventDefault();
    if (stoppingForQuit) return;
    stoppingForQuit = true;
    if (win && !win.isDestroyed()) win.destroy(); // its open connections would hold the monitor back
    Promise.all([stopLocalMonitor(5000), session.defaultSession.cookies.flushStore().catch(() => {})])
      .catch(() => {})
      .then(() => { monitorStopped = true; app.quit(); });
  });
  app.on('activate', () => showWindow()); // macOS dock click
  app.on('window-all-closed', () => { /* keep running in the tray */ });
}
