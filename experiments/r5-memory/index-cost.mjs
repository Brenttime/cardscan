// R5 catalog-duplication cost (C lane): the byte price of the copies the
// worker holds of the SAME printings catalog.
//
// The Rust engine proves against a Catalog parsed from a line dump, and the JS
// baseline keeps a parsed index plus the raw parse the dump is built from.
// This measures what each of those retained structures actually costs in the
// V8 heap, so "the duplicate index" is a number and not an assumption. It runs
// in Node against the same snapshot the worker fetches; it never touches the
// served build and never commits the index.
//
// Usage (run with --expose-gc so each structure is measured apart):
//   node --expose-gc experiments/r5-memory/index-cost.mjs <index.json.gz> <dict.txt>
//
// Prints one line per retained structure: the bytes it added to the heap and
// the record counts, so the before/after worker can be compared like for like.

import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { loadIndex } from '../../shared/clientScan/text.mjs';
import { buildCatalogDump } from '../../frontend/src/engine/host/catalogDump.mjs';

const kb = (n) => Math.round(n / 1024);
const mb = (n) => Math.round(n / 1048576 * 10) / 10;

function heap() {
  global.gc(); global.gc();
  return process.memoryUsage().heapUsed;
}

const [indexGzPath, dictPath] = process.argv.slice(2);
const indexGz = await readFile(indexGzPath);
const dictText = await readFile(dictPath, 'utf8');

const report = { indexGzKb: kb(indexGz.length), gzToUncompressed: 0 };

let before = heap();
const gunzipped = gunzipSync(indexGz);
report.gzToUncompressed = kb(gunzipped.length);

before = heap();
const raw = JSON.parse(gunzipped.toString('utf8'));
const rawBytes = heap() - before;
report.rawParseKb = kb(rawBytes);
report.rawParseMb = mb(rawBytes);

before = heap();
const index = loadIndex(raw);
const indexBytes = heap() - before;
report.loadedIndexKb = kb(indexBytes);
report.loadedIndexMb = mb(indexBytes);

before = heap();
const dump = buildCatalogDump(raw);
const dumpBytes = heap() - before;
report.catalogDumpKb = kb(dumpBytes);
report.catalogDumpMb = mb(dumpBytes);

report.printings = raw.printings.length;
report.names = raw.names.length;
report.byTitle = Object.keys(raw.byTitle ?? {}).length;
report.sets = (raw.sets ?? []).length;
report.excluded = (raw.excluded ?? []).length;

// The two retained JS copies that exist together while the Rust engine runs:
// the raw parse the dump is built from and the parsed index the baseline reads.
report.retainedJsCopiesKb = kb(rawBytes + indexBytes);
report.retainedJsCopiesMb = mb(rawBytes + indexBytes);

console.log(JSON.stringify(report, null, 2));
