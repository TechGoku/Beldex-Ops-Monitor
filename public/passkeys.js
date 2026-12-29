/* Beldex Ops Monitor — Face ID / fingerprint sign-in with passkeys (WebAuthn).
   The biometric check happens on the device; the monitor only ever sees a public key and
   signatures. Everything here is feature-detected. */

const HEADERS = { 'content-type': 'application/json', 'x-bdxmon': '1' };

async function call(path, method = 'GET', body) {
  const res = await fetch(path, { method, credentials: 'same-origin', headers: HEADERS, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = {};
  try { json = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new Error(json.error || (res.status === 404 ? 'This monitor does not support passkeys yet' : `HTTP ${res.status}`));
  return json;
}

function toBytes(b64url) {
  const s = String(b64url).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
function toB64url(buf) {
  if (buf == null) return null;
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const withIds = (list) => (Array.isArray(list) ? list.map((c) => ({ ...c, id: toBytes(c.id) })) : undefined);

export const supported = () => typeof window.PublicKeyCredential === 'function' && !!navigator.credentials;
/** True when this device itself can check a face, finger or PIN (not only a USB key). */
export async function platformReady() {
  if (!supported()) return false;
  try { return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(); } catch { return false; }
}

const isApple = () => /iphone|ipad|ipod|macintosh|mac os/i.test(navigator.userAgent);
/** What this platform calls it. */
export function biometricName() {
  const ua = navigator.userAgent;
  if (/iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'Face ID or Touch ID';
  if (isApple()) return 'Touch ID';
  if (/android/i.test(ua)) return 'fingerprint or face unlock';
  if (/windows/i.test(ua)) return 'Windows Hello';
  return 'a passkey';
}
export function defaultLabel() {
  const ua = navigator.userAgent;
  if (/iphone/i.test(ua)) return 'iPhone';
  if (/ipad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/android/i.test(ua)) return 'Android phone';
  if (/mac/i.test(ua)) return 'Mac';
  if (/windows/i.test(ua)) return 'Windows PC';
  if (/linux/i.test(ua)) return 'Linux computer';
  return 'This device';
}

/** The person dismissed the system sheet or it timed out: not an error worth showing. */
const cancelled = (e) => e && (e.name === 'NotAllowedError' || e.name === 'AbortError');

/** Signs in with a passkey. Resolves { ok, role } — or null when the person cancelled. */
export async function login() {
  if (!supported()) throw new Error('This browser does not support passkeys');
  const { options, token } = await call('/api/passkeys/login/options', 'POST', {});
  const publicKey = { ...options, challenge: toBytes(options.challenge), allowCredentials: withIds(options.allowCredentials) };
  let cred;
  try { cred = await navigator.credentials.get({ publicKey }); } catch (e) {
    if (cancelled(e)) return null;
    throw new Error(e?.name === 'SecurityError' ? 'Passkeys only work on the monitor’s https address' : (e?.message || 'The passkey could not be used'));
  }
  if (!cred) return null;
  const r = cred.response;
  return call('/api/passkeys/login', 'POST', {
    token,
    response: {
      id: cred.id, rawId: toB64url(cred.rawId), type: cred.type,
      response: { clientDataJSON: toB64url(r.clientDataJSON), authenticatorData: toB64url(r.authenticatorData), signature: toB64url(r.signature), userHandle: toB64url(r.userHandle) },
    },
  });
}

/** Creates a passkey on this device. Resolves the server's answer — or null when cancelled. */
export async function register(label) {
  if (!supported()) throw new Error('This browser does not support passkeys');
  const { options, token } = await call('/api/passkeys/register/options', 'POST', {});
  const publicKey = {
    ...options, challenge: toBytes(options.challenge), user: { ...options.user, id: toBytes(options.user.id) },
    excludeCredentials: withIds(options.excludeCredentials),
  };
  let cred;
  try { cred = await navigator.credentials.create({ publicKey }); } catch (e) {
    if (cancelled(e)) return null;
    if (e?.name === 'InvalidStateError') throw new Error('This device already has a passkey for this monitor');
    throw new Error(e?.name === 'SecurityError' ? 'Passkeys only work on the monitor’s https address' : (e?.message || 'The passkey could not be created'));
  }
  if (!cred) return null;
  const r = cred.response;
  const res = await call('/api/passkeys/register', 'POST', {
    token, label,
    response: {
      id: cred.id, rawId: toB64url(cred.rawId), type: cred.type,
      response: { clientDataJSON: toB64url(r.clientDataJSON), attestationObject: toB64url(r.attestationObject), transports: typeof r.getTransports === 'function' ? r.getTransports() : [] },
    },
  });
  // The list names passkeys by the server's id; fall back to the credential id.
  rememberHere(res?.passkey?.id || res?.id || cred.id);
  return res || {};
}

export async function list() { return (await call('/api/passkeys')).passkeys || []; }
export async function remove(id) {
  await call(`/api/passkeys/${encodeURIComponent(id)}`, 'DELETE');
  if (hereId() === id) { forgetHere(); setAppLock(false); }
}

// ------------------------------------------------------------------ this device

const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const set = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } };

/** Id of the passkey that was created on this device (so the app lock is only offered where it can be opened). */
export const hereId = () => get('passkeyId');
function rememberHere(id) { set('passkeyId', id); }
export function forgetHere() { set('passkeyId', null); }

/** App lock: a privacy screen for this device, on top of the normal sign-in. */
export const appLockOn = () => get('appLock') === '1' && !!hereId() && supported();
export function setAppLock(on) { set('appLock', on ? '1' : null); }
/** Away for longer than this and the app asks again. */
export const RELOCK_MS = 5 * 60 * 1000;
