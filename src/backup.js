import crypto from 'node:crypto';
import { VERSION } from './util.js';

/*
 * Passphrase-encrypted backup file.
 *
 * Symmetric only, on purpose: a 256-bit AES key derived with a memory-hard KDF has no known
 * quantum attack (Grover's search still leaves 128 bits of work), whereas today's public-key
 * schemes do. So the file stays safe to keep for years, as long as the passphrase is good.
 *
 *   key  = scrypt(passphrase, salt, N=65536, r=8, p=1) -> 32 bytes   (64 MiB per guess)
 *   data = AES-256-GCM(key, nonce, JSON) || 16-byte tag, base64
 *
 * Every other field of the envelope is authenticated too (as additional data), so a changed
 * header fails exactly like a wrong passphrase.
 */
const APP = 'beldex-ops-monitor';
const KDF = { name: 'scrypt', N: 65536, r: 8, p: 1 };
const CIPHER = 'aes-256-gcm';
const TAG_BYTES = 16;
// Parameters come from the file: bound what it can make us allocate, and how long it can
// keep one of the few worker threads busy (the work is N * r * p; ours is 2^19, about 0.2 s).
const MAX_KDF_BYTES = 256 * 1024 * 1024;
const MAX_KDF_WORK = 2 ** 22;

export class BackupError extends Error {}
const damaged = () => new BackupError('Wrong passphrase or damaged backup file');

/** JSON with sorted keys and no spaces: the same bytes whatever order the file's fields are in. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/** Runs on the thread pool: a guess costs 64 MiB and ~0.2 s, and the server keeps answering meanwhile. */
function deriveKey(passphrase, { N, r, p }, salt) {
  return new Promise((resolve, reject) => {
    // The same passphrase typed on another system must give the same bytes.
    crypto.scrypt(String(passphrase).normalize('NFC'), salt, 32, { N, r, p, maxmem: 160 * N * r }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

function aad(envelope) {
  const { data, ...header } = envelope;
  return Buffer.from(canonical(header), 'utf8');
}

/** Envelope for `obj` (anything JSON), readable only with `passphrase`. */
export async function encryptBackup(obj, passphrase) {
  const salt = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const envelope = {
    app: APP, format: 2, encrypted: true, exportedAt: new Date().toISOString(), version: VERSION,
    kdf: { ...KDF, salt: salt.toString('base64') },
    cipher: { name: CIPHER, nonce: nonce.toString('base64') },
  };
  const cipher = crypto.createCipheriv(CIPHER, await deriveKey(passphrase, KDF, salt), nonce);
  cipher.setAAD(aad(envelope));
  const body = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { ...envelope, data: body.toString('base64') };
}

/** True for something that claims to be one of our encrypted backups (it may still be damaged). */
export function isBackupEnvelope(e) {
  return !!e && typeof e === 'object' && !Array.isArray(e) && e.app === APP && e.format === 2 && e.encrypted === true;
}

/**
 * The object inside an envelope. Throws BackupError when the passphrase is wrong or the file
 * was changed in any way; the two cannot be told apart, and nothing of the content is returned.
 */
export async function decryptBackup(envelope, passphrase) {
  if (!isBackupEnvelope(envelope)) throw new BackupError('This is not an encrypted Beldex Ops Monitor backup');
  const { kdf, cipher, data } = envelope;
  const bytes = (v) => (typeof v === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(v) ? Buffer.from(v, 'base64') : Buffer.alloc(0));
  const salt = bytes(kdf?.salt);
  const nonce = bytes(cipher?.nonce);
  const body = bytes(data);
  const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
  const shapeOk = kdf?.name === 'scrypt' && cipher?.name === CIPHER
    && int(kdf.N, 2 ** 14, 2 ** 24) && (kdf.N & (kdf.N - 1)) === 0 && int(kdf.r, 1, 32) && int(kdf.p, 1, 16)
    && 128 * kdf.N * kdf.r <= MAX_KDF_BYTES && kdf.N * kdf.r * kdf.p <= MAX_KDF_WORK
    && salt.length >= 16 && salt.length <= 64 && nonce.length === 12 && body.length > TAG_BYTES;
  if (!shapeOk || typeof passphrase !== 'string') throw damaged();
  let key;
  try { key = await deriveKey(passphrase, kdf, salt); } catch { throw damaged(); }
  try {
    const decipher = crypto.createDecipheriv(CIPHER, key, nonce);
    decipher.setAAD(aad(envelope));
    decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
    const text = Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString('utf8');
    return JSON.parse(text);
  } catch {
    throw damaged();
  }
}
