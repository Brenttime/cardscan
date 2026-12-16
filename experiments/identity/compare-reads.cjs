// Compare what Rust decided on the real B2 reads against the JS control the live
// scene produced for the same region. Prints one line per region and writes a
// JSON summary. The Rust side is never given the expected printing id; the JS
// control is only read afterwards, for the diff.
//
//   node experiments/identity/compare-reads.cjs <decisions.tsv> <jscontrol.json> <out.json> [reads.tsv]
//
// decisions.tsv is one TSV line per request. The first eleven columns are the
// general policy (`proof::resolve`); the last seven are the regional policy
// (`proof::resolve_regional`, the control's conservative paper rule):
//
//   region layout kind reason title set collector scryfall_id strips blank
//   candidates regional_kind regional_reason regional_title regional_set
//   regional_collector regional_scryfall_id regional_candidates
//
// When reads.tsv is given, the footer band roles are checked against each
// layout before any agreement is counted: a card face (paper/standard) must
// label its first two footer bands `collector` and its last two `set`. Evidence
// whose roles are swapped is rejected, never argued into agreement.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [, , decisionsPath, controlPath, outPath, readsPath] = process.argv;
if (!decisionsPath || !controlPath || !outPath) {
  console.error('usage: compare-reads.cjs <decisions.tsv> <jscontrol.json> <out.json> [reads.tsv]');
  process.exitCode = 2; process.exit(2);
}

// The evidence role of one footer band in a layout's own footer order. A card
// face samples its collector number first and its set code last. Mirrors
// `layout.rs` `Layout::footer_role`, `adapter.mjs` and `resolve-reads.cjs`.
function footerRole(layout, index) {
  if (layout === 'paper' || layout === 'standard') {
    return index < 2 ? 'collector' : 'set';
  }
  return index < 2 ? 'set' : 'collector';
}

const decisions = new Map();
for (const line of fs.readFileSync(decisionsPath, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const [
    region, layout, kind, reason, title, set, collector, scryfall, strips, blank, candidates,
    regionalKind, regionalReason, regionalTitle, regionalSet, regionalCollector, regionalScryfall, regionalCandidates,
  ] = line.split('\t');
  decisions.set(region, {
    layout, kind, reason, title, set, collector, scryfall,
    strips: Number(strips), blank: Number(blank), candidates: Number(candidates),
    regionalKind, regionalReason, regionalTitle, regionalSet, regionalCollector, regionalScryfall,
    regionalCandidates: Number(regionalCandidates),
  });
}

// Optional role guard: read the raw reads and confirm each card-face region's
// footer bands carry the roles the layout samples them with.
const roleFaults = new Map();
if (readsPath) {
  for (const line of fs.readFileSync(readsPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 9) continue;
    const [region, , , , layout, stripId, role] = parts;
    const match = /:footer:(\d+)$/.exec(stripId);
    if (!match) continue;
    const index = Number(match[1]);
    const want = footerRole(layout, index);
    if (role !== want) {
      const key = `${region}|${stripId}`;
      if (!roleFaults.has(key)) roleFaults.set(key, { region, stripId, layout, index, got: role, want });
    }
  }
}

const control = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
const rows = [];
const tally = { correct: 0, divergent: 0, roleRejected: 0 };
for (const c of control) {
  const d = decisions.get(c.region);
  const jsExact = !!(c.js && c.js.ok);
  // A region is rejected outright when its footer band roles disagree with the
  // layout: the evidence is mislabelled at source, so no agreement counts.
  const regionRoleFaults = [...roleFaults.values()].filter((f) => f.region === c.region);
  const roleRejected = regionRoleFaults.length > 0;
  // The JS control IS the control's recovery rule, and `proof::resolve_regional`
  // is its port, so the regional policy is the apples-to-apples comparison. The
  // general policy is reported beside it and is deliberately stricter (its
  // title veto), so a general miss where the control proved is not a defect.
  const regionalExact = !!(d && d.regionalKind === 'exact');
  const generalExact = !!(d && d.kind === 'exact');
  // Exact IDs must match whenever both sides name a printing. The set, number
  // and title are always compared; the Scryfall UUID is compared when the
  // control carries one, and the Rust exact proof's UUID is always reported.
  const jsId = c.js ? (c.js.scryfallId ?? c.js.scryfall_id ?? '') : '';
  const idChecked = (rustId) => jsId === '' || rustId === jsId;
  const regionalIdMatch = jsExact && regionalExact
    && idChecked(d.regionalScryfall)
    && d.regionalSet === c.js.set
    && String(d.regionalCollector) === String(c.js.num)
    && d.regionalTitle === c.js.title;
  const generalIdMatch = jsExact && generalExact
    && idChecked(d.scryfall)
    && d.set === c.js.set
    && String(d.collector) === String(c.js.num)
    && d.title === c.js.title;
  // Candidate counts: a choice names more than one; an exact proof names one.
  const candidateCheck = !d || d.regionalKind !== 'choice' || d.regionalCandidates > 1;
  const agree = !roleRejected && jsExact === regionalExact && (!jsExact || regionalIdMatch) && candidateCheck;
  if (roleRejected) tally.roleRejected++;
  else if (agree) tally.correct++;
  else tally.divergent++;
  rows.push({
    frame: c.frame, frameId: c.frameId, region: c.region, layout: c.layout,
    js: c.js, rust: d || null, agree, roleRejected,
    roleFaults: regionRoleFaults,
    generalOutcome: d ? d.kind : null,
    generalIdMatch: jsExact ? generalIdMatch : null,
    regionalOutcome: d ? d.regionalKind : null,
    regionalIdMatch: jsExact ? regionalIdMatch : null,
  });
}
const summary = { total: rows.length, correct: tally.correct, divergent: tally.divergent, roleRejected: tally.roleRejected, rows };
fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(path.resolve(outPath), JSON.stringify(summary, null, 1));
console.log(`[compare] ${rows.length} regions: correct=${tally.correct} divergent=${tally.divergent} role-rejected=${tally.roleRejected}`);
for (const r of rows) {
  const js = r.js && r.js.ok
    ? `JS=exact ${r.js.set} #${r.js.num} "${r.js.title}"`
    : `JS=${r.js ? (r.js.error || 'miss') : '?'}`;
  const gn = r.rust
    ? `general=${r.rust.kind}${r.rust.kind === 'exact' ? ` ${r.rust.set} #${r.rust.collector}` : ` (${r.rust.reason})`}`
    : 'general=?';
  const rn = r.rust
    ? `regional=${r.rust.regionalKind}${r.rust.regionalKind === 'exact' ? ` ${r.rust.regionalSet} #${r.rust.regionalCollector}` : ` (${r.rust.regionalReason})`}`
    : 'regional=?';
  const flag = r.roleRejected ? 'ROLE-SWAPPED' : (r.agree ? 'AGREE' : 'DIVERGE');
  console.log(`  ${r.frameId}/${r.region} ${r.layout}  ${js}  |  ${gn}  |  ${rn}  ${flag}`);
}
