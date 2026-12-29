// Encrypted full backup (export and restore with a passphrase) and the Android asset links.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import webpush from 'web-push';
import { createApp } from '../src/server.js';
import { encryptBackup, decryptBackup } from '../src/backup.js';
import { androidFingerprints, androidPackageName } from '../src/config.js';

const quiet = { info() {}, warn() {}, error() {} };
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-backup-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const PASS = 'backup-test-pass-1';
const PHRASE = 'correct horse battery staple';
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version;

async function startApp(opts = {}) {
  const app = createApp({ dataDir: tmpDir(), port: 0, host: '127.0.0.1', adminPassword: PASS, noScheduler: true, cookieSecure: false, publicUrl: '', log: quiet, ...opts });
  const { port } = await app.start();
  cleanup.push(() => app.stop());
  app.store.settings.networks.mainnet.enabled = false; // no real RPC calls from tests
  const base = `http://127.0.0.1:${port}`;
  const headers = { 'content-type': 'application/json', 'x-bdxmon': '1' };
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ password: PASS }) });
  headers.cookie = login.headers.get('set-cookie').split(';')[0];
  const call = async (p, method = 'GET', body = undefined, extra = {}) => {
    const res = await fetch(base + p, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, text, json, res };
  };
  const report = (token) => fetch(`${base}/api/agent/report`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{"host":{"hostname":"h"}}' }).then((r) => r.status);
  return { app, base, call, report };
}

const SECRETS = { ntfy: 'tk_ntfy_secret', telegram: '123456:tg-bot-secret', slackToken: 'xoxb-111-slack-secret', slackSigning: 'abcdef0123456789abcdef0123456789', webhook: 'https://hooks.example/secret-path-xyz', rpc: 'http://rpcuser:rpc-pw-secret@10.9.8.7:19091' };

/** A monitor with targets of every kind, every channel set up, and a phone subscribed. */
async function sourceMonitor() {
  const src = await startApp();
  const add = async (body) => (await src.call('/api/targets', 'POST', body)).json;
  const server = await add({ type: 'server', name: 'Exit-1', role: 'exitnode', tags: ['eu'], notes: 'rack 4' });
  await add({ type: 'masternode', name: 'MN-1', pubkey: 'a'.repeat(64), network: 'testnet' });
  await add({ type: 'http', name: 'Site', url: 'https://user:site-pw@site.example/health', contains: 'ok', expectStatus: 200 });
  await add({ type: 'tcp', name: 'Port', host: '10.0.0.1', port: 22021 });
  const s = await src.call('/api/settings', 'PUT', {
    networks: { mainnet: { enabled: false, rpcEndpoints: [SECRETS.rpc] } }, thresholds: { diskWarnPct: 70 }, statusPage: { enabled: true, title: 'Our nodes' },
    notify: {
      minSeverity: 'crit', quietHours: { enabled: true, start: '22:00', end: '06:00' },
      ntfy: { enabled: true, topic: 'ops-topic', token: SECRETS.ntfy }, telegram: { enabled: true, botToken: SECRETS.telegram, chatId: '-100123' },
      slack: { enabled: true, botToken: SECRETS.slackToken, channel: 'C0123456789', signingSecret: SECRETS.slackSigning }, webhook: { enabled: true, url: SECRETS.webhook, format: 'slack' },
    },
  });
  assert.equal(s.status, 200, s.text);
  const sub = await src.call('/api/push/subscribe', 'POST', { subscription: { endpoint: 'https://push.example/device-1', keys: { p256dh: 'BPubKey_-', auth: 'AuthKey_-' } }, label: 'My phone' });
  assert.equal(sub.status, 200, sub.text);
  assert.equal(await src.report(server.token), 200);
  return { ...src, token: server.token };
}

// ---------------------------------------------------------------- crypto

test('backup file: format, round trip, and any change to it is detected', async () => {
  const doc = { targets: [{ name: 'ü' }], n: 1 };
  const env = await encryptBackup(doc, PHRASE);
  assert.deepEqual(Object.keys(env), ['app', 'format', 'encrypted', 'exportedAt', 'version', 'kdf', 'cipher', 'data']);
  assert.deepEqual([env.app, env.format, env.encrypted, env.version], ['beldex-ops-monitor', 2, true, VERSION]);
  assert.deepEqual({ ...env.kdf, salt: 0 }, { name: 'scrypt', N: 65536, r: 8, p: 1, salt: 0 });
  assert.equal(env.cipher.name, 'aes-256-gcm');
  assert.deepEqual([Buffer.from(env.kdf.salt, 'base64').length, Buffer.from(env.cipher.nonce, 'base64').length], [16, 12]);
  assert.equal(Buffer.from(env.data, 'base64').length, Buffer.byteLength(JSON.stringify(doc)) + 16, 'ciphertext plus the 16-byte tag');
  assert.ok(!JSON.stringify(env).includes('targets'));
  assert.match(env.exportedAt, /^\d{4}-\d\d-\d\dT/);

  assert.deepEqual(await decryptBackup(env, PHRASE), doc);
  assert.deepEqual(await decryptBackup(Object.fromEntries(Object.entries(env).reverse()), PHRASE), doc, 'field order does not matter');
  assert.deepEqual(await decryptBackup(env, PHRASE.normalize('NFD')), doc);
  const other = await encryptBackup(doc, PHRASE);
  assert.notEqual(other.data, env.data, 'fresh salt and nonce every time');

  const flip = (b64) => { const b = Buffer.from(b64, 'base64'); b[b.length >> 1] ^= 1; return b.toString('base64'); };
  const broken = [
    ['passphrase', env, `${PHRASE}!`], ['empty passphrase', env, ''], ['no passphrase', env, null], ['passphrase type', env, 5],
    ['ciphertext', { ...env, data: flip(env.data) }], ['truncated', { ...env, data: env.data.slice(0, 20) }], ['no data', { ...env, data: '' }], ['data type', { ...env, data: 5 }],
    ['salt', { ...env, kdf: { ...env.kdf, salt: flip(env.kdf.salt) } }], ['nonce', { ...env, cipher: { ...env.cipher, nonce: flip(env.cipher.nonce) } }],
    ['weaker kdf', { ...env, kdf: { ...env.kdf, N: 16384 } }], ['huge kdf', { ...env, kdf: { ...env.kdf, N: 2 ** 24, r: 32 } }], ['odd kdf', { ...env, kdf: { ...env.kdf, N: 65537 } }],
    ['kdf name', { ...env, kdf: { ...env.kdf, name: 'pbkdf2' } }], ['cipher name', { ...env, cipher: { ...env.cipher, name: 'aes-256-cbc' } }],
    ['date', { ...env, exportedAt: '2020-01-01T00:00:00.000Z' }], ['version', { ...env, version: '0.0.1' }], ['added field', { ...env, note: 'hi' }],
    ['data of another backup', { ...env, data: other.data }],
  ];
  for (const [what, file, phrase = PHRASE] of broken) await assert.rejects(decryptBackup(file, phrase), { message: 'Wrong passphrase or damaged backup file' }, what);
  for (const notOurs of [null, 'x', [], {}, { ...env, format: 1 }, { ...env, encrypted: false }, { ...env, app: 'other' }]) {
    await assert.rejects(decryptBackup(notOurs, PHRASE), { message: 'This is not an encrypted Beldex Ops Monitor backup' });
  }
});

test('backup file: parameters that ask for too much work are refused before any of it is done', async () => {
  // The parameters of the key derivation are read from the file. Memory was bounded; the work (N * r * p) was
  // not, so a file could keep one of the four worker threads busy for 64 times as long as a real backup does.
  const real = crypto.scrypt;
  const derived = [];
  crypto.scrypt = (pw, salt, len, opts, cb) => { derived.push(opts.N * opts.r * opts.p); return real(pw, salt, len, opts, cb); };
  try {
    const env = await encryptBackup({ targets: [] }, PHRASE);
    assert.deepEqual(derived, [2 ** 19], 'what this version writes');
    derived.length = 0;
    const withKdf = (kdf) => ({ ...env, kdf: { ...env.kdf, ...kdf } });
    for (const kdf of [{ p: 16 }, { p: 9 }, { N: 2 ** 18, p: 16 }, { N: 2 ** 21, r: 1, p: 16 }, { N: 2 ** 20, r: 2, p: 4 }, { N: 2 ** 14, r: 32, p: 16 }, { N: 2 ** 17, r: 8, p: 5 }]) {
      await assert.rejects(decryptBackup(withKdf(kdf), PHRASE), { message: 'Wrong passphrase or damaged backup file' }, JSON.stringify(kdf));
    }
    assert.deepEqual(derived, [], 'none of them got as far as the derivation');
    // Up to eight times the present work is accepted, so files written with stronger settings later can be read:
    // these fail only because the key no longer fits (the parameters are part of what is authenticated).
    for (const kdf of [{ N: 2 ** 14, p: 16 }, { N: 2 ** 15, p: 2 }]) await assert.rejects(decryptBackup(withKdf(kdf), PHRASE), { message: 'Wrong passphrase or damaged backup file' });
    assert.deepEqual(derived, [2 ** 21, 2 ** 19]);
    assert.deepEqual(await decryptBackup(env, PHRASE), { targets: [] });
  } finally {
    crypto.scrypt = real;
  }
});

// ---------------------------------------------------------------- export and restore

test('encrypted backup: a fresh monitor restored from it has the targets, channels, agents and phones', async () => {
  const src = await sourceMonitor();
  for (const [passphrase, message] of [[undefined, /at least 12/], ['short', /at least 12/], ['12345678901', /at least 12/], [123456789012, /at least 12/], ['x'.repeat(257), /at most 256/]]) {
    const r = await src.call('/api/export', 'POST', { passphrase });
    assert.equal(r.status, 400);
    assert.match(r.json.error, message);
  }
  assert.equal((await src.call('/api/export', 'POST', { passphrase: PHRASE }, { 'x-bdxmon': '' })).status, 403, 'CSRF header as everywhere');
  const exp = await src.call('/api/export', 'POST', { passphrase: PHRASE });
  assert.equal(exp.status, 200, exp.text);
  assert.match(exp.res.headers.get('content-disposition'), /^attachment; filename="beldex-ops-monitor-backup-\d{4}-\d\d-\d\d\.json"$/);
  const backup = exp.json;
  assert.deepEqual([backup.format, backup.encrypted, backup.kdf.N], [2, true, 65536]);
  const everySecret = [...Object.values(SECRETS), 'rpc-pw-secret', 'site-pw', src.app.store.vapid.privateKey, src.app.store.targets[0].tokenHash, 'ops-topic', 'rack 4'];
  for (const secret of everySecret) assert.ok(!exp.text.includes(secret), `the file shows ${secret}`);

  // What is inside: everything but the sign-in.
  const inside = await decryptBackup(backup, PHRASE);
  assert.deepEqual(Object.keys(inside), ['targets', 'settings', 'vapid', 'pushSubscriptions']);
  assert.equal(inside.targets[0].tokenHash, src.app.store.targets[0].tokenHash);
  assert.ok(inside.targets.every((t) => !('id' in t)));
  assert.equal(inside.settings.notify.telegram.botToken, SECRETS.telegram);
  for (const secret of ['scrypt$', src.app.store.auth.sessionSecret, 'passwordHash']) assert.ok(!JSON.stringify(inside).includes(secret));

  // The plain export is what it was: no secrets.
  const plain = await src.call('/api/export');
  assert.equal(plain.json.format, 1);
  for (const secret of [SECRETS.ntfy, SECRETS.telegram, SECRETS.slackToken, SECRETS.slackSigning, 'secret-path-xyz', 'tokenHash', src.app.store.vapid.privateKey, 'rpc-pw-secret', 'site-pw']) assert.ok(!plain.text.includes(secret), secret);

  const dst = await startApp();
  const ownSecret = dst.app.store.auth.sessionSecret;
  const before = JSON.stringify([dst.app.store.targets, dst.app.store.settings, dst.app.store.vapid]);
  // Wrong passphrase or a damaged file: a clear 400, and nothing has changed.
  const tampered = { ...backup, data: `${backup.data.slice(0, 40)}${backup.data[40] === 'A' ? 'B' : 'A'}${backup.data.slice(41)}` };
  for (const body of [{ backup, passphrase: 'not the passphrase' }, { backup, passphrase: '' }, { backup }, { backup: tampered, passphrase: PHRASE },
    { backup: { ...backup, exportedAt: '2001-01-01T00:00:00.000Z' }, passphrase: PHRASE }, { backup: { ...backup, kdf: { ...backup.kdf, N: 1024 } }, passphrase: PHRASE }]) {
    const r = await dst.call('/api/import', 'POST', body);
    assert.deepEqual([r.status, r.json], [400, { error: 'Wrong passphrase or damaged backup file' }]);
  }
  assert.deepEqual([(await dst.call('/api/import', 'POST', { backup: { targets: [] }, passphrase: PHRASE })).status, (await dst.call('/api/import', 'POST', { backup: null, passphrase: PHRASE })).status], [400, 400]);
  assert.equal((await dst.call('/api/import', 'POST', { backup, passphrase: PHRASE, mode: 'overwrite' })).status, 400);
  assert.equal(JSON.stringify([dst.app.store.targets, dst.app.store.settings, dst.app.store.vapid]), before);
  assert.equal(await dst.report(src.token), 401);

  const r = await dst.call('/api/import', 'POST', { backup, passphrase: PHRASE });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.added.map((a) => [a.name, a.type, a.network]), [['Exit-1', 'server', null], ['MN-1', 'masternode', 'testnet'], ['Site', 'http', null], ['Port', 'tcp', null]]);
  assert.deepEqual([r.json.skipped, r.json.errors, r.json.tokens], [[], [], []]);
  assert.deepEqual(r.json.restored, { settings: true, channels: ['ntfy', 'telegram', 'slack', 'webhook'], pushDevices: 1, agentTokens: 1, removed: 0 });

  const { store } = dst.app;
  const n = store.settings.notify;
  assert.deepEqual([n.ntfy.token, n.telegram.botToken, n.telegram.chatId, n.slack.botToken, n.slack.signingSecret, n.slack.channel, n.webhook.url, n.webhook.format, n.minSeverity, n.quietHours.start],
    [SECRETS.ntfy, SECRETS.telegram, '-100123', SECRETS.slackToken, SECRETS.slackSigning, 'C0123456789', SECRETS.webhook, 'slack', 'crit', '22:00']);
  assert.deepEqual([store.settings.networks.mainnet.rpcEndpoints, store.settings.thresholds.diskWarnPct, store.settings.statusPage.title], [[SECRETS.rpc], 70, 'Our nodes']);
  const restored = Object.fromEntries(store.targets.map((t) => [t.name, t]));
  assert.deepEqual([restored['Exit-1'].role, restored['Exit-1'].tags, restored['Exit-1'].notes, restored.Site.url, restored.Site.contains, restored.Port.port],
    ['exitnode', ['eu'], 'rack 4', 'https://user:site-pw@site.example/health', 'ok', 22021]);
  // The installed agent keeps working against the restored monitor, with the token it already has.
  assert.equal(await dst.report(src.token), 200);
  assert.equal(store.runtime.reports[restored['Exit-1'].id].body.host.hostname, 'h');
  // Phones stay subscribed: same key pair, same devices, and web-push now signs with it.
  assert.deepEqual(store.vapid, src.app.store.vapid);
  assert.deepEqual(store.pushSubscriptions.map((s) => [s.endpoint, s.keys, s.label]), [['https://push.example/device-1', { p256dh: 'BPubKey_-', auth: 'AuthKey_-' }, 'My phone']]);
  assert.equal(webpush.generateRequestDetails({ endpoint: 'https://push.example/device-1', keys: { p256dh: 'x', auth: 'y' } }).headers.Authorization.includes(`k=${store.vapid.publicKey}`), true);
  // Its own sign-in is untouched.
  assert.equal(store.auth.sessionSecret, ownSecret);
  assert.equal((await dst.call('/api/state')).status, 200);
  assert.ok(store.events.some((e) => e.message === 'Restored from an encrypted backup (merge: 4 added)'));

  // Restoring the same file again adds nothing.
  const again = await dst.call('/api/import', 'POST', { backup, passphrase: PHRASE, mode: 'merge' });
  assert.deepEqual([again.json.added.length, again.json.skipped.length, again.json.restored.agentTokens, again.json.restored.pushDevices], [0, 4, 0, 0]);
});

test('encrypted backup: merge adds to what is there, replace makes the monitor match the file', async () => {
  const src = await sourceMonitor();
  const backup = (await src.call('/api/export', 'POST', { passphrase: PHRASE })).json;

  const setup = async () => {
    const dst = await startApp();
    const own = (await dst.call('/api/targets', 'POST', { type: 'server', name: 'Exit-1', notes: 'mine' })).json; // same name as in the backup
    await dst.call('/api/targets', 'POST', { type: 'tcp', name: 'Only here', host: '10.0.0.2', port: 80 });
    await dst.call('/api/settings', 'PUT', { notify: { telegram: { botToken: '999:own-bot', chatId: '7' }, ntfy: { topic: 'own-topic' } } });
    await dst.call('/api/push/subscribe', 'POST', { subscription: { endpoint: 'https://push.example/own-device', keys: { p256dh: 'OwnKey', auth: 'OwnAuth' } }, label: 'Own phone' });
    dst.app.engine.processResult(dst.app.store.targets[1], { scope: 'full', problems: [{ key: 'down', severity: 'crit', message: 'down', immediate: true }], events: [], data: {} }, Date.now());
    return { ...dst, ownToken: own.token, ownVapid: { ...dst.app.store.vapid } };
  };

  const merge = await setup();
  let r = await merge.call('/api/import', 'POST', { backup, passphrase: PHRASE, mode: 'merge' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.added.map((a) => a.name), r.json.skipped.map((x) => [x.name, x.reason])], [['MN-1', 'Site', 'Port'], [['Exit-1', 'already monitored']]]);
  assert.deepEqual(r.json.restored, { settings: true, channels: ['ntfy', 'telegram', 'slack', 'webhook'], pushDevices: 0, agentTokens: 0, removed: 0 });
  assert.deepEqual(merge.app.store.targets.map((t) => t.name), ['Exit-1', 'Only here', 'MN-1', 'Site', 'Port']);
  assert.deepEqual([await merge.report(merge.ownToken), await merge.report(src.token)], [200, 401], 'its own agent keeps its token');
  assert.equal(merge.app.store.targets[0].notes, 'mine');
  assert.deepEqual(merge.app.store.vapid, merge.ownVapid, 'own phones stay subscribed');
  assert.deepEqual(merge.app.store.pushSubscriptions.map((s) => s.label), ['Own phone']);
  assert.equal(merge.app.store.settings.notify.telegram.botToken, SECRETS.telegram, 'settings come from the backup');

  const replace = await setup();
  r = await replace.call('/api/import', 'POST', { backup, passphrase: PHRASE, mode: 'replace' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.added.map((a) => a.name), r.json.skipped.map((x) => [x.name, x.reason])], [['MN-1', 'Site', 'Port'], [['Exit-1', 'already monitored — updated from the backup']]]);
  assert.deepEqual(r.json.restored, { settings: true, channels: ['ntfy', 'telegram', 'slack', 'webhook'], pushDevices: 1, agentTokens: 1, removed: 1 });
  assert.deepEqual(replace.app.store.targets.map((t) => t.name), ['Exit-1', 'MN-1', 'Site', 'Port']);
  assert.deepEqual(Object.keys(replace.app.store.alerts).filter((id) => id.endsWith(':down')), [], 'the removed target took its alert along');
  assert.equal(Object.keys(merge.app.store.alerts).filter((id) => id.endsWith(':down')).length, 1);
  assert.deepEqual([await replace.report(replace.ownToken), await replace.report(src.token)], [401, 200], 'agents of the backed-up monitor reconnect');
  assert.deepEqual([replace.app.store.targets[0].notes, replace.app.store.targets[0].role], ['rack 4', 'exitnode']);
  assert.deepEqual(replace.app.store.vapid, src.app.store.vapid);
  assert.deepEqual(replace.app.store.pushSubscriptions.map((s) => s.label), ['My phone']);
  assert.ok(replace.app.store.events.some((e) => e.message === 'Restored from an encrypted backup (replace: 3 added, 1 removed)'));

  // A channel that was never set up in the backup: merging keeps this monitor's, replacing clears it.
  const bare = await startApp();
  const empty = (await bare.call('/api/export', 'POST', { passphrase: PHRASE })).json;
  const m = await setup();
  r = await m.call('/api/import', 'POST', { backup: empty, passphrase: PHRASE });
  assert.deepEqual([r.json.restored.channels, m.app.store.settings.notify.telegram.botToken, m.app.store.targets.length], [[], '999:own-bot', 2]);
  r = await m.call('/api/import', 'POST', { backup: empty, passphrase: PHRASE, mode: 'replace' });
  assert.deepEqual([r.json.restored.removed, m.app.store.settings.notify.telegram.botToken, m.app.store.targets.length, m.app.store.pushSubscriptions.length], [2, '', 0, 0]);
});

test('encrypted backup: "replace" also undoes what was set on a target after the backup was made', async () => {
  const app = await startApp();
  const dead = 'http://127.0.0.1:9';
  app.app.store.updateSettings({ networks: { mainnet: { rpcEndpoints: [dead] } } }); // nothing here leaves this machine
  const add = async (body) => (await app.call('/api/targets', 'POST', body)).json.target;
  const web = await add({ type: 'http', name: 'web', url: `${dead}/web` });
  const mn = await add({ type: 'masternode', name: 'mn', pubkey: 'b'.repeat(64) });
  const srv = await add({ type: 'server', name: 'srv' });
  const full = { type: 'explorer', name: 'exp', url: `${dead}/exp`, notes: 'in the backup', contains: 'Height', expectStatus: 200, heightRegex: 'H (\\d+)', tags: ['a'], muted: true, insecure: true, public: true,
    schedule: { days: [1], start: '02:00', minutes: 30 } };
  const exp = await add(full);
  const backup = (await app.call('/api/export', 'POST', { passphrase: PHRASE })).json;
  const inside = await decryptBackup(backup, PHRASE);
  assert.deepEqual(Object.keys(inside.targets[0]).sort(), ['name', 'type', 'url'], 'a field that was never set is not in the file');

  // Afterwards: a note, a mute, a weekly maintenance, other expectations, a maintenance that is running.
  const later = { notes: 'added later', contains: 'added later', expectStatus: 503, heightRegex: 'x(\\d+)', tags: ['later'], muted: true, insecure: true, public: true, schedule: { days: [2, 3], start: '01:00', minutes: 60 } };
  assert.equal((await app.call(`/api/targets/${web.id}`, 'PATCH', later)).status, 200);
  assert.equal((await app.call(`/api/targets/${mn.id}`, 'PATCH', { probePorts: false, muted: true, notes: 'n', tags: ['t'] })).status, 200);
  assert.equal((await app.call(`/api/targets/${exp.id}`, 'PATCH', { ...later, muted: false, public: false, insecure: false })).status, 200);
  for (const t of [web, srv]) assert.equal((await app.call(`/api/targets/${t.id}/maintenance`, 'POST', { minutes: 600 })).status, 200);
  const byName = () => Object.fromEntries(app.app.store.targets.map((t) => [t.name, t]));
  const optional = (t) => ({ notes: t.notes, contains: t.contains, expectStatus: t.expectStatus, heightRegex: t.heightRegex, tags: t.tags, muted: t.muted, insecure: t.insecure, public: t.public, schedule: t.schedule });

  // Merging leaves what is here alone.
  let r = await app.call('/api/import', 'POST', { backup, passphrase: PHRASE, mode: 'merge' });
  assert.deepEqual([r.status, r.json.added, r.json.skipped.length], [200, [], 4]);
  assert.deepEqual(optional(byName().web), later);
  assert.ok(byName().web.maintenanceUntil > Date.now());

  // Replacing makes the target what it was. Before, only the fields the file mentions were put back, and
  // a file does not mention what was empty: the mute, the weekly maintenance and the note all stayed.
  r = await app.call('/api/import', 'POST', { backup, passphrase: PHRASE, mode: 'replace' });
  assert.deepEqual([r.status, r.json.skipped.map((x) => x.reason), r.json.restored.removed], [200, Array(4).fill('already monitored — updated from the backup'), 0]);
  const now = byName();
  assert.deepEqual(optional(now.web), { notes: '', contains: '', expectStatus: null, heightRegex: '', tags: [], muted: false, insecure: false, public: false, schedule: null });
  assert.deepEqual([now.mn.probePorts, now.mn.muted, now.mn.notes, now.mn.tags, now.mn.pubkey, now.mn.network], [true, false, '', [], 'b'.repeat(64), 'mainnet']);
  assert.deepEqual(optional(now.exp), { notes: 'in the backup', contains: 'Height', expectStatus: 200, heightRegex: 'H (\\d+)', tags: ['a'], muted: true, insecure: true, public: true, schedule: { days: [1], start: '02:00', minutes: 30 } });
  assert.deepEqual([now.web.maintenanceUntil, now.srv.maintenanceUntil], [0, 0], 'a maintenance that was running is over');
  assert.deepEqual([now.web.id, now.web.url, now.srv.id, now.srv.tokenHash], [web.id, `${dead}/web`, srv.id, app.app.store.targets[2].tokenHash], 'still the same targets, with their history');
  assert.equal((await app.call('/api/state')).status, 200);
});

test('encrypted backup: what is inside is checked like any other input', async () => {
  const dst = await startApp();
  const evil = await encryptBackup({
    targets: [
      { type: 'server', name: 'ok-server', tokenHash: 'f'.repeat(64), id: 'chosen-id', createdAt: 1 },
      { type: 'server', name: 'bad-hash', tokenHash: 'not-a-hash' },
      { type: 'http', name: 'x', url: 'javascript:alert(1)' }, { type: 'bogus', name: 'y' }, null, { type: 'masternode', name: 'z', pubkey: 'short' },
    ],
    settings: {
      intervals: { checkSec: 1 }, thresholds: { diskWarnPct: 60 }, blockTimeSec: -5, surprise: { a: 1 },
      networks: { mainnet: { rpcEndpoints: 'not-a-list' }, testnet: { enabled: true }, moon: { enabled: true } },
      notify: { telegram: { botToken: 'no good', chatId: '5' }, webhook: { url: 'ftp://x/', format: 'discord' }, minSeverity: 'loud', slack: { channel: '#ok-channel' }, pausedUntil: 9e15 },
    },
    vapid: { publicKey: 'too-short', privateKey: 'x' },
    pushSubscriptions: [{ endpoint: 'http://insecure/x', keys: { p256dh: 'a', auth: 'b' } }],
    auth: { passwordHash: 'scrypt$evil', sessionSecret: 'evil' },
  }, PHRASE);
  const ownVapid = { ...dst.app.store.vapid };
  const ownAuth = JSON.stringify(dst.app.store.auth);
  const r = await dst.call('/api/import', 'POST', { backup: evil, passphrase: PHRASE, mode: 'replace' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.added.map((a) => a.name), ['ok-server', 'bad-hash']);
  assert.deepEqual(r.json.errors.map((e) => String(e.name ?? e.index)).sort(), ['settings: intervals', 'settings: networks.mainnet', 'settings: networks.moon', 'settings: notify.minSeverity', 'settings: notify.telegram', 'settings: notify.webhook', 'x', 'y', 'z', 4].map(String).sort());
  assert.deepEqual(r.json.tokens.map((t) => t.name), ['bad-hash'], 'a server without a usable token gets a new one');
  assert.deepEqual(r.json.restored, { settings: true, channels: [], pushDevices: 0, agentTokens: 1, removed: 0 });
  const { store } = dst.app;
  assert.notEqual(store.targets[0].id, 'chosen-id');
  const s = store.settings;
  assert.deepEqual([s.intervals.checkSec, s.thresholds.diskWarnPct, s.blockTimeSec, s.surprise, s.networks.moon, s.notify.telegram.botToken, s.notify.webhook.url, s.notify.minSeverity, s.notify.slack.channel, s.notify.pausedUntil],
    [300, 60, 30, undefined, undefined, '', '', 'warn', '#ok-channel', 0]);
  assert.deepEqual([s.networks.mainnet.rpcEndpoints.length, s.networks.testnet.enabled], [5, true], 'the valid parts are applied, the others left as they were');
  assert.deepEqual(store.vapid, ownVapid, 'unusable push keys are not taken over');
  assert.equal(JSON.stringify(store.auth), ownAuth);
  assert.equal((await dst.call('/api/state')).status, 200);

  // Encrypted with the right passphrase, but not a backup: refused before "replace" could empty the monitor.
  for (const doc of [{ settings: {} }, { targets: 'all' }, [], 'text', null]) {
    const odd = await dst.call('/api/import', 'POST', { backup: await encryptBackup(doc, PHRASE), passphrase: PHRASE, mode: 'replace' });
    assert.deepEqual([odd.status, odd.json], [400, { error: 'This backup file has an unexpected format' }]);
  }
  assert.equal(store.targets.length, 2);

  // Read-only users can neither create nor restore backups.
  await dst.call('/api/viewer', 'POST', { password: 'viewer-pass-123' });
  const login = await fetch(`${dst.base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-bdxmon': '1' }, body: JSON.stringify({ password: 'viewer-pass-123' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await dst.call('/api/export', 'POST', { passphrase: PHRASE }, { cookie })).status, 403);
  assert.equal((await dst.call('/api/import', 'POST', { backup: evil, passphrase: PHRASE }, { cookie })).status, 403);
});

// ---------------------------------------------------------------- Android app links

test('Android asset links are published only when a signing certificate is configured', async () => {
  const FP = Array.from({ length: 32 }, (_, i) => (i * 7 + 16).toString(16).padStart(2, '0')).join(':');
  const off = await startApp();
  assert.equal((await fetch(`${off.base}/.well-known/assetlinks.json`)).status, 404, 'off by default');

  const warned = [];
  const log = { ...quiet, warn: (m) => warned.push(m) };
  const on = await startApp({ log, androidPackage: 'com.example.ops_monitor', androidCertSha256: ` ${FP} , nonsense,${FP.toUpperCase()},${FP.slice(3)}, ` });
  const r = await fetch(`${on.base}/.well-known/assetlinks.json`);
  assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('cache-control')], [200, 'application/json', 'public, max-age=3600']);
  assert.deepEqual(await r.json(), [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: 'com.example.ops_monitor', sha256_cert_fingerprints: [FP.toUpperCase()] },
  }]);
  assert.equal(warned.filter((m) => /ANDROID_CERT_SHA256/.test(m)).length, 2, 'each unusable value is reported');
  const head = await fetch(`${on.base}/.well-known/assetlinks.json`, { method: 'HEAD' });
  assert.deepEqual([head.status, await head.text()], [200, '']);
  assert.equal((await fetch(`${on.base}/.well-known/assetlinks.json`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${on.base}/.well-known/other.json`)).status, 404);

  // Only fingerprints of the wrong shape, or a bad package name.
  const none = await startApp({ log, androidCertSha256: 'AA:BB, sha256/abc' });
  assert.equal((await fetch(`${none.base}/.well-known/assetlinks.json`)).status, 404);
  const fallback = await startApp({ log, androidPackage: 'not a package', androidCertSha256: [FP] });
  assert.equal((await (await fetch(`${fallback.base}/.well-known/assetlinks.json`)).json())[0].target.package_name, 'io.beldex.opsmonitor');
  assert.ok(warned.some((m) => /ANDROID_APP_PACKAGE/.test(m)));

  assert.deepEqual(androidFingerprints(undefined, log), []);
  assert.deepEqual(androidFingerprints('', log), []);
  assert.equal(androidPackageName('', log), 'io.beldex.opsmonitor');
  for (const bad of ['single', '1abc.def', 'a..b', 'a.b-c', 'a.b.']) assert.equal(androidPackageName(bad, quiet), 'io.beldex.opsmonitor', bad);
  assert.equal(androidPackageName('A1.b_2.C3', quiet), 'A1.b_2.C3');
});
