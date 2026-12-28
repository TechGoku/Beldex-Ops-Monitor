/*
 * Beldex Ops Monitor — desktop app (Windows, macOS, Linux).
 *
 * Loads your monitor's dashboard in a window that lives in the system tray.
 * The dashboard (via preload.js) streams alerts and status to this process,
 * which shows native notifications and colours the tray icon.
 */
const { app, BrowserWindow, Tray, Menu, Notification, nativeImage, shell, ipcMain, session, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const APP_ID = 'io.beldex.opsmonitor';
const SMOKE = process.argv.includes('--smoke');
const START_HIDDEN = process.argv.includes('--hidden');
const ICON_DIR = path.join(__dirname, 'icons');
const appIcon = () => nativeImage.createFromPath(path.join(ICON_DIR, 'icon-512.png'));

let win = null;
let setupWin = null;
let tray = null;
let quitting = false;
let toldAboutTray = false;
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

function normalizeServer(input) {
  const raw = String(input || '').trim();
  const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Use an http(s) address');
  return u.origin;
}

// ------------------------------------------------------------------ windows

function fromServer(frameOrUrl) {
  try {
    const url = typeof frameOrUrl === 'string' ? frameOrUrl : frameOrUrl?.url;
    return !!cfg.server && new URL(url).origin === cfg.server;
  } catch { return false; }
}

function showWindow(hash) {
  if (!win) createWindow(true);
  if (hash && /^#\/[\w/%-]*$/.test(hash)) win.webContents.send('bdx:navigate', hash);
  win.show();
  win.focus();
}

function createWindow(show = true) {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 500,
    show: show && !SMOKE,
    title: 'Beldex Ops Monitor',
    icon: appIcon(),
    backgroundColor: '#0f0f0f',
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
  win.loadURL(`${cfg.server}/`);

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
    setTray('unknown', `Cannot reach ${cfg.server} (${desc})`);
    setTimeout(() => win && !win.isDestroyed() && win.loadURL(`${cfg.server}/`), 15000);
  });
  // The proxy answers 502/503 while the monitor restarts; that page would never recover by itself.
  win.webContents.on('did-navigate', (_e, _url, code) => {
    if (code < 500) return;
    setTray('unknown', `${cfg.server} answered HTTP ${code}`);
    setTimeout(() => win && !win.isDestroyed() && win.loadURL(`${cfg.server}/`), 15000);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    if (quitting || details.reason === 'clean-exit') return;
    setTray('unknown', 'Dashboard crashed — reloading');
    setTimeout(() => win && !win.isDestroyed() && win.loadURL(`${cfg.server}/`), 3000);
  });
  win.on('close', (e) => {
    if (quitting || SMOKE) return;
    e.preventDefault();
    win.hide();
    if (!toldAboutTray && Notification.isSupported()) {
      toldAboutTray = true;
      new Notification({ title: 'Beldex Ops Monitor is still running', body: 'Alerts keep coming. Use the tray icon to open it or quit.', icon: appIcon() }).show();
    }
  });
}

function openSetup(error) {
  if (setupWin) { setupWin.focus(); return; }
  setupWin = new BrowserWindow({
    width: 520,
    height: 460,
    resizable: false,
    title: 'Connect to your monitor',
    icon: appIcon(),
    backgroundColor: '#191919',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'setup-preload.js'), contextIsolation: true, sandbox: true },
  });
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
  const c = status.counts || {};
  const line = status.problem ? status.problem : status.total
    ? `${c.crit || 0} critical · ${c.warn || 0} warning · ${(c.ok || 0) + (c.info || 0)} ok`
    : 'Nothing monitored yet';
  setTray(['ok', 'warn', 'crit'].includes(status.worst) ? status.worst : 'unknown',
    `Beldex Ops — ${line}${status.paused ? ' (notifications paused)' : ''}`);
  const autostart = getAutoStart();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: line, enabled: false },
    ...(status.alerts || []).slice(0, 5).map((a) => ({ label: String(a).slice(0, 70), enabled: false })),
    { type: 'separator' },
    { label: 'Open dashboard', click: () => showWindow('#/') },
    { label: `Open alerts${status.openAlerts ? ` (${status.openAlerts})` : ''}`, click: () => showWindow('#/alerts') },
    { label: 'Check now', click: () => win && win.webContents.send('bdx:command', { type: 'check' }) },
    status.paused
      ? { label: 'Resume notifications', click: () => win && win.webContents.send('bdx:command', { type: 'resume' }) }
      : { label: 'Pause notifications', submenu: [{ label: '1 hour', click: PAUSE(60) }, { label: '4 hours', click: PAUSE(240) }, { label: '24 hours', click: PAUSE(1440) }] },
    { type: 'separator' },
    { label: 'Start at login', type: 'checkbox', checked: autostart, click: (item) => { setAutoStart(item.checked); updateTray(); } },
    { label: 'Change server…', click: () => openSetup() },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
}

// ------------------------------------------------------------------ start at login

const linuxAutostartFile = () => path.join(os.homedir(), '.config', 'autostart', 'beldex-ops-monitor.desktop');

function getAutoStart() {
  if (process.platform === 'linux') return fs.existsSync(linuxAutostartFile());
  return app.getLoginItemSettings().openAtLogin;
}

function setAutoStart(on) {
  if (process.platform === 'linux') {
    const file = linuxAutostartFile();
    if (!on) { fs.rmSync(file, { force: true }); return; }
    const exe = process.env.APPIMAGE || process.execPath;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Beldex Ops Monitor\nExec="${exe}" --hidden\nX-GNOME-Autostart-enabled=true\n`);
    return;
  }
  app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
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

ipcMain.handle('bdx:setup-save', async (_e, input) => {
  let server;
  try { server = normalizeServer(input); } catch (err) { return { ok: false, error: err.message }; }
  try {
    const res = await net.fetch(`${server}/api/session`);
    const json = await res.json();
    if (typeof json.authenticated !== 'boolean') throw new Error('not a Beldex Ops Monitor');
  } catch (err) {
    return { ok: false, error: `Could not reach a Beldex Ops Monitor at ${server} (${err.message})` };
  }
  const changed = cfg.server !== server;
  cfg.server = server;
  saveCfg(cfg);
  if (setupWin) setupWin.destroy();
  if (changed && win) { win.destroy(); win = null; }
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
    // The dashboard needs no browser permissions except copying to the clipboard.
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(perm === 'clipboard-sanitized-write'));
    if (SMOKE) { runSmoke(); return; }

    cfg = loadCfg();
    tray = new Tray(nativeImage.createFromPath(path.join(ICON_DIR, 'tray-unknown.png')));
    tray.on('click', () => (win && win.isVisible() ? win.hide() : showWindow()));
    updateTray();
    if (cfg.server) createWindow(!START_HIDDEN);
    else openSetup();
  });

  app.on('before-quit', () => { quitting = true; });
  app.on('activate', () => showWindow()); // macOS dock click
  app.on('window-all-closed', () => { /* keep running in the tray */ });
}
