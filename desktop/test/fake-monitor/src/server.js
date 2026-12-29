// A stand-in for the monitor's server (test only): records how monitor-host.js drives it.
// FAKE_MODE picks what goes wrong: throw-later, reject-later, pair-fails, slow-start.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const SERVER_ENV = ['PORT', 'HOST', 'DATA_DIR', 'PUBLIC_URL', 'ADMIN_PASSWORD', 'TRUST_PROXY', 'COOKIE_SECURE', 'HEARTBEAT_URL', 'METRICS_TOKEN', 'STANDALONE', 'NO_SCHEDULER'];

export function createApp(opts) {
  const mode = process.env.FAKE_MODE || 'ok';
  fs.mkdirSync(opts.dataDir, { recursive: true });
  const mark = (line) => fs.appendFileSync(path.join(opts.dataDir, 'calls.log'), `${line}\n`);
  const given = { port: opts.port, host: opts.host, publicUrl: opts.publicUrl, standalone: opts.standalone, cookieSecure: opts.cookieSecure, trustProxy: opts.trustProxy, log: Object.keys(opts.log || {}).join('+') };
  mark(`createApp ${JSON.stringify(given)} serverEnvLeft=[${SERVER_ENV.filter((k) => k in process.env)}]`);
  if (opts.log) {
    opts.log.info('Generated admin password: MUST-NOT-APPEAR');
    opts.log.warn('[fake] a warning line');
  }
  const server = http.createServer((req, res) => { res.end(`fake monitor via ${req.socket.localAddress}`); });
  let codes = 0;
  return {
    server,
    store: { close() { mark('store.close'); return true; } },
    pair() {
      if (mode === 'pair-fails') throw new Error('Too many open pairing codes');
      codes += 1;
      return { code: `code-${codes}`, expiresAt: Date.now() + 600000 };
    },
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        if (mode === 'slow-start') { mark('start (slow)'); setTimeout(() => server.listen(opts.port, opts.host, () => resolve(server.address())), 60000); return; }
        server.listen(opts.port, opts.host, () => {
          mark('start');
          if (mode === 'throw-later') setTimeout(() => { throw new Error('boom'); }, 400);
          if (mode === 'reject-later') setTimeout(() => { Promise.reject(new Error('a rejected promise')); }, 300);
          resolve(server.address());
        });
      });
    },
    async stop() {
      mark('stop');
      await new Promise((resolve) => { server.close(resolve); });
      mark('stopped');
    },
  };
}
