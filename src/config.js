import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

function bool(v, dflt = false) {
  if (v == null || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

const publicUrl = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');

export const ANDROID_PACKAGE = 'io.beldex.opsmonitor';

/** A valid Android application id, or the default (with a warning) when it is not one. */
export function androidPackageName(value, log = console) {
  const v = String(value || '').trim();
  if (!v) return ANDROID_PACKAGE;
  if (/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(v)) return v;
  log.warn(`[config] ANDROID_APP_PACKAGE "${v.slice(0, 80)}" is not a valid package name — using ${ANDROID_PACKAGE}`);
  return ANDROID_PACKAGE;
}

/**
 * SHA-256 fingerprints of the Android app's signing certificates ("AB:CD:…", 32 bytes),
 * from a comma-separated list or an array. Anything else is left out with a warning.
 */
export function androidFingerprints(value, log = console) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  const out = [];
  for (const raw of list) {
    const v = String(raw).trim().toUpperCase();
    if (!v) continue;
    if (/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(v)) { if (!out.includes(v)) out.push(v); }
    else log.warn(`[config] ANDROID_CERT_SHA256: ignoring "${v.slice(0, 100)}" — expected 32 colon-separated hex bytes`);
  }
  return out;
}

export const config = {
  port: Number(process.env.PORT || 8787),
  host: process.env.HOST || '0.0.0.0',
  dataDir: path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data')),
  publicDir: path.join(ROOT, 'public'),
  agentDir: path.join(ROOT, 'agent'),
  publicUrl,
  adminPassword: process.env.ADMIN_PASSWORD || '',
  trustProxy: bool(process.env.TRUST_PROXY, false),
  // Cookies need Secure when served over HTTPS (required for Web Push anyway).
  cookieSecure: bool(process.env.COOKIE_SECURE, publicUrl.startsWith('https://')),
  vapidSubject: process.env.VAPID_SUBJECT || 'mailto:admin@localhost',
  // Optional dead-man's switch (healthchecks.io, Uptime Kuma push, …) pinged after every check cycle.
  heartbeatUrl: process.env.HEARTBEAT_URL || '',
  // Prometheus metrics on /metrics, readable with this bearer token. Off when empty.
  metricsToken: process.env.METRICS_TOKEN || '',
  // Android app (Trusted Web Activity): published as Digital Asset Links so the app opens without a browser bar.
  androidPackage: androidPackageName(process.env.ANDROID_APP_PACKAGE),
  androidCertSha256: androidFingerprints(process.env.ANDROID_CERT_SHA256),
  // Set by the desktop app when it runs the monitor itself: reachable from that computer only.
  standalone: bool(process.env.STANDALONE, false),
  // Disable the scheduler (used by tests that drive cycles manually).
  noScheduler: bool(process.env.NO_SCHEDULER, false),
};
