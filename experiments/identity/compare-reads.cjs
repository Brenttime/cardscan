// Compare what Rust decided on the real B2 reads against the JS control the
// live scene produced for the same region. Prints one line per region and
// writes a JSON summary. The Rust side is never given the expected printing id;
// the JS control is only read afterwards, for the diff.
//
//   node experiments/identity/compare-reads.cjs <decisions.tsv> <jscontrol.json> <out.json> [reads.tsv]
//
// decisions.tsv is one TSV line per request. The first eleven columns are the
// general policy (`proof::resolve`); the next seven are the regional policy
// (`proof::resolve_regional`, the control's conservative paper rule); the last
// four are the picker policy (`proof::picker`, the control's title picker):
//
//   region layout kind reason title set collector scryfall_id strips blank
//   candidates regional_kind regional_reason regional_title regional_set
//   regional_collector regional_scryfall_id regional_candidates
//   picker_kind picker_reason picker_title picker_candidates
//
// The control decides `proof || picker || retry`, so the Rust side reproduces
// the control's outcome the same way: an exact regional proof wins, else the
// picker opens a choice, else it retries. A choice is a DIFFERENT outcome from a
// retry or a miss and is never counted as agreement with one.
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

// The outcome the control reached for a region: an exact proof, a title choice,
// or a retry. The control's `picker` returns `error: 'printing needs a choice'`
// when it opens a choice, which is a distinct outcome from a retry.
function controlOutcome(js) {
  if (!js) return 'none';
  if (js.ok) return 'exact';
  if (js.error === 'printing needs a choice') return 'choice';
  return 'retry';
}

const decisions = new Map();
for (const line of fs.readFileSync(decisionsPath, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const [
    region, layout, kind, reason, title, set, collector, scryfall, strips, blank, candidates,
    regionalKind, regionalReason, regionalTitle, regionalSet, regionalCollector, regionalScryfall, regionalCandidates,
    pickerKind, pickerReason, pickerTitle, pickerCandidates,
  ] = line.split('\t');
  decisions.set(region, {
    layout, kind, reason, title, set, collector, scryfall,
    strips: Number(strips), blank: Number(blank), candidates: Number(candidates),
    regionalKind, regionalReason, regionalTitle, regionalSet, regionalCollector, regionalScryfall,
    regionalCandidates: Number(regionalCandidates),
    pickerKind, pickerReason, pickerTitle, pickerCandidates: Number(pickerCandidates),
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
  // A region is rejected outright when its footer band roles disagree with the
  // layout: the evidence is mislabelled at source, so no agreement counts.
  const regionRoleFaults = [...roleFaults.values()].filter((f) => f.region === c.region);
  const roleRejected = regionRoleFaults.length > 0;
  const cOutcome = controlOutcome(c.js);
  // The Rust side reproduces the control's `proof || picker || retry`: the
  // regional proof wins when it is exact, else the picker opens a choice, else
  // it retries. A choice is never conflated with a retry or a miss.
  const regionalExact = !!(d && d.regionalKind === 'exact');
  const pickerChoice = !!(d && d.pickerKind === 'choice');
  const rustOutcome = regionalExact ? 'exact' : pickerChoice ? 'choice' : 'retry';
  // Exact IDs must match whenever both sides name a printing: set, number and
  // title are always compared; the Scryfall UUID is compared when the control
  // carries one.
  const jsId = c.js ? (c.js.scryfallId ?? c.js.scryfall_id ?? '') : '';
  const idChecked = (rustId) => jsId === '' || rustId === jsId;
  const regionalIdMatch = d && idChecked(d.regionalScryfall)
    && d.regionalSet === c.js.set
    && String(d.regionalCollector) === String(c.js.num)
    && d.regionalTitle === c.js.title;
  // A choice is reproduced by the picker naming the same title and leaving the
  // same number of printings to choose between.
  const choiceMatch = d && d.pickerTitle === c.js.title
    && d.pickerCandidates === (c.js.choices ?? 0);
  const agree = !roleRejected && (
    cOutcome === 'exact' ? (rustOutcome === 'exact' && !!regionalIdMatch)
    : cOutcome === 'choice' ? (rustOutcome === 'choice' && !!choiceMatch)
    : rustOutcome === 'retry'
  );
  if (roleRejected) tally.roleRejected++;
  else if (agree) tally.correct++;
  else tally.divergent++;
  rows.push({
    frame: c.frame, frameId: c.frameId, region: c.region, layout: c.layout,
    js: c.js, rust: d || null, agree, roleRejected,
    roleFaults: regionRoleFaults,
    controlOutcome: cOutcome, rustOutcome,
    generalOutcome: d ? d.kind : null,
    pickerOutcome: d ? d.pickerKind : null,
    pickerTitle: d ? d.pickerTitle : null,
    pickerCandidates: d ? d.pickerCandidates : null,
    regionalOutcome: d ? d.regionalKind : null,
    regionalIdMatch: cOutcome === 'exact' ? !!regionalIdMatch : null,
    choiceMatch: cOutcome === 'choice' ? !!choiceMatch : null,
  });
}
const summary = { total: rows.length, correct: tally.correct, divergent: tally.divergent, roleRejected: tally.roleRejected, rows };
fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(path.resolve(outPath), JSON.stringify(summary, null, 1));
console.log(`[compare] ${rows.length} regions: correct=${tally.correct} divergent=${tally.divergent} role-rejected=${tally.roleRejected}`);
for (const r of rows) {
  const js = r.js && r.js.ok
    ? `JS=exact ${r.js.set} #${r.js.num} "${r.js.title}"`
    : r.js && r.js.error === 'printing needs a choice'
      ? `JS=choice "${r.js.title}" (${r.js.choices})`
      : `JS=${r.js ? (r.js.error || 'miss') : '?'}`;
  const gn = r.rust ? `general=${r.rust.kind}` : 'general=?';
  const rn = r.rust
    ? `regional=${r.rust.regionalKind}${r.rust.regionalKind === 'exact' ? ` ${r.rust.regionalSet} #${r.rust.regionalCollector}` : ''}`
    : 'regional=?';
  const pn = r.rust
    ? `picker=${r.rust.pickerKind}${r.rust.pickerKind === 'choice' ? ` "${r.rust.pickerTitle}" (${r.rust.pickerCandidates})` : ''}`
    : 'picker=?';
  const flag = r.roleRejected ? 'ROLE-SWAPPED' : (r.agree ? 'AGREE' : 'DIVERGE');
  console.log(`  ${r.frameId}/${r.region} ${r.layout}  ${js}  |  ${gn}  |  ${rn}  |  ${pn}  ${flag}`);
}
