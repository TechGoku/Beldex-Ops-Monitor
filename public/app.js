/* Beldex Ops Monitor — dashboard shell (no build step, no framework): routing, top bar and
   tab bar, sign-in, app lock and start-up. Views live in views.js, manage.js, settings.js. */
import { el, $, put, morph, morphChildren, icon, orb, toast, announce, initTips, act, num, txt, when, own, dismissSheets } from './ui.js';
import {
  S, api, refresh, setRenderer, route, connectStream, closeStream, isAdmin, desktop, pause, overallSummary, relockIfAway,
  loadSession, signedIn, checkPush, installButton, signOut, emptyState, pageHead, withReveal, idOf, NET_LABEL, targetHref,
} from './core.js';
import { dashboardView, alertsView, eventsView, reportsView, detailView, panels, prunePanels } from './views.js';
import { addView, editView, importView, ADD_TITLE } from './manage.js';
import { settingsView, viewerSettingsView, welcomeView, setupView, settingsTitle } from './settings.js';
import * as pk from './passkeys.js';

const FORM_ROUTES = new Set(['settings', 'add', 'edit', 'import', 'setup', 'welcome']);
const ADMIN_ROUTES = new Set(['add', 'edit', 'import', 'setup']);
const APP_TITLE = 'Beldex Ops Monitor'; // as in index.html: what the tab is called while nothing is shown
let lastRouteKey = null;

/** A route that is not for this session: go to `hash` without leaving the old one in the history. */
function redirect(hash) {
  location.replace(hash);
  return el('div', { class: 'page' });
}

// ------------------------------------------------------------------ shell

function viewFor(r) {
  if (!isAdmin() && ADMIN_ROUTES.has(r.name)) {
    return el('div', { class: 'page' }, pageHead({ title: 'Read-only' }),
      el('div', { class: 'card' }, emptyState({ status: 'info', iconName: 'eye', title: 'You are signed in read-only', text: 'Changing the setup needs the admin password.', actions: el('a', { class: 'btn primary', href: '#/' }, 'Back to dashboard') })));
  }
  switch (r.name) {
    case 't': return detailView(r.arg);
    case 'alerts': return alertsView();
    case 'events': return eventsView();
    case 'reports': return reportsView();
    case 'settings': return isAdmin() ? settingsView(r.arg) : viewerSettingsView();
    case 'add': return addView(r.arg);
    case 'edit': return editView(r.arg);
    case 'import': return importView();
    case 'setup': return setupView();
    // Setting up a device (push, passkey) is for the admin: a read-only session gets the dashboard.
    case 'welcome': return isAdmin() ? welcomeView() : redirect('#/');
    case 'pair': return redirect(isAdmin() ? '#/welcome' : '#/');
    default: return dashboardView();
  }
}

/** One view failing must not blank the app: say what happened and offer a way on. */
function errorView(e) {
  return el('div', { class: 'page' }, pageHead({ title: 'Something went wrong' }),
    el('div', { class: 'card', role: 'alert' }, emptyState({
      status: 'crit', title: 'This page could not be displayed',
      text: `The rest of the monitor keeps running and alerts are still sent. Details: ${String(e?.message || e)}`,
      actions: [
        el('button', { type: 'button', class: 'btn primary', onclick: () => renderApp(true) }, 'Try again'),
        el('a', { class: 'btn', href: '#/' }, 'Dashboard'),
        el('button', { type: 'button', class: 'btn', onclick: () => location.reload() }, 'Reload the app')],
    })));
}
function safeView(r) {
  try { return viewFor(r); } catch (e) { console.error(e); return errorView(e); }
}

function pageMeta(r) {
  const home = { href: '#/', label: 'Dashboard' };
  const t = r.arg ? S.data.targets.find((x) => x.id === r.arg) : null;
  switch (r.name) {
    case 't': return { title: t ? txt(t.name, 'Target') : 'Not found', back: home };
    case 'alerts': return { title: 'Alerts' };
    case 'events': return { title: 'Events' };
    case 'reports': return { title: 'Reports' };
    case 'settings': return isAdmin() && settingsTitle(r.arg) ? { title: settingsTitle(r.arg), back: { href: '#/settings', label: 'Settings' } } : { title: 'Settings' };
    case 'add': return own(ADD_TITLE, r.arg) ? { title: own(ADD_TITLE, r.arg), back: { href: '#/add', label: 'Add' } } : { title: 'Add to monitor', back: home };
    case 'edit': return { title: 'Edit', back: t ? { href: targetHref(t.id), label: txt(t.name, 'Back') } : home };
    case 'import': return { title: 'Import', back: home };
    case 'setup': return { title: 'Setup guide', back: home };
    case 'welcome': return { title: 'Welcome', back: home };
    default: return { title: 'Dashboard' };
  }
}

function navLinks(r) {
  const open = S.data.alerts.filter((a) => !a.acked && a.severity !== 'info').length;
  return [
    ['home', '#/', 'Dashboard', 'grid'],
    ['alerts', '#/alerts', 'Alerts', 'bell', open],
    ['reports', '#/reports', 'Reports', 'chart'],
    ['events', '#/events', 'Events', 'list'],
    ['settings', '#/settings', 'Settings', 'gear'],
  ].map(([name, href, label, ico, count]) => {
    const active = r.name === name || (name === 'home' && ['t', 'add', 'edit', 'import', 'setup'].includes(r.name)) || (name === 'settings' && r.name === 'welcome');
    return { href, label, ico, count, active };
  });
}

function renderChrome(r) {
  const d = S.data;
  const meta = pageMeta(r);
  const nets = d.activeNetworks?.length ? d.activeNetworks : ['mainnet'];
  const paused = d.settings.notify.pausedUntil > Date.now();
  const links = navLinks(r);
  const countOf = (l) => (l.count ? el('span', { class: 'count', 'aria-label': `${l.count} open` }, l.count > 99 ? '99+' : l.count) : null);
  morphChildren($('.topbar-in'), [
    meta.back ? el('a', { class: 'back', href: meta.back.href }, icon('chevron-left', { size: 22, stroke: 2.2 }), el('span', {}, meta.back.label)) : el('span', { class: 'mobile-only' }),
    el('a', { class: 'brand', href: '#/', 'aria-label': 'Beldex Ops — dashboard' }, icon('pulse', { size: 22, stroke: 2.4 }), el('span', {}, 'Beldex Ops')),
    el('div', { class: 'bar-title', 'aria-hidden': 'true' }, meta.title),
    el('nav', { class: 'seg nav', 'aria-label': 'Sections' }, links.map((l) => el('a', { href: l.href, 'aria-current': l.active ? 'page' : null }, l.label, countOf(l)))),
    el('div', { class: 'heights' },
      S.failures ? el('span', { class: 's-crit' }, icon('wifi-off', { size: 14 }), ' Offline') : null,
      paused ? el('span', { title: `Notifications paused until ${when(d.settings.notify.pausedUntil)}` }, icon('pause', { size: 14 }), ' Paused') : null,
      nets.map((n) => el('span', { title: `${NET_LABEL[n] || n} height` }, `${NET_LABEL[n] || n} `, el('b', {}, num(d.refs?.[n]?.height)))),
      nets.length === 1 && d.networks?.[nets[0]] ? el('span', {}, 'Active MNs ', el('b', {}, num(d.networks[nets[0]].active))) : null),
    el('div', { class: 'bar-actions' },
      el('span', { class: 'desktop-only' }, installButton({ compact: true })),
      r.name === 'home' && isAdmin() && d.targets.length ? el('a', { class: 'icon-btn mobile-only', href: '#/add', 'aria-label': 'Add to monitor' }, icon('plus', { size: 24, stroke: 2.2 })) : null),
  ]);
  morphChildren($('.tabbar'), links.map((l) => el('a', { class: 'tab', href: l.href, 'aria-current': l.active ? 'page' : null },
    icon(l.ico, { size: 23, stroke: l.active ? 2.2 : 1.8 }), el('span', {}, l.label), countOf(l))));
  if (document.title !== `${meta.title} · Beldex Ops`) document.title = `${meta.title} · Beldex Ops`;
}

// The large title scrolls away; the bar then shows it (phones).
let titleBottom = 8;
function measureTitle() {
  const h1 = [...document.querySelectorAll('main h1')].find((h) => h.offsetParent !== null);
  titleBottom = h1 ? h1.getBoundingClientRect().bottom + window.scrollY - 52 : 8;
  onScroll();
}
function onScroll() { $('.topbar')?.classList.toggle('scrolled', window.scrollY > Math.max(4, titleBottom)); }
window.addEventListener('scroll', onScroll, { passive: true });
window.addEventListener('resize', () => { if ($('.topbar')) measureTitle(); }, { passive: true });

let lastSaid = '';
function announceState() {
  const o = overallSummary();
  const c = o.counts;
  const msg = c.crit || c.warn ? `${c.crit} critical, ${c.warn} warning, ${c.ok + c.info} healthy` : `All ${o.total} targets healthy`;
  if (msg !== lastSaid) { if (lastSaid) announce(msg); lastSaid = msg; }
}

/**
 * Draws the app. navigated: true = a new page (scrolls up, animates in); 'rebuild' = the same
 * page built again in place; false = a live update that changes only what differs.
 */
function renderApp(navigated = false) {
  const app = $('#app');
  if (S.locked || !S.authed) {
    // Nothing of the monitor stays on screen: sheets live outside #app (an open one would lie
    // on top of the lock, still usable), and the tab's title names the page that was open.
    dismissSheets();
    if (document.title !== APP_TITLE) document.title = APP_TITLE;
  }
  if (S.locked) {
    if (!desktop) closeStream();
    if (!$('.lock')) put(app, lockView());
    lastRouteKey = null;
    return;
  }
  if (!S.authed) {
    closeStream();
    panels.clear();
    S.selecting = false; S.selected.clear();
    lastRouteKey = null;
    // A sign-in form somebody is typing in stays as it is.
    if (!S.loadError && !S.pairError && $('.login')) return;
    put(app, S.loadError ? offlineView() : loginView());
    return;
  }
  connectStream();
  const r = route();
  const key = `${r.name}/${r.arg || ''}`;
  const fresh = navigated === true || lastRouteKey !== key;
  const rebuild = navigated === 'rebuild';
  // Don't wipe a form the user is typing in because of a background update.
  const keepMain = !fresh && !rebuild && FORM_ROUTES.has(r.name) && $('main')?.firstChild;
  if (!$('.topbar')) {
    put(app, el('a', { class: 'skip', href: '#main', onclick: (e) => { e.preventDefault(); $('main').focus(); } }, 'Skip to content'),
      el('header', { class: 'topbar' }, el('div', { class: 'topbar-in' })), el('main', { id: 'main', tabindex: '-1' }), el('nav', { class: 'tabbar', 'aria-label': 'Sections' }));
  }
  try { renderChrome(r); } catch (e) { console.error(e); }
  if (!keepMain) {
    const main = $('main');
    const y = window.scrollY;
    const typing = !fresh && document.activeElement?.id === 'search' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    const view = safeView(r);
    if (fresh || rebuild || !main.firstChild) {
      put(main, view);
      if (fresh) view.classList?.add('enter');
    } else {
      try { morph(main.firstChild, view); } catch (e) { console.error(e); put(main, safeView(r)); }
    }
    for (const p of main.querySelectorAll('[data-panel]')) {
      const live = panels.get(p.dataset.panel)?.node;
      if (live && live !== p) p.replaceWith(live);
    }
    prunePanels();
    if (typing) { const q = $('#search'); if (q) { q.focus({ preventScroll: true }); try { q.setSelectionRange(...typing); } catch { /* search inputs in some browsers */ } } }
    if (fresh) window.scrollTo(0, 0); else if (rebuild) window.scrollTo(0, y);
    measureTitle();
  }
  lastRouteKey = key;
  try { announceState(); } catch { /* never block drawing */ }
}
setRenderer(renderApp);

window.addEventListener('hashchange', () => {
  // A pairing link opened in a tab that shows the sign-in page: redeem it, as a fresh load does.
  if (!S.authed && !S.locked && route().name === 'pair' && route().arg) { boot(); return; }
  renderApp(true);
  // Keyboard and screen-reader users continue from the new page, not from the old link.
  if (S.authed && !S.locked && document.activeElement && document.activeElement !== document.body) $('main')?.focus({ preventScroll: true });
});
// Relative times ("checked 2m ago") keep moving between server updates.
setInterval(() => { if (S.authed && !S.locked && S.data && document.visibilityState === 'visible') renderApp(); }, 30000);

// ------------------------------------------------------------------ sign-in

const appIcon = () => el('img', { class: 'app-icon', src: '/icons/icon-192.png', alt: '', width: 72, height: 72 });
const canPasskey = () => S.session.passkeys === true && S.session.passkeysAvailable === true && pk.supported();

async function enter() {
  await loadSession().catch(() => {});
  await refresh();
  checkPush().catch(() => {});
}

function loginView() {
  const err = el('div', { class: 'error', role: 'alert' }, S.pairError || '');
  S.pairError = null;
  const pw = el('input', { type: 'password', id: 'pw', autocomplete: 'current-password', required: true, autofocus: !canPasskey(), enterkeyhint: 'go' });
  const submit = el('button', { class: `btn wide${canPasskey() ? '' : ' primary'}`, type: 'submit' }, canPasskey() ? 'Sign in with password' : 'Sign in');
  const busy = (b, on) => { b.disabled = on; if (on) b.setAttribute('aria-busy', 'true'); else b.removeAttribute('aria-busy'); };
  const form = el('form', {
    class: 'card',
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      busy(submit, true);
      try {
        await api('/api/login', { method: 'POST', body: { password: pw.value } });
        await enter();
      } catch (x) {
        err.textContent = x.message;
        pw.select();
      } finally { busy(submit, false); }
    },
  });
  if (canPasskey()) {
    const name = pk.biometricName();
    const keyBtn = el('button', {
      type: 'button', class: 'btn primary wide',
      onclick: async () => {
        err.textContent = '';
        busy(keyBtn, true);
        try {
          const res = await pk.login();
          if (res) await enter(); // null: cancelled in the system sheet — nothing to say
        } catch (x) { err.textContent = x.message; } finally { busy(keyBtn, false); }
      },
    }, icon('lock', { size: 16 }), `Sign in with ${name}`);
    form.append(keyBtn, el('div', { class: 'or', role: 'separator' }, 'or'));
  }
  form.append(el('div', { class: 'field' }, el('label', { class: 'lbl', for: 'pw' }, 'Password'), withReveal(pw)), submit, err);
  return el('main', { class: 'auth' }, el('div', { class: 'auth-card login' },
    appIcon(),
    el('h1', {}, 'Beldex Ops Monitor'),
    el('p', { class: 'muted' }, 'Masternodes, daemons, explorers, exit nodes and servers'),
    form,
    el('p', { class: 'auth-foot' }, 'Lost the password? Run “npm run set-password” on the server.')));
}

function offlineView() {
  const retry = el('button', { type: 'button', class: 'btn primary', onclick: act(() => boot()) }, icon('refresh', { size: 16 }), 'Try again');
  return el('main', { class: 'auth' }, el('div', { class: 'auth-card', role: 'alert' },
    orb('crit', { size: 64, name: 'wifi-off' }),
    el('h1', {}, 'Cannot reach the monitor'),
    el('p', { class: 'muted' }, `There is no connection to ${location.host}. Check your network or VPN — the app keeps trying.`),
    el('div', { class: 'inline', style: { justifyContent: 'center', marginTop: '22px' } }, retry)));
}

// ------------------------------------------------------------------ app lock

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && !hiddenAt) hiddenAt = Date.now(); });
if (desktop) {
  // The desktop app keeps its page "visible" while the window sits in the tray (it must go on
  // receiving alerts), so no visibilitychange comes: there the absence is timed from the
  // window losing and regaining focus.
  window.addEventListener('blur', () => { if (!hiddenAt) hiddenAt = Date.now(); });
  window.addEventListener('focus', () => { relockIfAway(); });
}
/** Asked by core when the app comes back to the foreground, before anything is fetched. */
S.lockCheck = () => {
  const away = hiddenAt && Date.now() - hiddenAt > pk.RELOCK_MS;
  hiddenAt = 0;
  return !!away && S.authed && pk.appLockOn() && S.session.passkeysAvailable === true;
};

function lockView() {
  const err = el('div', { class: 'error', role: 'alert' });
  const name = pk.biometricName();
  const unlock = el('button', {
    type: 'button', class: 'btn primary wide', autofocus: true,
    onclick: async () => {
      err.textContent = '';
      unlock.disabled = true; unlock.setAttribute('aria-busy', 'true');
      try {
        const res = await pk.login();
        if (res) {
          S.locked = false;
          await loadSession().catch(() => {});
          if (S.data) { S.authed = true; renderApp(true); }
          await refresh();
          checkPush().catch(() => {});
          return;
        }
      } catch (x) { err.textContent = x.message; }
      unlock.disabled = false; unlock.removeAttribute('aria-busy');
    },
  }, icon('lock', { size: 16 }), `Unlock with ${name}`);
  return el('main', { class: 'auth lock' }, el('div', { class: 'auth-card' },
    appIcon(),
    el('h1', {}, 'Beldex Ops is locked'),
    el('p', { class: 'muted' }, 'Unlock to see your nodes.'),
    el('div', { class: 'card', style: { padding: '20px', marginTop: '26px' } }, unlock, err),
    el('p', { class: 'auth-foot' }, el('button', {
      type: 'button', class: 'btn plain small',
      // Covered until the session is gone: unlocking first would show the dashboard while signing out is under way.
      onclick: act(async () => { pk.setAppLock(false); await signOut(); S.locked = false; renderApp(); }),
    }, 'Sign out and turn the lock off'))));
}

// ------------------------------------------------------------------ desktop app, service worker, keyboard

if (desktop) {
  desktop.onCommand?.(async (cmd) => {
    try {
      if (cmd.type === 'pause') await pause(cmd.minutes || 60);
      else if (cmd.type === 'resume') await pause(0);
      else if (cmd.type === 'check') { await api('/api/check-now', { method: 'POST' }); await refresh(); }
    } catch (e) { toast(e.message, 'error'); }
  });
  desktop.onNavigate?.((hash) => { if (typeof hash === 'string' && hash.startsWith('#/')) location.hash = hash; });
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'navigate' && e.data.url) {
      try { const u = new URL(e.data.url); if (u.hash) location.hash = u.hash; } catch { /* not a URL */ }
    }
  });
}

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
  const typing = e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]');
  if (e.key === '/' && !typing && !document.querySelector('dialog[open]')) {
    const q = $('#search');
    if (q) { e.preventDefault(); q.focus(); q.select(); } else if (S.authed && !S.locked) { e.preventDefault(); location.hash = '#/'; setTimeout(() => $('#search')?.focus(), 60); }
  } else if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
    if (e.target instanceof Element && e.target.id === 'search') {
      if (S.search) { S.search = ''; e.target.value = ''; e.target.dispatchEvent(new Event('input')); } else e.target.blur();
    } else if (S.selecting && !typing) { S.selecting = false; S.selected.clear(); renderApp(); }
  }
});

// A click handler that forgot to catch must still tell the user.
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  if (!r || r.name === 'AbortError' || r.constructor?.name === 'AuthError') return;
  toast(r.message || 'Something went wrong', 'error');
});

initTips();

// ------------------------------------------------------------------ pairing + boot

async function redeemPairing(code) {
  try {
    await api('/api/pair/redeem', { method: 'POST', body: { code } });
    location.replace('#/welcome');
    await enter();
    return true;
  } catch (e) {
    return e.message;
  }
}

let retryTimer;
async function boot() {
  clearTimeout(retryTimer);
  try {
    const r = route();
    const s = await loadSession();
    S.loadError = null;
    if (!signedIn(s) && r.name === 'pair' && r.arg) {
      const ok = await redeemPairing(r.arg);
      if (ok === true) return;
      S.pairError = ok;
      location.replace('#/');
    }
    if (!signedIn(s)) { renderApp(); return; }
    if (pk.appLockOn() && s.passkeysAvailable === true) {
      S.locked = true;
      renderApp();
      if (desktop) refresh(); // tray status and alerts keep working behind the lock
      return;
    }
    await refresh();
    checkPush().catch(() => {});
  } catch (e) {
    // The monitor did not answer at all: say so instead of offering a sign-in that cannot work.
    S.loadError = e?.message || 'No connection';
    renderApp();
    retryTimer = setTimeout(() => { if (!S.authed && S.loadError) boot(); }, 10000);
  }
}
boot();
