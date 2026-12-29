// Passkey (WebAuthn) verification: Touch ID, Face ID, Android fingerprint, Windows Hello.
// Follows W3C WebAuthn Level 2 §7.1 (registering) and §7.2 (verifying an assertion); the
// step numbers in the comments are those of the two procedures. Anything unexpected throws.
import crypto from 'node:crypto';

const ES256 = -7;
const EDDSA = -8;
const RS256 = -257;
const ALGS = [ES256, EDDSA, RS256]; // offered to the browser in this order of preference
const MAX_CBOR = 64 * 1024;
const MAX_DEPTH = 8;
const MAX_CLIENT_DATA = 8192;
const MAX_SIGNATURE = 1024; // RSA-8192
const FLAG = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40, ED: 0x80 };
const utf8 = new TextDecoder('utf-8', { fatal: true });

const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const equal = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

export const b64u = {
  encode: (buf) => Buffer.from(buf).toString('base64url'),
  /** Strict: unpadded, canonical base64url only (Buffer.from alone skips what it cannot read). */
  decode(str) {
    if (typeof str !== 'string') throw new Error('Not a base64url string');
    const buf = Buffer.from(str, 'base64url');
    if (buf.toString('base64url') !== str) throw new Error('Not a base64url string');
    return buf;
  },
};

/** Decoded binary field of a browser response: present, base64url, 1..max bytes. */
function bin(str, name, max) {
  if (typeof str !== 'string' || !str || str.length > max * 4 / 3 + 3) throw new Error(`Invalid ${name}`);
  let buf;
  try { buf = b64u.decode(str); } catch { throw new Error(`Invalid ${name}`); }
  if (buf.length > max) throw new Error(`Invalid ${name}`);
  return buf;
}

/**
 * Strict CBOR subset: integers, byte and text strings, arrays, maps (as Map, integer or
 * text keys, no duplicates), false/true/null. Definite lengths only; no tags, no floats.
 * Returns the first data item and the number of bytes it took; the caller decides whether
 * bytes may follow.
 */
export function decodeCbor(input) {
  if (!(input instanceof Uint8Array)) throw new Error('CBOR: not a buffer');
  if (input.length > MAX_CBOR) throw new Error('CBOR: input too large');
  const b = Buffer.from(input.buffer, input.byteOffset, input.length);
  let pos = 0;
  const take = (n) => {
    if (n > b.length - pos) throw new Error('CBOR: truncated');
    pos += n;
    return pos - n;
  };
  const argument = (info) => {
    if (info < 24) return info;
    if (info === 24) return b[take(1)];
    if (info === 25) return b.readUInt16BE(take(2));
    if (info === 26) return b.readUInt32BE(take(4));
    if (info === 27) {
      const v = b.readBigUInt64BE(take(8));
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR: integer too large');
      return Number(v);
    }
    throw new Error(info === 31 ? 'CBOR: indefinite length' : 'CBOR: reserved encoding');
  };
  const item = (depth) => {
    const head = b[take(1)];
    const major = head >> 5;
    const info = head & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw new Error(info === 31 ? 'CBOR: indefinite length' : 'CBOR: unsupported simple value or float');
    }
    if (major === 6) throw new Error('CBOR: tags are not supported');
    const n = argument(info);
    if (major === 0) return n;
    if (major === 1) {
      if (n >= Number.MAX_SAFE_INTEGER) throw new Error('CBOR: integer too large');
      return -1 - n;
    }
    if (major === 2) { const at = take(n); return Buffer.from(b.subarray(at, at + n)); }
    if (major === 3) {
      const at = take(n);
      try { return utf8.decode(b.subarray(at, at + n)); } catch { throw new Error('CBOR: invalid UTF-8'); }
    }
    if (depth >= MAX_DEPTH) throw new Error('CBOR: nested too deep');
    // Every element takes at least a byte: a huge count on a short input fails here, not after a long loop.
    if (n * (major === 5 ? 2 : 1) > b.length - pos) throw new Error('CBOR: truncated');
    if (major === 4) {
      const out = [];
      for (let i = 0; i < n; i++) out.push(item(depth + 1));
      return out;
    }
    const out = new Map();
    for (let i = 0; i < n; i++) {
      const k = item(depth + 1);
      if (typeof k !== 'number' && typeof k !== 'string') throw new Error('CBOR: unsupported map key');
      if (out.has(k)) throw new Error('CBOR: duplicate map key');
      out.set(k, item(depth + 1));
    }
    return out;
  };
  const value = item(0);
  return { value, length: pos };
}

const P25519 = 2n ** 255n - 19n;
const powP = (b, e) => { let r = 1n; for (; e > 0n; e >>= 1n, b = b * b % P25519) if (e & 1n) r = r * b % P25519; return r; };
const invP = (v) => powP(v, P25519 - 2n);
const D25519 = (P25519 - 121665n) * invP(121666n) % P25519;

/**
 * True for an Ed25519 public key of order 1, 2, 4 or 8 (or not canonically encoded).
 * Signatures for such a key can be made up without any private key, and OpenSSL accepts
 * them. 8·A is the neutral element exactly when its y is 1, and doubling needs y only:
 * x² = (y² - 1) / (d·y² + 1), y' = (y² + x²) / (1 - d·x²·y²).
 */
function ed25519Weak(raw) {
  const le = Buffer.from(raw).reverse();
  le[0] &= 0x7f; // the top bit is the sign of x
  let y = BigInt(`0x${le.toString('hex')}`);
  if (y >= P25519) return true;
  for (let i = 0; i < 3; i++) {
    const y2 = y * y % P25519;
    const x2 = (y2 + P25519 - 1n) * invP((D25519 * y2 + 1n) % P25519) % P25519;
    y = (y2 + x2) * invP((1n + P25519 - D25519 * x2 % P25519 * y2 % P25519) % P25519) % P25519;
  }
  return y === 1n;
}

/** The key is what its algorithm says it is, and strong enough. */
function checkKey(key, alg) {
  const type = key.asymmetricKeyType;
  const d = key.asymmetricKeyDetails || {};
  if (alg === ES256 && type === 'ec' && d.namedCurve === 'prime256v1') return;
  if (alg === EDDSA && type === 'ed25519') {
    if (ed25519Weak(Buffer.from(key.export({ format: 'jwk' }).x, 'base64url'))) throw new Error('Invalid public key');
    return;
  }
  if (alg === RS256 && type === 'rsa') {
    if (!(d.modulusLength >= 2048)) throw new Error('RSA key too small');
    if (d.modulusLength <= 8192 && d.publicExponent >= 65537n && d.publicExponent % 2n === 1n) return;
  }
  throw new Error('Unsupported public key');
}

/**
 * COSE_Key (decoded CBOR Map) -> { alg, key, spki }. ES256 on P-256, EdDSA on Ed25519 and
 * RS256 only; `alg` is required and has to fit the key type. Private keys are refused.
 */
export function coseToKey(cose) {
  if (!(cose instanceof Map)) throw new Error('COSE key is not a map');
  const kty = cose.get(1);
  const alg = cose.get(3);
  const bytes = (label, min, max = min) => {
    const v = cose.get(label);
    if (!Buffer.isBuffer(v) || v.length < min || v.length > max) throw new Error('Invalid COSE key parameter');
    return v.toString('base64url');
  };
  let jwk;
  if (alg === ES256 && kty === 2 && cose.get(-1) === 1 && !cose.has(-4)) jwk = { kty: 'EC', crv: 'P-256', x: bytes(-2, 32), y: bytes(-3, 32) };
  else if (alg === EDDSA && kty === 1 && cose.get(-1) === 6 && !cose.has(-4)) jwk = { kty: 'OKP', crv: 'Ed25519', x: bytes(-2, 32) };
  else if (alg === RS256 && kty === 3 && !cose.has(-3)) jwk = { kty: 'RSA', n: bytes(-1, 1, 1024), e: bytes(-2, 1, 4) };
  else throw new Error('Unsupported public key algorithm');
  let key;
  try { key = crypto.createPublicKey({ key: jwk, format: 'jwk' }); } catch { throw new Error('Invalid public key'); } // e.g. a point that is not on the curve
  checkKey(key, alg);
  return { alg, key, spki: key.export({ type: 'spki', format: 'der' }).toString('base64url') };
}

function storedKey(publicKey, alg) {
  let key;
  try { key = crypto.createPublicKey({ key: b64u.decode(publicKey), format: 'der', type: 'spki' }); } catch { throw new Error('Invalid stored public key'); }
  checkKey(key, alg);
  return key;
}

function verifySignature(alg, key, data, signature) {
  try {
    if (alg === EDDSA) return crypto.verify(null, data, key, signature);
    if (alg === RS256) return crypto.verify('sha256', data, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
    return crypto.verify('sha256', data, key, signature); // ES256: ASN.1 DER, Node's default for EC keys
  } catch {
    return false;
  }
}

function cleanTransports(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((t) => typeof t === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(t)))].slice(0, 8);
}

/** Credential id (base64url), or { id, transports }, as a PublicKeyCredentialDescriptor. */
function descriptor(c) {
  const id = typeof c === 'string' ? c : c?.id;
  if (!id || !b64u.decode(id).length) throw new Error('Invalid credential id');
  const transports = cleanTransports(c?.transports);
  return transports.length ? { type: 'public-key', id, transports } : { type: 'public-key', id };
}

const newChallenge = () => crypto.randomBytes(32).toString('base64url');
const text = (v, name) => { if (typeof v !== 'string' || !v) throw new Error(`Missing ${name}`); return v; };

/**
 * Options for navigator.credentials.create(), in the JSON form that
 * PublicKeyCredential.parseCreationOptionsFromJSON() takes (binary fields in base64url).
 * `userId` is a string or bytes, at most 64 bytes; it should not be a name or an address.
 */
export function registrationOptions({ rpId, rpName, userId, userName, excludeCredentialIds = [] } = {}) {
  if (typeof userId !== 'string' && !(userId instanceof Uint8Array)) throw new Error('Missing userId');
  const id = Buffer.from(userId);
  if (!id.length || id.length > 64) throw new Error('userId must be 1 to 64 bytes');
  const challenge = newChallenge();
  const options = {
    rp: { id: text(rpId, 'rpId'), name: text(rpName, 'rpName') },
    user: { id: b64u.encode(id), name: text(userName, 'userName'), displayName: userName },
    challenge,
    pubKeyCredParams: ALGS.map((alg) => ({ type: 'public-key', alg })),
    timeout: 60000,
    attestation: 'none',
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    excludeCredentials: excludeCredentialIds.map(descriptor),
  };
  return { options, challenge };
}

/** Options for navigator.credentials.get() (parseRequestOptionsFromJSON form). */
export function authenticationOptions({ rpId, allowCredentialIds = [] } = {}) {
  const challenge = newChallenge();
  const options = {
    challenge,
    rpId: text(rpId, 'rpId'),
    timeout: 60000,
    userVerification: 'required',
    allowCredentials: allowCredentialIds.map(descriptor),
  };
  return { options, challenge };
}

/** What the server expects; refused when missing so that nothing compares equal to "undefined". */
function expectations({ expectedChallenge, expectedOrigins, rpId }) {
  if (typeof expectedChallenge !== 'string' || expectedChallenge.length < 22) throw new Error('Missing expected challenge'); // 16 bytes at least
  const origins = [].concat(expectedOrigins ?? []);
  if (!origins.length || !origins.every((o) => typeof o === 'string' && o)) throw new Error('Missing expected origins');
  text(rpId, 'rpId');
  return origins;
}

/** The credential as sent by the browser: its id (bytes) and the authenticator response. */
function envelope(response) {
  if (!response || typeof response !== 'object' || !response.response || typeof response.response !== 'object') throw new Error('Malformed credential');
  if (response.type !== 'public-key') throw new Error('Wrong credential type');
  if (response.rawId !== undefined && response.rawId !== response.id) throw new Error('Credential id mismatch');
  return { id: bin(response.id, 'credential id', 1023), r: response.response };
}

/** §7.1 steps 5-10 and §7.2 steps 9-15. Returns the raw bytes, which are what gets hashed. */
function clientData(b64, type, expectedChallenge, origins) {
  const raw = bin(b64, 'clientDataJSON', MAX_CLIENT_DATA);
  let c;
  try { c = JSON.parse(utf8.decode(raw)); } catch { throw new Error('Malformed clientDataJSON'); }
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('Malformed clientDataJSON');
  if (c.type !== type) throw new Error('Wrong ceremony type');
  if (typeof c.challenge !== 'string' || !equal(Buffer.from(c.challenge), Buffer.from(expectedChallenge))) throw new Error('Challenge mismatch');
  if (typeof c.origin !== 'string' || !origins.includes(c.origin)) throw new Error('Origin not allowed');
  // Only `false` or absent passes: the page must not be framed by another site.
  if ((c.crossOrigin !== undefined && c.crossOrigin !== false) || c.topOrigin !== undefined) throw new Error('Cross-origin use is not allowed');
  // Token Binding is not terminated here, so a binding that is in use cannot be checked.
  if (c.tokenBinding !== undefined && !['supported', 'not-supported'].includes(c.tokenBinding?.status)) throw new Error('Token binding is not supported');
  return raw;
}

/** Authenticator data (§6.1), checked against the RP ID and the required flags. */
function parseAuthData(buf, rpId, { attested, requireUserVerification }) {
  if (buf.length < 37) throw new Error('Authenticator data too short');
  if (!equal(buf.subarray(0, 32), sha256(rpId))) throw new Error('RP ID mismatch');
  const flags = buf[32];
  if (!(flags & FLAG.UP)) throw new Error('User presence required');
  if (requireUserVerification && !(flags & FLAG.UV)) throw new Error('User verification required');
  if ((flags & FLAG.BS) && !(flags & FLAG.BE)) throw new Error('Invalid backup flags'); // Level 3: backed up implies eligible
  if (!!(flags & FLAG.AT) !== attested) throw new Error(attested ? 'Missing attested credential data' : 'Unexpected attested credential data');
  const out = { signCount: buf.readUInt32BE(33), userVerified: !!(flags & FLAG.UV), backedUp: !!(flags & FLAG.BS) };
  let pos = 37;
  if (attested) {
    if (buf.length < pos + 18) throw new Error('Attested credential data truncated'); // aaguid (16), id length (2)
    const len = buf.readUInt16BE(pos + 16);
    pos += 18;
    if (len < 1 || len > 1023) throw new Error('Invalid credential id length');
    if (buf.length < pos + len) throw new Error('Attested credential data truncated');
    out.credentialId = buf.subarray(pos, pos + len);
    pos += len;
    const cose = decodeCbor(buf.subarray(pos));
    out.cose = cose.value;
    pos += cose.length;
  }
  if (flags & FLAG.ED) { // extensions were not asked for; an authenticator may still send some. Well-formed, then ignored.
    const ext = decodeCbor(buf.subarray(pos));
    if (!(ext.value instanceof Map)) throw new Error('Malformed extension data');
    pos += ext.length;
  }
  if (pos !== buf.length) throw new Error('Trailing bytes in authenticator data');
  return out;
}

/**
 * Verify the result of navigator.credentials.create(). Returns what to store for the new
 * credential. Left to the caller: only a signed-in owner may register, the challenge is
 * the one issued to that session (single use), and `credentialId` is not registered yet
 * (step 22).
 *
 * Attestation is not used. The options ask for `attestation: 'none'`; whatever format
 * comes back (none, packed self-attestation, apple, tpm, ...) the statement is neither
 * verified nor trusted, which is "none" as far as the result goes. Trust in the new key
 * comes from the signed-in session it is registered from, not from the authenticator's
 * make or model, so there is no root list to maintain and nothing about the device kept.
 */
export function verifyRegistration({ response, expectedChallenge, expectedOrigins, rpId, requireUserVerification = true } = {}) {
  const origins = expectations({ expectedChallenge, expectedOrigins, rpId });
  const { id, r } = envelope(response);
  clientData(r.clientDataJSON, 'webauthn.create', expectedChallenge, origins); // 5-10 (11, its hash, only matters to attestation)
  const raw = bin(r.attestationObject, 'attestationObject', MAX_CBOR);
  const att = decodeCbor(raw); // 12
  if (att.length !== raw.length) throw new Error('Trailing bytes in attestation object');
  if (!(att.value instanceof Map)) throw new Error('Malformed attestation object');
  const fmt = att.value.get('fmt');
  const attStmt = att.value.get('attStmt');
  const authData = att.value.get('authData');
  if (typeof fmt !== 'string' || !fmt || fmt.length > 32 || !(attStmt instanceof Map) || !Buffer.isBuffer(authData)) throw new Error('Malformed attestation object');
  if (fmt === 'none' && attStmt.size) throw new Error('Malformed attestation statement'); // §8.7; other formats: see above (18-21)
  const a = parseAuthData(authData, rpId, { attested: true, requireUserVerification }); // 13-15, 17
  if (!equal(a.credentialId, id)) throw new Error('Credential id mismatch');
  const { alg, spki } = coseToKey(a.cose); // 16: one of the algorithms that were offered
  return {
    credentialId: b64u.encode(a.credentialId),
    publicKey: spki,
    alg,
    signCount: a.signCount,
    transports: cleanTransports(r.transports), // a hint from the browser, not signed
    backedUp: a.backedUp,
    userVerified: a.userVerified,
  };
}

/**
 * Verify the result of navigator.credentials.get() against a stored credential. The
 * caller looks the credential up by `response.id` (steps 5-7) and stores the returned
 * `signCount`. With `credential.credentialId` given, the response has to be for that id.
 */
export function verifyAuthentication({ response, expectedChallenge, expectedOrigins, rpId, credential, requireUserVerification = true } = {}) {
  const origins = expectations({ expectedChallenge, expectedOrigins, rpId });
  if (!credential || typeof credential !== 'object') throw new Error('Unknown credential');
  const stored = credential.signCount;
  if (!Number.isInteger(stored) || stored < 0 || stored > 0xffffffff) throw new Error('Invalid stored signature counter');
  const key = storedKey(credential.publicKey, credential.alg);
  const { id, r } = envelope(response);
  if (credential.credentialId !== undefined && !equal(id, b64u.decode(credential.credentialId))) throw new Error('Credential id mismatch');
  const cData = clientData(r.clientDataJSON, 'webauthn.get', expectedChallenge, origins); // 9-15
  const authData = bin(r.authenticatorData, 'authenticatorData', MAX_CBOR);
  const signature = bin(r.signature, 'signature', MAX_SIGNATURE);
  if (r.userHandle != null && r.userHandle !== '') bin(r.userHandle, 'userHandle', 64);
  const a = parseAuthData(authData, rpId, { attested: false, requireUserVerification }); // 16-19
  if (!verifySignature(credential.alg, key, Buffer.concat([authData, sha256(cData)]), signature)) throw new Error('Invalid signature'); // 20-21
  // 22: authenticators that do not count report 0 every time; any other must go up.
  if ((a.signCount !== 0 || stored !== 0) && a.signCount <= stored) throw new Error('Possible cloned authenticator');
  return { signCount: a.signCount, userVerified: a.userVerified, backedUp: a.backedUp };
}

/**
 * Challenges for sign-in, which anyone may ask for and as often as they like: nothing is
 * kept when one is issued, so asking cannot push somebody else's out. The token carries
 * the challenge and when it expires, under a MAC only this server can make. What is
 * remembered are the tokens that were presented (until they expire), so each works once.
 *
 * take() answers { challenge } for a token of ours that is in time and unused, and otherwise
 * { reason }: 'unknown' (not ours, or changed), 'expired', 'used', or 'busy' when more
 * tokens were presented within their lifetime than are remembered. A token is spent by
 * being presented, whether or not the sign-in then succeeds.
 */
export class SignedChallenges {
  constructor({ ttlMs = 300000, maxUsed = 20000, now = Date.now, key = crypto.randomBytes(32) } = {}) {
    this.ttlMs = ttlMs;
    this.maxUsed = Math.max(1, maxUsed);
    this.now = now;
    this.key = key;
    this.used = new Map(); // MAC of a presented token -> its expiry
  }

  mac(exp, challenge) {
    return crypto.createHmac('sha256', this.key).update(`passkey sign-in\n${exp}\n${challenge}`).digest('base64url');
  }

  issue(challenge) {
    const exp = String(this.now() + this.ttlMs);
    return `${exp}.${challenge}.${this.mac(exp, challenge)}`;
  }

  take(token) {
    const parts = typeof token === 'string' && token.length <= 512 ? token.split('.') : [];
    if (parts.length !== 3 || !/^\d{1,16}$/.test(parts[0]) || !parts[1]) return { reason: 'unknown' };
    const [exp, challenge, mac] = parts;
    const given = Buffer.from(mac);
    const want = Buffer.from(this.mac(exp, challenge));
    if (!equal(given, want)) return { reason: 'unknown' };
    const now = this.now();
    if (!(Number(exp) > now)) return { reason: 'expired' };
    if (this.used.has(mac)) return { reason: 'used' };
    for (const [m, e] of this.used) { // oldest first: usually nothing, or a few that ran out
      if (e > now) break;
      this.used.delete(m);
    }
    if (this.used.size >= this.maxUsed) for (const [m, e] of this.used) if (e <= now) this.used.delete(m);
    if (this.used.size >= this.maxUsed) return { reason: 'busy' }; // forgetting a used token would let it work again
    this.used.set(mac, Number(exp));
    return { challenge };
  }
}

/** Pending challenges, server side: single use, expiring, bounded. */
export class ChallengeStore {
  constructor({ ttlMs = 300000, max = 200, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.max = Math.max(1, max);
    this.now = now;
    this.items = new Map(); // token -> { data, exp }, oldest first
  }

  issue(data) {
    const now = this.now();
    for (const [token, e] of this.items) {
      if (e.exp > now) break;
      this.items.delete(token);
    }
    while (this.items.size >= this.max) this.items.delete(this.items.keys().next().value);
    const token = crypto.randomBytes(18).toString('base64url');
    this.items.set(token, { data, exp: now + this.ttlMs });
    return token;
  }

  take(token) {
    const e = typeof token === 'string' ? this.items.get(token) : undefined;
    if (!e) return null;
    this.items.delete(token);
    return e.exp > this.now() ? e.data : null;
  }
}
