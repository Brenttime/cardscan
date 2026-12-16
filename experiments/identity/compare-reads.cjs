// Compare what Rust proof::resolve decided on the real B2 reads against the JS
// control the live scene produced for the same region. Prints one line per
// region and writes a JSON summary. The Rust side is never given the expected
// printing id; the JS control is only read afterwards, for the diff.
//
//   node experiments/identity/compare-reads.cjs <decisions.tsv> <reads.tsv.jscontrol.json> <out.json>
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [, , decisionsPath, controlPath, outPath] = process.argv;
if (!decisionsPath || !controlPath || !outPath) {
  console.error('usage: compare-reads.cjs <decisions.tsv> <jscontrol.json> <out.json>');
  process.exitCode = 2; process.exit(2);
}
// decisions.tsv: region layout kind reason title set collector scryfall_id n_strips n_blank
const decisions = new Map();
for (const line of fs.readFileSync(decisionsPath, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const [region, layout, kind, reason, title, set, collector, scryfall, n, blank] = line.split('\t');
  decisions.set(region, { layout, kind, reason, title, set, collector, scryfall, strips: Number(n), blank: Number(blank) });
}
const control = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
const rows = [];
let exactMatch = 0, divergent = 0;
for (const c of control) {
  const d = decisions.get(c.region);
  const jsExact = !!(c.js && c.js.ok);
  const rustExact = !!(d && d.kind === 'exact');
  const agree = jsExact === rustExact && (!jsExact || (d.title === c.js.title && d.set === c.js.set && String(d.collector) === String(c.js.num)));
  if (agree) exactMatch++; else divergent++;
  rows.push({
    frame: c.frame, frameId: c.frameId, region: c.region, layout: c.layout,
    js: c.js, rust: d || null, agree,
  });
}
const summary = { total: rows.length, agree: exactMatch, divergent, rows };
fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(path.resolve(outPath), JSON.stringify(summary, null, 1));
console.log(`[compare] ${rows.length} regions: agree=${exactMatch} divergent=${divergent}`);
for (const r of rows) {
  const js = r.js && r.js.ok ? `JS=exact ${r.js.set} #${r.js.num}` : `JS=${r.js ? (r.js.error || 'miss') : '?'}`;
  const ru = r.rust ? `Rust=${r.rust.kind}${r.rust.kind === 'exact' ? ` ${r.rust.set} #${r.rust.collector}` : ` (${r.rust.reason})`}` : 'Rust=?';
  console.log(`  ${r.frameId}/${r.region} ${r.layout}  ${js}  |  ${ru}  ${r.agree ? 'AGREE' : 'DIVERGE'}`);
}
