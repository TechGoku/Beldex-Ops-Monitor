import { httpRequest, errMsg, redactUrl } from './util.js';

/**
 * Beldex daemon JSON-RPC client.
 *
 * Some fields (swarm_id, portions_for_operator) exceed 2^53, so integers with
 * 16+ digits are quoted before JSON.parse to avoid silent precision loss
 * (the official monitor app does the same for swarm_id).
 */
export function parseBigSafe(raw) {
  const text = String(raw).trim();
  if (!text.startsWith('{')) throw new Error(`Invalid JSON-RPC response: ${text.slice(0, 120)}`);
  const quoted = text.replace(/([:,[]\s*)(\d{16,})(?=\s*[,\]}])/g, '$1"$2"');
  return JSON.parse(quoted);
}

export function rpcUrl(endpoint) {
  let u = String(endpoint || '').trim();
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  const parsed = new URL(u);
  if (parsed.pathname === '/' || parsed.pathname === '') parsed.pathname = '/json_rpc';
  return parsed.toString();
}

export async function rpcCall(endpoint, method, params = undefined, { timeoutMs = 10000, maxBytes } = {}) {
  const body = JSON.stringify(params === undefined
    ? { jsonrpc: '2.0', id: '0', method }
    : { jsonrpc: '2.0', id: '0', method, params });
  const res = await httpRequest(rpcUrl(endpoint), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    timeoutMs,
    maxBytes,
  });
  if (res.status !== 200) throw new Error(`HTTP ${res.status} from ${method}`);
  const json = parseBigSafe(res.body);
  if (json.error) throw new Error(`RPC error ${json.error.code}: ${json.error.message}`);
  if (!json.result) throw new Error(`RPC ${method}: empty result`);
  if (json.result.status && json.result.status !== 'OK') {
    throw new Error(`RPC ${method}: status ${json.result.status}`);
  }
  return { result: json.result, ms: res.ms };
}

/**
 * Try endpoints in order, starting with the last one that worked.
 * Returns { result, endpoint, ms } or throws with every endpoint's error.
 */
export class RpcPool {
  /** `rank(endpoint)` (optional): lower is better; endpoints known to be bad are tried last. */
  constructor(getEndpoints, rank = () => 0) {
    this.getEndpoints = getEndpoints;
    this.rank = rank;
    this.preferred = null;
    this.lastErrors = {};
  }

  ordered() {
    const eps = [...(this.getEndpoints() || [])];
    if (this.preferred && eps.includes(this.preferred)) {
      eps.splice(eps.indexOf(this.preferred), 1);
      eps.unshift(this.preferred);
    }
    return eps.sort((a, b) => this.rank(a) - this.rank(b)); // stable: preferred stays first among equals
  }

  async call(method, params, opts) {
    const errors = [];
    for (const ep of this.ordered()) {
      try {
        const r = await rpcCall(ep, method, params, opts);
        this.preferred = ep;
        delete this.lastErrors[ep];
        return { ...r, endpoint: ep };
      } catch (e) {
        this.lastErrors[ep] = errMsg(e);
        // This text reaches alerts, the event log and notifications: no credentials in it.
        errors.push(`${redactUrl(ep)}: ${errMsg(e)}`);
      }
    }
    if (!errors.length) throw new Error('No RPC endpoints configured');
    throw new Error(`All RPC endpoints failed — ${errors.join('; ')}`);
  }
}
