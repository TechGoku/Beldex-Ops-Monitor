// Usage: npm run set-password -- '<new password>'
import { config } from './config.js';
import { Store } from './store.js';
import { hashPassword, verifyPassword } from './auth.js';
import { randomToken } from './util.js';

const [cmd, pw] = process.argv.slice(2);
if (cmd !== 'set-password' || !pw || pw.length < 10) {
  console.error("Usage: npm run set-password -- '<new password, min 10 chars>'");
  process.exit(1);
}
const store = new Store(config.dataDir);
store.auth.passwordHash = hashPassword(pw);
store.auth.sessionSecret = randomToken(32); // log out every device
store.auth.revoked = {}; // the list of signed-out sessions belonged to the old secret
if (verifyPassword(pw, store.auth.viewerHash)) {
  store.auth.viewerHash = null; // the same password for both would make every read-only user an admin
  console.log('Read-only access was switched off: its password was the same. Set a different one in Settings.');
}
store.flushConfig();
console.log(`Password updated in ${store.configFile}. (Run this while the monitor is stopped, then start it.)`);
