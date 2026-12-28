import crypto from 'node:crypto';
import { randomToken, safeEqual, safeDecode } from './util.js';

const SESSION_DAYS = 30;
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
    this.attempts = new Map();
    const a = store.auth;
    if (!a.sessionSecret) a.sessionSecret = randomToken(32);
    // ADMIN_PASSWORD applies when it is new or was changed. An unchanged value must not
    // undo a password that was changed in Settings since.
    if (adminPassword && !verifyPassword(adminPassword, a.envPasswordHash)) {
      if (!verifyPassword(adminPassword, a.passwordHash)) {
        if (a.passwordHash) a.sessionSecret = randomToken(32); // sign out every device
        a.passwordHash = hashPassword(adminPassword);
        log.info('[auth] admin password set from ADMIN_PASSWORD');
      }
      a.envPasswordHash = hashPassword(adminPassword);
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
    this.store.saveConfig();
  }

  sign(payload) {
    const scope = payload.startsWith('r1.') ? `\n${this.store.auth.viewerHash}` : '';
    return crypto.createHmac('sha256', this.store.auth.sessionSecret).update(payload + scope).digest('base64url');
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
    if (!value) return null;
    const i = value.lastIndexOf('.');
    if (i < 0) return null;
    const payload = value.slice(0, i);
    const sig = value.slice(i + 1);
    if (!safeEqual(sig, this.sign(payload))) return null;
    const [v, exp] = payload.split('.');
    if (!(Number(exp) > Date.now())) return null;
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
