/* Import parsing for the dashboard (pure functions, also unit-tested in Node). */
export const NETWORKS = ['mainnet', 'testnet', 'devnet'];
export const HAS_NETWORK = new Set(['masternode', 'daemon', 'explorer']);

// Minimal CSV parser (quoted fields, commas, CRLF).
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

const TYPE_WORDS = { masternode: 'masternode', mn: 'masternode', daemon: 'daemon', rpc: 'daemon', explorer: 'explorer', http: 'http', url: 'http', tcp: 'tcp', port: 'tcp', server: 'server', agent: 'server', exitnode: 'exitnode', exit: 'exitnode' };
const RPC_PORTS = new Set(['19091', '29091', '39091', '29095']);

/** One free-form line: "pubkey [name] [testnet]", "explorer https://… [name]", "1.2.3.4:19091", "server Exit-01 exitnode" … */
export function parseLine(line, defNet) {
  let tokens = line.split(/[\s;,]+/).filter(Boolean);
  let network = defNet;
  tokens = tokens.filter((tk) => { const l = tk.toLowerCase().replace(/^network=/, ''); if (NETWORKS.includes(l)) { network = l; return false; } return true; });
  let kind = TYPE_WORDS[tokens[0]?.toLowerCase()];
  if (kind) tokens.shift();
  const rest = (skip) => tokens.filter((x) => x !== skip).join(' ');
  const pk = tokens.find((tk) => /^[0-9a-fA-F]{64}$/.test(tk));
  const url = tokens.find((tk) => /^https?:\/\//i.test(tk));
  const hp = tokens.find((tk) => /^[A-Za-z0-9.-]+:\d{2,5}$/.test(tk));
  if (kind === 'server' || kind === 'exitnode') {
    const role = ['masternode', 'exitnode', 'explorer', 'server'].includes(tokens[tokens.length - 1]) ? tokens.pop() : (kind === 'exitnode' ? 'exitnode' : 'server');
    return { type: 'server', role, name: tokens.join(' ') };
  }
  if (pk && (!kind || kind === 'masternode')) return { type: 'masternode', network, pubkey: pk.toLowerCase(), name: rest(pk) };
  if (url) {
    const type = kind || (/explor|blocks/i.test(url) ? 'explorer' : 'http');
    const host = (() => { try { return new URL(url).host; } catch { return url; } })();
    return { type, ...(HAS_NETWORK.has(type) ? { network } : {}), url, name: rest(url) || host };
  }
  if (hp) {
    const port = hp.split(':').pop();
    const type = kind || (RPC_PORTS.has(port) ? 'daemon' : 'tcp');
    if (type === 'daemon') return { type, network, url: `http://${hp}`, name: rest(hp) || hp };
    return { type: 'tcp', host: hp.slice(0, hp.lastIndexOf(':')), port: Number(port), name: rest(hp) || hp };
  }
  return { _error: 'not recognised', _line: line };
}

/** Parse pasted text / an uploaded file into target objects (+ optional settings). */
export function parseImport(text, defNet) {
  const t = text.trim();
  if (!t) return { items: [], settings: null };
  if (t.startsWith('{') || t.startsWith('[')) {
    const j = JSON.parse(t);
    const arr = Array.isArray(j) ? j : Array.isArray(j.targets) ? j.targets : [];
    return { items: arr.map((x) => (x && typeof x === 'object' ? { ...x } : { _error: 'not an object' })), settings: !Array.isArray(j) && j.settings ? j.settings : null };
  }
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const header = lines[0].toLowerCase().split(',').map((h) => h.trim());
  if (header.length > 1 && header.some((h) => ['type', 'pubkey', 'url', 'host'].includes(h))) {
    const rows = parseCsv(lines.join('\n')).slice(1);
    return {
      items: rows.map((r) => {
        const o = {};
        header.forEach((h, i) => { const v = (r[i] ?? '').trim(); if (v !== '') o[h] = v; });
        if (!o.type) o.type = o.pubkey ? 'masternode' : o.host ? 'tcp' : o.url ? 'http' : '';
        if (o.port) o.port = Number(o.port);
        if (o.type === 'exitnode') { o.type = 'server'; o.role = 'exitnode'; }
        if (HAS_NETWORK.has(o.type) && !o.network) o.network = defNet;
        return o.type ? o : { _error: 'no type', _line: r.join(',') };
      }),
      settings: null,
    };
  }
  return { items: lines.map((l) => parseLine(l, defNet)), settings: null };
}

export function keyOf(t) {
  if (t.type === 'masternode') return `mn:${t.network || 'mainnet'}:${String(t.pubkey || '').toLowerCase()}`;
  if (['daemon', 'explorer', 'http'].includes(t.type)) return `${t.type}:${t.network || ''}:${String(t.url || '').replace(/\/$/, '').toLowerCase()}`;
  if (t.type === 'tcp') return `tcp:${String(t.host).toLowerCase()}:${t.port}`;
  return `${t.type}:${String(t.name || '').toLowerCase()}`;
}

export const CSV_TEMPLATE = `type,name,network,pubkey,url,host,port,role,notes
masternode,MN-01,mainnet,<64-hex public key>,,,,,
masternode,TN-01,testnet,<64-hex public key>,,,,,
explorer,Explorer,mainnet,,https://explorer.beldex.io,,,,
explorer,Testnet explorer,testnet,,https://testnet.beldex.dev,,,,
daemon,My RPC,mainnet,,http://203.0.113.5:19091,,,,
server,Exit-01,,,,,,exitnode,Frankfurt
tcp,SS port,,,,203.0.113.5,22021,,
`;


/** An encrypted full backup (format 2) as parsed JSON, or null for anything else. Never throws. */
export function encryptedBackup(text) {
  const s = String(text || '').trim();
  if (!s.startsWith('{')) return null;
  try {
    const doc = JSON.parse(s);
    return doc && typeof doc === 'object' && doc.encrypted === true && doc.format === 2 ? doc : null;
  } catch {
    return null;
  }
}
