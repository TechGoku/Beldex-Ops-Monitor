/*
 * Beldex Ops Monitor — desktop app (Windows, macOS, Linux).
 *
 * Loads your monitor's dashboard in a window that lives in the system tray.
 * The dashboard (via preload.js) streams alerts and status to this process,
 * which shows native notifications and colours the tray icon.
 */
const { app, BrowserWindow, Tray, Menu, Notification, dialog, nativeImage, nativeTheme, shell, ipcMain, session, net, systemPreferences } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const APP_ID = 'io.beldex.opsmonitor';
const SMOKE = process.argv.includes('--smoke');
const START_HIDDEN = process.argv.includes('--hidden');
const ICON_DIR = path.join(__dirname, 'icons');
const appIcon = () => nativeImage.createFromPath(path.join(ICON_DIR, 'icon-512.png'));

// The smoke test signs in to a throwaway server: keep its cookies and cache out of the real profile.
const SMOKE_DIR = SMOKE ? fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-smoke-')) : null;
if (SMOKE_DIR) {
  app.setPath('userData', SMOKE_DIR);
  // Removed at the very end, but Chromium writes a few files back while it shuts down, so every
  // run also clears what earlier runs left (older than ten minutes: not a run in progress).
  process.on('exit', () => { try { fs.rmSync(SMOKE_DIR, { recursive: true, force: true }); } catch { /* left for the OS to clean */ } });
  try {
    for (const name of fs.readdirSync(os.tmpdir())) {
      const dir = path.join(os.tmpdir(), name);
      if (/^bdxmon-smoke-/.test(name) && dir !== SMOKE_DIR && Date.now() - fs.statSync(dir).mtimeMs > 600000) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch { /* not ours to remove, or already gone */ }
}

let win = null;
let setupWin = null;
let tray = null;
let quitting = false;
let toldAboutTray = false;
let reloadTimer = null;
const liveNotifications = new Set(); // a Notification that is garbage-collected loses its click handler
let status = { worst: 'unknown', counts: {}, total: 0, openAlerts: 0, paused: false, alerts: [] };

// ------------------------------------------------------------------ config

const cfgFile = () => path.join(app.getPath('userData'), 'config.json');
function loadCfg() {
  try { return JSON.parse(fs.readFileSync(cfgFile(), 'utf8')); } catch { return {}; }
}
function saveCfg(c) {
  fs.mkdirSync(path.dirname(cfgFile()), { recursive: true });
  fs.writeFileSync(cfgFile(), JSON.stringify(c, null, 2), { mode: 0o600 });
}
let cfg = {};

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

// ------------------------------------------------------------------ unlock with Touch ID (macOS)
//
// Electron only has a native biometric prompt on macOS (Touch ID). Windows Hello and Linux
// fingerprint readers have no Electron API, so nothing is added there: on those systems use the
// dashboard's own passkey sign-in (WebAuthn), which the page offers when the system supports it.
// This lock keeps the window from being opened by someone at an unlocked Mac; it does not encrypt
// anything, and the dashboard's own sign-in stays as it is.

function canTouchID() {
  try { return process.platform === 'darwin' && systemPreferences.canPromptTouchID(); } catch { return false; }
}

let touchPrompt = null;
function promptTouchID(reason) {
  if (!touchPrompt) {
    touchPrompt = systemPreferences.promptTouchID(reason).then(() => true, () => false).finally(() => { touchPrompt = null; });
  }
  return touchPrompt;
}

/** Resolves true when the window may be shown. An already visible window needs no second prompt. */
async function unlocked() {
  if (process.platform !== 'darwin' || !cfg.requireTouchID) return true;
  if (win && !win.isDestroyed() && win.isVisible()) return true;
  if (!canTouchID()) {
    // Fail closed: the setting stays in force while Touch ID is unavailable (lid closed, no finger enrolled).
    dialog.showMessageBox({
      type: 'info',
      message: 'Touch ID is not available right now',
      detail: 'Beldex Ops Monitor is set to require Touch ID to open. Open the lid or use a keyboard with Touch ID, then try again. Alerts keep arriving as notifications.',
    }).catch(() => {});
    return false;
  }
  return promptTouchID('unlock Beldex Ops Monitor');
}

async function setRequireTouchID(on) {
  // Turning it on checks that it works; turning it off needs the finger it protects.
  const ok = canTouchID() && await promptTouchID(on ? 'require Touch ID to open Beldex Ops Monitor' : 'stop requiring Touch ID for Beldex Ops Monitor');
  if (ok) {
    cfg.requireTouchID = !!on;
    try { saveCfg(cfg); } catch (err) { console.error(`Could not save the settings: ${err.message}`); }
  }
  updateTray(); // also puts the checkbox back when the prompt was cancelled
}

async function showWindow(hash) {
  if (!cfg.server) { openSetup(); return; } // not connected yet: there is no dashboard to show
  const route = typeof hash === 'string' && /^#\/[\w/%-]*$/.test(hash) ? hash : '';
  // A new window opens on that page (it cannot receive messages yet). It is created before the
  // Touch ID question so that alerts keep arriving even when that is cancelled.
  const fresh = !win || win.isDestroyed();
  if (fresh) createWindow(false, route);
  if (!(await unlocked())) return; // stays hidden
  if (!win || win.isDestroyed()) return;
  if (!fresh && route) win.webContents.send('bdx:navigate', route);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const windowBackground = () => (nativeTheme.shouldUseDarkColors ? '#0f0f0f' : '#f3f4f5');

function scheduleReload(ms) {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => { if (win && !win.isDestroyed()) win.loadURL(`${cfg.server}/`); }, ms);
}

// Instead of an empty window: say what is wrong and that the app keeps trying.
function showUnreachable(reason) {
  if (!win || win.isDestroyed() || SMOKE) return;
  win.loadFile(path.join(__dirname, 'offline.html'), { query: { server: cfg.server, reason: String(reason || '').slice(0, 200) } });
}

function createWindow(show = true, route = '') {
  clearTimeout(reloadTimer);
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 500,
    show: show && !SMOKE,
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
  win.loadURL(`${cfg.server}/${route}`);

  // Stay inside the monitor; everything else opens in the normal browser.
  win.webContents.on('will-navigate', (e, url) => {
    if (!fromServer(url)) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3 = aborted (navigation replaced)
    if (/^file:/i.test(url)) return; // the "cannot reach" page itself
    setTray('unknown', `Cannot reach ${cfg.server} (${desc})`);
    showUnreachable(desc);
    scheduleReload(15000);
  });
  win.webContents.on('did-navigate', (_e, url, code) => {
    // A monitor saved as http:// that now redirects to https:// on the same host: follow it for good.
    // Otherwise the page's origin no longer matches and its alerts and status would be ignored.
    try {
      const now = new URL(url);
      const saved = new URL(cfg.server);
      if (saved.protocol === 'http:' && now.protocol === 'https:' && now.hostname === saved.hostname && code < 400) {
        cfg.server = now.origin;
        if (!SMOKE) saveCfg(cfg);
        updateTray();
      }
    } catch { /* not a URL we know */ }
    // The proxy answers 502/503 while the monitor restarts; that page would never recover by itself.
    if (code < 500) return;
    setTray('unknown', `${cfg.server} answered HTTP ${code}`);
    showUnreachable(`HTTP ${code}`);
    scheduleReload(15000);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    if (quitting || details.reason === 'clean-exit') return;
    setTray('unknown', 'Dashboard crashed — reloading');
    scheduleReload(3000);
  });
  win.on('close', (e) => {
    if (quitting || SMOKE) return;
    e.preventDefault();
    thisWin.hide();
    if (!toldAboutTray && Notification.isSupported()) {
      toldAboutTray = true;
      const n = new Notification({ title: 'Beldex Ops Monitor is still running', body: 'Alerts keep coming. Use the tray icon to open it or quit.', icon: appIcon() });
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
  if (setupWin) { if (setupWin.isMinimized()) setupWin.restore(); setupWin.show(); setupWin.focus(); return; }
  setupWin = new BrowserWindow({
    width: 520,
    height: 600,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    title: 'Connect to your monitor',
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
  setupWin.loadFile(path.join(__dirname, 'setup.html'), { query: { server: cfg.server || '', error: error || '' } });
  setupWin.on('closed', () => {
    setupWin = null;
    if (!cfg.server) app.quit();
  });
}

// ------------------------------------------------------------------ tray

function setTray(worst, tooltip) {
  if (!tray) return;
  tray.setImage(nativeImage.createFromPath(path.join(ICON_DIR, `tray-${worst}.png`)));
  tray.setToolTip(tooltip);
}

const PAUSE = (minutes) => () => win && win.webContents.send('bdx:command', { type: 'pause', minutes });

function updateTray() {
  if (!tray) return;
  const count = (k) => Number((status.counts || {})[k]) || 0;
  const line = !cfg.server ? 'Not connected to a monitor yet' : status.problem ? status.problem : status.total
    ? `${count('crit')} critical · ${count('warn')} warning · ${count('ok') + count('info')} ok`
    : 'Nothing monitored yet';
  setTray(['ok', 'warn', 'crit'].includes(status.worst) ? status.worst : 'unknown',
    `Beldex Ops — ${line}${status.paused ? ' (notifications paused)' : ''}`);
  const autostart = getAutoStart();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: line, enabled: false },
    ...(status.alerts || []).slice(0, 5).map((a) => ({ label: String(a).slice(0, 70), enabled: false })),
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
    ...(process.platform === 'darwin' && (cfg.requireTouchID || canTouchID())
      ? [{ label: 'Require Touch ID to open', type: 'checkbox', checked: !!cfg.requireTouchID, click: (item) => { setRequireTouchID(item.checked); } }]
      : []),
    { label: cfg.server ? 'Change server…' : 'Connect to a monitor…', click: () => openSetup() },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ------------------------------------------------------------------ start at login

const linuxAutostartFile = () => path.join(os.homedir(), '.config', 'autostart', 'beldex-ops-monitor.desktop');

const LOGIN_ARGS = ['--hidden'];

function getAutoStart() {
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
  return `[Desktop Entry]\nType=Application\nName=Beldex Ops Monitor\nExec=${desktopExecArg(exe)} --hidden\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`;
}

function setAutoStart(on) {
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
  if (process.platform !== 'linux' || !app.isPackaged) return;
  try {
    const file = linuxAutostartFile();
    const entry = linuxAutostartEntry();
    if (entry && fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== entry) fs.writeFileSync(file, entry);
  } catch { /* keep the old entry */ }
}

// ------------------------------------------------------------------ IPC from the dashboard

let smokeState = null;

ipcMain.on('bdx:notify', (e, p) => {
  if (!fromServer(e.senderFrame) || !p || typeof p !== 'object') return;
  const title = String(p.title || 'Beldex Ops Monitor').slice(0, 120);
  const body = String(p.body || '').slice(0, 400);
  if (SMOKE) { smokeState?.onNotify({ title, body }); return; }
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
  if (SMOKE) smokeState?.onStatus(status);
  updateTray();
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

ipcMain.handle('bdx:setup-save', async (e, input, opts) => {
  if (!setupWin || setupWin.isDestroyed() || e.sender !== setupWin.webContents) return { ok: false, error: 'Not allowed from this window.' };
  let server;
  try { server = normalizeServer(input); } catch (err) { return { ok: false, error: err.message }; }
  try {
    // Saving the typed address when it redirects would leave the dashboard on another origin
    // than the one this app trusts, and its alerts would be ignored.
    server = await probeMonitor(server);
  } catch (err) {
    return { ok: false, error: `Could not reach a Beldex Ops Monitor at ${server} — ${probeError(err)}.` };
  }
  // Plain http to another machine: the user has to say yes to exactly this address first.
  if (isPlainHttp(server) && !(opts && opts.confirmedHttp === server)) return { ok: false, needsHttpConfirm: true, server };
  if (!setupWin || setupWin.isDestroyed()) return { ok: false, error: 'The window was closed.' };
  const changed = cfg.server !== server;
  cfg.server = server;
  try { saveCfg(cfg); } catch (err) { return { ok: false, error: `Could not save the settings (${err.message}).` }; }
  setupWin.destroy();
  if (changed && win) { win.destroy(); win = null; }
  if (changed) status = { worst: 'unknown', counts: {}, total: 0, openAlerts: 0, paused: false, alerts: [] };
  updateTray();
  showWindow('#/');
  return { ok: true };
});

// ------------------------------------------------------------------ smoke test (CI / verification)

async function runSmoke() {
  // BDX_SERVER + BDX_PASSWORD: sign in, receive a status update and a test notification, exit.
  cfg = { server: normalizeServer(process.env.BDX_SERVER) };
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

// ------------------------------------------------------------------ lifecycle

if (!SMOKE && !app.requestSingleInstanceLock()) {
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

    cfg = loadCfg();
    tray = new Tray(nativeImage.createFromPath(path.join(ICON_DIR, 'tray-unknown.png')));
    tray.on('click', () => (win && !win.isDestroyed() && win.isVisible() ? win.hide() : showWindow()));
    refreshAutoStart();
    updateTray();
    if (!cfg.server) openSetup();
    else if (process.platform === 'darwin' && cfg.requireTouchID) {
      createWindow(false); // keeps receiving alerts; shown only after Touch ID
      if (!START_HIDDEN) showWindow();
    } else createWindow(!START_HIDDEN);
  });

  app.on('before-quit', () => { quitting = true; });
  app.on('activate', () => showWindow()); // macOS dock click
  app.on('window-all-closed', () => { /* keep running in the tray */ });
}
