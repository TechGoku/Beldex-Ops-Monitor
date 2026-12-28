import net from 'node:net';
import { errMsg } from '../util.js';

/** Resolve with connect latency (ms) or reject. */
export function tcpProbe(host, port, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const sock = net.connect({ host, port: Number(port) });
    const done = (err) => {
      sock.removeAllListeners();
      sock.destroy();
      if (err) reject(err); else resolve(Date.now() - started);
    };
    sock.setTimeout(timeoutMs, () => done(new Error(`timeout after ${timeoutMs}ms`)));
    sock.once('connect', () => done());
    sock.once('error', (e) => done(e));
  });
}

export async function checkTcp(target) {
  try {
    const ms = await tcpProbe(target.host, target.port, 7000);
    return { scope: 'full', problems: [], events: [], data: { ms }, summary: `Open · ${ms} ms` };
  } catch (e) {
    return {
      scope: 'full',
      problems: [{ key: 'unreachable', severity: 'crit', message: `${target.host}:${target.port} not reachable — ${errMsg(e)}` }],
      events: [],
      data: { error: errMsg(e) },
      summary: 'Closed / unreachable',
    };
  }
}
