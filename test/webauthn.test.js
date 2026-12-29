// Passkeys: CBOR decoder, COSE keys, registration and sign-in against a software authenticator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  b64u, decodeCbor, coseToKey, registrationOptions, verifyRegistration,
  authenticationOptions, verifyAuthentication, ChallengeStore, SignedChallenges,
} from '../src/webauthn.js';

const RP = 'monitor.example.com';
const ORIGIN = 'https://monitor.example.com';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const hex = (s) => Buffer.from(s.replace(/\s/g, ''), 'hex');
const cbor = (s) => decodeCbor(hex(s)).value;

// ---- tiny CBOR encoder (numbers, Buffers, strings, arrays, Maps, booleans, null) ----

function head(major, n) {
  const m = major << 5;
  if (n < 24) return Buffer.from([m | n]);
  if (n < 0x100) return Buffer.from([m | 24, n]);
  if (n < 0x10000) { const b = Buffer.alloc(3); b[0] = m | 25; b.writeUInt16BE(n, 1); return b; }
  if (n < 0x100000000) { const b = Buffer.alloc(5); b[0] = m | 26; b.writeUInt32BE(n, 1); return b; }
  const b = Buffer.alloc(9); b[0] = m | 27; b.writeBigUInt64BE(BigInt(n), 1); return b;
}

function enc(v) {
  if (v === false) return Buffer.from([0xf4]);
  if (v === true) return Buffer.from([0xf5]);
  if (v === null) return Buffer.from([0xf6]);
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(enc)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [enc(k), enc(x)])]);
  throw new Error('cannot encode');
}

// ---- software authenticator ----

const d = (s) => Buffer.from(s, 'base64url');
const KINDS = {
  ES256: {
    alg: -7,
    gen: () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }),
    cose: (j) => new Map([[1, 2], [3, -7], [-1, 1], [-2, d(j.x)], [-3, d(j.y)]]),
    sign: (key, data) => crypto.sign('sha256', data, key), // DER
  },
  RS256: {
    alg: -257,
    gen: () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }),
    cose: (j) => new Map([[1, 3], [3, -257], [-1, d(j.n)], [-2, d(j.e)]]),
    sign: (key, data) => crypto.sign('sha256', data, { key, padding: crypto.constants.RSA_PKCS1_PADDING }),
  },
  EdDSA: {
    alg: -8,
    gen: () => crypto.generateKeyPairSync('ed25519'),
    cose: (j) => new Map([[1, 1], [3, -8], [-1, 6], [-2, d(j.x)]]),
    sign: (key, data) => crypto.sign(null, data, key),
  },
};

const UP = 0x01, UV = 0x04, BE = 0x08, BS = 0x10, AT = 0x40, ED = 0x80;

class Authenticator {
  constructor(kind = 'ES256', keys = KINDS[kind].gen()) {
    this.kind = KINDS[kind];
    this.keys = keys;
    this.id = crypto.randomBytes(32);
    this.count = 0;
  }

  cose() { return this.kind.cose(this.keys.publicKey.export({ format: 'jwk' })); }

  authData({ rpId = RP, flags, count = this.count, id = this.id, cose = this.cose(), extensions, tail }) {
    const fixed = Buffer.alloc(5);
    fixed[0] = flags;
    fixed.writeUInt32BE(count, 1);
    const parts = [sha256(rpId), fixed];
    if (flags & AT) {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(id.length);
      parts.push(Buffer.alloc(16), len, id, Buffer.isBuffer(cose) ? cose : enc(cose));
    }
    if (extensions) parts.push(enc(extensions));
    if (tail) parts.push(tail);
    return Buffer.concat(parts);
  }

  clientData(type, challenge, client = {}) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false, ...client }));
  }

  /** navigator.credentials.create(), as JSON. `o` bends the result for the rejection tests. */
  create(challenge, o = {}) {
    const clientDataJSON = o.clientDataJSON ?? this.clientData('webauthn.create', challenge, o.client);
    const authData = o.authData ?? this.authData({ flags: UP | UV | AT, ...o });
    const att = o.attestationObject ?? enc(new Map([['fmt', o.fmt ?? 'none'], ['attStmt', o.attStmt ?? new Map()], ['authData', authData]]));
    const id = b64u.encode(o.responseId ?? o.id ?? this.id);
    return {
      id,
      rawId: id,
      type: 'public-key',
      response: {
        clientDataJSON: b64u.encode(clientDataJSON),
        attestationObject: b64u.encode(att),
        transports: ['internal', 'hybrid'],
      },
    };
  }

  /** navigator.credentials.get(), as JSON. */
  get(challenge, o = {}) {
    this.count = o.count ?? this.count + 1;
    const clientDataJSON = o.clientDataJSON ?? this.clientData('webauthn.get', challenge, o.client);
    const authData = this.authData({ flags: UP | UV, ...o, count: this.count });
    const signature = this.kind.sign(o.signWith ?? this.keys.privateKey, Buffer.concat([authData, sha256(clientDataJSON)]));
    const id = b64u.encode(this.id);
    return {
      id,
      rawId: id,
      type: 'public-key',
      response: {
        clientDataJSON: b64u.encode(clientDataJSON),
        authenticatorData: b64u.encode(authData),
        signature: b64u.encode(signature),
        userHandle: b64u.encode('owner'),
      },
    };
  }
}

const regOpts = () => registrationOptions({ rpId: RP, rpName: 'Beldex Ops Monitor', userId: 'owner', userName: 'admin' });
const expected = (challenge, over = {}) => ({ expectedChallenge: challenge, expectedOrigins: [ORIGIN], rpId: RP, ...over });

/** Register `auth`; returns the stored credential record. */
function register(auth, o = {}, over = {}) {
  const { challenge } = regOpts();
  return verifyRegistration({ response: auth.create(challenge, o), ...expected(challenge, over) });
}

/** One sign-in with `auth` against `credential`. */
function signIn(auth, credential, o = {}, over = {}, mutate = null) {
  const { challenge } = authenticationOptions({ rpId: RP, allowCredentialIds: [b64u.encode(auth.id)] });
  const response = auth.get(challenge, o);
  if (mutate) mutate(response.response, response);
  return verifyAuthentication({ response, credential, ...expected(challenge, over) });
}

const es = new Authenticator('ES256');
const esCred = register(es);
const flip = (b64, at) => { const b = b64u.decode(b64); b[at < 0 ? b.length + at : at] ^= 1; return b64u.encode(b); };

// ---- base64url ----

test('b64u: round trip and strict decoding', () => {
  const buf = crypto.randomBytes(33);
  assert.deepEqual(b64u.decode(b64u.encode(buf)), buf);
  assert.equal(b64u.encode(Buffer.from([0xfb, 0xff])), '-_8');
  assert.deepEqual(b64u.decode(''), Buffer.alloc(0));
  for (const bad of ['-_8=', '+/8', 'a b', 'a', 'AB', 'YQ==', 'aGk\n', undefined, null, 5, {}, ['YQ']]) {
    assert.throws(() => b64u.decode(bad), /Not a base64url string/, String(bad));
  }
});

// ---- CBOR ----

test('decodeCbor: RFC 8949 Appendix A vectors', () => {
  const ints = [
    ['00', 0], ['01', 1], ['0a', 10], ['17', 23], ['1818', 24], ['1819', 25], ['1864', 100], ['1903e8', 1000],
    ['1a000f4240', 1000000], ['1b000000e8d4a51000', 1000000000000],
    ['20', -1], ['29', -10], ['3863', -100], ['3903e7', -1000],
  ];
  for (const [h, v] of ints) assert.equal(cbor(h), v, h);
  assert.equal(cbor('f4'), false);
  assert.equal(cbor('f5'), true);
  assert.equal(cbor('f6'), null);
  assert.deepEqual(cbor('40'), Buffer.alloc(0));
  assert.deepEqual(cbor('4401020304'), Buffer.from([1, 2, 3, 4]));
  const texts = [['60', ''], ['6161', 'a'], ['6449455446', 'IETF'], ['62225c', '"\\'], ['62c3bc', '\u00fc'], ['63e6b0b4', '\u6c34'], ['64f0908591', '\ud800\udd51']];
  for (const [h, v] of texts) assert.equal(cbor(h), v, h);
  assert.deepEqual(cbor('80'), []);
  assert.deepEqual(cbor('83010203'), [1, 2, 3]);
  assert.deepEqual(cbor('8301820203820405'), [1, [2, 3], [4, 5]]);
  assert.deepEqual(cbor('98190102030405060708090a0b0c0d0e0f101112131415161718181819'), Array.from({ length: 25 }, (_, i) => i + 1));
  assert.deepEqual(cbor('a0'), new Map());
  assert.deepEqual(cbor('a201020304'), new Map([[1, 2], [3, 4]]));
  assert.deepEqual(cbor('a26161016162820203'), new Map([['a', 1], ['b', [2, 3]]]));
  assert.deepEqual(cbor('826161a161626163'), ['a', new Map([['b', 'c']])]);
  assert.deepEqual(cbor('a56161614161626142616361436164614461656145'), new Map([['a', 'A'], ['b', 'B'], ['c', 'C'], ['d', 'D'], ['e', 'E']]));
});

test('decodeCbor: reports the length used and leaves what follows', () => {
  assert.deepEqual(decodeCbor(hex('83010203 ff00')), { value: [1, 2, 3], length: 4 });
  assert.deepEqual(decodeCbor(new Uint8Array([0x18, 0x64])), { value: 100, length: 2 });
  // A view into a larger buffer is read from its own start.
  assert.deepEqual(decodeCbor(hex('ffff 6161 ff').subarray(2)), { value: 'a', length: 2 });
  // Byte strings are copies, not views of the input.
  const input = hex('4401020304');
  const out = decodeCbor(input).value;
  input[1] = 9;
  assert.deepEqual(out, Buffer.from([1, 2, 3, 4]));
});

test('decodeCbor: rejects what it does not support', () => {
  const bad = [
    // Appendix A: integers past 2^53, bignums, floats, undefined, other simple values, tags
    ['1bffffffffffffffff', /integer too large/], ['3bffffffffffffffff', /integer too large/], ['1b0020000000000000', /integer too large/],
    ['3b001fffffffffffff', /integer too large/],
    ['c249010000000000000000', /tags/], ['c11a514b67b0', /tags/], ['d74401020304', /tags/], ['d818456449455446', /tags/],
    ['f90000', /simple value or float/], ['f93c00', /simple value or float/], ['fa47c35000', /simple value or float/], ['fb3ff199999999999a', /simple value or float/],
    ['f7', /simple value or float/], ['f0', /simple value or float/], ['f8ff', /simple value or float/],
    // Appendix A: indefinite lengths
    ['5f42010243030405ff', /indefinite/], ['7f657374726561646d696e67ff', /indefinite/], ['9fff', /indefinite/],
    ['9f018202039f0405ffff', /indefinite/], ['83018202039f0405ff', /indefinite/], ['bf61610161629f0203ffff', /indefinite/],
    ['826161bf61626163ff', /indefinite/], ['ff', /indefinite/],
    // reserved additional information
    ['1c', /reserved/], ['5d', /reserved/], ['9e', /reserved/],
    // truncated
    ['', /truncated/], ['18', /truncated/], ['19ff', /truncated/], ['1a000f42', /truncated/], ['1b000000e8d4a510', /truncated/],
    ['44010203', /truncated/], ['62c3', /truncated/], ['8301', /truncated/], ['a20102', /truncated/], ['a16161', /truncated/],
    ['9affffffff', /truncated/], ['bb001fffffffffffff', /truncated/], ['5a7fffffff', /truncated/],
    // strings and maps
    ['62c328', /UTF-8/], ['61ff', /UTF-8/], ['63eda080', /UTF-8/],
    ['a2010201 03', /duplicate map key/], ['a2616101616102', /duplicate map key/],
    ['a1410102', /unsupported map key/], ['a1800102', /unsupported map key/], ['a1f501', /unsupported map key/], ['a1a00102', /unsupported map key/],
  ];
  for (const [h, re] of bad) assert.throws(() => decodeCbor(hex(h)), re, h);
  for (const v of ['00', [0], null, undefined, new ArrayBuffer(1)]) assert.throws(() => decodeCbor(v), /not a buffer/);
});

test('decodeCbor: nesting and size limits', () => {
  const nested = (n) => Buffer.concat([Buffer.alloc(n, 0x81), Buffer.from([0x01])]);
  let v = decodeCbor(nested(8)).value;
  for (let i = 0; i < 8; i++) v = v[0];
  assert.equal(v, 1);
  assert.throws(() => decodeCbor(nested(9)), /nested too deep/);
  assert.throws(() => decodeCbor(Buffer.concat([Buffer.alloc(9, 0xa1), Buffer.from([0x01])])), /nested too deep|map key/);
  assert.throws(() => decodeCbor(enc(new Map([[1, new Map([[1, new Map([[1, new Map([[1, new Map([[1, new Map([[1, new Map([[1, new Map([[1, new Map([[1, 1]])]])]])]])]])]])]])]])]]))), /nested too deep/);
  const big = Buffer.alloc(64 * 1024);
  assert.equal(decodeCbor(enc(big.subarray(0, big.length - 3))).value.length, big.length - 3); // exactly 64 KiB of input
  assert.throws(() => decodeCbor(enc(big)), /input too large/);
  assert.throws(() => decodeCbor(Buffer.alloc(64 * 1024 + 1)), /input too large/);
});

// ---- COSE keys ----

test('coseToKey: ES256, RS256 and EdDSA keys verify what their private key signed', () => {
  for (const kind of Object.keys(KINDS)) {
    const a = new Authenticator(kind);
    const { alg, key, spki } = coseToKey(decodeCbor(enc(a.cose())).value);
    assert.equal(alg, KINDS[kind].alg);
    assert.equal(spki, b64u.encode(a.keys.publicKey.export({ type: 'spki', format: 'der' })), kind);
    assert.equal(key.type, 'public');
    const data = crypto.randomBytes(40);
    const opts = kind === 'RS256' ? { key, padding: crypto.constants.RSA_PKCS1_PADDING } : key;
    assert.equal(crypto.verify(kind === 'EdDSA' ? null : 'sha256', data, opts, KINDS[kind].sign(a.keys.privateKey, data)), true, kind);
  }
});

test('coseToKey: an Ed25519 key of small order is refused, whatever the platform would do with it', () => {
  const neutral = hex('01' + '00'.repeat(31));
  // Why the check exists: with R = the neutral element and S = 0, some OpenSSL builds accept this "signature"
  // for every message (Node 18 to 24.15 do), others refuse it (Node 24.24 does). The module must not depend
  // on which one it runs on, so nothing here asserts what the platform answers.
  let platform = 'refuses to import the key';
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64u.encode(neutral) }, format: 'jwk' });
    platform = crypto.verify(null, Buffer.from('anything'), key, Buffer.concat([neutral, Buffer.alloc(32)])) ? 'accepts the forgery' : 'rejects the forgery';
  } catch { /* stays "refuses to import" */ }
  assert.match(platform, /^(accepts|rejects|refuses)/);
  assert.throws(() => coseToKey(new Map([[1, 1], [3, -8], [-1, 6], [-2, neutral]])), /Invalid public key/);
  // The same key in the store is refused at sign-in as well. (SubjectPublicKeyInfo for Ed25519 is a fixed
  // 12-byte prefix plus the key, so this does not need the platform to import it.)
  const spki = Buffer.concat([hex('302a300506032b6570032100'), neutral]);
  const stored = { publicKey: b64u.encode(spki), alg: -8, signCount: 0 };
  assert.throws(() => signIn(new Authenticator('EdDSA'), stored), /Invalid (stored )?public key/);
  // Ordinary keys pass.
  for (let i = 0; i < 20; i++) assert.equal(coseToKey(new Authenticator('EdDSA').cose()).alg, -8);
});

test('coseToKey: rejects unsupported, mismatched, malformed and weak keys', () => {
  const ec = es.cose();
  const rsa = new Authenticator('RS256').cose();
  const ed = new Authenticator('EdDSA').cose();
  const withv = (m, k, v) => { const c = new Map(m); if (v === undefined) c.delete(k); else c.set(k, v); return c; };
  const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey.export({ format: 'jwk' });
  const bad = [
    ['not a map', { 1: 2, 3: -7 }, /not a map/],
    ['null', null, /not a map/],
    ['no alg', withv(ec, 3), /Unsupported public key algorithm/],
    ['ES384', new Map([[1, 2], [3, -35], [-1, 2], [-2, d(p384.x)], [-3, d(p384.y)]]), /Unsupported public key algorithm/],
    ['ES256 on P-384', new Map([[1, 2], [3, -7], [-1, 2], [-2, d(p384.x)], [-3, d(p384.y)]]), /Unsupported public key algorithm/],
    ['ES256K', withv(withv(ec, 3, -47), -1, 8), /Unsupported public key algorithm/],
    ['PS256', withv(rsa, 3, -37), /Unsupported public key algorithm/],
    ['RS1', withv(rsa, 3, -65535), /Unsupported public key algorithm/],
    ['RSA key called ES256', withv(rsa, 3, -7), /Unsupported public key algorithm/],
    ['EC key called RS256', withv(ec, 3, -257), /Unsupported public key algorithm/],
    ['EC key called EdDSA', withv(ec, 3, -8), /Unsupported public key algorithm/],
    ['Ed448', withv(ed, -1, 7), /Unsupported public key algorithm/],
    ['X25519', withv(ed, -1, 4), /Unsupported public key algorithm/],
    ['alg as text', withv(ec, 3, 'ES256'), /Unsupported public key algorithm/],
    ['EC private key', withv(ec, -4, Buffer.alloc(32, 1)), /Unsupported public key algorithm/],
    ['OKP private key', withv(ed, -4, Buffer.alloc(32, 1)), /Unsupported public key algorithm/],
    ['RSA private key', withv(rsa, -3, Buffer.alloc(256, 1)), /Unsupported public key algorithm/],
    ['short x', withv(ec, -2, ec.get(-2).subarray(1)), /Invalid COSE key parameter/],
    ['long y', withv(ec, -3, Buffer.concat([Buffer.alloc(1), ec.get(-3)])), /Invalid COSE key parameter/],
    ['missing y', withv(ec, -3), /Invalid COSE key parameter/],
    ['x as text', withv(ec, -2, 'x'.repeat(32)), /Invalid COSE key parameter/],
    ['point not on the curve', withv(ec, -3, Buffer.alloc(32, 7)), /Invalid public key/],
    ['short Ed25519 key', withv(ed, -2, Buffer.alloc(31, 1)), /Invalid COSE key parameter/],
    // Ed25519 points of small order: anyone can "sign" for these.
    ['Ed25519 neutral element', withv(ed, -2, hex('01' + '00'.repeat(31))), /Invalid public key/],
    ['Ed25519 neutral element, sign bit set', withv(ed, -2, hex('01' + '00'.repeat(30) + '80')), /Invalid public key/],
    ['Ed25519 point of order 2', withv(ed, -2, hex('ec' + 'ff'.repeat(30) + '7f')), /Invalid public key/],
    ['Ed25519 point of order 4', withv(ed, -2, Buffer.alloc(32)), /Invalid public key/],
    ['Ed25519 point of order 4, sign bit set', withv(ed, -2, hex('00'.repeat(31) + '80')), /Invalid public key/],
    ['Ed25519 point of order 8', withv(ed, -2, hex('26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05')), /Invalid public key/],
    ['Ed25519 point of order 8, sign bit set', withv(ed, -2, hex('26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85')), /Invalid public key/],
    ['Ed25519 other point of order 8', withv(ed, -2, hex('c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a')), /Invalid public key/],
    ['Ed25519 y = p', withv(ed, -2, hex('ed' + 'ff'.repeat(30) + '7f')), /Invalid public key/],
    ['Ed25519 y = p + 1', withv(ed, -2, hex('ee' + 'ff'.repeat(30) + '7f')), /Invalid public key/],
    ['Ed25519 y = 2^255 - 1', withv(ed, -2, hex('ff'.repeat(31) + '7f')), /Invalid public key/],
    ['missing modulus', withv(rsa, -1), /Invalid COSE key parameter/],
    ['oversized modulus', withv(rsa, -1, Buffer.alloc(1025, 0xff)), /Invalid COSE key parameter/],
    ['oversized exponent', withv(rsa, -2, Buffer.alloc(5, 1)), /Invalid COSE key parameter/],
    ['RSA exponent 3', withv(rsa, -2, Buffer.from([3])), /Unsupported public key/],
    ['RSA exponent 1', withv(rsa, -2, Buffer.from([1])), /Unsupported public key|Invalid public key/],
    ['RSA even exponent', withv(rsa, -2, Buffer.from([1, 0, 2])), /Unsupported public key|Invalid public key/],
    ['RSA-1024', KINDS.RS256.cose(crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' })), /RSA key too small/],
    ['RSA-2048 padded from 1024', withv(rsa, -1, Buffer.concat([Buffer.alloc(128), rsa.get(-1).subarray(128)])), /RSA key too small/],
  ];
  for (const [name, cose, re] of bad) assert.throws(() => coseToKey(cose), re, name);
});

// ---- options ----

test('registrationOptions: JSON-serialisable creation options', () => {
  const ids = [b64u.encode(crypto.randomBytes(16)), b64u.encode(crypto.randomBytes(32))];
  const { options, challenge } = registrationOptions({
    rpId: RP, rpName: 'Beldex Ops Monitor', userId: Buffer.from([1, 2, 3]), userName: 'admin',
    excludeCredentialIds: [ids[0], { id: ids[1], transports: ['internal', 'internal', 'BAD ONE', 7] }],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(options)), options);
  assert.equal(options.challenge, challenge);
  assert.equal(b64u.decode(challenge).length, 32);
  assert.deepEqual(options.rp, { id: RP, name: 'Beldex Ops Monitor' });
  assert.deepEqual(options.user, { id: 'AQID', name: 'admin', displayName: 'admin' });
  assert.deepEqual(options.pubKeyCredParams, [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }]);
  assert.deepEqual(options.authenticatorSelection, { residentKey: 'preferred', userVerification: 'required' });
  assert.equal(options.attestation, 'none');
  assert.equal(options.timeout, 60000);
  assert.deepEqual(options.excludeCredentials, [{ type: 'public-key', id: ids[0] }, { type: 'public-key', id: ids[1], transports: ['internal'] }]);
  assert.equal(regOpts().options.user.id, b64u.encode('owner'));
  assert.deepEqual(regOpts().options.excludeCredentials, []);
  assert.notEqual(regOpts().challenge, regOpts().challenge);

  const base = { rpId: RP, rpName: 'x', userId: 'owner', userName: 'admin' };
  assert.throws(() => registrationOptions(), /Missing userId/);
  assert.throws(() => registrationOptions({ ...base, userId: 7 }), /Missing userId/);
  assert.throws(() => registrationOptions({ ...base, userId: '' }), /1 to 64 bytes/);
  assert.throws(() => registrationOptions({ ...base, userId: 'x'.repeat(65) }), /1 to 64 bytes/);
  assert.throws(() => registrationOptions({ ...base, rpId: '' }), /Missing rpId/);
  assert.throws(() => registrationOptions({ ...base, rpName: undefined }), /Missing rpName/);
  assert.throws(() => registrationOptions({ ...base, userName: null }), /Missing userName/);
  assert.throws(() => registrationOptions({ ...base, excludeCredentialIds: ['not base64!'] }), /base64url/);
  assert.throws(() => registrationOptions({ ...base, excludeCredentialIds: [''] }), /Invalid credential id/);
  assert.throws(() => registrationOptions({ ...base, excludeCredentialIds: [null] }), /Invalid credential id/);
});

test('authenticationOptions: JSON-serialisable request options', () => {
  const id = b64u.encode(crypto.randomBytes(20));
  const { options, challenge } = authenticationOptions({ rpId: RP, allowCredentialIds: [id] });
  assert.deepEqual(JSON.parse(JSON.stringify(options)), options);
  assert.deepEqual(options, { challenge, rpId: RP, timeout: 60000, userVerification: 'required', allowCredentials: [{ type: 'public-key', id }] });
  assert.equal(b64u.decode(challenge).length, 32);
  assert.deepEqual(authenticationOptions({ rpId: RP }).options.allowCredentials, []);
  assert.notEqual(authenticationOptions({ rpId: RP }).challenge, challenge);
  assert.throws(() => authenticationOptions(), /Missing rpId/);
  assert.throws(() => authenticationOptions({ rpId: RP, allowCredentialIds: ['a'] }), /base64url/);
});

// ---- round trips ----

for (const kind of Object.keys(KINDS)) {
  test(`${kind}: register, then sign in repeatedly`, () => {
    const auth = new Authenticator(kind);
    const cred = register(auth);
    assert.deepEqual(cred, {
      credentialId: b64u.encode(auth.id),
      publicKey: b64u.encode(auth.keys.publicKey.export({ type: 'spki', format: 'der' })),
      alg: KINDS[kind].alg,
      signCount: 0,
      transports: ['internal', 'hybrid'],
      backedUp: false,
      userVerified: true,
    });
    // A 'none' attestation of an ES256 key with a 32-byte id starts the same way from every browser.
    if (kind === 'ES256') assert.ok(auth.create(regOpts().challenge).response.attestationObject.startsWith('o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YVik'));
    const stored = JSON.parse(JSON.stringify(cred)); // as it comes back from the config file
    for (const n of [1, 2, 3]) {
      const res = signIn(auth, stored);
      assert.deepEqual(res, { signCount: n, userVerified: true, backedUp: false });
      stored.signCount = res.signCount;
    }
    // Another authenticator of the same kind cannot sign in as this one.
    const other = new Authenticator(kind);
    other.id = auth.id;
    other.count = 10;
    assert.throws(() => signIn(other, stored), /Invalid signature/);
  });
}

test('registration: flags, backup state, extensions and transports are reported', () => {
  const synced = register(new Authenticator(), { flags: UP | UV | AT | BE | BS, count: 7 });
  assert.equal(synced.backedUp, true);
  assert.equal(synced.signCount, 7);
  assert.equal(register(new Authenticator(), { flags: UP | UV | AT | BE }).backedUp, false);
  // Unsolicited extension output is allowed and ignored.
  const ext = register(new Authenticator(), { flags: UP | UV | AT | ED, extensions: new Map([['credProtect', 2]]) });
  assert.equal(ext.userVerified, true);
  // Without user verification, only when the caller does not require it.
  const a = new Authenticator();
  assert.equal(register(a, { flags: UP | AT }, { requireUserVerification: false }).userVerified, false);
  // One-byte and 1023-byte credential ids are the limits.
  for (const len of [1, 1023]) {
    const auth = new Authenticator();
    auth.id = crypto.randomBytes(len);
    assert.equal(register(auth).credentialId, b64u.encode(auth.id));
  }
  // Transports are a hint: unknown shapes are dropped, not fatal.
  const { challenge } = regOpts();
  const response = es.create(challenge);
  response.response.transports = ['usb', 'usb', 'NFC', 5, 'x'.repeat(40), 'smart-card'];
  assert.deepEqual(verifyRegistration({ response, ...expected(challenge) }).transports, ['usb', 'smart-card']);
  delete response.response.transports;
  assert.deepEqual(verifyRegistration({ response, ...expected(challenge) }).transports, []);
  // rawId is optional, several allowed origins and a single origin string work.
  delete response.rawId;
  assert.equal(verifyRegistration({ response, ...expected(challenge, { expectedOrigins: ['https://other.example', ORIGIN] }) }).alg, -7);
  assert.equal(verifyRegistration({ response, ...expected(challenge, { expectedOrigins: ORIGIN }) }).alg, -7);
});

test('registration: the attestation statement is accepted but never trusted', () => {
  const a = new Authenticator();
  const { challenge } = regOpts();
  const clientDataJSON = a.clientData('webauthn.create', challenge);
  const authData = a.authData({ flags: UP | UV | AT });
  const sig = crypto.sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), a.keys.privateKey);
  // packed self-attestation
  const self = a.create(challenge, { clientDataJSON, authData, fmt: 'packed', attStmt: new Map([['alg', -7], ['sig', sig]]) });
  assert.equal(verifyRegistration({ response: self, ...expected(challenge) }).credentialId, b64u.encode(a.id));
  // A statement that proves nothing gives the same result: it is not looked at.
  for (const [fmt, attStmt] of [
    ['packed', new Map([['alg', -7], ['sig', Buffer.alloc(70, 1)], ['x5c', [Buffer.alloc(300, 2)]]])],
    ['apple', new Map([['x5c', [Buffer.alloc(10)]]])],
    ['tpm', new Map([['ver', '2.0']])],
    ['fido-u2f', new Map()],
  ]) {
    const res = verifyRegistration({ response: a.create(challenge, { fmt, attStmt }), ...expected(challenge) });
    assert.equal(res.publicKey, b64u.encode(a.keys.publicKey.export({ type: 'spki', format: 'der' })), fmt);
  }
});

// ---- registration: every rejection ----

test('registration: rejections', () => {
  const rsa1024 = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' });
  const other = b64u.encode(crypto.randomBytes(32));
  const att = (m) => ({ attestationObject: enc(m) });
  const good = () => es.authData({ flags: UP | UV | AT });
  const cases = [
    // [name, authenticator overrides, verifier overrides, error]
    ['wrong challenge', { client: { challenge: other } }, {}, /Challenge mismatch/],
    ['challenge of another length', { client: { challenge: 'AAAA' } }, {}, /Challenge mismatch/],
    ['challenge not a string', { client: { challenge: 12345 } }, {}, /Challenge mismatch/],
    ['missing challenge', { client: { challenge: undefined } }, {}, /Challenge mismatch/],
    ['wrong origin', { client: { origin: 'https://evil.example' } }, {}, /Origin not allowed/],
    ['origin differing in port', { client: { origin: `${ORIGIN}:8443` } }, {}, /Origin not allowed/],
    ['origin differing in scheme', { client: { origin: 'http://monitor.example.com' } }, {}, /Origin not allowed/],
    ['origin differing in case', { client: { origin: 'https://Monitor.example.com' } }, {}, /Origin not allowed/],
    ['origin with a trailing slash', { client: { origin: `${ORIGIN}/` } }, {}, /Origin not allowed/],
    ['origin that only starts like ours', { client: { origin: `${ORIGIN}.evil.example` } }, {}, /Origin not allowed/],
    ['origin as an array', { client: { origin: [ORIGIN] } }, {}, /Origin not allowed/],
    ['wrong type', { client: { type: 'webauthn.get' } }, {}, /Wrong ceremony type/],
    ['cross-origin', { client: { crossOrigin: true } }, {}, /Cross-origin/],
    ['cross-origin as text', { client: { crossOrigin: 'true' } }, {}, /Cross-origin/],
    ['top origin set', { client: { topOrigin: 'https://evil.example' } }, {}, /Cross-origin/],
    ['token binding in use', { client: { tokenBinding: { status: 'present', id: 'AAAA' } } }, {}, /Token binding/],
    ['clientDataJSON not JSON', { clientDataJSON: Buffer.from('{"type":') }, {}, /Malformed clientDataJSON/],
    ['clientDataJSON not UTF-8', { clientDataJSON: Buffer.from([0x7b, 0xff, 0x7d]) }, {}, /Malformed clientDataJSON/],
    ['clientDataJSON an array', { clientDataJSON: Buffer.from('[]') }, {}, /Malformed clientDataJSON/],
    ['clientDataJSON null', { clientDataJSON: Buffer.from('null') }, {}, /Malformed clientDataJSON/],
    ['clientDataJSON too large', { clientDataJSON: Buffer.from(JSON.stringify({ pad: 'x'.repeat(9000) })) }, {}, /Invalid clientDataJSON/],
    ['wrong rpId in authenticator data', { rpId: 'evil.example' }, {}, /RP ID mismatch/],
    ['wrong rpId expected', {}, { rpId: 'other.example.com' }, /RP ID mismatch/],
    ['wrong challenge expected', {}, { expectedChallenge: other }, /Challenge mismatch/],
    ['wrong origin expected', {}, { expectedOrigins: ['https://other.example'] }, /Origin not allowed/],
    ['no challenge expected', {}, { expectedChallenge: undefined }, /Missing expected challenge/],
    ['short challenge expected', { client: { challenge: 'AAAA' } }, { expectedChallenge: 'AAAA' }, /Missing expected challenge/],
    ['no origins expected', {}, { expectedOrigins: [] }, /Missing expected origins/],
    ['origins missing', {}, { expectedOrigins: undefined }, /Missing expected origins/],
    ['origin undefined on both sides', { client: { origin: undefined } }, { expectedOrigins: [undefined] }, /Missing expected origins/],
    ['no rpId expected', {}, { rpId: '' }, /Missing rpId/],
    ['missing UP', { flags: UV | AT }, {}, /User presence required/],
    ['missing UV', { flags: UP | AT }, {}, /User verification required/],
    ['backed up but not eligible', { flags: UP | UV | AT | BS }, {}, /Invalid backup flags/],
    ['no attested credential data', { flags: UP | UV }, {}, /Missing attested credential data/],
    ['AT flag without the data', { authData: es.authData({ flags: UP | UV }).fill(UP | UV | AT, 32, 33) }, {}, /Attested credential data truncated/],
    ['credential id of length 0', { id: Buffer.alloc(0), responseId: es.id }, {}, /Invalid credential id length/],
    ['credential id of length 1024', { id: Buffer.alloc(1024, 1), responseId: es.id }, {}, /Invalid credential id length/],
    ['credential id cut short', { authData: good().subarray(0, 37 + 18 + 10) }, {}, /Attested credential data truncated/],
    ['credential id differs from the response id', { responseId: crypto.randomBytes(32) }, {}, /Credential id mismatch/],
    ['public key cut short', { authData: good().subarray(0, good().length - 5) }, {}, /CBOR: truncated/],
    ['public key missing', { authData: good().subarray(0, 37 + 18 + 32) }, {}, /CBOR: truncated/],
    ['public key not a map', { cose: enc([1, 2, 3]) }, {}, /COSE key is not a map/],
    ['public key with indefinite length', { cose: Buffer.concat([Buffer.from([0xbf]), enc(es.cose()).subarray(1), Buffer.from([0xff])]) }, {}, /indefinite/],
    ['unsupported algorithm', { cose: new Map([...es.cose(), [3, -36]]) }, {}, /Unsupported public key algorithm/],
    ['weak RSA key', { cose: KINDS.RS256.cose(rsa1024) }, {}, /RSA key too small/],
    ['trailing bytes in authenticator data', { tail: Buffer.from([0]) }, {}, /Trailing bytes in authenticator data/],
    ['extension data without the ED flag', { extensions: new Map([['x', 1]]) }, {}, /Trailing bytes in authenticator data/],
    ['ED flag without extension data', { flags: UP | UV | AT | ED }, {}, /CBOR: truncated/],
    ['extension data not a map', { flags: UP | UV | AT | ED, extensions: [1] }, {}, /Malformed extension data/],
    ['trailing bytes after extension data', { flags: UP | UV | AT | ED, extensions: new Map(), tail: Buffer.from([0]) }, {}, /Trailing bytes in authenticator data/],
    ['authenticator data too short', { authData: good().subarray(0, 36) }, {}, /Authenticator data too short/],
    ['fmt none with a statement', { attStmt: new Map([['sig', Buffer.alloc(8)]]) }, {}, /Malformed attestation statement/],
    ['fmt not text', { fmt: 5 }, {}, /Malformed attestation object/],
    ['fmt empty', att(new Map([['fmt', ''], ['attStmt', new Map()], ['authData', good()]])), {}, /Malformed attestation object/],
    ['fmt too long', { fmt: 'x'.repeat(33) }, {}, /Malformed attestation object/],
    ['attStmt not a map', att(new Map([['fmt', 'none'], ['attStmt', []], ['authData', good()]])), {}, /Malformed attestation object/],
    ['attStmt missing', att(new Map([['fmt', 'none'], ['authData', good()]])), {}, /Malformed attestation object/],
    ['authData missing', att(new Map([['fmt', 'none'], ['attStmt', new Map()]])), {}, /Malformed attestation object/],
    ['authData as text', att(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', 'abc']])), {}, /Malformed attestation object/],
    ['attestation object an array', att(['none', new Map(), good()]), {}, /Malformed attestation object/],
    ['attestation object truncated', { attestationObject: enc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', good()]])).subarray(0, 60) }, {}, /CBOR: truncated/],
    ['attestation object with trailing bytes', { attestationObject: Buffer.concat([enc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', good()]])), Buffer.from([0])]) }, {}, /Trailing bytes in attestation object/],
    ['attestation object of indefinite length', { attestationObject: Buffer.concat([Buffer.from([0xbf]), enc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', good()]])).subarray(1), Buffer.from([0xff])]) }, {}, /indefinite/],
    ['attestation object with a tag', { attestationObject: Buffer.concat([Buffer.from([0xc0]), enc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', good()]]))]) }, {}, /tags/],
    ['attestation object with a duplicate key', { attestationObject: Buffer.concat([Buffer.from([0xa4]), enc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', good()]])).subarray(1), enc('fmt'), enc('packed')]) }, {}, /duplicate map key/],
    ['oversized attestation object', { attestationObject: enc(new Map([['fmt', 'packed'], ['attStmt', new Map([['x5c', [Buffer.alloc(70000)]]])], ['authData', good()]])) }, {}, /Invalid attestationObject/],
    ['attestation statement nested too deep', { fmt: 'packed', attStmt: new Map([['a', [[[[[[[[1]]]]]]]]]]) }, {}, /nested too deep/],
  ];
  for (const [name, o, over, re] of cases) assert.throws(() => register(es, o, over), re, name);
});

test('registration: malformed credential envelopes', () => {
  const { challenge } = regOpts();
  const good = () => es.create(challenge);
  const edit = (f) => { const r = good(); f(r); return r; };
  assert.equal(verifyRegistration({ response: good(), ...expected(challenge) }).alg, -7);
  const cases = [
    [undefined, /Malformed credential/],
    [null, /Malformed credential/],
    ['{}', /Malformed credential/],
    [{}, /Malformed credential/],
    [edit((r) => { r.response = 'x'; }), /Malformed credential/],
    [edit((r) => { r.type = 'password'; }), /Wrong credential type/],
    [edit((r) => { delete r.type; }), /Wrong credential type/],
    [edit((r) => { r.rawId = b64u.encode(crypto.randomBytes(32)); }), /Credential id mismatch/],
    [edit((r) => { delete r.id; delete r.rawId; }), /Invalid credential id/],
    [edit((r) => { r.id = r.rawId = ''; }), /Invalid credential id/],
    [edit((r) => { r.id = r.rawId = `${r.id}=`; }), /Invalid credential id/],
    [edit((r) => { r.id = r.rawId = b64u.encode(Buffer.alloc(1024)); }), /Invalid credential id/],
    [edit((r) => { delete r.response.clientDataJSON; }), /Invalid clientDataJSON/],
    [edit((r) => { r.response.clientDataJSON = { length: 4 }; }), /Invalid clientDataJSON/],
    [edit((r) => { r.response.clientDataJSON += '!'; }), /Invalid clientDataJSON/],
    [edit((r) => { delete r.response.attestationObject; }), /Invalid attestationObject/],
    [edit((r) => { r.response.attestationObject = ''; }), /Invalid attestationObject/],
    [edit((r) => { r.response.attestationObject = Buffer.from(r.response.attestationObject, 'base64url').toString('base64'); }), /Invalid attestationObject/],
  ];
  for (const [response, re] of cases) assert.throws(() => verifyRegistration({ response, ...expected(challenge) }), re);
  assert.throws(() => verifyRegistration(), /Missing expected challenge/);
  // An assertion is not a registration.
  assert.throws(() => verifyRegistration({ response: es.get(challenge), ...expected(challenge) }), /Wrong ceremony type/);
});

// ---- authentication: every rejection ----

test('authentication: rejections', () => {
  const stranger = KINDS.ES256.gen().privateKey;
  const other = b64u.encode(crypto.randomBytes(32));
  const cases = [
    // [name, authenticator overrides, verifier overrides, mutation of the response, error]
    ['wrong challenge', { client: { challenge: other } }, {}, null, /Challenge mismatch/],
    ['wrong challenge expected', {}, { expectedChallenge: other }, null, /Challenge mismatch/],
    ['no challenge expected', {}, { expectedChallenge: '' }, null, /Missing expected challenge/],
    ['wrong origin', { client: { origin: 'https://evil.example' } }, {}, null, /Origin not allowed/],
    ['wrong origin expected', {}, { expectedOrigins: ['https://monitor.example.org'] }, null, /Origin not allowed/],
    ['wrong rpId in authenticator data', { rpId: 'evil.example' }, {}, null, /RP ID mismatch/],
    ['wrong rpId expected', {}, { rpId: 'example.com' }, null, /RP ID mismatch/],
    ['wrong type', { client: { type: 'webauthn.create' } }, {}, null, /Wrong ceremony type/],
    ['cross-origin', { client: { crossOrigin: true } }, {}, null, /Cross-origin/],
    ['token binding in use', { client: { tokenBinding: { status: 'present', id: 'AAAA' } } }, {}, null, /Token binding/],
    ['missing UP', { flags: UV }, {}, null, /User presence required/],
    ['missing UV', { flags: UP }, {}, null, /User verification required/],
    ['backed up but not eligible', { flags: UP | UV | BS }, {}, null, /Invalid backup flags/],
    ['attested credential data in an assertion', { flags: UP | UV | AT }, {}, null, /Unexpected attested credential data/],
    ['trailing bytes in authenticator data', { tail: Buffer.from([0xa0]) }, {}, null, /Trailing bytes in authenticator data/],
    ['ED flag without extension data', { flags: UP | UV | ED }, {}, null, /CBOR: truncated/],
    ['extension data of indefinite length', { flags: UP | UV | ED, tail: Buffer.from([0xbf, 0xff]) }, {}, null, /indefinite/],
    ['signature from another key', { signWith: stranger }, {}, null, /Invalid signature/],
    ['tampered signature', {}, {}, (r) => { r.signature = flip(r.signature, -1); }, /Invalid signature/],
    ['tampered signature (first byte)', {}, {}, (r) => { r.signature = flip(r.signature, 0); }, /Invalid signature/],
    ['truncated signature', {}, {}, (r) => { r.signature = b64u.encode(b64u.decode(r.signature).subarray(0, 20)); }, /Invalid signature/],
    ['empty signature', {}, {}, (r) => { r.signature = ''; }, /Invalid signature/],
    ['missing signature', {}, {}, (r) => { delete r.signature; }, /Invalid signature/],
    ['oversized signature', {}, {}, (r) => { r.signature = b64u.encode(Buffer.alloc(1025, 1)); }, /Invalid signature/],
    ['tampered counter', {}, {}, (r) => { r.authenticatorData = flip(r.authenticatorData, 36); }, /Invalid signature/],
    ['tampered flags', {}, {}, (r) => { r.authenticatorData = flip(r.authenticatorData, 32); }, /User presence required/],
    ['UV flag added after signing', { flags: UP }, {}, (r) => { const b = b64u.decode(r.authenticatorData); b[32] |= UV; r.authenticatorData = b64u.encode(b); }, /Invalid signature/],
    ['tampered rpIdHash', {}, {}, (r) => { r.authenticatorData = flip(r.authenticatorData, 0); }, /RP ID mismatch/],
    ['truncated authenticator data', {}, {}, (r) => { r.authenticatorData = b64u.encode(b64u.decode(r.authenticatorData).subarray(0, 36)); }, /Authenticator data too short/],
    ['missing authenticator data', {}, {}, (r) => { delete r.authenticatorData; }, /Invalid authenticatorData/],
    ['oversized authenticator data', {}, {}, (r) => { r.authenticatorData = b64u.encode(Buffer.alloc(64 * 1024 + 1)); }, /Invalid authenticatorData/],
    ['tampered clientDataJSON', {}, {}, (r) => { r.clientDataJSON = b64u.encode(`${b64u.decode(r.clientDataJSON)} `); }, /Invalid signature/],
    ['malformed user handle', {}, {}, (r) => { r.userHandle = '***'; }, /Invalid userHandle/],
    ['oversized user handle', {}, {}, (r) => { r.userHandle = b64u.encode(Buffer.alloc(65)); }, /Invalid userHandle/],
    ['response for another credential id', {}, {}, (r, c) => { c.id = c.rawId = other; }, /Credential id mismatch/],
    ['rawId differs from id', {}, {}, (r, c) => { c.rawId = other; }, /Credential id mismatch/],
    ['wrong credential type', {}, {}, (r, c) => { c.type = 'password'; }, /Wrong credential type/],
  ];
  for (const [name, o, over, mutate, re] of cases) assert.throws(() => signIn(es, esCred, o, over, mutate), re, name);
  // Still fine afterwards, and without user verification when the caller allows it.
  es.count = 0;
  assert.equal(signIn(es, esCred).signCount, 1);
  assert.deepEqual(signIn(es, esCred, { flags: UP }, { requireUserVerification: false }), { signCount: 2, userVerified: false, backedUp: false });
  assert.deepEqual(signIn(es, esCred, { flags: UP | UV | BE | BS }), { signCount: 3, userVerified: true, backedUp: true });
  assert.equal(signIn(es, esCred, { flags: UP | UV | ED, extensions: new Map([['x', true]]) }).signCount, 4);
  for (const userHandle of [undefined, null, '']) assert.ok(signIn(es, esCred, {}, {}, (r) => { r.userHandle = userHandle; }));
  // A registration response is not an assertion.
  const { challenge } = authenticationOptions({ rpId: RP });
  assert.throws(() => verifyAuthentication({ response: es.create(challenge), credential: esCred, ...expected(challenge) }), /Wrong ceremony type/);
});

test('authentication: signature counter', () => {
  const a = new Authenticator();
  const cred = register(a);
  const at = (stored, count) => signIn(a, { ...cred, signCount: stored }, { count });
  assert.equal(at(0, 0).signCount, 0); // authenticators that do not count (passkeys on Apple devices)
  assert.equal(at(0, 1).signCount, 1);
  assert.equal(at(5, 6).signCount, 6);
  assert.equal(at(5, 4000000000).signCount, 4000000000);
  assert.equal(at(4294967294, 4294967295).signCount, 4294967295);
  for (const [stored, count] of [[5, 5], [5, 4], [5, 0], [1, 0], [4294967295, 4294967295], [4294967295, 0]]) {
    assert.throws(() => at(stored, count), { message: 'Possible cloned authenticator' }, `${stored} -> ${count}`);
  }
  // A captured assertion cannot be replayed, even with its own challenge still accepted.
  const { challenge } = authenticationOptions({ rpId: RP });
  const response = a.get(challenge, { count: 9 });
  const first = verifyAuthentication({ response, credential: { ...cred, signCount: 8 }, ...expected(challenge) });
  assert.throws(() => verifyAuthentication({ response, credential: { ...cred, signCount: first.signCount }, ...expected(challenge) }), /Possible cloned authenticator/);
  // The counter is only looked at once the signature holds.
  assert.throws(() => signIn(a, { ...cred, signCount: 50 }, { count: 3, signWith: KINDS.ES256.gen().privateKey }), /Invalid signature/);
});

test('authentication: the stored credential has to be sound', () => {
  const rsa = new Authenticator('RS256');
  const rsaCred = register(rsa);
  const ed = new Authenticator('EdDSA');
  const edCred = register(ed);
  const weak = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const cases = [
    [es, undefined, /Unknown credential/],
    [es, null, /Unknown credential/],
    [es, 'x', /Unknown credential/],
    [es, { ...esCred, signCount: undefined }, /Invalid stored signature counter/],
    [es, { ...esCred, signCount: -1 }, /Invalid stored signature counter/],
    [es, { ...esCred, signCount: '3' }, /Invalid stored signature counter/],
    [es, { ...esCred, signCount: 1.5 }, /Invalid stored signature counter/],
    [es, { ...esCred, signCount: 2 ** 32 }, /Invalid stored signature counter/],
    [es, { ...esCred, publicKey: undefined }, /Invalid stored public key/],
    [es, { ...esCred, publicKey: 'AAAA' }, /Invalid stored public key/],
    [es, { ...esCred, publicKey: `${esCred.publicKey}=` }, /Invalid stored public key/],
    [es, { ...esCred, alg: undefined }, /Unsupported public key/],
    [es, { ...esCred, alg: '-7' }, /Unsupported public key/],
    [es, { ...esCred, alg: -257 }, /Unsupported public key/],
    [es, { ...esCred, alg: -8 }, /Unsupported public key/],
    [rsa, { ...rsaCred, alg: -7 }, /Unsupported public key/],
    [ed, { ...edCred, alg: -7 }, /Unsupported public key/],
    [es, { ...esCred, alg: -35 }, /Unsupported public key/],
    [es, { ...esCred, credentialId: b64u.encode(crypto.randomBytes(32)) }, /Credential id mismatch/],
    [es, { ...esCred, credentialId: 'not base64!' }, /base64url/],
    [new Authenticator('RS256', weak), { ...rsaCred, publicKey: b64u.encode(weak.publicKey.export({ type: 'spki', format: 'der' })) }, /RSA key too small/],
    // Keys are not interchangeable between credentials.
    [es, { ...esCred, publicKey: register(new Authenticator()).publicKey }, /Invalid signature/],
    [rsa, { ...rsaCred, publicKey: register(new Authenticator('RS256')).publicKey }, /Invalid signature/],
    [ed, { ...edCred, publicKey: register(new Authenticator('EdDSA')).publicKey }, /Invalid signature/],
  ];
  for (const [auth, credential, re] of cases) assert.throws(() => signIn(auth, credential ?? esCred, {}, { credential }), re);
  // RS256 and EdDSA: a flipped bit anywhere in the signature fails.
  for (const [auth, cred] of [[rsa, rsaCred], [ed, edCred]]) {
    for (const at of [0, 5, -1]) assert.throws(() => signIn(auth, cred, {}, {}, (r) => { r.signature = flip(r.signature, at); }), /Invalid signature/);
  }
  // An RSA-PSS signature is not RS256.
  const pss = { ...KINDS.RS256, sign: (key, data) => crypto.sign('sha256', data, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING }) };
  const pssAuth = Object.assign(new Authenticator('RS256', rsa.keys), { kind: pss, id: rsa.id, count: 100 });
  assert.throws(() => signIn(pssAuth, rsaCred), /Invalid signature/);
  // ES256 signatures are DER, not raw r||s.
  const raw = { ...KINDS.ES256, sign: (key, data) => crypto.sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' }) };
  const rawAuth = Object.assign(new Authenticator('ES256', es.keys), { kind: raw, id: es.id, count: 100 });
  assert.throws(() => signIn(rawAuth, esCred), /Invalid signature/);
});

// ---- challenge store ----

test('ChallengeStore: single use', () => {
  const store = new ChallengeStore();
  const data = { challenge: 'abc', purpose: 'login' };
  const token = store.issue(data);
  assert.match(token, /^[A-Za-z0-9_-]{24}$/); // 144 bits
  assert.notEqual(store.issue(data), token);
  assert.equal(store.take(token), data);
  assert.equal(store.take(token), null);
  for (const bad of ['', 'nope', undefined, null, 5, {}, ['x'], '__proto__', 'constructor']) assert.equal(store.take(bad), null);
});

test('ChallengeStore: expiry', () => {
  let now = 1000;
  const store = new ChallengeStore({ ttlMs: 500, now: () => now });
  const a = store.issue('a');
  const b = store.issue('b');
  now = 1499;
  assert.equal(store.take(a), 'a');
  now = 1500;
  assert.equal(store.take(b), null); // expired, and gone
  now = 1000;
  assert.equal(store.take(b), null);
  // Expired entries are dropped when the next one is issued.
  const c = store.issue('c');
  now = 1400;
  const e = store.issue('e');
  now = 1600;
  store.issue('f');
  assert.equal(store.items.size, 2);
  assert.equal(store.take(c), null);
  assert.equal(store.take(e), 'e');
  assert.equal(new ChallengeStore().ttlMs, 300000);
});

test('ChallengeStore: bounded, oldest evicted first', () => {
  const store = new ChallengeStore({ max: 3 });
  const tokens = ['a', 'b', 'c', 'd', 'e'].map((x) => store.issue(x));
  assert.equal(store.items.size, 3);
  assert.deepEqual(tokens.map((t) => store.take(t)), [null, null, 'c', 'd', 'e']);
  assert.equal(store.items.size, 0);
  const one = new ChallengeStore({ max: 0 }); // never less than one slot
  const t = one.issue('x');
  assert.equal(one.take(t), 'x');
  const dflt = new ChallengeStore();
  for (let i = 0; i < 250; i++) dflt.issue(i);
  assert.equal(dflt.items.size, 200);
});

test('SignedChallenges: nothing is kept until a token comes back, and each works once', () => {
  let now = 1_000_000;
  const store = new SignedChallenges({ ttlMs: 500, now: () => now });
  const fresh = () => authenticationOptions({ rpId: RP }).challenge;
  const challenge = fresh();
  const token = store.issue(challenge);
  for (let i = 0; i < 1000; i++) store.issue(fresh());
  assert.equal(store.used.size, 0, 'issuing remembers nothing, so it cannot crowd anything out');
  assert.match(token, /^\d+\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);

  assert.deepEqual(store.take(token), { challenge });
  assert.deepEqual(store.take(token), { reason: 'used' });
  assert.equal(store.used.size, 1);

  // Anything that is not exactly what was issued.
  const [exp, c, mac] = store.issue(fresh()).split('.');
  const flip = (t) => (t[0] === 'A' ? 'B' : 'A') + t.slice(1);
  for (const bad of [`${exp}.${c}.${flip(mac)}`, `${exp}.${flip(c)}.${mac}`, `${Number(exp) + 1}.${c}.${mac}`, `${exp}.${c}`, `${exp}.${c}.${mac}.x`, `.${c}.${mac}`, `${exp}..${mac}`,
    `x${exp}.${c}.${mac}`, 'x'.repeat(600), '', 'a.b.c', null, undefined, 5, {}, [`${exp}.${c}.${mac}`]]) {
    assert.deepEqual(store.take(bad), { reason: 'unknown' }, String(bad));
  }
  assert.deepEqual(store.take(`${exp}.${c}.${mac}`), { challenge: c }, 'none of those spent the real one');
  // Another server (another key) does not accept it, nor the other way round.
  const other = new SignedChallenges({ now: () => now });
  assert.deepEqual(other.take(store.issue(fresh())), { reason: 'unknown' });
  assert.deepEqual(store.take(other.issue(fresh())), { reason: 'unknown' });

  // Expiry, and what is remembered goes with it.
  const late = store.issue(fresh());
  now += 499;
  const last = fresh();
  const inTime = store.issue(last);
  now += 1;
  assert.deepEqual(store.take(late), { reason: 'expired' });
  assert.deepEqual(store.take(inTime), { challenge: last });
  assert.equal(store.used.size, 1, 'the two used before have expired and are forgotten');
  assert.equal(new SignedChallenges().ttlMs, 300000);
});

test('SignedChallenges: the list of used tokens is bounded without ever letting a used token work again', () => {
  let now = 5_000_000;
  const store = new SignedChallenges({ ttlMs: 1000, maxUsed: 3, now: () => now });
  const tokens = Array.from({ length: 5 }, (_, i) => store.issue(`challenge-number-${i}-padding-padding`));
  for (const t of tokens.slice(0, 3)) assert.ok(store.take(t).challenge);
  // Full: a fourth is turned away (and stays unspent) rather than an earlier one being forgotten.
  assert.deepEqual(store.take(tokens[3]), { reason: 'busy' });
  for (const t of tokens.slice(0, 3)) assert.deepEqual(store.take(t), { reason: 'used' });
  now += 600;
  const later = store.issue('a-later-challenge-with-enough-length');
  now += 401; // the first three have run out, and so has the fourth
  assert.deepEqual(store.take(tokens[3]), { reason: 'expired' });
  assert.deepEqual(store.take(later), { challenge: 'a-later-challenge-with-enough-length' });
  assert.equal(store.used.size, 1);
  assert.equal(new SignedChallenges({ maxUsed: 0 }).maxUsed, 1, 'never less than one');
});
