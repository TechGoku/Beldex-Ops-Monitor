/* Beldex Ops Monitor service worker: app-shell cache + Web Push. */
const CACHE = 'bdxmon-v6';
const SHELL = [
  '/', '/index.html', '/styles.css', '/theme.js', '/app.js', '/core.js', '/ui.js', '/views.js', '/manage.js', '/settings.js', '/passkeys.js',
  '/charts.js', '/qr.js', '/importer.js', '/manifest.webmanifest', '/icons/icon.svg', '/icons/icon-192.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

// Network-first for the shell (always fresh when online), never cache the API.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  event.respondWith((async () => {
    try {
      const res = await fetch(event.request);
      if (res.ok && SHELL.includes(url.pathname)) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(event.request, copy));
      }
      return res;
    } catch (e) {
      const cached = await caches.match(event.request, { ignoreSearch: true });
      if (cached) return cached;
      if (event.request.mode === 'navigate') return caches.match('/index.html');
      throw e;
    }
  })());
});

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { title: 'Beldex Ops Monitor', body: event.data && event.data.text() }; }
  const crit = d.severity === 'crit';
  const actions = d.alertId ? [{ action: 'ack', title: 'Acknowledge' }, { action: 'open', title: 'Open' }] : [];
  event.waitUntil(self.registration.showNotification(d.title || 'Beldex Ops Monitor', {
    body: d.body || '',
    tag: d.tag || undefined,
    renotify: !!d.tag,
    requireInteraction: crit,
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-72.png',
    timestamp: d.ts || Date.now(),
    vibrate: crit ? [200, 100, 200, 100, 400] : [120],
    data: { url: d.url || '/', alertId: d.alertId || null },
    actions,
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { url, alertId } = event.notification.data || {};
  if (event.action === 'ack' && alertId) {
    event.waitUntil(fetch(`/api/alerts/${encodeURIComponent(alertId)}/ack`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-bdxmon': '1', 'x-bdxmon-via': 'notification' },
    }).then((r) => r.ok || r.status === 404 /* already resolved */, () => false).then((ok) => (ok ? null
      : self.registration.showNotification('Not acknowledged', {
        body: 'Could not reach the monitor, or you are signed out. Tap to open it.',
        icon: '/icons/icon-192.png', badge: '/icons/badge-72.png', tag: 'ack-failed', data: { url: '#/alerts' },
      }))));
    return;
  }
  const target = new URL(url && url.startsWith('#') ? `/${url}` : (url || '/'), self.location.origin).href;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // Only a window that shows the dashboard can go to the alert: the status page or a text
    // file of this site opened in another tab would get the focus and stay where it is.
    const dashboard = all.find((c) => {
      try { const u = new URL(c.url); return u.origin === self.location.origin && (u.pathname === '/' || u.pathname === '/index.html'); } catch { return false; }
    });
    if (dashboard) {
      try { await dashboard.focus(); } catch { /* it is told where to go all the same */ }
      dashboard.postMessage({ type: 'navigate', url: target });
      return;
    }
    await self.clients.openWindow(target);
  })());
});

// Browsers may rotate subscriptions; re-register the new one.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const old = event.oldSubscription;
    const key = old && old.options && old.options.applicationServerKey;
    if (!key) return;
    const sub = event.newSubscription || await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await fetch('/api/push/subscribe', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-bdxmon': '1' },
      body: JSON.stringify({ subscription: sub.toJSON(), label: 'Renewed device' }),
    });
    if (old) {
      await fetch('/api/push/unsubscribe', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-bdxmon': '1' },
        body: JSON.stringify({ endpoint: old.endpoint }),
      });
    }
  })());
});
