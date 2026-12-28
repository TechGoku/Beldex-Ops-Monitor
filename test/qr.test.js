import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { qrEncode, qrSvg } from '../public/qr.js';

const require = createRequire(import.meta.url);
const QRCode = require('qrcode'); // reference implementation (dev dependency only)

function reference(text, version, maskPattern) {
  const q = QRCode.create([{ data: text, mode: 'byte' }], { errorCorrectionLevel: 'M', version, maskPattern });
  const { size, data } = q.modules;
  return { size, version: q.version, mask: q.maskPattern, rows: Array.from({ length: size }, (_, r) => Array.from(data.slice(r * size, (r + 1) * size), Boolean)) };
}

function diff(a, b) {
  let n = 0;
  for (let r = 0; r < a.length; r++) for (let c = 0; c < a.length; c++) if (a[r][c] !== b[r][c]) n++;
  return n;
}

const SAMPLES = [
  'https://monitor.example.com/#/pair/AbCdEf0123456789_-xyzQ',
  'http://127.0.0.1:8787/#/pair/xyz',
  'https://ops.beldex-node-operators.example.org/#/pair/' + 'Z'.repeat(24),
];

test('matches the reference encoder module-for-module (versions 1-10, all masks)', () => {
  for (let v = 1; v <= 10; v++) {
    const cap = { 1: 14, 2: 26, 3: 42, 4: 62, 5: 84, 6: 106, 7: 122, 8: 152, 9: 180, 10: 213 }[v];
    const text = `https://m.example/#/pair/${'k9'.repeat(60)}`.slice(0, cap);
    for (let mask = 0; mask < 8; mask++) {
      const mine = qrEncode(text, { version: v, mask });
      const ref = reference(text, v, mask);
      assert.equal(mine.size, ref.size, `v${v} size`);
      assert.equal(diff(mine.modules, ref.rows), 0, `v${v} mask ${mask}: modules differ`);
    }
  }
});

test('automatic version and mask choice produce the reference symbol', () => {
  for (const text of SAMPLES) {
    const mine = qrEncode(text);
    const ref = reference(text);
    assert.equal(mine.version, ref.version, text);
    assert.equal(mine.mask, ref.mask, `${text}: mask ${mine.mask} vs ${ref.mask}`);
    assert.equal(diff(mine.modules, ref.rows), 0);
  }
});

test('svg output and length limit', () => {
  assert.match(qrSvg('hello'), /^<svg [^>]*viewBox="0 0 \d+ \d+"/);
  assert.throws(() => qrEncode('x'.repeat(300)), /too long/);
});
