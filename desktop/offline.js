// Shown by main.js while the monitor cannot be loaded. The retry link is an ordinary
// navigation to the monitor, which the app allows; nothing here talks to the app itself.
const params = new URLSearchParams(location.search);
const server = params.get('server') || '';
const reason = params.get('reason') || '';
const local = params.get('local') === '1'; // the monitor runs inside this app

let origin = '';
try {
  const u = new URL(server);
  if (u.protocol === 'https:' || u.protocol === 'http:') origin = u.origin;
} catch { /* leave the generic text */ }

if (local) {
  // The app starts its own monitor again by itself and loads the dashboard when it is back:
  // there is no address to show and nothing to retry by hand.
  document.getElementById('what').textContent = 'The monitor on this computer stopped. The app is starting it again.';
  document.getElementById('hint').textContent = 'Nothing is checked until it is running again. If it does not come back, quit the app from the tray icon and start it again.';
} else if (origin) {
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
  const known = local ? null : REASONS.find(([re]) => re.test(code));
  el.textContent = known ? `${known[1]} (${code})` : local ? code.charAt(0).toUpperCase() + code.slice(1) : code;
  el.hidden = false;
}
