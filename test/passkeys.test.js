// Passkey sign-in (fingerprint, Face ID): the server routes, driven by a software authenticator.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { decryptBackup } from '../src/backup.js';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bdxmon-passkey-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const PASS = 'passkey-test-pass-1';
const ORIGIN = 'https://mon.example';
const SETUP = { error: 'Set PUBLIC_URL (https) to use fingerprint or Face ID sign-in' };
const FAILED = { error: 'Fingerprint / Face ID sign-in failed' };
const sha256 = (d) => crypto.createHash('sha256').update(d).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');

// ---------------------------------------------------------------- software authenticator

/** Just enough CBOR for a COSE key and an attestation object. */
function cbor(v) {
  const head = (major, n) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('unsupported');
}

/** What a phone's fingerprint sensor or a security key does, for one site (`origin`). */
class Authenticator {
  constructor(origin = ORIGIN) {
    this.origin = origin;
    this.rpId = new URL(origin).hostname;
    this.id = crypto.randomBytes(16);
    this.keys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.counter = 0;
  }

  authData(flags, extra = Buffer.alloc(0)) {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(++this.counter);
    return Buffer.concat([sha256(this.rpId), Buffer.from([flags]), count, extra]);
  }

  clientData(type, challenge) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }));
  }

  /** Answer to navigator.credentials.create(options). */
  create(options) {
    const jwk = this.keys.publicKey.export({ format: 'jwk' });
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.id.length);
    const authData = this.authData(0x45, Buffer.concat([Buffer.alloc(16), idLen, this.id, cose])); // present, verified, attested data
    const attestationObject = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { id: b64u(this.id), rawId: b64u(this.id), type: 'public-key', response: { clientDataJSON: b64u(this.clientData('webauthn.create', options.challenge)), attestationObject: b64u(attestationObject), transports: ['internal'] } };
  }

  /** Answer to navigator.credentials.get(options). */
  get(options) {
    const clientDataJSON = this.clientData('webauthn.get', options.challenge);
    const authenticatorData = this.authData(0x05); // present, verified
    const signature = crypto.sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), this.keys.privateKey);
    return { id: b64u(this.id), rawId: b64u(this.id), type: 'public-key', response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authenticatorData), signature: b64u(signature) } };
  }
}

// ---------------------------------------------------------------- helpers

async function startApp(opts = {}) {
  const warnings = [];
  const log = { info() {}, warn: (m) => warnings.push(m), error() {} };
  const app = createApp({ dataDir: tmpDir(), port: 0, host: '127.0.0.1', adminPassword: PASS, noScheduler: true, cookieSecure: false, publicUrl: ORIGIN, log, ...opts });
  const { port } = await app.start();
  cleanup.push(() => app.stop());
  app.store.settings.networks.mainnet.enabled = false;
  /** A browser: keeps its cookie. `host` sets the Host header (fetch cannot). */
  const browser = (host = null) => {
    const jar = { cookie: '' };
    const call = (p, method = 'GET', body = undefined, headers = {}) => new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: {
        'content-type': 'application/json', 'x-bdxmon': '1',
        // Browsers always frame a body. Without a length a DELETE body is read as the start of a second request.
        ...(data === null ? {} : { 'content-length': Buffer.byteLength(data) }),
        ...(jar.cookie ? { cookie: jar.cookie } : {}), ...(host ? { host } : {}), ...headers,
      } }, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          const set = res.headers['set-cookie']?.[0];
          if (set) jar.cookie = /Max-Age=0/.test(set) ? '' : set.split(';')[0];
          let json = null;
          try { json = JSON.parse(text); } catch { /* not json */ }
          resolve({ status: res.statusCode, text, json });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
    call.jar = jar;
    call.login = async (password = PASS) => { assert.equal((await call('/api/login', 'POST', { password })).status, 200); return call; };
    return call;
  };
  /** Register `device` from a signed-in browser. */
  const register = async (admin, device, label) => {
    const o = await admin('/api/passkeys/register/options', 'POST', {});
    assert.equal(o.status, 200, o.text);
    return admin('/api/passkeys/register', 'POST', { token: o.json.token, response: device.create(o.json.options), label });
  };
  /** Sign in with `device` from a browser that has no session. */
  const signIn = async (anon, device) => {
    const o = await anon('/api/passkeys/login/options', 'POST', {});
    if (o.status !== 200) return o;
    return anon('/api/passkeys/login', 'POST', { token: o.json.token, response: device.get(o.json.options) });
  };
  return { app, port, browser, register, signIn, warnings };
}

// ---------------------------------------------------------------- tests

test('passkeys: register, sign out, sign in with the fingerprint, use the dashboard', async () => {
  const { app, browser, register, signIn, warnings } = await startApp();
  const admin = await browser().login();
  assert.deepEqual((await admin('/api/session')).json, { authenticated: true, passkeys: false, passkeysAvailable: true });
  assert.deepEqual((await admin('/api/passkeys')).json, { passkeys: [] });
  assert.equal((await browser()('/api/passkeys/login/options', 'POST', {})).status, 404, 'nothing registered yet');

  const phone = new Authenticator();
  const o = await admin('/api/passkeys/register/options', 'POST', {});
  assert.equal(o.status, 200, o.text);
  const { options, token } = o.json;
  assert.deepEqual([options.rp, options.user.name, options.attestation, options.authenticatorSelection.userVerification, options.excludeCredentials],
    [{ id: 'mon.example', name: 'Beldex Ops Monitor' }, 'admin', 'none', 'required', []]);
  assert.equal(Buffer.from(options.user.id, 'base64url').toString(), app.store.auth.passkeyUserId);
  assert.equal((await admin('/api/passkeys/register', 'POST', { token, response: phone.create(options), label: 'x'.repeat(61) })).status, 400, 'label too long');
  const before = Date.now();
  const r = await admin('/api/passkeys/register', 'POST', { token, response: phone.create(options), label: 'My phone' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.ok, r.json.passkey.id, r.json.passkey.label, r.json.passkey.createdAt >= before], [true, b64u(phone.id), 'My phone', true]);
  assert.deepEqual(Object.keys(r.json.passkey), ['id', 'label', 'createdAt']);
  assert.equal(app.store.events[0].message, 'Passkey added (My phone)');
  assert.deepEqual((await admin('/api/passkeys')).json, { passkeys: [{ id: b64u(phone.id), label: 'My phone', createdAt: r.json.passkey.createdAt, lastUsedAt: null }] });
  const stored = app.store.auth.passkeys[0];
  assert.deepEqual(Object.keys(stored), ['id', 'publicKey', 'alg', 'signCount', 'label', 'createdAt', 'lastUsedAt', 'transports']);
  assert.deepEqual([stored.alg, stored.signCount, stored.transports], [-7, 2, ['internal']]);
  // The same userId next time, and the registered key is excluded so a device is not added twice.
  const again = await admin('/api/passkeys/register/options', 'POST', {});
  assert.deepEqual([again.json.options.user.id, again.json.options.excludeCredentials], [options.user.id, [{ type: 'public-key', id: b64u(phone.id), transports: ['internal'] }]]);
  assert.equal((await admin('/api/passkeys/register', 'POST', { token: again.json.token, response: phone.create(again.json.options) })).status, 409, 'already registered');

  assert.equal((await admin('/api/logout', 'POST')).status, 200);
  assert.equal((await admin('/api/state')).status, 401);
  assert.deepEqual((await admin('/api/session')).json, { authenticated: false, passkeys: true, passkeysAvailable: true });

  const lo = await admin('/api/passkeys/login/options', 'POST', {});
  assert.equal(lo.status, 200, lo.text);
  assert.deepEqual([lo.json.options.rpId, lo.json.options.userVerification, lo.json.options.allowCredentials], ['mon.example', 'required', [{ type: 'public-key', id: b64u(phone.id), transports: ['internal'] }]]);
  const noHeader = await admin('/api/passkeys/login', 'POST', { token: lo.json.token, response: phone.get(lo.json.options) }, { 'x-bdxmon': '' });
  assert.equal(noHeader.status, 403, 'the CSRF header is required here too');
  const li = await admin('/api/passkeys/login', 'POST', { token: lo.json.token, response: phone.get(lo.json.options) });
  assert.deepEqual([li.status, li.json], [200, { ok: true, role: 'admin' }]);
  assert.match(admin.jar.cookie, /^bdxmon_session=v1\./);
  const state = await admin('/api/state');
  assert.deepEqual([state.status, state.json.role], [200, 'admin']);
  assert.ok(app.store.auth.passkeys[0].lastUsedAt >= before);
  assert.equal(app.store.auth.passkeys[0].signCount, phone.counter);
  assert.ok((await admin('/api/passkeys')).json.passkeys[0].lastUsedAt >= before);

  // Kept across a restart.
  app.store.flushConfig();
  assert.equal(JSON.parse(fs.readFileSync(app.store.configFile)).auth.passkeys[0].label, 'My phone');

  // Removed: the device no longer gets in.
  assert.equal((await admin('/api/passkeys/does-not-exist', 'DELETE')).status, 404);
  assert.deepEqual((await admin(`/api/passkeys/${b64u(phone.id)}`, 'DELETE')).json, { ok: true });
  assert.equal(app.store.events[0].message, 'Passkey removed (My phone)');
  assert.equal((await signIn(browser(), phone)).status, 404);
  assert.deepEqual((await browser()('/api/session')).json, { authenticated: false, passkeys: false, passkeysAvailable: true });
  assert.deepEqual(warnings.filter((w) => /passkey/.test(w)).length, 0, 'nothing above was a failure');
});

test('passkeys: every way a sign-in can be wrong ends in the same 401, with the reason only in the log', async () => {
  const { app, browser, register, signIn, warnings } = await startApp();
  const admin = await browser().login();
  const phone = new Authenticator();
  assert.equal((await register(admin, phone)).json.passkey.label, 'Passkey', 'default label');
  const reason = () => warnings.at(-1).replace(/^.*?: /, '');
  const anon = browser();
  const fresh = async () => (await anon('/api/passkeys/login/options', 'POST', {})).json;
  const attempt = async (make) => {
    const { options, token } = await fresh();
    const r = await anon('/api/passkeys/login', 'POST', make(options, token));
    assert.deepEqual([r.status, r.json, anon.jar.cookie], [401, FAILED, '']);
    app.auth.clearFailures('127.0.0.1');
    return reason();
  };

  // A token works once, whether the attempt succeeded or not.
  const first = await fresh();
  const good = { token: first.token, response: phone.get(first.options) };
  assert.equal((await anon('/api/passkeys/login', 'POST', good)).status, 200);
  anon.jar.cookie = '';
  assert.deepEqual((await anon('/api/passkeys/login', 'POST', good)).json, FAILED);
  assert.match(reason(), /already used challenge token/);
  assert.match(await attempt((options) => ({ token: 'made-up-token', response: phone.get(options) })), /challenge token/);
  assert.match(await attempt((options) => ({ response: phone.get(options) })), /challenge token/);
  // A token issued for registering cannot be spent on signing in.
  const reg = (await admin('/api/passkeys/register/options', 'POST', {})).json;
  assert.match(await attempt(() => ({ token: reg.token, response: phone.get(reg.options) })), /challenge token/);
  // ... nor the other way round.
  const lo = await fresh();
  assert.equal((await admin('/api/passkeys/register', 'POST', { token: lo.token, response: new Authenticator().create(lo.options) })).status, 400);

  // A device that was never registered, even with a valid signature of its own.
  const stranger = new Authenticator();
  assert.match(await attempt((options, token) => ({ token, response: stranger.get(options) })), /credential is not registered/);
  // The registered id with someone else's key.
  stranger.id = phone.id;
  assert.match(await attempt((options, token) => ({ token, response: stranger.get(options) })), /Invalid signature/);
  // The right key, asked on another site (phishing) or for another challenge.
  const phished = Object.assign(new Authenticator('https://mon.example.evil.test'), { id: phone.id, keys: phone.keys, counter: phone.counter });
  assert.match(await attempt((options, token) => ({ token, response: phished.get(options) })), /Origin not allowed|RP ID mismatch/);
  const other = await fresh();
  assert.match(await attempt((options, token) => ({ token, response: phone.get(other.options) })), /Challenge mismatch/);
  // A copy of the authenticator whose counter fell behind.
  const clone = Object.assign(new Authenticator(), { id: phone.id, keys: phone.keys, counter: 0 });
  assert.match(await attempt((options, token) => ({ token, response: clone.get(options) })), /cloned authenticator/);
  for (const response of [null, 'x', {}, { id: b64u(phone.id) }, { id: 5, type: 'public-key', response: {} }]) await attempt((options, token) => ({ token, response }));

  // The real device still works, and registration failures are answered without detail either.
  assert.equal((await signIn(anon, phone)).status, 200);
  const ro = (await admin('/api/passkeys/register/options', 'POST', {})).json;
  const bad = await admin('/api/passkeys/register', 'POST', { token: ro.token, response: new Authenticator('https://elsewhere.example').create(ro.options) });
  assert.deepEqual([bad.status, bad.json], [400, { error: 'This passkey could not be verified' }]);
  assert.equal((await admin('/api/passkeys/register', 'POST', { token: ro.token, response: new Authenticator().create(ro.options) })).status, 400, 'that token is spent');
  assert.equal(app.store.auth.passkeys.length, 1);
});

test('passkeys: failed attempts count against the same limit as wrong passwords', async () => {
  const { browser, register, signIn } = await startApp();
  const phone = new Authenticator();
  await register(await browser().login(), phone);
  const anon = browser();
  const stranger = new Authenticator();
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await signIn(anon, stranger)).status);
  for (let i = 0; i < 2; i++) codes.push((await anon('/api/login', 'POST', { password: 'wrong' })).status);
  assert.deepEqual(codes, Array(8).fill(401));
  assert.equal((await anon('/api/passkeys/login/options', 'POST', {})).status, 429);
  assert.equal((await anon('/api/passkeys/login', 'POST', { token: 'x', response: {} })).status, 429);
  assert.equal((await signIn(anon, phone)).status, 429, 'even the right device has to wait');
  assert.equal((await anon('/api/login', 'POST', { password: PASS })).status, 429);
});

test('passkeys: asking for sign-in challenges cannot push out a sign-in in progress, and made-up tokens are not held against anyone', async () => {
  const { app, browser, register, warnings } = await startApp();
  const phone = new Authenticator();
  await register(await browser().login(), phone);

  // The fingerprint prompt is on the user's screen...
  const user = browser();
  const mine = (await user('/api/passkeys/login/options', 'POST', {})).json;
  // ...while someone else asks for challenges as fast as they can. Before, 200 were kept and the
  // oldest dropped: the user's sign-in failed, and the failure was counted against the user.
  const flood = browser();
  for (let i = 0; i < 300; i++) assert.equal((await flood('/api/passkeys/login/options', 'POST', {})).status, 200);
  assert.equal(app.auth.attempts.size, 0);
  assert.deepEqual((await user('/api/passkeys/login', 'POST', { token: mine.token, response: phone.get(mine.options) })).json, { ok: true, role: 'admin' });

  // Tokens that were never issued, were changed, or were used already: refused like any failure...
  const anon = browser();
  const fresh = async () => (await anon('/api/passkeys/login/options', 'POST', {})).json;
  const { token, options } = await fresh();
  const [exp, challenge, mac] = token.split('.');
  assert.equal(challenge, options.challenge);
  const notOurs = ['made-up', `${exp}.${challenge}.${'A'.repeat(mac.length)}`, `${Number(exp) + 60000}.${challenge}.${mac}`, `${exp}.${'B'.repeat(challenge.length)}.${mac}`,
    `${exp}.${challenge}`, `${token}.x`, mine.token, '', null, 5, {}, ['x']];
  for (let round = 0; round < 2; round++) {
    for (const t of notOurs) {
      const r = await anon('/api/passkeys/login', 'POST', { token: t, response: phone.get(options) });
      assert.deepEqual([r.status, r.json], [401, FAILED], JSON.stringify(t));
    }
  }
  // ...but not counted: nobody tried a credential, and counting would let anyone lock the real user out.
  assert.equal(app.auth.attempts.size, 0);
  assert.ok(warnings.filter((w) => /unknown, expired or already used challenge token/.test(w)).length >= notOurs.length * 2, 'the reason is in the log');
  // The untouched token still works once; an attempt with a real token and the wrong device counts, as before.
  assert.equal((await anon('/api/passkeys/login', 'POST', { token, response: phone.get(options) })).status, 200);
  anon.jar.cookie = '';
  const next = await fresh();
  assert.equal((await anon('/api/passkeys/login', 'POST', { token: next.token, response: new Authenticator().get(next.options) })).status, 401);
  assert.equal(app.auth.attempts.get('127.0.0.1').count, 1);
});

test('passkeys: the site address comes from PUBLIC_URL, or from "localhost" — never from other request headers', async () => {
  // PUBLIC_URL set: whatever Host or Origin a request claims changes nothing.
  const fixed = await startApp();
  const spoof = fixed.browser('evil.test');
  await spoof.login();
  const o = await spoof('/api/passkeys/register/options', 'POST', {}, { origin: 'https://evil.test' });
  assert.equal(o.json.options.rp.id, 'mon.example');
  assert.equal((await spoof('/api/passkeys/register', 'POST', { token: o.json.token, response: new Authenticator('https://evil.test').create(o.json.options) })).status, 400);

  // No PUBLIC_URL: off, except on localhost.
  const { app, port, browser, register, signIn } = await startApp({ publicUrl: '' });
  for (const host of [null, 'mon.example', `192.168.1.5:${port}`, 'localhost.evil.test', 'localhost:99999999', 'evil.test:localhost', `[::1]:${port}`]) {
    const b = browser(host);
    assert.deepEqual((await b('/api/session')).json, { authenticated: false, passkeys: false, passkeysAvailable: false }, String(host));
    assert.deepEqual((await b('/api/passkeys/login/options', 'POST', {})).json, SETUP);
    assert.deepEqual((await b('/api/passkeys/login', 'POST', { token: 'x', response: {} })).json, SETUP);
    await b.login();
    const answers = [await b('/api/passkeys/register/options', 'POST', {}), await b('/api/passkeys/register', 'POST', { token: 'x', response: {} })];
    assert.deepEqual(answers.map((a) => [a.status, a.json]), [[400, SETUP], [400, SETUP]], String(host));
    assert.equal((await b('/api/passkeys')).status, 200, 'listing needs no site address');
  }
  const local = browser(`localhost:${port}`);
  assert.equal((await local('/api/session')).json.passkeysAvailable, true);
  await local.login();
  const laptop = new Authenticator(`http://localhost:${port}`);
  assert.equal((await register(local, laptop, 'Laptop')).status, 200);
  await local('/api/logout', 'POST');
  assert.equal((await signIn(local, laptop)).status, 200);
  assert.equal((await local('/api/state')).status, 200);
  // Registered for another port or site: refused.
  const elsewhere = Object.assign(new Authenticator(`http://localhost:${port + 1}`), { id: laptop.id, keys: laptop.keys, counter: laptop.counter });
  assert.equal((await signIn(browser(`localhost:${port}`), elsewhere)).status, 401);
  assert.equal(app.store.auth.passkeys.length, 1);
  // "localhost" with any other port is not this monitor. Before, the port in the Host header decided
  // which page's signature was expected, so the answer given to a page on another port was accepted
  // by whoever sent it on with that port in the header.
  for (const host of [`localhost:${port + 1}`, 'localhost', 'localhost:80', `LOCALHOST:${port + 1}`]) {
    const other = browser(host);
    assert.equal((await other('/api/session')).json.passkeysAvailable, false, host);
    assert.deepEqual((await other('/api/passkeys/login/options', 'POST', {})).json, SETUP, host);
    const o = (await browser(`localhost:${port}`)('/api/passkeys/login/options', 'POST', {})).json;
    const r = await other('/api/passkeys/login', 'POST', { token: o.token, response: elsewhere.get(o.options) });
    assert.deepEqual([r.status, r.json, other.jar.cookie], [400, SETUP, ''], host);
  }
  assert.equal((await signIn(browser(`LocalHost:${port}`), laptop)).status, 200, 'the real page still signs in');

  // An http PUBLIC_URL that is not localhost cannot have passkeys (browsers refuse them there).
  const plain = await startApp({ publicUrl: 'http://monitor.lan:8787' });
  assert.equal((await plain.browser(`localhost:${plain.port}`)('/api/session')).json.passkeysAvailable, false);
  // Nor can an address that is an IP: a passkey belongs to a domain name, and no browser makes one for a number.
  for (const publicUrl of ['https://10.1.2.3', 'https://[2001:db8::1]:8443', 'http://127.0.0.1:8787']) {
    const numeric = await startApp({ publicUrl });
    const b = await numeric.browser().login();
    assert.equal((await b('/api/session')).json.passkeysAvailable, false, publicUrl);
    assert.deepEqual((await b('/api/passkeys/register/options', 'POST', {})).json, SETUP, publicUrl);
  }
  assert.equal((await (await startApp({ publicUrl: 'http://localhost:8787' })).browser()('/api/session')).json.passkeysAvailable, true);
});

test('passkeys: read-only users cannot manage them, and they never leave the server', async () => {
  const { app, browser, register } = await startApp();
  const admin = await browser().login();
  const phone = new Authenticator();
  await register(admin, phone, 'Key-One');
  assert.equal((await admin('/api/viewer', 'POST', { password: 'viewer-pass-123' })).status, 200);
  const viewer = await browser().login('viewer-pass-123');
  for (const [p, method] of [['/api/passkeys', 'GET'], ['/api/passkeys/register/options', 'POST'], ['/api/passkeys/register', 'POST'], [`/api/passkeys/${b64u(phone.id)}`, 'DELETE']]) {
    assert.equal((await viewer(p, method, method === 'GET' ? undefined : {})).status, 403, `${method} ${p}`);
  }
  assert.equal(app.store.auth.passkeys.length, 1);
  assert.equal((await browser()('/api/passkeys')).status, 401);

  const backup = (await admin('/api/export', 'POST', { passphrase: 'a long passphrase' })).json;
  const outputs = {
    'viewer state': (await viewer('/api/state')).text, 'admin state': (await admin('/api/state')).text, export: (await admin('/api/export')).text,
    'backup contents': JSON.stringify(await decryptBackup(backup, 'a long passphrase')),
  };
  const { id, publicKey } = app.store.auth.passkeys[0];
  for (const [name, text] of Object.entries(outputs)) {
    for (const secret of [id, publicKey, app.store.auth.passkeyUserId, 'passkeyUserId', 'passkeys']) assert.ok(!text.includes(secret), `${name} contains ${secret}`);
  }
  // Its name is in the event log ("Passkey added"), which every signed-in user can read; nowhere else.
  for (const name of ['export', 'backup contents']) assert.ok(!outputs[name].includes('Key-One'), name);

  // At most 20.
  app.store.auth.passkeys = Array.from({ length: 20 }, (_, i) => ({ ...app.store.auth.passkeys[0], id: b64u(crypto.randomBytes(16)), label: `k${i}` }));
  const full = await admin('/api/passkeys/register/options', 'POST', {});
  assert.deepEqual([full.status, full.json], [400, { error: 'Too many passkeys (max 20) — remove one first' }]);
});
