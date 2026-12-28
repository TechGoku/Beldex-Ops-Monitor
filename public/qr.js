/*
 * Minimal QR Code encoder (ISO/IEC 18004): byte mode, error correction level M,
 * versions 1–10 (up to 213 bytes), automatic mask selection. No dependencies.
 * Verified module-for-module against the `qrcode` npm package in test/qr.test.js.
 */

// [ecCodewordsPerBlock, [blocks, dataCodewords], [blocks, dataCodewords]?] for level M
const EC_M = [
  null,
  [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]],
  [16, [4, 27]], [18, [4, 31]], [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]],
];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

// GF(256) with primitive polynomial 0x11D
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();
const gmul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function rsGenerator(degree) {
  let g = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= gmul(g[j], EXP[i]);
    }
    g = next;
  }
  return g;
}

function rsRemainder(data, degree) {
  const gen = rsGenerator(degree);
  const rem = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i] ^= gmul(gen[i + 1], factor);
  }
  return rem;
}

function dataCapacity(v) {
  const [, a, b] = EC_M[v];
  return a[0] * a[1] + (b ? b[0] * b[1] : 0);
}

function encodeData(bytes, v) {
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(0b0100, 4); // byte mode
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const cap = dataCapacity(v) * 8;
  put(0, Math.min(4, cap - bits.length));
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; out.length < dataCapacity(v); pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

function interleave(data, v) {
  const [ec, ...groups] = EC_M[v];
  const blocks = [];
  let off = 0;
  for (const [count, len] of groups) {
    for (let i = 0; i < count; i++) {
      const d = data.slice(off, off + len);
      off += len;
      blocks.push({ d, e: rsRemainder(d, ec) });
    }
  }
  const out = [];
  const maxD = Math.max(...blocks.map((b) => b.d.length));
  for (let i = 0; i < maxD; i++) for (const b of blocks) if (i < b.d.length) out.push(b.d[i]);
  for (let i = 0; i < ec; i++) for (const b of blocks) out.push(b.e[i]);
  return out;
}

function bch(value, poly, bits) {
  let v = value << (bits - 1);
  const top = 31 - Math.clz32(poly);
  for (let i = 31 - Math.clz32(v); i >= top; i--) if (v & (1 << i)) v ^= poly << (i - top);
  return (value << (bits - 1)) | v;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function buildMatrix(v, codewords, mask) {
  const n = 17 + 4 * v;
  const m = Array.from({ length: n }, () => new Array(n).fill(null)); // null = free data cell
  const set = (r, c, val) => { m[r][c] = val ? 1 : 0; };

  const finder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr < 0 || cc < 0 || rr >= n || cc >= n) continue;
        const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        set(rr, cc, ring !== 2 && ring !== 4);
      }
    }
  };
  finder(0, 0); finder(0, n - 7); finder(n - 7, 0);
  for (let i = 8; i < n - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const al = ALIGN[v];
  const last = al.length - 1;
  al.forEach((r, i) => al.forEach((c, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return; // finder corners
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }));
  // Format info (EC level M = 00) with this mask.
  const fmt = bch((0b00 << 3) | mask, 0x537, 11) ^ 0x5412;
  const fbit = (i) => (fmt >>> i) & 1;
  // (row, col): first copy around the top-left finder, second split top-right / bottom-left.
  for (let i = 0; i <= 5; i++) set(i, 8, fbit(i));
  set(7, 8, fbit(6)); set(8, 8, fbit(7)); set(8, 7, fbit(8));
  for (let i = 9; i < 15; i++) set(8, 14 - i, fbit(i));
  for (let i = 0; i < 8; i++) set(8, n - 1 - i, fbit(i));
  for (let i = 8; i < 15; i++) set(n - 15 + i, 8, fbit(i));
  set(n - 8, 8, 1); // dark module
  if (v >= 7) {
    const ver = bch(v, 0x1f25, 13);
    for (let i = 0; i < 18; i++) {
      const bit = (ver >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = (i % 3) + n - 11;
      set(a, b, bit); set(b, a, bit);
    }
  }
  // Data, zig-zag from the bottom-right, skipping the vertical timing column.
  const bits = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
  let k = 0;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let j = 0; j < n; j++) {
      const r = upward ? n - 1 - j : j;
      for (const c of [right, right - 1]) {
        if (m[r][c] !== null) continue;
        let bit = k < bits.length ? bits[k] : 0;
        k++;
        if (MASKS[mask](r, c)) bit ^= 1;
        m[r][c] = bit;
      }
    }
    upward = !upward;
  }
  return m;
}

function penalty(m) {
  const n = m.length;
  let p = 0;
  const line = (get) => {
    for (let i = 0; i < n; i++) {
      let run = 1;
      for (let j = 1; j < n; j++) {
        if (get(i, j) === get(i, j - 1)) {
          run++;
          if (run === 5) p += 3; else if (run > 5) p++;
        } else run = 1;
      }
      for (let j = 0; j + 10 < n + 1; j++) {
        const s = Array.from({ length: 11 }, (_, x) => (j + x < n ? get(i, j + x) : 0)).join('');
        if (j + 11 <= n && (s === '10111010000' || s === '00001011101')) p += 40;
      }
    }
  };
  line((i, j) => m[i][j]);
  line((i, j) => m[j][i]);
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = m[r][c];
      if (v === m[r + 1][c] && v === m[r][c + 1] && v === m[r + 1][c + 1]) p += 3;
    }
  }
  let dark = 0;
  for (const row of m) for (const v of row) dark += v;
  p += Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
  return p;
}

/** Returns { size, version, mask, modules: boolean[][] }. */
export function qrEncode(text, { version = null, mask = null } = {}) {
  const bytes = Array.from(new TextEncoder().encode(String(text)));
  let v = version;
  if (!v) {
    for (v = 1; v <= 10; v++) if (dataCapacity(v) >= bytes.length + (v < 10 ? 2 : 3)) break;
    if (v > 10) throw new Error('Text too long for this QR encoder (max ~213 bytes)');
  }
  const codewords = interleave(encodeData(bytes, v), v);
  let best = null;
  for (let k = 0; k < 8; k++) {
    if (mask != null && k !== mask) continue;
    const mtx = buildMatrix(v, codewords, k);
    const score = mask != null ? 0 : penalty(mtx);
    if (!best || score < best.score) best = { score, mtx, k };
  }
  return { size: best.mtx.length, version: v, mask: best.k, modules: best.mtx.map((row) => row.map((x) => x === 1)) };
}

/** SVG markup (dark modules on white, 4-module quiet zone). */
export function qrSvg(text, { scale = 6 } = {}) {
  const { size, modules } = qrEncode(text);
  const q = 4;
  const dim = (size + q * 2) * scale;
  let path = '';
  modules.forEach((row, r) => row.forEach((on, c) => { if (on) path += `M${(c + q) * scale} ${(r + q) * scale}h${scale}v${scale}h-${scale}z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
