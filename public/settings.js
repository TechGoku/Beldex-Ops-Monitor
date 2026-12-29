/* Beldex Ops Monitor — settings, this device (install, push, Face ID / fingerprint),
   phone pairing and the guided setup. */
import {
  el, $, put, morph, badge, glyph, icon, toast, act, copy, confirmSheet, promptSheet,
  num, dur, ago, when, txt, arr, obj, plural, own,
} from './ui.js';
import { qrSvg } from './qr.js';
import { ring } from './charts.js';
import { NETWORKS } from './importer.js';
import * as pk from './passkeys.js';
import {
  S, api, refresh, render, desktop, NET_LABEL, saveSettings, testChannel, pause, signOut, forgetPush, getTheme, setTheme,
  isIOS, isStandalone, isInstalled, canInstall, installButton, enablePush, disablePush, checkPush, localOnly, LOCAL_ONLY,
  pageHead, section, group, card, foot, seg, toggle, withReveal,
  rowSwitch, rowInline, rowField, rowActions, rowText, rowNav, copyBtn,
} from './core.js';
import { discoverPanel, backupSection, backupSheet, setupState } from './manage.js';

const btn = (label, onclick, cls = '') => el('button', { type: 'button', class: `btn ${cls}`, onclick }, label);
/** A row saying why something is not offered by a monitor that runs inside the desktop app. */
const localOnlyRow = (consequence) => el('div', { class: 'row' }, glyph('info', { size: 20 }), el('div', { class: 'grow s' }, `${LOCAL_ONLY}, so ${consequence}`));
const PHONE_VIA_CHANNEL = 'To get alerts on your phone, add Slack, Telegram, ntfy or a webhook.';
const tile = (ico, color) => el('span', { class: `ico-tile c-${color}` }, icon(ico, { size: 17, stroke: 2 }));
const rebuild = () => render('rebuild');

/** Shows `msg` in place of a field's help text (and marks the field), or restores the help text. */
function fieldError(input, msg) {
  const hint = input.getAttribute('aria-describedby') && document.getElementById(input.getAttribute('aria-describedby'));
  if (msg) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
  if (!hint) { if (msg) toast(msg, 'error'); return; }
  if (hint.dataset.help == null) hint.dataset.help = hint.textContent;
  hint.textContent = msg || hint.dataset.help;
  hint.classList.toggle('error', !!msg);
}
/** Runs the checks; focuses the first field that fails. checks: [[input, test(value) -> message|null]]. */
function validate(checks) {
  let first = null;
  for (const [input, test] of checks) {
    const msg = test(input.value.trim());
    fieldError(input, msg);
    if (msg && !first) first = input;
  }
  if (first) first.focus();
  return !first;
}

// ------------------------------------------------------------------ navigation

const n0 = () => S.data.settings.notify || {};
const onOff = (v) => (v ? 'On' : 'Off');

const SECTIONS = {
  devices: 'This device and your phones',
  policy: 'Alert policy',
  ntfy: 'ntfy',
  telegram: 'Telegram',
  slack: 'Slack bot',
  webhook: 'Webhook',
  networks: 'Networks',
  thresholds: 'Thresholds',
  'status-page': 'Public status page',
  access: 'Read-only access',
  security: 'Sign-in and security',
  appearance: 'Appearance',
  backup: 'Backup and restore',
};
export const settingsTitle = (arg) => own(SECTIONS, arg);
const wide = window.matchMedia('(min-width: 900px)');

function pushSummary() {
  if (desktop) return ['Built into the desktop app', null];
  return {
    on: ['Works with the app closed', true], off: ['Off on this device', false], insecure: ['Needs the https address', null],
    unsupported: [isIOS() && !isStandalone() ? 'Add the app to your Home Screen first' : 'Not supported by this browser', null],
    denied: ['Blocked in the browser settings', null], unknown: ['Checking…', null],
  }[S.push] || ['', null];
}

/** Switch that enables Web Push on this device (asks for permission) or turns it off. */
function pushSwitch(after = rebuild) {
  const sw = toggle(S.push === 'on', { 'aria-label': 'Push notifications on this device' });
  sw.addEventListener('change', async () => {
    sw.disabled = true;
    try {
      if (sw.checked) { await enablePush(); toast('Notifications are on for this device', 'ok'); } else { await disablePush(); toast('Notifications are off for this device'); }
      await refresh();
    } catch (e) { sw.checked = !sw.checked; toast(e.message, 'error'); }
    sw.disabled = false;
    after();
  });
  return sw;
}

function channelRow(key, { ico, color, title, sub, configured, current }) {
  const cfg = obj(n0()[key]);
  if (!configured) return rowNav({ href: `#/settings/${key}`, ico, color, title, value: 'Set up', current });
  const sw = toggle(!!cfg.enabled, { 'aria-label': `${title} enabled` });
  sw.addEventListener('change', async () => {
    try { await saveSettings({ notify: { [key]: { enabled: sw.checked } } }, `${title} ${sw.checked ? 'on' : 'off'}`); } catch { sw.checked = !sw.checked; }
    if (current) rebuild();
  });
  return el('div', { class: `row has-ico${current ? ' current' : ''}` },
    el('a', { class: 'row-link', href: `#/settings/${key}`, 'aria-current': current ? 'page' : null }, tile(ico, color),
      el('div', { class: 'grow' }, el('div', { class: 't' }, title), sub ? el('div', { class: 's' }, sub) : null)),
    sw);
}

function navList(cur) {
  const d = S.data;
  const s = d.settings;
  const n = n0();
  const nt = obj(n.ntfy); const tg = obj(n.telegram); const sl = obj(n.slack); const wh = obj(n.webhook);
  const [pushSub, pushOn] = pushSummary();
  const is = (k) => cur === k;
  const nets = NETWORKS.filter((x) => d.activeNetworks?.includes(x)).map((x) => NET_LABEL[x]).join(', ');
  const qh = obj(n.quietHours);
  const st = setupState();
  const nav = el('nav', { class: 'settings-nav', 'aria-label': 'Settings sections', 'data-cur': cur || '' },
    section('Notification channels', group(
      el('div', { class: `row has-ico${is('devices') ? ' current' : ''}` },
        el('a', { class: 'row-link', href: '#/settings/devices', 'aria-current': is('devices') ? 'page' : null }, tile('bell', 'red'),
          el('div', { class: 'grow' }, el('div', { class: 't' }, desktop ? 'This computer' : 'Push on this device'), el('div', { class: 's' }, pushSub))),
        pushOn == null ? icon('chevron-right', { size: 18, cls: 'chev' }) : pushSwitch()),
      channelRow('slack', { ico: 'hash', color: 'purple', title: 'Slack bot', configured: !!sl.botTokenSet, current: is('slack'), sub: [txt(sl.channel, null), sl.commands ? 'commands on' : null].filter(Boolean).join(' · ') }),
      channelRow('telegram', { ico: 'send', color: 'sky', title: 'Telegram', configured: !!tg.botTokenSet, current: is('telegram'), sub: tg.commands ? 'commands on' : null }),
      channelRow('ntfy', { ico: 'message', color: 'teal', title: 'ntfy', configured: !!nt.topic, current: is('ntfy'), sub: txt(nt.topic, null) }),
      channelRow('webhook', { ico: 'swap', color: 'indigo', title: 'Webhook', configured: !!wh.urlSet, current: is('webhook'), sub: { discord: 'Discord', slack: 'Slack / Mattermost', json: 'Generic JSON' }[wh.format] })),
    foot('Critical alerts stay on screen until you acknowledge them.')),
    section('Alerts', group(
      rowNav({
        href: '#/settings/policy', ico: 'sliders', color: 'orange', title: 'Alert policy', current: is('policy'),
        sub: [{ info: 'Everything', warn: 'Warnings and critical', crit: 'Critical only' }[n.minSeverity], qh.enabled ? `quiet ${qh.start}–${qh.end}` : null].filter(Boolean).join(' · '),
      }))),
    section('Monitoring', group(
      rowNav({ href: '#/settings/networks', ico: 'globe', color: 'blue', title: 'Networks', sub: nets || 'None polled', current: is('networks') }),
      rowNav({ href: '#/settings/thresholds', ico: 'chart', color: 'gray', title: 'Thresholds', sub: `Checks every ${dur(s.intervals?.checkSec)}`, current: is('thresholds') }))),
    section('Sharing and access', group(
      rowNav({ href: '#/settings/status-page', ico: 'eye', color: 'green', title: 'Public status page', value: onOff(s.statusPage?.enabled), current: is('status-page') }),
      rowNav({ href: '#/settings/access', ico: 'users', color: 'teal', title: 'Read-only access', value: onOff(d.viewerSet), current: is('access') }),
      rowNav({ href: '#/settings/security', ico: 'lock', color: 'dark', title: 'Sign-in and security', sub: S.session.passkeysAvailable ? 'Face ID, fingerprint, password' : 'Password and sessions', current: is('security') }))),
    section('General', group(
      rowNav({ href: '#/settings/appearance', ico: 'sun', color: 'indigo', title: 'Appearance', value: { auto: 'Automatic', light: 'Light', dark: 'Dark' }[getTheme()], current: is('appearance') }),
      rowNav({ href: '#/settings/backup', ico: 'download', color: 'blue', title: 'Backup and restore', current: is('backup') }),
      rowNav({ href: '#/setup', ico: 'check-circle', color: 'orange', title: 'Setup guide', value: `${st.done} of ${st.total}` }))),
    // The desktop app's own monitor has no sign-in to leave: the app would only sign its window in again.
    el('div', { class: 'sec' }, d.standalone ? null : group(el('button', { type: 'button', class: 'row tap signout', onclick: act(signOut) }, 'Sign out')),
      foot(`Beldex Ops Monitor ${txt(d.version, '')}${d.lastCycle?.at ? ` · last check cycle ${ago(d.lastCycle.at)} (${num(d.lastCycle.ms)} ms)` : ''}`)));
  return nav;
}
function updateNav() {
  const nav = $('.settings-nav');
  if (nav) morph(nav, navList(nav.dataset.cur || null));
}
/** Save, then bring the section list in line with the new state. */
async function save(patch, msg) { await saveSettings(patch, msg); updateNav(); }

export function settingsView(arg) {
  const sec = own(SECTIONS, arg) ? arg : null;
  const shown = sec || 'devices';
  const cur = sec || (wide.matches ? 'devices' : null);
  const pane = el('div', { class: 'settings-pane' }, el('h2', { class: 'pane-title' }, SECTIONS[shown]), PANES[shown]());
  return el('div', { class: 'page' },
    sec ? [el('div', { class: 'desktop-only' }, pageHead({ title: 'Settings' })), el('div', { class: 'mobile-only' }, pageHead({ title: SECTIONS[sec] }))] : pageHead({ title: 'Settings' }),
    el('div', { class: `settings${sec ? ' has-sec' : ''}` }, navList(cur), pane));
}

export function viewerSettingsView() {
  return el('div', { class: 'page' }, pageHead({ title: 'Settings', sub: 'You are signed in read-only' }),
    el('div', { class: 'narrow' }, appearancePane(),
      section('Session', group(rowText(el('div', { class: 't' }, 'Read-only access'), el('div', { class: 's' }, 'You can see everything but cannot change it.')),
        rowActions(btn('Sign out', act(signOut)))))));
}

// ------------------------------------------------------------------ panes

function devicesPane() {
  const d = S.data;
  const n = n0();
  const out = [];
  const state = desktop ? 'desktop' : S.push;
  const rows = [];
  const info = (kind, title, sub, ...extra) => el('div', { class: 'row' }, glyph(kind, { size: 20 }), el('div', { class: 'grow' }, el('div', { class: 't' }, title), el('div', { class: 's' }, sub), ...extra));
  if (state === 'desktop') {
    rows.push(el('div', { class: 'row' }, glyph('ok', { size: 20 }), el('div', { class: 'grow' }, el('div', { class: 't' }, 'Notifications are built into the desktop app'), el('div', { class: 's' }, 'The tray icon shows the overall state.')),
      btn('Send test', act(() => testChannel('desktop')), 'small')));
  } else if (state === 'on' || state === 'off') {
    rows.push(rowSwitch('Push notifications', pushSwitch(), state === 'on' ? 'This device receives alerts, also when the app is closed.' : 'Turn on to get alerts on this device.'));
    if (state === 'on') rows.push(rowActions(btn('Send a test notification', act(() => testChannel('webpush')), 'small')));
  } else if (state === 'insecure') rows.push(info('warn', 'Notifications need HTTPS', 'Open the monitor through its https:// address (set PUBLIC_URL on the server).'));
  else if (state === 'denied') rows.push(info('warn', 'Notifications are blocked', 'Allow notifications for this site in the browser or system settings, then reload.'));
  else if (state === 'unsupported') {
    const ios = isIOS() && !isStandalone();
    rows.push(info('info', ios ? 'Add the app to your Home Screen first' : 'This browser cannot receive push notifications',
      ios ? 'iPhone and iPad deliver notifications only to apps on the Home Screen.' : 'Use ntfy, Telegram or Slack for this device.', ios ? iosSteps() : null));
  } else rows.push(el('div', { class: 'row' }, el('span', { class: 'muted' }, 'Checking this device…')));
  if (!desktop) {
    rows.push(el('div', { class: 'row' }, el('div', { class: 'grow' }, el('div', { class: 't' }, 'Install as an app'),
      el('div', { class: 's' }, isInstalled() ? 'Running as an installed app.' : isIOS() ? 'In Safari: Share, then “Add to Home Screen”.' : canInstall() ? 'Own window, own icon, alerts like a native app.' : 'Use the browser menu: “Install app” or “Add to Home screen”.')),
    isInstalled() ? glyph('ok', { size: 20, label: 'Installed' }) : installButton({ compact: true })));
  }
  out.push(section('This device', group(rows), foot('Critical alerts stay on screen until you act, and have an Acknowledge button.')));

  if (localOnly()) {
    out.push(section('Your phone', group(localOnlyRow(`a phone cannot open it, be paired with it or get its push notifications. ${PHONE_VIA_CHANNEL}`))));
  } else {
    out.push(section('Add a phone or another computer', card(pairPanel()),
      foot('The QR code signs the device in once (valid for 10 minutes) and walks it through installing the app and turning on notifications. No password typing on the phone.')));
  }

  const devs = arr(d.pushDevices);
  out.push(section(`Devices that receive push · ${devs.length}`, devs.length ? group(devs.map((dev) => el('div', { class: 'row' },
    el('div', { class: 'grow' }, el('div', { class: 't' }, txt(dev.label, 'Device')),
      el('div', { class: 's' }, [txt(dev.endpointHost, null), dev.lastOkAt ? `last delivered ${ago(dev.lastOkAt)}` : `added ${ago(dev.createdAt)}`].filter(Boolean).join(' · '))),
    btn('Remove', act(async () => {
      if (!await confirmSheet({ title: `Remove “${txt(dev.label, 'this device')}”?`, message: 'It stops receiving push notifications until it is enabled again on that device.', confirm: 'Remove', destructive: true })) return;
      await api(`/api/push/devices/${encodeURIComponent(dev.id)}`, { method: 'DELETE' });
      await refresh(); await checkPush(); rebuild();
    }), 'small danger'))))
    : card(el('span', { class: 'muted' }, localOnly() ? 'None yet.' : 'None yet. Turn on push above, or pair a phone.'))));

  const desk = toggle(obj(n.desktop).enabled !== false);
  desk.addEventListener('change', () => save({ notify: { desktop: { enabled: desk.checked } } }).catch(() => { desk.checked = !desk.checked; }));
  out.push(section('Desktop app', group(
    rowSwitch('Send alerts to the desktop app', desk, 'Windows, macOS and Linux, while the app is running.'),
    rowActions(btn('Send test to the desktop app', act(() => testChannel('desktop')), 'small'), desktop ? el('span', { class: 'tag' }, 'this is the desktop app') : null))));
  return out;
}

function policyPane() {
  const s = S.data.settings;
  const n = n0();
  const minSev = el('select', {}, [['info', 'Info and above'], ['warn', 'Warnings and critical'], ['crit', 'Critical only']].map(([v, l]) => el('option', { value: v, selected: n.minSeverity === v }, l)));
  const rec = toggle(n.notifyRecovery);
  const rew = toggle(n.notifyRewards);
  const qh = obj(n.quietHours);
  const qhOn = toggle(qh.enabled);
  const qhStart = el('input', { type: 'time', value: qh.start || '23:00' });
  const qhEnd = el('input', { type: 'time', value: qh.end || '07:00' });
  const qhCrit = toggle(qh.allowCritical);
  const remind = el('input', { type: 'number', min: 0, max: 1440, value: s.thresholds.remindEveryMin, inputmode: 'numeric' });
  const debounce = el('input', { type: 'number', min: 1, max: 20, value: s.thresholds.failuresBeforeAlert, inputmode: 'numeric' });
  const ds = obj(n.dailySummary);
  const dsOn = toggle(ds.enabled);
  const dsTime = el('input', { type: 'time', value: ds.time || '09:00' });
  const paused = n.pausedUntil > Date.now();
  return [
    section('What to send', group(
      rowInline('Send notifications for', minSev),
      rowSwitch('Recoveries', rec, 'Tell me when a problem is gone.'),
      rowSwitch('Block rewards', rew, 'Tell me when a masternode receives a reward.'))),
    section('Timing', group(
      rowInline('Checks before alerting', debounce, 'Avoids alerts for one-off network blips. Chain states alert at once.'),
      rowInline('Repeat critical alerts every', remind, 'Minutes until an unacknowledged alert is sent again. 0 = never.'))),
    section('Quiet hours', group(
      rowSwitch('Quiet hours', qhOn, 'Held alerts are delivered when quiet hours end.'),
      rowInline('From', qhStart), rowInline('Until', qhEnd),
      rowSwitch('Let critical alerts through', qhCrit)),
    foot(`Times are in the server’s time zone (${txt(S.data.serverTz, 'unknown')}).`)),
    el('div', { class: 'sec' }, btn('Save alert policy', act(() => save({
      notify: { minSeverity: minSev.value, notifyRecovery: rec.checked, notifyRewards: rew.checked, quietHours: { enabled: qhOn.checked, start: qhStart.value, end: qhEnd.value, allowCritical: qhCrit.checked } },
      thresholds: { remindEveryMin: Number(remind.value), failuresBeforeAlert: Number(debounce.value) },
    }, 'Alert policy saved')), 'primary')),
    section('Daily summary', group(
      rowSwitch('Send a daily summary', dsOn, 'One message a day on every enabled channel — also a sign of life when nothing is wrong.'),
      rowInline('Time', dsTime),
      rowActions(btn('Save', act(() => save({ notify: { dailySummary: { enabled: dsOn.checked, time: dsTime.value } } }, 'Daily summary saved')), 'primary small'),
        btn('Send now', act(async () => {
          const r = await api('/api/notify/summary', { method: 'POST' });
          toast(Object.entries(obj(r.results)).map(([k, v]) => `${k}: ${v}`).join(' · ') || 'No channel is enabled');
        }), 'small'))),
    foot('Current state, incidents, rewards and the lowest uptimes of the last 24 hours.')),
    section('Pause all notifications', group(
      paused ? el('div', { class: 'row' }, glyph('paused', { size: 20 }), el('div', { class: 'grow t' }, `Paused until ${when(n.pausedUntil)}`), btn('Resume', act(async () => { await pause(0); rebuild(); }), 'small primary')) : null,
      rowActions([[60, '1 hour'], [240, '4 hours'], [720, '12 hours'], [1440, '24 hours']].map(([m, l]) => btn(l, act(async () => { await pause(m); rebuild(); }), 'small')))),
    foot('For planned work on everything at once. Alerts still show in the dashboard.')),
  ];
}

const secretPlaceholder = (isSet, example) => (isSet ? 'Saved — type to replace' : example);
const channelActions = (onSave, channel) => rowActions(btn('Save', act(onSave), 'primary small'), btn('Send test', act(() => testChannel(channel)), 'small'));

function ntfyPane() {
  const nt = obj(n0().ntfy);
  const on = toggle(nt.enabled);
  const server = el('input', { type: 'url', value: nt.server || 'https://ntfy.sh', autocomplete: 'off' });
  const topic = el('input', { type: 'text', value: nt.topic || '', placeholder: 'bdx-ops-7f3k9q2x', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' });
  const token = el('input', { type: 'password', placeholder: secretPlaceholder(nt.tokenSet, 'Optional'), autocomplete: 'off' });
  return section('ntfy', group(
    rowSwitch('Send alerts to ntfy', on),
    rowField('Server', server),
    rowField('Topic', topic, 'Letters, digits, “-” and “_”. Use a long random name: anyone who knows it can read your alerts.'),
    rowField('Access token', withReveal(token), 'Only for your own ntfy server or a protected topic.', token),
    channelActions(async () => {
      if (!validate([[topic, (v) => (v && !/^[A-Za-z0-9_-]+$/.test(v) ? 'Only letters, digits, “-” and “_”.' : on.checked && !v ? 'Enter a topic.' : null)]])) return;
      await save({ notify: { ntfy: { enabled: on.checked, server: server.value, topic: topic.value.trim(), ...(token.value ? { token: token.value } : {}) } } }, 'ntfy saved');
      token.value = '';
    }, 'ntfy')),
  foot('Install the ntfy app on your phone (Android or iOS) and subscribe to the same topic. It is a native app, and you can host the server yourself.'));
}

const guide = (title, open, ...steps) => group(el('details', { class: 'guide', open }, el('summary', {}, title, icon('chevron-right', { size: 18, cls: 'chev' })), el('ol', {}, steps.map((s) => el('li', {}, s)))));

function telegramPane() {
  const tg = obj(n0().telegram);
  const on = toggle(tg.enabled);
  const token = el('input', { type: 'password', placeholder: secretPlaceholder(tg.botTokenSet, '123456:ABC…'), autocomplete: 'off' });
  const chat = el('input', { type: 'text', value: tg.chatId || '', placeholder: '123456789', autocomplete: 'off' });
  const cmd = toggle(tg.commands);
  return [section('Telegram', group(
    rowSwitch('Send alerts to Telegram', on),
    rowField('Bot token', withReveal(token), 'From @BotFather.', token),
    rowField('Chat id', chat, 'A number; group chats start with “-”.'),
    rowSwitch('Accept commands from this chat', cmd, '/status /alerts /ack /pause 60 /resume /check'),
    channelActions(async () => {
      if (!validate([
        [token, (v) => (v && !/^\d+:[A-Za-z0-9_-]+$/.test(v) ? 'That does not look like a bot token (123456:ABC…).' : null)],
        [chat, (v) => (v && !/^-?\d+$/.test(v) ? 'The chat id is a number.' : null)]])) return;
      await save({ notify: { telegram: { enabled: on.checked, chatId: chat.value.trim(), commands: cmd.checked, ...(token.value ? { botToken: token.value.trim() } : {}) } } }, 'Telegram saved');
      token.value = '';
    }, 'telegram'))),
  section('Setup', guide('How to create the bot', !tg.botTokenSet,
    'In Telegram, talk to @BotFather and send /newbot. Copy the token it gives you.',
    'Send your new bot any message (or add it to a group and write there).',
    'Open https://api.telegram.org/bot<TOKEN>/getUpdates and copy the number at “chat” → “id”.',
    'Paste both above, save, and press “Send test”.'),
  foot('Commands are only answered in this chat.'))];
}

function slackPane() {
  const sl = obj(n0().slack); // undefined on a server without Slack support: treated as defaults
  const base = String(S.data.publicUrl || location.origin).replace(/\/$/, '');
  const on = toggle(sl.enabled);
  const token = el('input', { type: 'password', placeholder: secretPlaceholder(sl.botTokenSet, 'xoxb-…'), autocomplete: 'off', spellcheck: 'false' });
  const channel = el('input', { type: 'text', value: sl.channel || '', placeholder: 'C0123ABCD', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' });
  const secret = el('input', { type: 'password', placeholder: secretPlaceholder(sl.signingSecretSet, 'From “Basic Information”'), autocomplete: 'off', spellcheck: 'false' });
  const cmd = toggle(sl.commands !== false);
  const urlRow = (label, path) => el('div', { class: 'row copy-row' }, el('div', { class: 'grow' }, el('div', { class: 's' }, label), el('code', {}, `${base}${path}`)), copyBtn(`${base}${path}`, 'Copy', 'Address copied'));
  return [
    section('Slack bot', group(
      rowSwitch('Send alerts to Slack', on),
      rowField('Bot token', withReveal(token), 'Starts with “xoxb-”. Found under “OAuth & Permissions”.', token),
      rowField('Channel', channel, 'The channel ID, for example C0123ABCD (channel details → at the bottom). “#name” also works, but private channels may not be found by name.'),
      channelActions(async () => {
        if (!validate([
          [token, (v) => (v && !/^xox[bp]-[A-Za-z0-9-]+$/.test(v) ? 'A bot token starts with “xoxb-”.' : on.checked && !v && !sl.botTokenSet ? 'Paste the bot token.' : null)],
          [channel, (v) => (v && !/^(?:[CGD][A-Z0-9]{6,20}|#[a-z0-9._-]{1,80})$/.test(v) ? 'Use the channel ID (C…) or #name in lower case.' : on.checked && !v ? 'Enter the channel.' : null)],
          [secret, (v) => (v && !/^[a-f0-9]{16,64}$/i.test(v) ? 'The signing secret is a string of the letters a–f and digits.' : null)]])) return;
        await save({ notify: { slack: { enabled: on.checked, channel: channel.value.trim(), commands: cmd.checked, ...(token.value ? { botToken: token.value.trim() } : {}), ...(secret.value ? { signingSecret: secret.value.trim() } : {}) } } }, 'Slack saved');
        rebuild();
      }, 'slack'))),
    section('Commands and Acknowledge buttons', group(
      rowSwitch('Accept commands from Slack', cmd, 'status · alerts · ack · pause [min] · resume · check · help'),
      rowField('Signing secret', withReveal(secret), 'Lets the monitor check that a command really comes from your Slack app.', secret),
      urlRow('Slash command — Request URL', '/api/slack/commands'),
      urlRow('Interactivity — Request URL', '/api/slack/actions')),
    foot(localOnly() ? `${LOCAL_ONLY}, so Slack cannot deliver commands or button presses to it. Alerts are still sent to the channel.`
      : S.data.publicUrl ? 'Slack must be able to reach these two addresses from the internet. Save with the button above.'
        : 'These addresses use the address you opened the dashboard with; Slack must be able to reach them from the internet. Set PUBLIC_URL on the server to use another one. Save with the button above.')),
    section('Setup', guide('How to create the Slack app', !sl.botTokenSet,
      'On api.slack.com/apps choose “Create New App” → “From scratch”.',
      ['Under “OAuth & Permissions” add the bot scope ', el('code', {}, 'chat:write'), ', then “Install to Workspace”.'],
      'Copy the “Bot User OAuth Token” (xoxb-…) into the field above.',
      'In Slack, invite the bot to your alert channel (/invite @your-app) and paste the channel ID above.',
      'For commands: under “Slash Commands” create a command (for example /bdx) with the first Request URL. Under “Interactivity & Shortcuts” switch it on with the second one.',
      'Copy the “Signing Secret” from “Basic Information”, save, and press “Send test”.')),
  ];
}

function webhookPane() {
  const wh = obj(n0().webhook);
  const on = toggle(wh.enabled);
  const url = el('input', { type: 'password', placeholder: wh.urlSet ? `${txt(wh.urlHint, 'Saved')} — type to replace` : 'https://discord.com/api/webhooks/…', autocomplete: 'off', spellcheck: 'false' });
  const fmt = el('select', {}, [['discord', 'Discord'], ['slack', 'Slack / Mattermost'], ['json', 'Generic JSON']].map(([v, l]) => el('option', { value: v, selected: wh.format === v }, l)));
  return section('Webhook', group(
    rowSwitch('Send alerts to a webhook', on),
    rowField('URL', withReveal(url), 'The address is a secret: whoever has it can post to your channel.', url),
    rowInline('Format', fmt),
    channelActions(async () => {
      if (!validate([[url, (v) => (v && !/^https?:\/\/\S+$/.test(v) ? 'Enter a full http(s) address.' : on.checked && !v && !wh.urlSet ? 'Paste the webhook address.' : null)]])) return;
      await save({ notify: { webhook: { enabled: on.checked, format: fmt.value, ...(url.value ? { url: url.value.trim() } : {}) } } }, 'Webhook saved');
      rebuild();
    }, 'webhook')),
  foot('Works with Discord, Slack incoming webhooks, Mattermost, or anything that accepts a JSON POST.'));
}

function networksPane() {
  const d = S.data;
  const s = d.settings;
  const out = [el('p', { class: 'gfoot', style: { margin: '0 4px 16px' } }, 'Monitor mainnet, testnet and devnet side by side. A network is polled when it is switched on or when something you monitor is on it. Put your own master node daemon first in a list to also get storage and BelNet reachability results.')];
  for (const n of NETWORKS) {
    const cfg = obj(s.networks?.[n]);
    const on = toggle(cfg.enabled);
    const eps = el('textarea', { rows: 3, class: 'mono', spellcheck: 'false', value: arr(cfg.rpcEndpoints).join('\n'), placeholder: `http://your-node:${{ mainnet: 19091, testnet: 29091, devnet: 39091 }[n]}` });
    const warn = el('input', { type: 'number', min: 1, value: cfg.proofWarnMin, inputmode: 'numeric' });
    const crit = el('input', { type: 'number', min: 1, value: cfg.proofCritMin, inputmode: 'numeric' });
    const exp = el('input', { type: 'url', value: cfg.explorerUrl || '', placeholder: 'https://…', autocomplete: 'off' });
    const ref = d.refs?.[n];
    const sum = d.networks?.[n];
    const maj = obj(sum?.majority);
    const epRows = Object.entries(obj(ref?.endpoints));
    const polled = !!d.activeNetworks?.includes(n);
    out.push(section(NET_LABEL[n], group(
      el('div', { class: 'row' }, el('div', { class: 'grow' }, el('div', { class: 't' }, polled ? 'Polled' : 'Not polled'),
        sum ? el('div', { class: 's' }, `${num(sum.active)} active · ${num(sum.decommissioned)} decommissioned · beldexd ${txt(maj.node)} · storage ${txt(maj.storage)} · BelNet ${txt(maj.belnet)}`) : null),
      polled ? badge(ref?.height ? 'ok' : 'warn', ref?.height ? `Height ${num(ref.height)}` : 'No data yet') : null),
      rowSwitch(`Poll ${NET_LABEL[n]}`, on, 'Even when nothing on it is monitored.'),
      rowField('RPC endpoints', eps, 'One per line.'),
      epRows.map(([ep, st]) => el('div', { class: 'row' }, el('div', { class: 'grow' }, el('code', {}, ep), obj(st).ms != null ? el('div', { class: 's num' }, `${num(st.ms)} ms`) : null),
        obj(st).ok ? badge('ok', `Height ${num(st.height)}`) : badge('crit', txt(obj(st).error, `Wrong network (${txt(obj(st).nettype, '?')})`)))),
      rowInline('Uptime proof warning', warn, 'Minutes since the last proof.'),
      rowInline('Uptime proof critical', crit, 'Minutes since the last proof.'),
      rowField('Explorer', exp, 'For the “view on explorer” links.'),
      rowActions(btn(`Save ${NET_LABEL[n]}`, act(() => save({ networks: { [n]: { enabled: on.checked, rpcEndpoints: eps.value.split('\n').map((x) => x.trim()).filter(Boolean), proofWarnMin: Number(warn.value), proofCritMin: Number(crit.value), explorerUrl: exp.value.trim() } } }, `${NET_LABEL[n]} saved`)), 'primary small')))));
  }
  return out;
}

function thresholdsPane() {
  const s = S.data.settings;
  const checkSec = el('input', { type: 'number', min: 15, max: 3600, value: s.intervals?.checkSec, inputmode: 'numeric' });
  const GROUPS_TH = [
    ['Chain and daemons', [['heightLagWarn', 'Daemon lag warning', 'blocks'], ['heightLagCrit', 'Daemon lag critical', 'blocks'], ['stallMin', 'Height stall', 'minutes'],
      ['explorerLagWarn', 'Explorer lag warning', 'blocks'], ['explorerLagCrit', 'Explorer lag critical', 'blocks'], ['missedVotesWarn', 'Missed votes warning', null],
      ['peerWarnMin', 'Fewest peers', null], ['servicePingStaleMin', 'Storage / BelNet ping stale', 'minutes'],
      ['portProbeMin', 'Test master node ports at most every', 'minutes']]],
    ['Servers', [['agentStaleMin', 'Agent silent after', 'minutes'], ['diskWarnPct', 'Disk warning', '%'], ['diskCritPct', 'Disk critical', '%'], ['memWarnPct', 'Memory warning', '%'],
      ['loadWarnPerCpu', 'Load per CPU warning', null], ['clockSkewWarnSec', 'Clock skew warning', 'seconds']]],
    ['Websites and certificates', [['httpLatencyWarnMs', 'Slow response', 'milliseconds'], ['certWarnDays', 'TLS expiry warning', 'days left'], ['certCritDays', 'TLS expiry critical', 'days left']]],
  ];
  const inputs = {};
  return [
    section('Check interval', group(rowInline('Seconds between checks', checkSec),
      rowActions(btn('Save', act(() => save({ intervals: { checkSec: Number(checkSec.value) } }, 'Check interval saved')), 'primary small'))),
    foot('300 seconds (five minutes) is the default: chain, website and port checks follow it. Servers with an agent report every minute on their own, so a problem there still shows up quickly. A shorter interval finds problems sooner but contacts other people’s servers more often.')),
    GROUPS_TH.map(([title, list]) => section(title, group(list.filter(([k]) => s.thresholds[k] !== undefined).map(([k, label, unit]) => {
      inputs[k] = el('input', { type: 'number', step: 'any', value: s.thresholds[k], inputmode: 'decimal' });
      return rowInline(label, inputs[k], unit);
    })))),
    foot('Uptime-proof limits are set per network (mainnet proofs are hourly, testnet and devnet every 10 minutes).'),
    el('div', { class: 'formbar' }, btn('Save thresholds', act(() => save({ thresholds: Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, Number(i.value)])) }, 'Thresholds saved')), 'primary')),
  ];
}

function statusPagePane() {
  const d = S.data;
  const sp = obj(d.settings.statusPage);
  const on = toggle(sp.enabled);
  const title = el('input', { type: 'text', maxlength: 80, value: sp.title || '', placeholder: 'Service status', autocomplete: 'off' });
  const shown = d.targets.filter((t) => t.public).length;
  return section('Public status page', group(
    rowSwitch('Publish the status page', on, `${shown} of ${plural(d.targets.length, 'target')} marked for it`),
    rowField('Title', title),
    rowActions(btn('Save', act(async () => { await save({ statusPage: { enabled: on.checked, title: title.value } }, 'Status page saved'); rebuild(); }), 'primary small'),
      sp.enabled && !localOnly() ? el('a', { class: 'btn small', href: '/status', target: '_blank', rel: 'noopener' }, 'Open status page', icon('external', { size: 14 })) : null),
    localOnly() ? localOnlyRow('nobody else can open its status page. The setting is kept for when you move this setup to a hosted monitor.') : null),
  foot('A page anyone can open without signing in. It shows only the names, state and daily uptime of targets you mark for it — never addresses, keys or alert details. Mark targets in their Edit form or with Select on the dashboard.'));
}

function accessPane() {
  const d = S.data;
  const vw = el('input', { type: 'password', autocomplete: 'new-password', minlength: 10 });
  const setViewer = async (password, msg) => { await api('/api/viewer', { method: 'POST', body: { password } }); toast(msg, 'ok'); await refresh(); rebuild(); };
  return section('Read-only access', group(
    el('div', { class: 'row' }, glyph(d.viewerSet ? 'ok' : 'unknown', { size: 20 }), el('div', { class: 'grow' }, el('div', { class: 't' }, d.viewerSet ? 'A read-only password is set' : 'Off'),
      el('div', { class: 's' }, 'They sign in on the same page with this second password.'))),
    rowField(d.viewerSet ? 'New read-only password' : 'Read-only password', withReveal(vw), 'At least 10 characters. Changing it signs out everyone who used the old one.', vw),
    rowActions(btn('Set password', act(async () => {
      if (!validate([[vw, (v) => (v.length < 10 ? 'Use at least 10 characters.' : null)]])) return;
      await setViewer(vw.value, 'Read-only password set');
    }), 'primary small'),
    d.viewerSet ? btn('Remove access', act(async () => {
      if (!await confirmSheet({ title: 'Remove read-only access?', message: 'Everyone who signed in with the read-only password is signed out.', confirm: 'Remove', destructive: true })) return;
      await setViewer('', 'Read-only access removed');
    }), 'small danger') : null)),
  foot('For people who should see everything but change nothing. Passwords inside addresses, notes, devices and channel settings stay hidden from them.'));
}

function passkeyGroup() {
  const avail = S.session.passkeysAvailable;
  if (avail === undefined) return null; // this server has no passkey support: say nothing
  const name = pk.biometricName();
  if (avail === false) {
    return section('Face ID and fingerprint', group(el('div', { class: 'row' }, glyph('info', { size: 20 }), el('div', { class: 'grow' },
      el('div', { class: 't' }, 'Not available yet'), el('div', { class: 's' }, 'Set PUBLIC_URL on the server to the monitor’s https address, then open the dashboard through it.')))),
    foot('Passkeys are tied to the address of the site, so the monitor needs a fixed https address.'));
  }
  const listBox = el('div', { class: 'group' }, el('div', { class: 'row' }, el('span', { class: 'muted' }, 'Loading…')));
  const extra = el('div', {});
  const draw = async () => {
    let items = [];
    try { items = await pk.list(); } catch (e) { put(listBox, el('div', { class: 'row' }, glyph('warn', { size: 18 }), el('span', { class: 'grow' }, `Could not load: ${e.message}`))); return; }
    const here = pk.hereId();
    if (here && !items.some((p) => p.id === here)) { pk.forgetHere(); pk.setAppLock(false); }
    const ready = await pk.platformReady();
    const canAdd = pk.supported() && (ready || !desktop);
    put(listBox,
      items.map((p) => el('div', { class: 'row has-ico' }, tile('key', 'dark'),
        el('div', { class: 'grow' }, el('div', { class: 't' }, txt(p.label, 'Passkey'), p.id === pk.hereId() ? [' ', el('span', { class: 'tag' }, 'this device')] : null),
          el('div', { class: 's' }, `Added ${when(p.createdAt)}${p.lastUsedAt ? ` · last used ${ago(p.lastUsedAt)}` : ' · not used yet'}`)),
        btn('Delete', act(async () => {
          if (!await confirmSheet({ title: `Delete “${txt(p.label, 'this passkey')}”?`, message: 'That device can no longer sign in with Face ID or fingerprint. The password still works.', confirm: 'Delete', destructive: true })) return;
          await pk.remove(p.id);
          toast('Passkey deleted', 'ok');
          draw();
        }), 'small danger'))),
      !items.length ? el('div', { class: 'row' }, el('span', { class: 'muted' }, 'No passkeys yet.')) : null,
      canAdd ? rowActions(btn(`Add ${name} on this device`, act(async () => {
        const label = await promptSheet({ title: 'Name this device', message: 'So you can tell your passkeys apart later.', label: 'Name', value: pk.defaultLabel(), confirm: 'Continue', maxlength: 40 });
        if (!label) return;
        const res = await pk.register(label);
        if (!res) return; // cancelled in the system sheet
        S.session = { ...S.session, passkeys: true };
        toast(name === 'a passkey' ? 'Passkey added' : `${name[0].toUpperCase()}${name.slice(1)} is set up`, 'ok');
        draw();
      }), 'primary small'))
        : el('div', { class: 'row' }, el('span', { class: 'muted' }, desktop ? 'This computer has no fingerprint reader or face unlock the app can use.' : 'This browser does not support passkeys.')));
    // App lock is only offered where a passkey of this device can open it again.
    if (pk.hereId() && pk.supported()) {
      const lock = toggle(pk.appLockOn());
      lock.addEventListener('change', () => { pk.setAppLock(lock.checked); toast(lock.checked ? 'App lock is on for this device' : 'App lock is off'); });
      put(extra, section('App lock', group(rowSwitch(`Require ${name} when opening the app`, lock, 'Also after more than 5 minutes in the background.')),
        foot(`A privacy screen for this device, on top of the normal sign-in: nothing is shown or loaded until you unlock.${desktop ? ' In the desktop app the tray icon and alerts keep working while it is locked.' : ''} Signing out from the lock screen turns it off.`)));
    } else put(extra);
  };
  draw();
  return [section('Face ID and fingerprint', listBox,
    foot('Sign in with a glance or a touch instead of the password. The check happens on your device and never leaves it — the monitor stores only a public key. Works on the https address only; the password stays as the fallback.')), extra];
}

/** Desktop app only: lock its window with the computer's fingerprint reader or Touch ID. The app itself does the checking. */
function desktopLockGroup() {
  if (!desktop) return null;
  const box = el('div', { class: 'group' }, el('div', { class: 'row' }, el('span', { class: 'muted' }, 'Checking this computer…')));
  const TRAY = 'You can also change this from the tray icon’s menu.';
  const draw = (info) => {
    const kind = info && info.kind;
    if (!kind) {
      put(box, el('div', { class: 'row' }, glyph('info', { size: 20 }), el('div', { class: 'grow' },
        el('div', { class: 't' }, 'No fingerprint reader the app can use'),
        el('div', { class: 's' }, 'On Linux, add a fingerprint in your system settings first. On a Mac, set up Touch ID. Then reopen this page.'))));
      return;
    }
    const what = kind === 'touchid' ? 'Touch ID' : 'fingerprint';
    const sw = toggle(!!info.enabled);
    sw.addEventListener('change', async () => {
      sw.disabled = true;
      let next = info;
      try { next = await desktop.lock.set(sw.checked); } catch { /* unchanged */ }
      if (!!(next && next.enabled) !== sw.checked) toast(`The ${what} check did not succeed — nothing was changed`, 'error');
      else toast(sw.checked ? `The window now needs your ${what} to open` : 'Window lock is off', 'ok');
      draw(next || info);
    });
    put(box, rowSwitch(`Require ${what} to open this window`, sw, `You confirm with your ${what} to turn this on or off. Alerts and the tray icon keep working while the window is locked.`));
  };
  if (desktop.lock && typeof desktop.lock.get === 'function') desktop.lock.get().then(draw, () => draw(null));
  else {
    put(box, el('div', { class: 'row' }, glyph('info', { size: 20 }), el('div', { class: 'grow' },
      el('div', { class: 't' }, 'Lock this window from the tray icon’s menu'),
      el('div', { class: 's' }, '“Require fingerprint to open” on Linux, “Require Touch ID to open” on a Mac.'))));
  }
  return section('Desktop app lock', box, foot(`This locks the app’s window on this computer. It is separate from signing in to the monitor. ${TRAY}`));
}

function securityPane() {
  const cur = el('input', { type: 'password', autocomplete: 'current-password' });
  const next = el('input', { type: 'password', autocomplete: 'new-password', minlength: 10 });
  const keys = S.session.passkeysAvailable === true;
  // Inside the desktop app's own monitor there is no password to know or change: the app signs its window in.
  if (S.data.standalone) {
    return [
      section('Sign-in', group(el('div', { class: 'row' }, glyph('info', { size: 20 }), el('div', { class: 'grow' },
        el('div', { class: 't' }, 'No password needed'),
        el('div', { class: 's' }, 'This monitor runs inside the desktop app and answers this computer only. The app signs its own window in.')))),
      foot('To keep other people at this computer out, lock the window below. To reach a monitor from your phone or other computers, host one and move your setup there with Backup and restore.')),
      desktopLockGroup(),
    ];
  }
  return [
    passkeyGroup(),
    desktopLockGroup(),
    section('Password', group(
      rowField('Current password', withReveal(cur), null, cur),
      rowField('New password', withReveal(next), 'At least 10 characters.', next),
      rowActions(btn('Change password', act(async () => {
        if (!validate([[cur, (v) => (!v ? 'Enter the current password.' : null)], [next, (v) => (v.length < 10 ? 'Use at least 10 characters.' : null)]])) return;
        await api('/api/password', { method: 'POST', body: { current: cur.value, next: next.value } });
        toast('Password changed — other devices were signed out', 'ok');
        cur.value = ''; next.value = '';
      }), 'primary small'))),
    foot(`Changing the password signs out your other devices.${keys ? ' Passkeys keep working after a password change.' : ''}`)),
    section('Sessions', group(rowActions(btn('Sign out', act(signOut), 'small'),
      btn('Sign out all devices', act(async () => {
        if (!await confirmSheet({ title: 'Sign out every device?', message: `All phones, computers and the desktop app have to sign in again — including this one.${keys ? ' Passkeys stay registered; delete them above to take access away from a device.' : ''}`, confirm: 'Sign out all', destructive: true })) return;
        await forgetPush(); // while this session can still tell the monitor to forget the device
        await api('/api/logout-all', { method: 'POST' });
        await signOut();
      }), 'small danger'))),
    foot(`Signing out also turns off push notifications in this browser, so a signed-out device gets no more alert texts. Use “Sign out all devices” when a device was lost or someone should no longer have access — and remove that device under “This device and your phones”, or it keeps receiving push.${keys ? ' A lost device that has a passkey can still sign in until you delete that passkey.' : ''}`)),
  ];
}

function appearancePane() {
  const box = el('div', {});
  const draw = () => put(box, seg([['auto', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']], getTheme(), (v) => { setTheme(v); draw(); updateNav(); }, 'Theme', { block: true }));
  draw();
  return section('Theme', card(box), foot('Automatic follows the light or dark setting of this device.'));
}

const PANES = {
  devices: devicesPane, policy: policyPane, ntfy: ntfyPane, telegram: telegramPane, slack: slackPane, webhook: webhookPane,
  networks: networksPane, thresholds: thresholdsPane, 'status-page': statusPagePane, access: accessPane, security: securityPane,
  appearance: appearancePane, backup: () => backupSection({ withRestore: true }),
};

// ------------------------------------------------------------------ pairing (phone sign-in by QR)

export function pairPanel() {
  const box = el('div');
  let timer;
  const start = act(async () => {
    const { code, expiresAt, url } = await api('/api/pair', { method: 'POST' });
    const link = url || `${location.origin}/#/pair/${code}`;
    const img = el('img', { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg(link, { scale: 5 }))}`, alt: 'QR code that signs a phone in', class: 'qr' });
    const left = el('p', { class: 'small muted num' });
    clearInterval(timer);
    let shown = false;
    const tick = () => {
      if (shown && !img.isConnected) { clearInterval(timer); return; }
      shown = shown || img.isConnected;
      const sec = Math.round((expiresAt - Date.now()) / 1000);
      left.textContent = sec > 0 ? `Expires in ${dur(sec)} · works once` : 'Expired — create a new code';
      if (sec <= 0) { clearInterval(timer); img.classList.add('expired'); }
    };
    timer = setInterval(tick, 1000);
    tick();
    put(box, el('div', { class: 'pair' }, img, el('div', { class: 'body' },
      el('ol', { class: 'howto', style: { marginTop: 0 } },
        el('li', {}, 'Scan the code with the phone’s camera and open the link.'),
        el('li', {}, 'Follow the steps on the phone: install the app, turn on notifications.')),
      el('div', { style: { marginTop: '12px' } }, left),
      el('div', { class: 'inline', style: { marginTop: '10px' } },
        btn('Copy link', () => copy(link, 'Link copied'), 'small'), btn('New code', start, 'small')),
      location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1'
        ? el('p', { class: 'hint' }, 'Phones need the monitor on https:// for notifications. Set PUBLIC_URL and use the HTTPS address.') : null)));
  });
  box.append(el('button', { type: 'button', class: 'btn primary', onclick: start }, icon('qr', { size: 16 }), 'Show pairing QR code'));
  return box;
}

// ------------------------------------------------------------------ this device: install + notifications

function iosSteps() {
  const key = (ico, text) => el('span', { class: 'key' }, icon(ico, { size: 15 }), text);
  return el('ol', { class: 'howto' },
    el('li', {}, 'In Safari, tap ', key('share', 'Share'), ' in the toolbar.'),
    el('li', {}, 'Choose ', key('plus-square', 'Add to Home Screen'), '.'),
    el('li', {}, 'Open ', el('b', {}, 'BDX Ops'), ' from your Home Screen and turn on notifications there.'));
}

/** The steps a phone or computer goes through after signing in: install, notifications, biometrics. */
function deviceSteps() {
  const steps = el('div', { class: 'group steps' });
  const step = (done, title, sub, ...body) => el('div', { class: `step${done ? ' done' : ''}` }, el('span', { class: 'step-n', 'aria-hidden': 'true' }),
    el('div', { class: 'body' }, el('div', { class: 't' }, title, done ? el('span', { class: 'sr-only' }, ' (done)') : null), sub ? el('div', { class: 's' }, sub) : null, ...body));
  const draw = async () => {
    const state = await checkPush();
    const pushOn = state === 'on';
    const installed = isInstalled();
    const ios = isIOS() && !installed;
    const bioReady = S.session.passkeysAvailable === true && await pk.platformReady();
    const bioDone = !!pk.hereId();
    const name = pk.biometricName();
    put(steps,
      step(installed, 'Install the app',
        installed ? 'Running as an installed app.' : ios ? 'iPhone and iPad deliver notifications only to apps on the Home Screen.' : 'Adds Beldex Ops to your home screen or app list, with its own window and icon.',
        !installed && ios ? [iosSteps(), el('p', { class: 'hint' }, 'If the app asks you to sign in after you open it from the Home Screen, use your password or pair once more.')] : null,
        !installed && !ios ? (installButton() || el('p', { class: 'hint' }, 'Open the browser menu and choose “Install app” or “Add to Home screen”. You can also skip this and keep using the browser.')) : null),
      step(pushOn, 'Turn on notifications',
        pushOn ? 'This device receives alerts, also when the app is closed.' : state === 'insecure' ? 'Needs the monitor’s https:// address.' : state === 'denied' ? 'Notifications are blocked for this site. Allow them in the browser or system settings.'
          : state === 'unsupported' ? (ios ? 'Available after step 1, inside the installed app.' : 'This browser cannot receive push. Use ntfy, Telegram or Slack instead.') : 'Critical alerts arrive even when the app is closed.',
        pushOn ? btn('Send a test notification', act(() => testChannel(desktop ? 'desktop' : 'webpush')), 'small')
          : state === 'off' ? btn('Turn on notifications', act(async () => { await enablePush(); toast('Notifications are on', 'ok'); await refresh(); draw(); }), 'primary') : null),
      bioReady ? step(bioDone, `Sign in with ${name}`, bioDone ? 'Set up on this device.' : 'Optional: unlock with a glance or a touch instead of typing the password.',
        bioDone ? null : btn(`Set up ${name}`, act(async () => {
          const res = await pk.register(pk.defaultLabel());
          if (!res) return;
          S.session = { ...S.session, passkeys: true };
          toast(name === 'a passkey' ? 'Passkey added' : `${name[0].toUpperCase()}${name.slice(1)} is set up`, 'ok');
          draw();
        }))) : null,
      step(false, 'You are set', 'Tap a notification to open the node. “Acknowledge” stops the reminders.', el('a', { class: 'btn primary', href: '#/' }, 'Open dashboard')));
  };
  draw();
  return steps;
}

export function welcomeView() {
  return el('div', { class: 'page narrow' },
    pageHead({ title: 'Welcome', sub: 'Two steps and this device gets your alerts' }),
    deviceSteps(),
    foot('Every step can be skipped. You find them again under Settings → This device and your phones.'));
}

// ------------------------------------------------------------------ guided setup

export function setupView() {
  const d = S.data;
  const s = d.settings;
  const st = setupState();
  const done = Object.fromEntries(st.steps.map(([k, , v]) => [k, v]));
  const all = st.done >= st.total;
  const netBoxes = NETWORKS.map((n) => [n, toggle(obj(s.networks?.[n]).enabled || d.activeNetworks?.includes(n), { 'aria-label': NET_LABEL[n] })]);
  const explorerButtons = NETWORKS.filter((n) => obj(s.networks?.[n]).explorerUrl).map((n) => {
    const url = String(s.networks[n].explorerUrl);
    const have = d.targets.some((t) => t.type === 'explorer' && String(t.url || '').replace(/\/$/, '') === url.replace(/\/$/, ''));
    return have ? el('span', { class: 'tag' }, `${NET_LABEL[n]} explorer added`)
      : btn(`Add ${NET_LABEL[n]} explorer`, act(async () => {
        await api('/api/targets', { method: 'POST', body: { type: 'explorer', network: n, name: `${NET_LABEL[n]} explorer`, url } });
        toast('Explorer added', 'ok');
        await refresh();
        rebuild();
      }), 'small');
  });
  const step = (key, title, sub, ...body) => el('div', { class: `step${done[key] ? ' done' : ''}` }, el('span', { class: 'step-n', 'aria-hidden': 'true' }),
    el('div', { class: 'body' }, el('div', { class: 't' }, title, done[key] ? badge('ok', 'Done') : null), sub ? el('div', { class: 's' }, sub) : null, ...body));
  const box = (title, ...kids) => el('div', { class: 'stepbox' }, title ? el('div', { class: 'lbl' }, title) : null, ...kids);
  const n = n0();
  const chan = (key, label) => el('a', { class: `btn small${obj(n[key]).enabled ? ' tint' : ''}`, href: `#/settings/${key}` }, obj(n[key]).enabled ? icon('check', { size: 14 }) : null, label);
  const bio = S.session.passkeysAvailable === true && pk.supported();

  return el('div', { class: 'page narrow' },
    pageHead({ title: 'Setup guide', sub: 'A few minutes, in any order — every step can be skipped', back: { href: '#/', label: 'Dashboard' } }),
    !d.targets.length ? el('div', { class: 'sec' }, group(rowNav({ href: '#/import', ico: 'upload', color: 'green', title: 'Restore from a backup', sub: 'Moving from another server? Bring everything over in one step.' }))) : null,
    el('div', { class: 'card progress sec' },
      ring({ value: (st.done / st.total) * 100, status: 'accent', size: 52, thickness: 6, center: `${st.done}/${st.total}`, label: `${st.done} of ${st.total} steps done` }),
      el('div', { class: 'grow' }, el('b', {}, all ? 'Everything is set up' : `${st.done} of ${st.total} done`),
        el('div', { class: 'small muted' }, all ? 'You can change any of it later in Settings.' : `Next: ${st.steps.find((x) => !x[2])[1].toLowerCase()}`)),
      el('a', { class: `btn ${all ? 'primary' : ''}`, href: '#/' }, all ? 'Open dashboard' : 'Skip for now')),
    el('div', { class: 'group steps sec' },
      step('targets', 'Add what you monitor', d.targets.length ? `${plural(d.targets.length, 'target')} so far. Add more any time.` : 'Start with your masternodes; explorers and servers follow.',
        box('Find your masternodes by wallet address', discoverPanel({ compact: true })),
        box('Networks you run',
          el('div', { class: 'inline', style: { gap: '8px 18px' } }, netBoxes.map(([net, cb]) => el('label', { class: 'check' }, cb, NET_LABEL[net]))),
          el('div', { class: 'inline', style: { marginTop: '10px' } }, btn('Save networks', act(async () => { await saveSettings({ networks: Object.fromEntries(netBoxes.map(([net, cb]) => [net, { enabled: cb.checked }])) }, 'Networks saved'); }), 'small')),
          el('p', { class: 'hint' }, 'Public RPC nodes are preconfigured for mainnet and testnet. Add your own under Settings → Networks (needed for devnet).')),
        box('Explorers, servers and more',
          el('div', { class: 'inline' }, explorerButtons,
            el('a', { class: 'btn small', href: '#/add/server' }, 'Add a server or exit node'),
            el('a', { class: 'btn small', href: '#/add' }, 'Add something else'),
            el('a', { class: 'btn small', href: '#/import' }, 'Import a list')))),
      step('device', 'Get alerts on a device', done.device ? 'At least one device receives push notifications.' : localOnly() ? 'This computer. Your phone is reached through a channel in the next step.' : 'Your phone, this computer, or both.',
        box('This device', el('a', { class: 'btn small primary', href: '#/welcome' }, 'Install and turn on notifications')),
        box('Your phone', localOnly() ? el('p', { class: 'small muted' }, `${LOCAL_ONLY}, so a phone cannot be paired with it. ${PHONE_VIA_CHANNEL}`) : pairPanel())),
      step('channel', 'Add a second channel', 'A second path in case one service is down. Pick any.',
        el('div', { class: 'inline' }, chan('slack', 'Slack bot'), chan('telegram', 'Telegram'), chan('ntfy', 'ntfy'), chan('webhook', 'Webhook'))),
      step('backup', 'Save a backup', done.backup ? `Saved from this browser ${ago(Number(localStorage.getItem('backupSavedAt')))}.` : 'One encrypted file with everything, so a new server is set up in a minute.',
        btn(done.backup ? 'Create a new backup' : 'Create encrypted backup', async () => { if (await backupSheet()) rebuild(); }, done.backup ? 'small' : 'primary')),
      bio ? el('div', { class: `step${pk.hereId() ? ' done' : ''}` }, el('span', { class: 'step-n', 'aria-hidden': 'true' }),
        el('div', { class: 'body' }, el('div', { class: 't' }, `Sign in with ${pk.biometricName()}`, el('span', { class: 'tag' }, 'optional')),
          el('div', { class: 's' }, 'Faster than the password, and it can lock the app on this device.'),
          el('a', { class: 'btn small', href: '#/settings/security' }, 'Open sign-in settings'))) : null),
    el('div', { class: 'inline sec' }, el('a', { class: 'btn primary', href: '#/' }, 'Finish — open dashboard')));
}
