/* Beldex Ops Monitor — adding and editing targets, the agent installer, discovery, import,
   and backup / restore. */
import {
  el, put, badge, glyph, icon, toast, act, copy, confirmSheet, openSheet, uid,
  num, ago, short, when, txt, arr, plural, own,
} from './ui.js';
import { ring } from './charts.js';
import { NETWORKS, HAS_NETWORK, parseImport, keyOf, CSV_TEMPLATE, encryptedBackup } from './importer.js';
import {
  S, api, refresh, render, remember, desktop, NET_LABEL, TYPE_LABEL, TYPE_ICON, ROLE_LABEL, targetHref,
  pageHead, section, group, card, foot, seg, banner, emptyState, field, idOf, toggle, withReveal,
  rowSwitch, rowInline, rowField, rowNav,
} from './core.js';

// ------------------------------------------------------------------ agent installer

const agentBase = () => String(S.data.publicUrl || location.origin).replace(/\/$/, '');
/** Plain http to anything but this machine: the agent token would travel unencrypted. */
function plainHttp() {
  try {
    const u = new URL(agentBase());
    return u.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname);
  } catch { return false; }
}
function installCommands(t, token) {
  const base = agentBase();
  return `curl -fsSL ${base}/agent/install-agent.sh -o install-agent.sh\nsudo bash install-agent.sh --url ${base} --token ${token} --role ${t.role || 'server'}${plainHttp() ? ' --allow-http' : ''}`;
}
const httpWarning = () => (plainHttp() ? el('div', { class: 'banner s-warn', style: { margin: '10px 0 0' } }, glyph('warn', { size: 18 }),
  el('div', { class: 'grow msg' }, 'This monitor is reached over plain http, so the agent token is sent unencrypted. Put the monitor behind https before adding servers.')) : null);

/** The desktop app's built-in monitor listens on this computer only: agents elsewhere cannot reach it. */
const standaloneNote = () => (S.data.standalone ? el('div', { class: 'banner s-info', style: { margin: '0 0 12px' } }, glyph('info', { size: 18 }),
  el('div', { class: 'grow msg' }, 'This monitor runs inside the desktop app and can only be reached from this computer, so an agent on another server cannot report to it. ',
    'To watch servers with agents, host the monitor and move your setup there with Settings → Backup and restore.')) : null);

export function agentSetupPanel(t) {
  const box = el('div', { class: 'card pad' });
  const showToken = (token) => {
    const cmd = installCommands(t, token);
    put(box,
      el('p', {}, 'Run these two commands on the server (needs python3 and systemd).'),
      el('p', { class: 'hint' }, 'The token is shown only now — keep it somewhere safe.'),
      httpWarning(),
      el('pre', { class: 'cmd', style: { margin: '12px 0' }, tabindex: '0', 'aria-label': 'Install commands' }, cmd),
      el('div', { class: 'inline' }, el('button', { type: 'button', class: 'btn primary', onclick: () => copy(cmd, 'Commands copied') }, icon('copy', { size: 16 }), 'Copy commands'),
        el('button', { type: 'button', class: 'btn', onclick: () => copy(token, 'Token copied') }, 'Copy token only')));
  };
  if (S.lastToken && S.lastToken.id === t.id) showToken(S.lastToken.token);
  else {
    box.append(el('div', { class: 'inline' },
      t.lastReportAt ? glyph('ok', { size: 18 }) : glyph('unknown', { size: 18 }),
      el('span', { class: 'grow' }, t.lastReportAt ? `The agent last reported ${ago(t.lastReportAt)}.` : 'No agent has reported yet.'),
      el('button', {
        type: 'button', class: `btn ${t.lastReportAt ? '' : 'primary'}`,
        onclick: act(async () => {
          if (t.lastReportAt && !await confirmSheet({
            title: 'Create a new token?', message: 'The agent that is running now is disconnected until you update its configuration with the new token.', confirm: 'Create token',
          })) return;
          const { token } = await api(`/api/targets/${encodeURIComponent(t.id)}/token`, { method: 'POST' });
          S.lastToken = { id: t.id, token };
          showToken(token);
        }),
      }, t.lastReportAt ? 'New token / reinstall' : 'Show install commands')));
  }
  return section('Agent', standaloneNote(), box,
    foot('The installer downloads the agent from this monitor, runs it as an unprivileged systemd service and detects beldexd, storage-server and belnet units by itself. ',
      el('a', { href: '/agent/install-agent.sh', target: '_blank', rel: 'noopener' }, 'Read the installer'), ' · ', el('a', { href: '/agent/beldex-agent.py', target: '_blank', rel: 'noopener' }, 'Read the agent')));
}

// ------------------------------------------------------------------ add / edit

const ADD_TYPES = [
  ['masternode', 'Masternode', 'On-chain state by public key: decommission, uptime proofs, reachability, votes, versions, rewards.', 'green'],
  ['server', 'Server (agent)', 'Exit node, MN host or explorer host: services, disk, memory, clock, local beldexd and BelNet.', 'indigo'],
  ['explorer', 'Explorer', 'Availability, TLS expiry and whether the displayed height keeps up with the chain.', 'blue'],
  ['daemon', 'Daemon RPC', 'A beldexd JSON-RPC endpoint: reachability, sync lag, stalls.', 'teal'],
  ['http', 'HTTP check', 'Any URL: status code, expected text, latency, TLS expiry.', 'orange'],
  ['tcp', 'TCP port', 'Any host:port, for example a storage server or quorumnet port.', 'gray'],
];

export const ADD_TITLE = { masternode: 'Add masternodes', server: 'Add a server', explorer: 'Add an explorer', daemon: 'Add a daemon RPC', http: 'Add an HTTP check', tcp: 'Add a TCP port' };

function targetForm(type, t = {}) {
  const f = {};
  const basics = [];
  f.name = el('input', { type: 'text', value: t.name || '', maxlength: 60, required: type !== 'masternode' || !!t.id, autocomplete: 'off', placeholder: type === 'masternode' && !t.id ? 'MN' : null });
  basics.push(rowField(type === 'masternode' && !t.id ? 'Name (prefix when adding several)' : 'Name', f.name));
  if (HAS_NETWORK.has(type)) {
    const cur = t.network || (S.net !== 'all' ? S.net : 'mainnet');
    f.network = el('select', {}, NETWORKS.map((n) => el('option', { value: n, selected: cur === n }, NET_LABEL[n])));
    basics.push(rowInline('Network', f.network, type === 'daemon' ? 'RPC ports: mainnet 19091 · testnet 29091 · devnet 39091' : null));
  }
  if (type === 'masternode') {
    if (t.id) {
      f.pubkey = el('input', { type: 'text', value: t.pubkey, class: 'mono', autocomplete: 'off', spellcheck: 'false' });
      basics.push(rowField('Public key', f.pubkey));
    } else {
      f.pubkeys = el('textarea', { rows: 4, class: 'mono', spellcheck: 'false', placeholder: 'a503480b81f9b95ab1056fec2b77b785ebdf33ab1afc58402496ec3c22aed8db  MN-01' });
      basics.push(rowField('Public keys', f.pubkeys, 'One per line; a name after the key is optional. Get the key on the node with “beldexd print_mn_key”. To add every node of a wallet at once, use Import → Find my masternodes.'));
    }
    f.probePorts = toggle(t.probePorts !== false);
    basics.push(rowSwitch('Probe ports from this monitor', f.probePorts, 'Checks the storage-server and quorumnet ports from outside.'));
  }
  if (type === 'daemon') {
    f.url = el('input', { type: 'text', value: t.url || '', placeholder: 'http://203.0.113.5:19091', inputmode: 'url', autocomplete: 'off', spellcheck: 'false', required: true });
    basics.push(rowField('RPC URL', f.url));
  }
  if (type === 'explorer' || type === 'http') {
    f.url = el('input', { type: 'url', value: t.url || '', placeholder: type === 'explorer' ? 'https://explorer.beldex.io' : 'https://…', autocomplete: 'off', required: true });
    basics.push(rowField('URL', f.url));
    f.contains = el('input', { type: 'text', value: t.contains || '', autocomplete: 'off' });
    basics.push(rowField('Must contain (optional)', f.contains, 'Text that has to appear in the page.'));
    f.expectStatus = el('input', { type: 'number', value: t.expectStatus || '', min: 100, max: 599, placeholder: 'any 2xx/3xx', inputmode: 'numeric' });
    basics.push(rowInline('Expected HTTP status', f.expectStatus));
    if (type === 'explorer') {
      f.heightRegex = el('input', { type: 'text', value: t.heightRegex || '', class: 'mono', autocomplete: 'off', spellcheck: 'false' });
      basics.push(rowField('Height pattern (optional)', f.heightRegex, 'Only for a customised explorer theme: a regular expression whose first group is the height.'));
    }
    f.insecure = toggle(!!t.insecure);
    basics.push(rowSwitch('Allow a self-signed certificate', f.insecure));
  }
  if (type === 'tcp') {
    f.host = el('input', { type: 'text', value: t.host || '', autocomplete: 'off', spellcheck: 'false', required: true, placeholder: '203.0.113.5' });
    f.port = el('input', { type: 'number', value: t.port || '', min: 1, max: 65535, required: true, inputmode: 'numeric', placeholder: '22021' });
    basics.push(rowField('Host', f.host), rowInline('Port', f.port));
  }
  if (type === 'server') {
    f.role = el('select', {}, Object.entries(ROLE_LABEL).map(([v, l]) => el('option', { value: v, selected: (t.role || 'exitnode') === v }, l)));
    basics.push(rowInline('Role', f.role, 'Sets which checks matter; exit nodes also check IP forwarding.'));
  }

  f.tags = el('input', { type: 'text', value: arr(t.tags).join(', '), placeholder: 'frankfurt, team-a', autocomplete: 'off' });
  f.notes = el('textarea', { rows: 2, value: t.notes || '' });

  const sc = t.schedule && typeof t.schedule === 'object' ? t.schedule : null;
  f.schedOn = toggle(!!sc);
  f.schedDays = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']].map(([d, l]) => [d, el('input', { type: 'checkbox', checked: arr(sc?.days).includes(d) }), l]);
  f.schedStart = el('input', { type: 'time', value: sc?.start || '03:00' });
  f.schedMin = el('input', { type: 'number', min: 5, max: 1440, value: sc?.minutes || 60, inputmode: 'numeric' });
  const schedRows = [
    el('div', { class: 'row stack' }, el('div', { class: 'lbl', id: 'sched-days' }, 'Days'),
      el('div', { class: 'daypick', role: 'group', 'aria-labelledby': 'sched-days' }, f.schedDays.map(([, cb, l]) => el('label', {}, cb, el('span', {}, l))))),
    rowInline('Starts at', f.schedStart, `Server time (${S.data.serverTz})`),
    rowInline('Length in minutes', f.schedMin),
  ];
  const showSched = () => schedRows.forEach((r) => r.classList.toggle('hidden', !f.schedOn.checked));
  f.schedOn.addEventListener('change', showSched);
  showSched();
  f.public = toggle(!!t.public);

  return {
    f,
    groups: [
      section('Basics', group(basics)),
      section('Organise', group(rowField('Tags', f.tags, 'Separate with commas. Tags become filters on the dashboard.'), rowField('Notes', f.notes))),
      section('Maintenance and visibility', group(
        rowSwitch('Weekly maintenance window', f.schedOn, 'No notifications during it, and it does not count as downtime.'),
        schedRows,
        rowSwitch('Show on the public status page', f.public, 'Only the name and state, and only while the status page is switched on.'))),
    ],
  };
}

const commonFields = (f) => ({
  notes: f.notes.value,
  tags: f.tags.value,
  public: f.public.checked,
  schedule: f.schedOn.checked ? { days: f.schedDays.filter(([, cb]) => cb.checked).map(([d]) => d), start: f.schedStart.value, minutes: Number(f.schedMin.value) } : null,
});

function collect(type, f) {
  const b = { type, name: f.name.value.trim(), ...commonFields(f) };
  if (f.network) b.network = f.network.value;
  if (f.pubkey) b.pubkey = f.pubkey.value.trim();
  if (f.probePorts) b.probePorts = f.probePorts.checked;
  if (f.url) b.url = f.url.value.trim();
  if (f.contains) b.contains = f.contains.value;
  if (f.expectStatus) b.expectStatus = f.expectStatus.value ? Number(f.expectStatus.value) : null;
  if (f.heightRegex) b.heightRegex = f.heightRegex.value;
  if (f.insecure) b.insecure = f.insecure.checked;
  if (f.host) b.host = f.host.value.trim();
  if (f.port) b.port = Number(f.port.value);
  if (f.role) b.role = f.role.value;
  return b;
}

/** Submit button that shows it is working; returns [button, setBusy]. */
function submitButton(label) {
  const btn = el('button', { class: 'btn primary', type: 'submit' }, label);
  return [btn, (on) => { btn.disabled = on; if (on) btn.setAttribute('aria-busy', 'true'); else btn.removeAttribute('aria-busy'); }];
}

export function addView(type) {
  if (!type || !ADD_TYPES.some(([k]) => k === type)) {
    return el('div', { class: 'page' },
      pageHead({ title: 'Add to monitor', sub: 'Choose what you want to watch', back: { href: '#/', label: 'Dashboard' } }),
      el('div', { class: 'type-grid sec' }, ADD_TYPES.map(([k, label, desc, color]) =>
        el('a', { class: 'card type-card', href: `#/add/${k}` },
          el('span', { class: `ico-tile c-${color}` }, icon(TYPE_ICON[k], { size: 17, stroke: 2 })),
          el('div', { class: 'grow' }, el('h3', {}, label), el('p', {}, desc)),
          icon('chevron-right', { size: 18, cls: 'chev' })))),
      section('Add many at once', group(
        rowNav({ href: '#/import', ico: 'search', color: 'green', title: 'Find my masternodes', sub: 'By wallet address or server IP' }),
        rowNav({ href: '#/import', ico: 'file', color: 'blue', title: 'Import a list or restore a backup', sub: 'CSV, JSON, one key per line, or an encrypted backup' }),
        rowNav({ href: '#/setup', ico: 'check-circle', color: 'orange', title: 'Setup guide', sub: 'Step by step, from networks to notifications' }))));
  }
  const { f, groups } = targetForm(type);
  const err = el('div', { class: 'error', role: 'alert' });
  const [btn, busy] = submitButton(type === 'masternode' ? 'Add masternodes' : 'Add');
  const form = el('form', {
    class: 'narrow',
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      busy(true);
      try {
        if (type === 'masternode') {
          const lines = f.pubkeys.value.split('\n').map((l) => l.trim()).filter(Boolean);
          if (!lines.length) throw new Error('Enter at least one public key');
          const prefix = f.name.value.trim() || 'MN';
          let added = 0;
          const errors = [];
          for (const [i, line] of lines.entries()) {
            const [pk, ...nameParts] = line.split(/\s+/);
            const name = nameParts.join(' ') || (lines.length > 1 ? `${prefix}-${String(i + 1).padStart(2, '0')}` : prefix);
            try {
              await api('/api/targets', { method: 'POST', body: { type, name, pubkey: pk.toLowerCase(), network: f.network.value, probePorts: f.probePorts.checked, ...commonFields(f) } });
              added++;
            } catch (x) { errors.push(`${short(pk)}: ${x.message}`); }
          }
          if (errors.length) err.textContent = errors.join(' · ');
          if (added) { toast(`Added ${plural(added, 'masternode')}`, 'ok'); await refresh(); if (!errors.length) location.hash = '#/'; }
        } else {
          const res = await api('/api/targets', { method: 'POST', body: collect(type, f) });
          await refresh();
          if (res.token) {
            S.lastToken = { id: res.target.id, token: res.token };
            form.replaceWith(el('div', { class: 'narrow' },
              banner('ok', el('span', {}, el('b', {}, `${res.target.name} added. `), 'Install the agent on that server to start receiving data.')),
              agentSetupPanel(res.target),
              el('a', { class: 'btn primary', href: targetHref(res.target.id) }, 'Open server')));
          } else {
            location.hash = targetHref(res.target.id);
          }
        }
      } catch (x) {
        err.textContent = x.message;
      } finally {
        busy(false);
      }
    },
  }, groups, el('div', { class: 'formbar' }, err, btn, el('a', { class: 'btn', href: '#/add' }, 'Cancel')));
  return el('div', { class: 'page' }, pageHead({ title: ADD_TITLE[type], back: { href: '#/add', label: 'Choose type' } }), form);
}

export function editView(id) {
  const t = S.data.targets.find((x) => x.id === id);
  if (!t) {
    return el('div', { class: 'page' }, pageHead({ title: 'Not found', back: { href: '#/', label: 'Dashboard' } }),
      el('div', { class: 'card' }, emptyState({ status: 'unknown', iconName: 'search', title: 'This target does not exist', actions: el('a', { class: 'btn primary', href: '#/' }, 'Back to dashboard') })));
  }
  const { f, groups } = targetForm(t.type, t);
  const err = el('div', { class: 'error', role: 'alert' });
  const [btn, busy] = submitButton('Save');
  const form = el('form', {
    class: 'narrow',
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      busy(true);
      try {
        const body = collect(t.type, f);
        delete body.type;
        await api(`/api/targets/${encodeURIComponent(t.id)}`, { method: 'PATCH', body });
        toast('Saved', 'ok');
        location.hash = targetHref(t.id);
        refresh();
      } catch (x) { err.textContent = x.message; } finally { busy(false); }
    },
  }, groups, el('div', { class: 'formbar' }, err, btn, el('a', { class: 'btn', href: targetHref(t.id) }, 'Cancel')));
  return el('div', { class: 'page' }, pageHead({ title: `Edit ${txt(t.name, 'target')}`, sub: TYPE_LABEL[t.type], back: { href: targetHref(t.id), label: txt(t.name, 'Back') } }), form);
}

// ------------------------------------------------------------------ discovery + import

const MN_NAME = (prefix, i) => `${prefix}-${String(i + 1).padStart(2, '0')}`;
/** First free index for "<prefix>-NN" names, so new nodes continue an existing series. */
function nextIndex(prefix) {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(\\d+)$`);
  return S.data.targets.reduce((max, t) => { const m = re.exec(t.name); return m ? Math.max(max, Number(m[1])) : max; }, 0);
}

/** Find nodes by wallet address / IP and add the selected ones. */
export function discoverPanel({ compact = false } = {}) {
  const q = el('input', { type: 'text', class: 'mono grow', placeholder: 'Wallet address or server IP', 'aria-label': 'Wallet address or server IP', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off' });
  const prefix = el('input', { type: 'text', value: 'MN', maxlength: 40, style: { maxWidth: '120px' }, autocomplete: 'off' });
  const out = el('div', { 'aria-live': 'polite' });
  const findBtn = el('button', { class: 'btn primary', type: 'submit' }, icon('search', { size: 16 }), 'Find');
  const run = async (e) => {
    e?.preventDefault();
    const query = q.value.trim();
    if (!query) { q.focus(); return; }
    findBtn.disabled = true; findBtn.setAttribute('aria-busy', 'true');
    put(out, el('p', { class: 'hint' }, 'Searching every configured network… large networks take a few seconds.'));
    try {
      const r = await api('/api/discover', { method: 'POST', body: { query } });
      const errs = Object.entries(r.errors || {}).map(([n, m]) => el('p', { class: 'error', style: { marginTop: '10px' } }, `${NET_LABEL[n] || n}: ${m}`));
      if (!arr(r.matches).length) { put(out, ...errs, el('p', { style: { marginTop: '12px' } }, 'No master nodes found for that address or IP on the configured networks.')); return; }
      const boxes = [];
      const rows = r.matches.map((m) => {
        const cb = el('input', { type: 'checkbox', checked: !m.tracked, disabled: m.tracked, 'aria-label': `Add ${short(m.pubkey, 10, 8)}` });
        boxes.push([cb, m]);
        return el('tr', {},
          el('td', {}, cb),
          el('td', {}, el('code', {}, short(m.pubkey, 10, 8))),
          el('td', {}, el('span', { class: `tag net-${m.network}` }, NET_LABEL[m.network] || m.network)),
          el('td', {}, m.role === 'host' ? 'on this IP' : txt(m.role, ''), m.role === 'contributor' ? ` (${num(m.stake)} BDX)` : ''),
          el('td', {}, m.tracked ? el('span', { class: 'muted' }, 'already monitored') : !m.funded ? badge('info', 'Awaiting stake') : m.active ? badge('ok', 'Active') : badge('crit', 'Decommissioned')));
      });
      const add = act(async () => {
        const chosen = boxes.filter(([cb]) => cb.checked).map(([, m]) => m);
        if (!chosen.length) { toast('Nothing selected'); return; }
        const base = prefix.value.trim() || 'MN';
        const start = nextIndex(base);
        const targets = chosen.map((m, i) => ({ type: 'masternode', network: m.network, pubkey: m.pubkey, name: MN_NAME(base, start + i) }));
        const res = await api('/api/import', { method: 'POST', body: { targets } });
        toast(`Added ${plural(res.added.length, 'masternode')}`, 'ok');
        await refresh();
        if (compact) render(true); else location.hash = '#/';
      });
      put(out, ...errs,
        el('p', { style: { margin: '12px 0 4px' } }, el('b', {}, `Found ${plural(r.matches.length, 'master node')}.`)),
        el('div', { class: 'table-wrap' }, el('table', { class: 'list' },
          el('thead', {}, el('tr', {}, el('th', {}, el('span', { class: 'sr-only' }, 'Add')), el('th', {}, 'Public key'), el('th', {}, 'Network'), el('th', {}, 'Role'), el('th', {}, 'State'))), el('tbody', {}, rows))),
        el('div', { class: 'inline', style: { marginTop: '12px' } }, el('label', { class: 'small muted', for: idOf(prefix) }, 'Name prefix'), prefix,
          el('button', { type: 'button', class: 'btn primary', onclick: add }, 'Add selected')));
    } catch (x) {
      put(out, el('p', { class: 'error', style: { marginTop: '10px' } }, x.message));
    } finally {
      findBtn.disabled = false; findBtn.removeAttribute('aria-busy');
    }
  };
  return el('div', {},
    el('form', { class: 'inline', onsubmit: run, style: { flexWrap: 'nowrap' } }, q, findBtn),
    el('p', { class: 'hint' }, 'Finds nodes where the address is the operator or a contributor, and nodes whose public IP you enter. Searches every network that has RPC endpoints.'),
    out);
}

export function importView() {
  const defNet = el('select', {}, NETWORKS.map((n) => el('option', { value: n }, NET_LABEL[n])));
  const text = el('textarea', { rows: 8, class: 'mono', spellcheck: 'false', 'aria-label': 'List to import', placeholder: 'Paste here: one masternode public key per line (optionally followed by a name and “testnet”), a CSV with a header row, a JSON export, or an encrypted backup.' });
  const file = el('input', { type: 'file', accept: '.json,.csv,.txt,text/plain,application/json,text/csv', 'aria-label': 'Choose a file' });
  const preview = el('div', { 'aria-live': 'polite' });
  let parsed = null;

  file.addEventListener('change', async () => {
    const f = file.files[0];
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) { toast('That file is too large (2 MB at most)', 'error'); return; }
    text.value = await f.text();
    doPreview();
  });

  const doPreview = () => {
    if (!text.value.trim()) { put(preview); return; }
    const backup = encryptedBackup(text.value);
    if (backup) {
      // Never handed to the plain parser: it can only be opened with its passphrase.
      put(preview, el('div', { class: 'stepbox', style: { marginTop: '12px' } },
        el('div', { class: 'inline' }, el('span', { class: 'ico-tile c-dark' }, icon('lock', { size: 17, stroke: 2 })),
          el('div', { class: 'grow' }, el('b', {}, 'Encrypted backup'),
            el('div', { class: 'small muted' }, `Created ${backup.exportedAt ? when(Date.parse(backup.exportedAt)) : 'at an unknown time'}${backup.version ? ` · version ${txt(backup.version, '?')}` : ''}`)),
          el('button', { type: 'button', class: 'btn primary', onclick: async () => { const res = await restoreSheet(backup); if (res) showImportResult(res); } }, 'Restore…'))));
      return;
    }
    try {
      parsed = parseImport(text.value, defNet.value);
    } catch (e) {
      put(preview, el('p', { class: 'error', style: { marginTop: '12px' } }, `Could not read that: ${e.message}`));
      return;
    }
    const existing = new Set(S.data.targets.map(keyOf));
    const seen = new Set();
    let mnIdx = nextIndex('MN');
    const items = parsed.items.map((it) => {
      if (it._error) return { it, state: 'error' };
      if (it.type === 'masternode' && !it.name) it.name = MN_NAME('MN', mnIdx++);
      const k = keyOf(it);
      const state = existing.has(k) ? 'exists' : seen.has(k) ? 'duplicate' : 'new';
      seen.add(k);
      return { it, state };
    });
    const fresh = items.filter((x) => x.state === 'new');
    const applySettings = toggle(false);
    put(preview,
      el('p', { style: { margin: '14px 0 4px' } }, el('b', {}, `${plural(items.length, 'line')}: `), `${fresh.length} new · ${items.filter((x) => x.state !== 'new' && x.state !== 'error').length} already there · ${items.filter((x) => x.state === 'error').length} not recognised`),
      el('div', { class: 'table-wrap' }, el('table', { class: 'list' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Type'), el('th', {}, 'Name'), el('th', {}, 'Network'), el('th', {}, 'Key / address'), el('th', {}, 'Result'))),
        el('tbody', {}, items.slice(0, 300).map(({ it, state }) => el('tr', {},
          el('td', {}, it._error ? '—' : own(TYPE_LABEL, it.type, txt(it.type, '?')), it.role ? ` (${own(ROLE_LABEL, it.role, txt(it.role, '?'))})` : ''),
          el('td', {}, txt(it.name, '')),
          el('td', {}, it.network ? own(NET_LABEL, it.network, txt(it.network, '?')) : ''),
          el('td', {}, el('code', {}, it._error ? it._line || '' : it.pubkey ? short(it.pubkey, 10, 8) : it.url || (it.host ? `${it.host}:${it.port}` : ''))),
          el('td', {}, state === 'new' ? badge('ok', 'New') : state === 'error' ? badge('warn', it._error) : el('span', { class: 'muted small' }, state === 'exists' ? 'already monitored' : 'duplicate'))))))),
      items.length > 300 ? el('p', { class: 'hint' }, `Showing the first 300 of ${items.length}.`) : null,
      parsed.settings ? el('div', { class: 'inline', style: { marginTop: '12px' } }, applySettings, el('label', { for: idOf(applySettings) }, 'Also apply the settings in this file (networks, thresholds, alert policy)')) : null,
      el('div', { class: 'inline', style: { marginTop: '12px' } },
        el('button', {
          type: 'button', class: 'btn primary', disabled: !fresh.length && !parsed.settings,
          onclick: act(async () => {
            if (parsed.settings && applySettings.checked) await api('/api/settings', { method: 'PUT', body: parsed.settings });
            let res = { added: [], skipped: [], errors: [], tokens: [] };
            if (fresh.length) res = await api('/api/import', { method: 'POST', body: { targets: fresh.map((x) => x.it) } });
            await refresh();
            showImportResult(res);
          }),
        }, `Import ${plural(fresh.length, 'target')}`)));
  };

  const errorList = (title, list) => (list.length ? el('div', { style: { marginTop: '10px' } }, el('b', { class: 'small' }, title),
    el('ul', { class: 'small error', style: { margin: '4px 0 0 18px', padding: 0 } }, list.map((x) => el('li', {}, typeof x === 'string' ? x : `${x.name || (x.index >= 0 ? `#${x.index + 1}` : 'Item')}: ${x.error}`)))) : null);
  const showImportResult = (res) => {
    const tokens = arr(res.tokens);
    const rs = res.restored;
    const servers = tokens.map((tk) => {
      const t = { role: tk.role };
      return el('div', { class: 'stepbox', style: { marginTop: '10px' } }, el('b', {}, tk.name), el('pre', { class: 'cmd', style: { margin: '8px 0', background: 'var(--surface)' } }, installCommands(t, tk.token)),
        el('button', { type: 'button', class: 'btn small', onclick: () => copy(installCommands(t, tk.token), 'Commands copied') }, icon('copy', { size: 14 }), 'Copy commands'));
    });
    put(preview,
      el('div', { style: { marginTop: '14px' } }, banner(arr(res.errors).length ? 'warn' : 'ok',
        el('span', {}, el('b', {}, rs ? 'Backup restored. ' : 'Import finished. '), `${arr(res.added).length} added · ${arr(res.skipped).length} skipped · ${arr(res.errors).length} errors`),
        el('a', { class: 'btn small primary', href: '#/' }, 'Open dashboard'))),
      rs ? el('ul', { class: 'small', style: { margin: '0 0 0 18px', padding: 0 } },
        el('li', {}, rs.settings ? 'Settings were restored.' : 'Settings were left as they are.'),
        arr(rs.channels).length ? el('li', {}, `Notification channels restored: ${rs.channels.join(', ')}.`) : null,
        rs.pushDevices ? el('li', {}, `${plural(rs.pushDevices, 'push device')} restored — they keep receiving alerts.`) : null,
        rs.agentTokens ? el('li', {}, `${plural(rs.agentTokens, 'agent token')} restored — those agents keep reporting without reinstalling.`) : null,
        rs.removed ? el('li', {}, `${plural(rs.removed, 'target')} that was not in the backup removed.`) : null) : null,
      rs ? el('p', { class: 'hint' }, 'History, charts and past incidents are not part of a backup: targets that it adds start with an empty history.') : null,
      errorList('Not restored', arr(res.errors).filter((x) => x && x.index === -1)),
      errorList('Errors', arr(res.errors).filter((x) => !x || x.index !== -1)),
      arr(res.skipped).some((x) => /updated/.test(String(x?.reason))) ? el('p', { class: 'hint' }, `${plural(res.skipped.filter((x) => /updated/.test(String(x?.reason))).length, 'target')} already monitored here was brought in line with the backup.`) : null,
      servers.length ? el('div', { style: { marginTop: '14px' } }, el('h3', {}, rs ? 'Reinstall the agent on these servers' : 'Install the agent on each new server'),
        el('p', { class: 'hint' }, rs ? 'Their agent tokens could not be restored, so they got new ones. The tokens are shown only now.' : 'These tokens are shown only now.'), httpWarning(), servers) : null);
    text.value = '';
  };

  text.addEventListener('input', () => { clearTimeout(text._t); text._t = setTimeout(doPreview, 300); });
  defNet.addEventListener('change', doPreview);

  return el('div', { class: 'page' },
    pageHead({ title: 'Import', sub: 'Find your nodes, bring a list, or restore a backup', back: { href: '#/', label: 'Dashboard' } }),
    section('Find my masternodes', card(discoverPanel())),
    section('Paste or upload a list or backup', card(
      el('div', { class: 'inline', style: { marginBottom: '10px' } }, file),
      text,
      el('div', { class: 'inline', style: { margin: '10px 0 0' } },
        el('label', { class: 'small muted', for: idOf(defNet) }, 'Network for lines without one'), el('div', { style: { flex: '0 0 150px' } }, defNet),
        el('span', { class: 'grow' }),
        el('button', { type: 'button', class: 'btn small', onclick: () => { text.value = CSV_TEMPLATE; doPreview(); } }, 'Show a CSV example')),
      preview),
    foot('An encrypted backup is recognised by itself and asks for its passphrase. Plain lists never contain passwords or tokens.')),
    backupSection());
}

// ------------------------------------------------------------------ backup and restore

function download(name, textContent) {
  const a = el('a', { href: URL.createObjectURL(new Blob([textContent], { type: 'application/json' })), download: name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
const today = () => new Date().toISOString().slice(0, 10);

/** Plain list of targets and non-secret settings. */
export async function exportConfig() {
  try {
    const res = await fetch('/api/export', { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    download(`beldex-ops-monitor-${today()}.json`, await res.text());
    toast('Targets list downloaded', 'ok');
  } catch (e) { toast(`Export failed: ${e.message}`, 'error'); }
}

function strength(p) {
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(p)).length;
  const words = p.trim().split(/\s+/).length;
  if (p.length < 12) return { level: 0, pct: Math.round((p.length / 12) * 30), text: `${12 - p.length} more ${12 - p.length === 1 ? 'character' : 'characters'} needed` };
  if (p.length >= 24 || (p.length >= 16 && (kinds >= 3 || words >= 4))) return { level: 2, pct: 100, text: 'Strong' };
  if (p.length >= 16 || kinds >= 3) return { level: 1, pct: 70, text: 'Good — longer is stronger' };
  return { level: 1, pct: 45, text: 'Acceptable — add a few more words' };
}

export const ENCRYPTION_NOTE = 'Encrypted with AES-256 using a key derived from your passphrase (scrypt). This kind of encryption is not weakened by quantum computers in any known way; its strength is the strength of your passphrase.';

/** Asks for a passphrase twice and downloads the encrypted full backup. Resolves true when saved. */
export function backupSheet() {
  return openSheet({
    title: 'Full encrypted backup',
    message: 'Contains your targets and agent tokens, all settings, notification channel credentials and push keys. It does not contain the sign-in passwords or the history.',
    dismiss: false,
    build(box, finish, isOpen) {
      const p1 = el('input', { type: 'password', autocomplete: 'new-password', minlength: 12, maxlength: 256, required: true, autofocus: true });
      const p2 = el('input', { type: 'password', autocomplete: 'new-password', maxlength: 256, required: true });
      const bar = el('span', { style: { width: '0%' } }); // a block element is full width until told otherwise
      const meterEl = el('div', { class: 'meter' }, bar);
      const word = el('span', {}, 'At least 12 characters');
      const err = el('div', { class: 'error', role: 'alert', style: { marginTop: '10px' } });
      const [btn, busy] = submitButton('Create backup');
      p1.addEventListener('input', () => {
        const s = strength(p1.value);
        bar.style.width = `${s.pct}%`;
        meterEl.className = `meter ${s.level === 0 ? 'crit' : s.level === 1 ? 'warn' : ''}`;
        word.textContent = p1.value ? s.text : 'At least 12 characters';
      });
      box.append(el('form', {
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          if (p1.value.length < 12) { err.textContent = 'Use at least 12 characters.'; p1.focus(); return; }
          if (p1.value !== p2.value) { err.textContent = 'The two passphrases are not the same.'; p2.focus(); return; }
          busy(true);
          try {
            const envelope = await api('/api/export', { method: 'POST', body: { passphrase: p1.value } });
            if (!isOpen()) return; // the app locked or signed out meanwhile: no file is handed out
            if (!envelope || envelope.encrypted !== true) throw new Error('This monitor could not create an encrypted backup');
            download(`beldex-ops-monitor-backup-${String(envelope.exportedAt || '').slice(0, 10) || today()}.json`, JSON.stringify(envelope, null, 2));
            remember('backupSavedAt', String(Date.now()));
            toast('Backup saved', 'ok');
            finish(true);
          } catch (x) { err.textContent = x.message; } finally { busy(false); }
        },
      },
      el('div', { class: 'field' }, el('label', { class: 'lbl', for: idOf(p1) }, 'Passphrase'), withReveal(p1),
        el('div', { class: 'strength', 'aria-live': 'polite' }, meterEl, word)),
      el('div', { class: 'field' }, el('label', { class: 'lbl', for: idOf(p2) }, 'Repeat the passphrase'), withReveal(p2)),
      el('div', { class: 'note s-warn' }, el('b', {}, 'Keep the passphrase. '), 'Without it the file cannot be opened by anyone, including you.'),
      el('div', { class: 'note' }, ENCRYPTION_NOTE),
      err,
      el('div', { class: 'sheet-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => finish(false) }, 'Cancel'), btn)));
    },
  });
}

/** Asks for the passphrase and how to apply the backup; resolves the server's result or null. */
export function restoreSheet(backup) {
  return openSheet({
    title: 'Restore from backup',
    message: backup.exportedAt ? `Backup from ${when(Date.parse(backup.exportedAt))}.` : 'Enter the passphrase this backup was created with.',
    dismiss: null,
    build(box, finish) {
      let mode = 'merge';
      const pass = el('input', { type: 'password', autocomplete: 'off', required: true, autofocus: true, maxlength: 256 });
      const err = el('div', { class: 'error', role: 'alert', style: { marginTop: '10px' } });
      const note = el('div', { class: 'note' });
      const [btn, busy] = submitButton('Restore');
      const modeBox = el('div', {});
      const drawMode = () => {
        put(modeBox, seg([['merge', 'Merge into this monitor'], ['replace', 'Replace this setup']], mode, (v) => { mode = v; drawMode(); }, 'How to restore', { block: true }));
        note.className = `note${mode === 'replace' ? ' s-warn' : ''}`;
        note.textContent = mode === 'merge'
          ? 'Adds what is missing here. Targets and channels you already have stay as they are.'
          : 'Makes this monitor match the backup: targets that are not in it are deleted with their history, and settings and channels are overwritten.';
        btn.className = `btn ${mode === 'replace' ? 'destructive' : 'primary'}`;
        btn.textContent = mode === 'replace' ? 'Replace and restore' : 'Restore';
      };
      drawMode();
      box.append(el('form', {
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          if (!pass.value) { pass.focus(); return; }
          if (mode === 'replace' && !await confirmSheet({
            title: 'Replace this monitor’s setup?', message: 'Targets that are not in the backup are deleted together with their history, and the current settings are overwritten. This cannot be undone.',
            confirm: 'Replace', destructive: true,
          })) return;
          busy(true);
          try {
            const res = await api('/api/import', { method: 'POST', body: { backup, passphrase: pass.value, mode } });
            await refresh();
            toast('Backup restored', 'ok');
            finish(res);
          } catch (x) {
            // Wrong passphrase: say so here and keep the field for another try.
            err.textContent = x.message;
            pass.setAttribute('aria-invalid', 'true');
            pass.focus(); pass.select();
          } finally { busy(false); }
        },
      },
      el('div', { class: 'field' }, el('label', { class: 'lbl', for: idOf(pass) }, 'Passphrase'), withReveal(pass)),
      modeBox, note, err,
      el('div', { class: 'sheet-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => finish(null) }, 'Cancel'), btn)));
      pass.addEventListener('input', () => pass.removeAttribute('aria-invalid'));
    },
  });
}

/** "Backup and restore" block used in Settings and on the import page. */
export function backupSection({ withRestore = false } = {}) {
  const saved = Number(localStorage.getItem('backupSavedAt')) || 0;
  const pick = (label, sub, ico, color, onclick) => el('button', { type: 'button', class: 'row tap has-ico', style: { width: '100%', border: 0, background: 'none', textAlign: 'left', font: 'inherit' }, onclick },
    el('span', { class: `ico-tile c-${color}` }, icon(ico, { size: 17, stroke: 2 })),
    el('div', { class: 'grow' }, el('div', { class: 't' }, label), el('div', { class: 's' }, sub)),
    icon('chevron-right', { size: 18, cls: 'chev' }));
  return section('Backup and restore', group(
    pick('Full encrypted backup', saved ? `Last saved from this browser ${ago(saved)}` : 'Everything, protected by a passphrase', 'lock', 'dark', async () => { if (await backupSheet()) render(true); }),
    pick('Targets list', 'Plain file without secrets — easy to read and edit', 'download', 'blue', exportConfig),
    withRestore ? rowNav({ href: '#/import', ico: 'upload', color: 'green', title: 'Restore or import', sub: 'From a backup, a CSV or a list of keys' }) : null),
  foot(ENCRYPTION_NOTE));
}

// ------------------------------------------------------------------ setup checklist

/** What is really done, for the guided setup and its reminder on the dashboard. */
export function setupState() {
  const d = S.data;
  const n = d.settings.notify || {};
  const steps = [
    ['targets', 'Add what you monitor', d.targets.length > 0],
    ['device', 'Get alerts on a device', !!desktop || arr(d.pushDevices).length > 0],
    ['channel', 'Add a second channel', ['ntfy', 'telegram', 'slack', 'webhook'].some((k) => n[k]?.enabled)],
    ['backup', 'Save a backup', !!localStorage.getItem('backupSavedAt')],
  ];
  return { steps, done: steps.filter((s) => s[2]).length, total: steps.length };
}

/** Compact reminder for the dashboard while the setup is unfinished. */
export function setupProgress() {
  if (localStorage.getItem('dismissSetup') === '1' || S.data.demo) return null;
  const st = setupState();
  if (st.done >= st.total) return null;
  const next = st.steps.find((s) => !s[2]);
  return el('div', { class: 'card progress', style: { marginBottom: '14px' } },
    ring({ value: (st.done / st.total) * 100, status: 'accent', size: 44, thickness: 5, center: `${st.done}/${st.total}`, label: `Setup: ${st.done} of ${st.total} steps done`, animate: false }),
    el('div', { class: 'grow' }, el('b', {}, 'Finish setting up'), el('div', { class: 'small muted' }, `Next: ${next[1].toLowerCase()}`)),
    el('a', { class: 'btn small primary', href: '#/setup' }, 'Continue'),
    el('button', { type: 'button', class: 'btn small', onclick: () => { remember('dismissSetup', '1'); render(); } }, 'Hide'));
}

