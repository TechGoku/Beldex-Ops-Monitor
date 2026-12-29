/*
 * Beldex Ops Monitor — the monitor service inside the desktop app ("On this computer").
 *
 * main.js starts this file as an Electron utility process:
 *   monitor-host.js --data-dir <folder> --port <port>
 * It loads the same server that runs on a hosted monitor (an ES module, hence the import()
 * below), keeps its data in that folder and listens on this computer only.
 *
 *   to main.js:    { type: 'ready', port }    { type: 'error', message, code }    { type: 'pair', code }
 *   from main.js:  { type: 'pair' }           { type: 'stop' }
 *
 * 'stop' saves everything and ends the process with code 0. Anything else that ends it is
 * treated by main.js as a failure, and it is started again.
 */
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const parent = process.parentPort;
const send = (message) => { try { parent.postMessage(message); } catch { /* the app is gone */ } };
const text = (err) => String((err && err.message) || err).slice(0, 300);

// The server reads its settings from these when it is loaded. Inside the app they are fixed
// below: a variable that happens to be set in the desktop session must not change them.
const SERVER_ENV = ['PORT', 'HOST', 'DATA_DIR', 'PUBLIC_URL', 'ADMIN_PASSWORD', 'TRUST_PROXY', 'COOKIE_SECURE', 'VAPID_SUBJECT',
  'HEARTBEAT_URL', 'METRICS_TOKEN', 'ANDROID_APP_PACKAGE', 'ANDROID_CERT_SHA256', 'STANDALONE', 'NO_SCHEDULER'];

let app = null; // what createApp() returns
let ipv6 = null; // the second listener, on ::1
let stopping = null;
let stopAsked = false;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/** The server ships inside the app as monitor/…; in a checkout it is the repository's own src/. */
function serverEntry() {
  const packaged = path.join(__dirname, 'monitor', 'src', 'server.js');
  return fs.existsSync(packaged) ? packaged : path.join(__dirname, '..', 'src', 'server.js');
}

/**
 * The window is loaded from http://localhost:<port> (passkeys need that name), and Chromium
 * looks for "localhost" at ::1 before 127.0.0.1. The monitor answers at both: the window never
 * has to fall back from a refused connection, and no other program on this computer can put
 * itself in front of the monitor by listening on the address the server left free.
 * Resolves with null on a computer without IPv6, where nothing can listen on ::1 either.
 */
function listenOnIPv6Loopback(server, port) {
  return new Promise((resolve, reject) => {
    const extra = net.createServer((socket) => server.emit('connection', socket));
    extra.once('error', (err) => {
      if (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT') resolve(null);
      else reject(err);
    });
    extra.listen({ host: '::1', port, ipv6Only: true, exclusive: true }, () => {
      extra.on('error', (err) => console.error(`[monitor] ::1 listener: ${text(err)}`));
      resolve(extra);
    });
  });
}

async function start() {
  const dataDir = arg('data-dir');
  const port = Number(arg('port'));
  if (!dataDir || !path.isAbsolute(dataDir) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('monitor-host.js needs --data-dir <absolute folder> and --port <1-65535>');
  }
  for (const name of SERVER_ENV) delete process.env[name];
  const { createApp } = await import(pathToFileURL(serverEntry()).href);
  app = createApp({
    dataDir,
    port,
    host: '127.0.0.1',
    publicUrl: `http://localhost:${port}`,
    standalone: true,
    cookieSecure: false, // plain http on this computer only
    trustProxy: false,
    // The app signs its window in with pairing codes: nobody types the admin password the server
    // generates on its first start, so its one-time announcement (an "info" line) is not printed.
    log: { info() {}, warn: (...a) => console.warn(...a), error: (...a) => console.error(...a) },
  });
  await app.start();
  ipv6 = await listenOnIPv6Loopback(app.server, port);
  if (stopAsked) { stop(); return; }
  send({ type: 'ready', port });
}

/** Saves all data (app.stop() does that first), closes the listeners and ends the process. */
function stop() {
  stopAsked = true;
  if (!app) return; // still loading: start() stops as soon as it can
  stopping ??= (async () => {
    let code = 0;
    try {
      if (ipv6) ipv6.close();
      await app.stop();
    } catch (err) {
      console.error(`[monitor] stopping failed: ${text(err)}`);
      code = 1;
    }
    process.exit(code);
  })();
}

parent.on('message', (event) => {
  const message = event && event.data;
  if (!message || typeof message !== 'object') return;
  if (message.type === 'stop') stop();
  else if (message.type === 'pair') {
    // A one-time code that signs the app's own window in. It goes to main.js and nowhere else.
    try {
      if (!app || stopping) throw new Error('the monitor is not running');
      send({ type: 'pair', code: app.pair().code });
    } catch (err) {
      send({ type: 'pair', code: null, message: text(err) });
    }
  }
});

// Ctrl+C in a terminal and the end of the desktop session reach this process directly.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);

// A bug in one check must not silence all alerts: log it and keep monitoring.
process.on('unhandledRejection', (err) => console.error('[monitor] unhandled rejection:', err));
// State may be inconsistent after an uncaught exception: save, end, and let main.js start a fresh one.
process.on('uncaughtException', (err) => {
  console.error('[monitor] uncaught exception:', err);
  try { if (app) app.store.close(); } catch { /* nothing more to do */ }
  send({ type: 'error', message: text(err) });
  setTimeout(() => process.exit(1), 100); // lets the message leave
});

start().catch((err) => {
  console.error(`[monitor] cannot start: ${text(err)}`);
  try { if (app) app.store.close(); } catch { /* nothing was loaded */ }
  send({ type: 'error', message: text(err), code: typeof err.code === 'string' ? err.code : '' });
  setTimeout(() => process.exit(1), 100);
});
