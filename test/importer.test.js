import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseImport, parseLine, parseCsv, keyOf, CSV_TEMPLATE } from '../public/importer.js';

const PK = 'ab'.repeat(32);

test('free-form lines: pubkeys, networks, urls, rpc and tcp', () => {
  const { items } = parseImport([
    `${PK} MN-Frankfurt`,
    `${PK.toUpperCase()} testnet`,
    '# comment lines are ignored',
    'explorer https://testnet.beldex.dev testnet',
    'https://explorer.beldex.io',
    'https://status.example.com/health Status page',
    '203.0.113.5:19091 my rpc',
    'devnet 198.51.100.2:39091',
    '203.0.113.5:22021',
    'server Exit-01 exitnode',
    'exitnode Exit-02',
    'what is this',
  ].join('\n'), 'mainnet');
  assert.deepEqual(items[0], { type: 'masternode', network: 'mainnet', pubkey: PK, name: 'MN-Frankfurt' });
  assert.deepEqual(items[1], { type: 'masternode', network: 'testnet', pubkey: PK, name: '' });
  assert.deepEqual(items[2], { type: 'explorer', network: 'testnet', url: 'https://testnet.beldex.dev', name: 'testnet.beldex.dev' });
  assert.equal(items[3].type, 'explorer');
  assert.deepEqual(items[4], { type: 'http', url: 'https://status.example.com/health', name: 'Status page' });
  assert.deepEqual(items[5], { type: 'daemon', network: 'mainnet', url: 'http://203.0.113.5:19091', name: 'my rpc' });
  assert.deepEqual(items[6], { type: 'daemon', network: 'devnet', url: 'http://198.51.100.2:39091', name: '198.51.100.2:39091' });
  assert.deepEqual(items[7], { type: 'tcp', host: '203.0.113.5', port: 22021, name: '203.0.113.5:22021' });
  assert.deepEqual(items[8], { type: 'server', role: 'exitnode', name: 'Exit-01' });
  assert.deepEqual(items[9], { type: 'server', role: 'exitnode', name: 'Exit-02' });
  assert.equal(items[10]._error, 'not recognised');
  assert.equal(items.length, 11);
});

test('default network applies to lines without one', () => {
  assert.equal(parseLine(PK, 'testnet').network, 'testnet');
  assert.equal(parseLine(`${PK} network=devnet`, 'mainnet').network, 'devnet');
});

test('CSV with header (the template) and quoted fields', () => {
  const { items } = parseImport(CSV_TEMPLATE.replace(/<64-hex public key>/g, PK), 'mainnet');
  assert.deepEqual(items.map((i) => [i.type, i.network || null]), [
    ['masternode', 'mainnet'], ['masternode', 'testnet'], ['explorer', 'mainnet'], ['explorer', 'testnet'],
    ['daemon', 'mainnet'], ['server', null], ['tcp', null],
  ]);
  assert.equal(items[5].role, 'exitnode');
  assert.equal(items[5].notes, 'Frankfurt');
  assert.equal(items[6].port, 22021);
  assert.deepEqual(parseCsv('a,"b, c","d ""q"""\r\n1,2,3'), [['a', 'b, c', 'd "q"'], ['1', '2', '3']]);
  // header without type column: inferred from pubkey
  const inferred = parseImport(`name,pubkey\nX,${PK}`, 'testnet').items[0];
  assert.deepEqual(inferred, { name: 'X', pubkey: PK, type: 'masternode', network: 'testnet' });
});

test('JSON export (with settings) and plain arrays', () => {
  const doc = { app: 'beldex-ops-monitor', targets: [{ type: 'masternode', name: 'A', network: 'testnet', pubkey: PK }], settings: { thresholds: { diskWarnPct: 80 } } };
  const r = parseImport(JSON.stringify(doc), 'mainnet');
  assert.equal(r.items[0].network, 'testnet');
  assert.deepEqual(r.settings, { thresholds: { diskWarnPct: 80 } });
  assert.equal(parseImport(JSON.stringify([{ type: 'tcp', host: 'h', port: 1 }]), 'mainnet').items.length, 1);
  assert.throws(() => parseImport('{ broken', 'mainnet'));
});

test('keys match across networks and url forms', () => {
  assert.notEqual(keyOf({ type: 'masternode', network: 'mainnet', pubkey: PK }), keyOf({ type: 'masternode', network: 'testnet', pubkey: PK }));
  assert.equal(keyOf({ type: 'explorer', network: 'mainnet', url: 'https://Explorer.beldex.io/' }), keyOf({ type: 'explorer', network: 'mainnet', url: 'https://explorer.beldex.io' }));
});
