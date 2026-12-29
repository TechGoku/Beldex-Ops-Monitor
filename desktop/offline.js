// Shown by main.js while the monitor cannot be loaded. The retry link is an ordinary
// navigation to the monitor, which the app allows; nothing here talks to the app itself.
const params = new URLSearchParams(location.search);
const server = params.get('server') || '';
const reason = params.get('reason') || '';

let origin = '';
try {
  const u = new URL(server);
  if (u.protocol === 'https:' || u.protocol === 'http:') origin = u.origin;
} catch { /* leave the generic text */ }

if (origin) {
  document.getElementById('server').textContent = origin;
  const retry = document.getElementById('retry');
  retry.href = `${origin}/`;
  retry.hidden = false;
}
const REASONS = [
  [/ERR_CONNECTION_REFUSED/, 'The connection was refused'],
  [/ERR_NAME_NOT_RESOLVED/, 'The name could not be found'],
  [/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/, 'This computer is offline'],
  [/ERR_(CONNECTION_)?TIMED_OUT|ERR_ADDRESS_UNREACHABLE|ERR_NETWORK_UNREACHABLE/, 'No answer from that address'],
  [/ERR_CERT_|ERR_SSL_/, 'Its HTTPS certificate is not valid'],
  [/^HTTP 5\d\d$/, 'The monitor is restarting or its proxy cannot reach it'],
];
if (reason) {
  const el = document.getElementById('reason');
  const code = reason.replace(/^net::/, '');
  const known = REASONS.find(([re]) => re.test(code));
  el.textContent = known ? `${known[1]} (${code})` : code;
  el.hidden = false;
}
