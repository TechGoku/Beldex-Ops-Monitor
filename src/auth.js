import crypto from 'node:crypto';
import { randomToken, safeEqual, safeDecode } from './util.js';

const SESSION_DAYS = 30;
const MAX_REVOKED = 2000; // signed-out sessions remembered until they would have expired anyway
export const COOKIE = 'bdxmon_session';

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, saltB64, hashB64] = stored.split('$');
  const expected = Buffer.from(hashB64, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(saltB64, 'base64'), expected.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(expected, got);
}

export class Auth {
  constructor(store, { adminPassword = '', cookieSecure = false, log = console } = {}) {
    this.store = store;
    this.cookieSecure = cookieSecure;
    this.log = log;
    this.attempts = new Map();
    const a = store.auth;
    if (!a.sessionSecret) a.sessionSecret = randomToken(32);
    // ADMIN_PASSWORD applies when it is new or was changed. An unchanged value must not
    // undo a password that was changed in Settings since.
    if (adminPassword && !verifyPassword(adminPassword, a.envPasswordHash)) {
      if (!verifyPassword(adminPassword, a.passwordHash)) {
        if (a.passwordHash) { a.sessionSecret = randomToken(32); a.revoked = {}; } // sign out every device
        a.passwordHash = hashPassword(adminPassword);
        log.info('[auth] admin password set from ADMIN_PASSWORD');
      }
      a.envPasswordHash = hashPassword(adminPassword);
    }
    // The two passwords must differ: sign-in tries the admin password first, so the same
    // password for both would make every read-only user an admin.
    if (adminPassword && a.viewerHash && verifyPassword(adminPassword, a.viewerHash) && verifyPassword(adminPassword, a.passwordHash)) {
      a.viewerHash = null;
      log.warn('[auth] read-only access was switched off: its password is the same as ADMIN_PASSWORD — set a different one in Settings');
    }
    if (!a.passwordHash) {
      const generated = randomToken(12);
      a.passwordHash = hashPassword(generated);
      log.info('');
      log.info('================================================================');
      log.info(`  Generated admin password: ${generated}`);
      log.info('  Change it in Settings, or set ADMIN_PASSWORD and restart.');
      log.info('================================================================');
      log.info('');
    }
    store.saveConfig();
  }

  setPassword(pw) {
    this.store.auth.passwordHash = hashPassword(pw);
    this.store.saveConfig();
  }

  checkPassword(pw) {
    return verifyPassword(pw, this.store.auth.passwordHash);
  }

  /** Invalidates every existing session (log out all devices). */
  rotateSecret() {
    this.store.auth.sessionSecret = randomToken(32);
    this.store.auth.revoked = {}; // nothing signed with the old secret is valid any more
    this.store.saveConfig();
  }

  /** Payload ("v1.<exp>.<nonce>") of a correctly signed cookie, else null. */
  payloadOf(value) {
    if (!value || typeof value !== 'string') return null;
    const i = value.lastIndexOf('.');
    if (i < 0) return null;
    const payload = value.slice(0, i);
    return safeEqual(value.slice(i + 1), this.sign(payload)) ? payload : null;
  }

  /**
   * Sign out one session: its cookie stays unusable even for someone who kept a copy.
   * Sessions are stateless, so the server remembers the signed-out ones (nonce -> expiry)
   * until they would have expired anyway. None is ever forgotten earlier: a session that
   * dropped off the list would work again. Should the list grow past its limit, every
   * session is ended instead (a new session key), which empties it.
   */
  revoke(value) {
    const payload = this.payloadOf(value); // only real sessions, or anyone could fill the list
    if (!payload) return false;
    const [, exp, nonce] = payload.split('.');
    const now = Date.now();
    if (!nonce || !(Number(exp) > now)) return false;
    const list = Object.fromEntries(Object.entries(this.store.auth.revoked || {}).filter(([, e]) => e > now));
    list[nonce] = Number(exp);
    if (Object.keys(list).length > MAX_REVOKED) {
      this.log.warn(`[auth] more than ${MAX_REVOKED} signed-out sessions to remember: every device is signed out`);
      this.rotateSecret();
      return true;
    }
    this.store.auth.revoked = list;
    this.store.saveConfig();
    return true;
  }

  sign(payload) {
    const scope = payload.startsWith('r1.') ? `\n${this.store.auth.viewerHash}` : '';
    return crypto.createHmac('sha256', this.store.auth.sessionSecret).update(payload + scope).digest('base64url');
  }

  /** True when `pw` is the read-only password. */
  isViewerPassword(pw) {
    return verifyPassword(pw, this.store.auth.viewerHash);
  }

  /** Read-only login. Changing or removing the password ends every read-only session. */
  setViewerPassword(pw) {
    this.store.auth.viewerHash = pw ? hashPassword(pw) : null;
    this.store.saveConfig();
  }

  /** 'admin', 'viewer' or null. */
  roleFor(pw) {
    if (this.checkPassword(pw)) return 'admin';
    return verifyPassword(pw, this.store.auth.viewerHash) ? 'viewer' : null;
  }

  issue(role = 'admin') {
    const exp = Date.now() + SESSION_DAYS * 86400000;
    const payload = `${role === 'viewer' ? 'r1' : 'v1'}.${exp}.${randomToken(9)}`;
    return { value: `${payload}.${this.sign(payload)}`, maxAge: SESSION_DAYS * 86400 };
  }

  /** Role of a valid session cookie, else null. */
  verify(value) {
    const payload = this.payloadOf(value);
    if (!payload) return null;
    const [v, exp, nonce] = payload.split('.');
    if (!(Number(exp) > Date.now())) return null;
    const revoked = this.store.auth.revoked;
    if (revoked && Object.hasOwn(revoked, nonce)) return null;
    if (v === 'r1') return this.store.auth.viewerHash ? 'viewer' : null;
    return v === 'v1' ? 'admin' : null;
  }

  cookieHeader(value, maxAge) {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${this.cookieSecure ? '; Secure' : ''}`;
  }

  /** Simple per-IP limiter: 8 failures per 15 minutes. */
  allowAttempt(ip) {
    const now = Date.now();
    const e = this.attempts.get(ip);
    if (!e || e.resetAt < now) return true;
    return e.count < 8;
  }

  recordFailure(ip) {
    const now = Date.now();
    if (this.attempts.size > 1000) for (const [k, v] of this.attempts) if (v.resetAt < now) this.attempts.delete(k);
    const e = this.attempts.get(ip);
    if (!e || e.resetAt < now) this.attempts.set(ip, { count: 1, resetAt: now + 15 * 60000 });
    else e.count++;
  }

  clearFailures(ip) {
    this.attempts.delete(ip);
  }
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = safeDecode(part.slice(i + 1).trim()) ?? '';
  }
  return out;
}
