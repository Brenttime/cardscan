// Turn the B2 scene capture into the raw reads Rust proof::resolve consumes, and
// keep the JS control beside it so the two can be compared without ever feeding
// an expected printing ID to the engine.
//
//   node experiments/identity/resolve-reads.cjs <scene-b2-out.json> <reads.tsv>
//
// Writes one strip per TSV line (region frame generation attempt layout
// strip_id kind confidence text) for experiments/identity/resolve-reads output,
// plus a sibling <reads.tsv>.jscontrol.json holding the JS control per region.
// Region/frame ids are sanitized band identifiers, not card identities.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const [, , inJson, outTsv] = process.argv;
if (!inJson || !outTsv) {
  console.error('usage: resolve-reads.cjs <scene-b2-out.json> <reads.tsv>');
  process.exitCode = 2;
  process.exit(2);
}
const capture = JSON.parse(fs.readFileSync(inJson, 'utf8'));
const lines = [];
const control = [];
capture.frames.forEach((frame, fi) => {
  const sl = frame.scene_local;
  if (!sl || !sl.timings) return;
  const frameId = `f${fi}`;
  const regions = sl.timings.regions || [];
  const results = new Map((sl.results || []).map((r) => [r.number, r]));
  for (const rg of regions) {
    const regionId = `f${fi}r${rg.number}`;
    const titles = rg.titles || [];
    const footer = rg.footer || [];
    titles.forEach((read, i) => {
      lines.push([regionId, frameId, 1, 0, rg.layout, `${regionId}:title:${i}`, 'title', fmt(read.conf), read.text ?? ''].join('\t'));
    });
    footer.forEach((read, i) => {
      const kind = i < 2 ? 'set' : 'collector';
      lines.push([regionId, frameId, 1, 0, rg.layout, `${regionId}:footer:${i}`, kind, fmt(read.conf), read.text ?? ''].join('\t'));
    });
    const ctl = results.get(rg.number);
    control.push({
      frame: frame.frame, frameId, region: regionId, number: rg.number, layout: rg.layout,
      js: ctl ? { ok: ctl.ok, title: ctl.title, set: ctl.set, num: ctl.num, choices: ctl.choices, error: ctl.error } : null,
    });
  }
});
function fmt(conf) {
  const n = Number(conf);
  return Number.isFinite(n) ? n.toFixed(6) : '0';
}
fs.mkdirSync(path.dirname(path.resolve(outTsv)), { recursive: true });
fs.writeFileSync(path.resolve(outTsv), lines.join('\n') + '\n');
fs.writeFileSync(path.resolve(outTsv) + '.jscontrol.json', JSON.stringify(control, null, 1));
console.log(`[resolve-reads] ${lines.length} strips, ${control.length} regions -> ${outTsv}`);
for (const c of control) {
  console.log(`  ${c.frameId}/${c.region} ${c.layout} js_ok=${c.js ? c.js.ok : '?'} ${c.js && c.js.ok ? `${c.js.set} #${c.js.num} "${c.js.title}"` : c.js && c.js.error ? `(${c.js.error}, choices=${c.js.choices})` : ''}`);
}
