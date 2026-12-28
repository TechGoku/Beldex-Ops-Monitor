import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

function bool(v, dflt = false) {
  if (v == null || v === '') return dflt;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

const publicUrl = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');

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
  // Disable the scheduler (used by tests that drive cycles manually).
  noScheduler: bool(process.env.NO_SCHEDULER, false),
};
