/*
 * fingerprint.js against stand-in fprintd commands (test/stubs) on a private PATH.
 * Plain Node, no Electron, and no reader: the real fprintd-verify is never run.
 *
 *   node test/fingerprint.test.js [--full-timeout]     (--full-timeout also waits out the real 30 s)
 */
'use strict';

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stubs = path.join(__dirname, 'stubs');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-fptest-'));
const empty = path.join(scratch, 'no-fprintd'); // a PATH without the commands
fs.mkdirSync(empty);
const log = path.join(scratch, 'calls.log');
process.env.BDX_STUB_LOG = log;
process.on('exit', () => { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* left for the OS */ } });

const fp = require('../fingerprint.js');
const user = os.userInfo().username;
// The stand-ins act on these two variables; PATH decides whether they are found at all.
const use = (dir, list, verify) => { process.env.PATH = dir; process.env.BDX_STUB_LIST = list; process.env.BDX_STUB_VERIFY = verify; };
const timed = async (fn) => { const t = Date.now(); const r = await fn(); return [r, Date.now() - t]; };
const say = (name, r, ms) => console.log(`ok  ${name.padEnd(64)} ${JSON.stringify(r)}${ms == null ? '' : `  ${ms} ms`}`);

(async () => {
  if (process.platform !== 'linux') { console.log('FINGERPRINT TESTS SKIPPED: Linux only'); return; }
  let r;
  let ms;

  use(stubs, 'two', 'match');
  assert.strictEqual(fp.which('fprintd-verify'), path.join(stubs, 'fprintd-verify'));
  r = await fp.enrolledFingers();
  assert.deepStrictEqual(r, { ok: true, fingers: ['right-middle-finger', 'right-index-finger'], detail: '' });
  say('list: two fingers enrolled', r);
  r = await fp.available();
  assert.strictEqual(r.available, true);
  say('available: fprintd-verify installed and a finger enrolled', r);
  use(stubs, 'none', 'match');
  r = await fp.available();
  assert.deepStrictEqual(r, { available: false, detail: 'no finger is enrolled' });
  say('available: no finger enrolled', r);
  use(stubs, 'nodevice', 'match');
  r = await fp.available();
  assert.strictEqual(r.available, false);
  assert.match(r.detail, /No devices available/);
  say('available: no reader', r);
  use(empty, 'two', 'match');
  r = await fp.available();
  assert.deepStrictEqual(r, { available: false, detail: 'fprintd-verify is not installed' });
  say('available: commands missing', r);

  use(stubs, 'two', 'match');
  r = await fp.verify();
  assert.deepStrictEqual(r, { ok: true, reason: 'match', detail: '' });
  say('verify: match (exit code 0 and "verify-match")', r);
  use(stubs, 'two', 'retry-then-match');
  r = await fp.verify();
  assert.strictEqual(r.ok, true);
  say('verify: retry-scan, then match', r);
  use(stubs, 'two', 'no-match');
  r = await fp.verify();
  assert.deepStrictEqual(r, { ok: false, reason: 'no-match', detail: '' });
  say('verify: no match (exit code 1, "verify-no-match")', r);
  use(stubs, 'two', 'match-but-failed');
  r = await fp.verify();
  assert.strictEqual(r.ok, false);
  say('verify: says "verify-match" but exit code 1 → refused', r);
  use(stubs, 'two', 'ok-without-match');
  r = await fp.verify();
  assert.strictEqual(r.ok, false);
  say('verify: exit code 0 but "verify-no-match" → refused', r);
  use(stubs, 'two', 'silent-ok');
  r = await fp.verify();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'error');
  say('verify: exit code 0 and no verdict → refused', r);
  use(stubs, 'two', 'error');
  r = await fp.verify();
  assert.strictEqual(r.reason, 'error');
  assert.match(r.detail, /already claimed/);
  say('verify: reader busy → error with its last line', r);
  use(empty, 'two', 'match');
  r = await fp.verify();
  assert.deepStrictEqual(r, { ok: false, reason: 'unavailable', detail: 'fprintd-verify is not installed' });
  say('verify: missing command', r);

  use(stubs, 'two', 'hang');
  [r, ms] = await timed(() => fp.verify({ timeoutMs: 1500 }));
  assert.deepStrictEqual(r, { ok: false, reason: 'timeout', detail: '' });
  assert.ok(ms >= 1500 && ms < 2500, `took ${ms} ms`);
  say('verify: timeout (1.5 s here) ends the command', r, ms);
  use(stubs, 'two', 'stubborn');
  [r, ms] = await timed(() => fp.verify({ timeoutMs: 1000 }));
  assert.strictEqual(r.reason, 'timeout');
  assert.ok(ms >= 3000 && ms < 4500, `took ${ms} ms`);
  say('verify: a command that ignores SIGTERM is killed 2 s later', r, ms);
  use(stubs, 'two', 'hang');
  const cancel = new AbortController();
  setTimeout(() => cancel.abort(), 700);
  [r, ms] = await timed(() => fp.verify({ signal: cancel.signal }));
  assert.deepStrictEqual(r, { ok: false, reason: 'cancelled', detail: '' });
  assert.ok(ms >= 700 && ms < 1700, `took ${ms} ms`);
  say('verify: Cancel ends the command', r, ms);
  r = await fp.verify({ signal: AbortSignal.abort() });
  assert.strictEqual(r.reason, 'cancelled');
  say('verify: cancelled before it started', r);

  assert.strictEqual(fp.VERIFY_TIMEOUT_MS, 30000);
  if (process.argv.includes('--full-timeout')) {
    use(stubs, 'two', 'hang');
    [r, ms] = await timed(() => fp.verify());
    assert.strictEqual(r.reason, 'timeout');
    assert.ok(ms >= 30000 && ms < 31500, `took ${ms} ms`);
    say('verify: the default timeout is 30 s', r, ms);
  }

  // No shell, and the login name as the only argument.
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.every((c) => c === `fprintd-list ${user}` || c === `fprintd-verify ${user}`), calls.join(' | '));
  say(`the commands were run as "<command> ${user}" and nothing else`, { calls: calls.length });
  await new Promise((resolve) => { setTimeout(resolve, 1200); });
  const left = spawnSync('/usr/bin/pgrep', ['-f', `${stubs}/fprintd-`], { encoding: 'utf8' }); // exit code 1: nothing matches
  assert.strictEqual(left.status, 1, `stand-in commands left running: ${left.stdout}`);
  say('no stand-in command is left running', {});
  console.log('FINGERPRINT TESTS OK');
})().catch((err) => { console.log(`FINGERPRINT TESTS FAILED: ${err.message}`); process.exitCode = 1; });
