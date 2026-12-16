import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { loadIndex } from '../../../shared/clientScan/text.mjs';
import { indexFromBytes, loadCatalog } from './catalog.mjs';

const fixture = {
  v: 1, names: ['a', 'aa', 'also a'], sets: ['abc', 'plst'], excluded: ['x'], canon: { 2: 'a' },
  printings: [['first', 'abc', '004', 20201001, 2], ['letter', 'abc', '4a'], ['star', 'abc', '4★'],
    ['sheet', 'plst', 'ABC-004'], ['higher', 'abc', '21'], ['digital', 'plst', 'VMA-134'],
    ['alt', 'plst', 'vma-002'], ['token', 'abc', 'x-2']],
  byTitle: { a: [0, 1, 2, 3], aa: [4, 5, 6, 7] }, uniqueAlias: { a: [['also a', 0]] },
};

function compare(ix, raw) {
  const ref = loadIndex(raw);
  for (const k of Object.keys(ref)) {
    if (!['canonOf', 'phys', 'printings'].includes(k)) assert.deepEqual(ix[k], ref[k], k);
  }
  ref.names.forEach((_, i) => assert.equal(ix.canonOf(i), ref.canonOf(i)));
  assert.equal(ix.printings.length, ref.printings.length);
  assert.equal(ix.phys.length, ref.phys.length);
  const seen = new Set();
  for (const set of new Set(ref.phys.map(k => k.set))) {
    for (const i of ix.regionalRows(set)) {
      assert.equal(ref.phys[i].set, set);
      assert.ok(!seen.has(i));
      seen.add(i);
    }
  }
  assert.equal(seen.size, ref.phys.length);
  for (let i = 0; i < ref.phys.length; i++) {
    assert.deepEqual(ix.printings[i], ref.printings[i]);
    assert.deepEqual(ix.phys[i], ref.phys[i]);
  }
}

test('every printing, original, sheet-only set, variant and alias survives compaction', () => {
  compare(indexFromBytes(Buffer.from(JSON.stringify(fixture))), fixture);
});

test('unfamiliar layout uses reference loader; corrupt data fails closed', () => {
  const raw = { ...fixture, printings: [['unusual]id', 'abc', 22]] };
  for (const text of [JSON.stringify(raw), JSON.stringify(raw, null, 2)]) {
    assert.deepEqual(indexFromBytes(Buffer.from(text)).printings, raw.printings);
  }
  assert.throws(() => indexFromBytes(Buffer.from(JSON.stringify(fixture).slice(0, -3))));
});

const path = process.env.SCAN_INDEX_GZ;
test('entire real catalog matches the reference', { skip: !path }, async () => {
  const gz = readFileSync(path);
  compare(await loadCatalog(gz), JSON.parse(gunzipSync(gz)));
});
