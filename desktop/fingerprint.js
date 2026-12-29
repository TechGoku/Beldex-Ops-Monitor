/*
 * Fingerprint check on Linux, through the system's fingerprint service (fprintd).
 *
 * Electron has no fingerprint API on Linux. fprintd ships two small commands that this file
 * runs without a shell: fprintd-list (which fingers are enrolled) and fprintd-verify (waits for
 * a finger on the reader and says whether it matched). The reader and the comparison stay with
 * fprintd: this app never sees a fingerprint, only the verdict.
 *
 * No Electron in here, so it can be exercised with plain Node and stand-in commands on PATH.
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const VERIFY = 'fprintd-verify';
const LIST = 'fprintd-list';
const VERIFY_TIMEOUT_MS = 30000;
const LIST_TIMEOUT_MS = 5000;
const MAX_OUTPUT = 64 * 1024;

/** The login name to ask fprintd about, or null when it could be read as an option. */
function currentUser() {
  try {
    const name = os.userInfo().username;
    return typeof name === 'string' && name && !name.startsWith('-') ? name : null;
  } catch { return null; }
}

/** Full path of a command on PATH, or null. Nothing is run. */
function which(command) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, command);
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch { /* not here */ }
  }
  return null;
}

/** The environment for a system command: untranslated output, and none of the app's own libraries. */
function systemEnv() {
  const env = { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' };
  // An AppImage puts the libraries it carries first on the library path. They are for the app.
  const appDir = process.env.APPDIR;
  if (appDir && env.LD_LIBRARY_PATH) {
    const rest = env.LD_LIBRARY_PATH.split(':').filter((dir) => dir && !dir.startsWith(appDir));
    if (rest.length) env.LD_LIBRARY_PATH = rest.join(':');
    else delete env.LD_LIBRARY_PATH;
  }
  return env;
}

/**
 * Runs a command (no shell) and resolves, never rejects, with its exit code and what it printed.
 * It is ended after `timeoutMs` or when `signal` aborts; either way the result says which.
 */
function run(command, args, { timeoutMs, signal } = {}) {
  return new Promise((resolve) => {
    let child = null;
    let output = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer = null;
    let killTimer = null;
    const finish = (rest) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ code: null, error: null, output, timedOut, aborted, ...rest });
    };
    const end = () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 2000);
    };
    function onAbort() { aborted = true; end(); }

    try {
      child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: systemEnv() });
    } catch (error) {
      finish({ error });
      return;
    }
    const collect = (chunk) => { if (output.length < MAX_OUTPUT) output += chunk.toString('utf8').slice(0, MAX_OUTPUT - output.length); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => finish({ error })); // not installed, not executable
    // 'close' has everything the command printed; after a timeout or a cancel its exit is enough.
    child.on('exit', (code) => { if (timedOut || aborted) finish({ code }); });
    child.on('close', (code) => finish({ code }));
    if (timeoutMs > 0) timer = setTimeout(() => { timedOut = true; end(); }, timeoutMs);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

const lastLine = (text) => String(text || '').trim().split(/\r?\n/).pop().trim().slice(0, 200);

/**
 * The fingers enrolled for this user: { ok, fingers, detail }. `ok` is false when fprintd could
 * not be asked (not installed, no reader, no answer).
 */
async function enrolledFingers({ timeoutMs = LIST_TIMEOUT_MS } = {}) {
  const user = currentUser();
  if (!user) return { ok: false, fingers: [], detail: 'no usable login name' };
  const r = await run(LIST, [user], { timeoutMs });
  if (r.error) return { ok: false, fingers: [], detail: r.error.code === 'ENOENT' ? `${LIST} is not installed` : r.error.message };
  if (r.timedOut) return { ok: false, fingers: [], detail: 'the fingerprint service did not answer' };
  if (r.code !== 0) return { ok: false, fingers: [], detail: lastLine(r.output) || `${LIST} ended with code ${r.code}` };
  // " - #0: right-index-finger", one line per enrolled finger.
  const fingers = [...r.output.matchAll(/^\s*-\s*#\d+:\s*(\S+)\s*$/gm)].map((m) => m[1]);
  return { ok: true, fingers, detail: fingers.length ? '' : 'no finger is enrolled' };
}

/** Whether a fingerprint check can be offered: fprintd-verify is installed and a finger is enrolled. */
async function available() {
  if (process.platform !== 'linux') return { available: false, detail: 'not Linux' };
  if (!which(VERIFY)) return { available: false, detail: `${VERIFY} is not installed` };
  const list = await enrolledFingers();
  return { available: list.ok && list.fingers.length > 0, detail: list.detail };
}

/**
 * Waits for a finger on the reader: { ok, reason, detail }.
 * ok is true only when fprintd-verify ended with code 0 and reported "verify-match".
 * reason: 'match', 'no-match', 'timeout' (nothing within `timeoutMs`), 'cancelled' (`signal`),
 * 'unavailable' (the command is missing) or 'error' (anything else; `detail` has its last line).
 */
async function verify({ timeoutMs = VERIFY_TIMEOUT_MS, signal } = {}) {
  const user = currentUser();
  if (!user) return { ok: false, reason: 'unavailable', detail: 'no usable login name' };
  const r = await run(VERIFY, [user], { timeoutMs, signal });
  if (r.error) return { ok: false, reason: r.error.code === 'ENOENT' ? 'unavailable' : 'error', detail: r.error.code === 'ENOENT' ? `${VERIFY} is not installed` : r.error.message };
  if (r.aborted) return { ok: false, reason: 'cancelled', detail: '' };
  if (r.timedOut) return { ok: false, reason: 'timeout', detail: '' };
  if (r.code === 0 && /\bverify-match\b/.test(r.output)) return { ok: true, reason: 'match', detail: '' };
  if (/\bverify-no-match\b/.test(r.output)) return { ok: false, reason: 'no-match', detail: '' };
  return { ok: false, reason: 'error', detail: lastLine(r.output) || `${VERIFY} ended with code ${r.code}` };
}

module.exports = { available, enrolledFingers, verify, which, VERIFY, LIST, VERIFY_TIMEOUT_MS };
