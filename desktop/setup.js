const params = new URLSearchParams(location.search);
const form = document.getElementById('f');
const input = document.getElementById('server');
const err = document.getElementById('err');
const errText = document.getElementById('err-text');
const btn = document.getElementById('go');
const warning = document.getElementById('http-warning');
const httpHost = document.getElementById('http-host');
const httpOk = document.getElementById('http-ok');
const hint = document.getElementById('hint');

let busy = false;
let confirmFor = null; // the plain-http address the app asked the user to confirm

function showError(message) {
  errText.textContent = message || '';
  err.hidden = !message;
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
}

function showWarning(server) {
  confirmFor = server || null;
  httpHost.textContent = server || '';
  httpOk.checked = false;
  warning.hidden = !server;
  hint.hidden = !!server; // the window has a fixed height: the warning takes the hint's place
  render();
}

function render() {
  const needsTick = confirmFor !== null && !httpOk.checked;
  btn.disabled = busy || needsTick;
  btn.setAttribute('aria-busy', busy ? 'true' : 'false');
  btn.textContent = busy ? 'Connecting…' : confirmFor !== null ? 'Connect without encryption' : 'Connect';
  input.readOnly = busy;
  httpOk.disabled = busy;
}

input.value = params.get('server') || '';
showError(params.get('error') || '');
render();
input.select();

// A different address needs its own answer.
input.addEventListener('input', () => {
  showError('');
  if (confirmFor !== null) showWarning(null);
});
httpOk.addEventListener('change', render);

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy || btn.disabled) return;
  if (!input.value.trim()) {
    showError('Enter the address of your monitor.');
    input.focus();
    return;
  }
  busy = true;
  showError('');
  render();
  let r;
  try {
    r = await window.bdxSetup.save(input.value, { confirmedHttp: confirmFor !== null && httpOk.checked ? confirmFor : null });
  } catch {
    r = { ok: false, error: 'Something went wrong. Try again.' };
  }
  if (r && r.ok) return; // the app closes this window and opens the dashboard
  busy = false;
  if (r && r.needsHttpConfirm) {
    showWarning(r.server);
    httpOk.focus();
    return;
  }
  render();
  showError((r && r.error) || 'Could not connect. Try again.');
  input.focus();
  input.select();
});
