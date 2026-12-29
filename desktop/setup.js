// The setup window: where the monitor runs. "On this computer" (this app runs it) or
// "On a server I host" (an address to connect to). main.js does the work; see bdx:setup-save.
const params = new URLSearchParams(location.search);
const current = ['local', 'remote'].includes(params.get('mode')) ? params.get('mode') : null; // null on the first start
const form = document.getElementById('f');
const title = document.getElementById('title');
const btn = document.getElementById('go');
const hint = document.getElementById('hint');
const radios = { local: document.getElementById('mode-local'), remote: document.getElementById('mode-remote') };
const cards = { local: document.getElementById('choice-local'), remote: document.getElementById('choice-remote') };
const bodies = { local: document.getElementById('local-body'), remote: document.getElementById('remote-body') };
// On this computer
const autostart = document.getElementById('autostart');
const localKept = document.getElementById('local-kept');
const localErr = document.getElementById('local-err');
const localErrText = document.getElementById('local-err-text');
// On a server I host
const input = document.getElementById('server');
const err = document.getElementById('err');
const errText = document.getElementById('err-text');
const warning = document.getElementById('http-warning');
const httpHost = document.getElementById('http-host');
const httpOk = document.getElementById('http-ok');
const leaveLocal = document.getElementById('leave-local');

let mode = current;
let busy = false;
let confirmFor = null; // the plain-http address the app asked the user to confirm

function showError(message) {
  const local = mode === 'local';
  localErrText.textContent = local ? message || '' : '';
  localErr.hidden = !(local && message);
  errText.textContent = local ? '' : message || '';
  err.hidden = local || !message;
  if (!local && message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

function showWarning(server) {
  confirmFor = server || null;
  httpHost.textContent = server || '';
  httpOk.checked = false;
  warning.hidden = !server;
  render();
}

function render() {
  for (const m of ['local', 'remote']) {
    cards[m].classList.toggle('selected', mode === m);
    bodies[m].hidden = mode !== m;
    radios[m].checked = mode === m;
    radios[m].disabled = busy;
  }
  // Leaving the monitor in this app: say what happens to it. A warning about plain http comes first.
  leaveLocal.hidden = !(current === 'local' && mode === 'remote' && confirmFor === null);
  // The window has a fixed height: the notes of the chosen card take the hint's place.
  hint.hidden = mode !== null;
  const needsTick = mode === 'remote' && confirmFor !== null && !httpOk.checked;
  btn.disabled = busy || mode === null || needsTick;
  btn.setAttribute('aria-busy', busy ? 'true' : 'false');
  btn.textContent = mode === 'local'
    ? busy ? 'Starting…' : current === 'local' ? 'Done' : 'Start monitoring on this computer'
    : mode === 'remote'
      ? busy ? 'Connecting…' : confirmFor !== null ? 'Connect without encryption' : 'Connect'
      : 'Continue';
  input.readOnly = busy;
  httpOk.disabled = busy;
  autostart.disabled = busy;
}

function choose(m, focus = true) {
  if (busy || mode === m) return;
  showError('');
  mode = m;
  render();
  if (focus && m === 'remote') { input.focus(); input.select(); }
}

title.textContent = current ? 'Monitor location' : 'Where should your monitor run?';
input.value = params.get('server') || '';
autostart.checked = params.get('autostart') !== '0';
localKept.hidden = params.get('kept') !== '1';
render();
showError(params.get('error') || '');
if (mode === 'remote') { input.focus(); input.select(); } else if (mode === 'local') radios.local.focus();

for (const m of ['local', 'remote']) radios[m].addEventListener('change', () => { if (radios[m].checked) choose(m); });

// A different address needs its own answer.
input.addEventListener('input', () => {
  showError('');
  if (confirmFor !== null) showWarning(null);
});
httpOk.addEventListener('change', render);

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy || btn.disabled) return;
  if (mode === 'remote' && !input.value.trim()) {
    showError('Enter the address of your monitor.');
    input.focus();
    return;
  }
  busy = true;
  showError('');
  render();
  let r;
  try {
    r = await window.bdxSetup.save(mode === 'local'
      ? { mode: 'local', autostart: autostart.checked }
      : { mode: 'remote', server: input.value, confirmedHttp: confirmFor !== null && httpOk.checked ? confirmFor : null });
  } catch {
    r = { ok: false, error: 'Something went wrong. Try again.' };
  }
  if (r && r.ok) return; // the app closes this window and opens the dashboard
  busy = false;
  if (mode === 'remote' && r && r.needsHttpConfirm) {
    showWarning(r.server);
    httpOk.focus();
    return;
  }
  render();
  showError((r && r.error) || (mode === 'local' ? 'Could not start the monitor. Try again.' : 'Could not connect. Try again.'));
  if (mode === 'remote') { input.focus(); input.select(); }
});
