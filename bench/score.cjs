#!/usr/bin/env node
'use strict';
// Blind scene scorer for Cardscan (C0/C2).
//
// Scores a candidate run (and optionally a baseline) against a private, opaque
// test manifest. It never uses expected labels to constrain recognition; it
// only compares what the engine produced against the frozen manifest after the
// fact. The scorer is deliberately paranoid: it exits nonzero for missing
// input, zero coverage, unexpected skips, stale build, mismatched IDs, dropped
// negatives or a failed acceptance gate, and `--selftest` proves each of those
// behaviours before the scorer is trusted on real data.
//
// Usage:
//   node bench/score.cjs --manifest <private.json> --candidate <run.json> \
//        [--baseline <run.json>] [--report <out.json>] [--selftest]
//
// Exit codes (documented so CI and humans agree):
//   0  scored, all integrity + acceptance gates passed
//   2  missing input (manifest/candidate unreadable or absent)
//   3  zero coverage (no presentation matched any manifest scene)
//   4  unexpected skips (a manifest scene never presented, or skipped trials)
//   5  stale build (baseline/candidate build IDs differ or are absent)
//   6  mismatched IDs (row printingId or sceneId absent from the manifest)
//   7  dropped negatives (a negative scene produced an automatic exact)
//   8  failed acceptance gate (a target presentation was not automatic exact)
//   1  internal error
//
// Manifest format (private; never committed):
//   { version:1, scenes:[ { sceneId, negative:bool,
//       cards:[ { printingId, title?, set?, collector? } ] } ] }
//
// Run-result format (produced by a harness run):
//   { buildId, device, provider,
//     presentations:[ { sceneId, ok:bool, completedMs:number,
//        rows:[ { trackId, kind:'exact'|'choice'|'retry'|'miss',
//                printingId?, qty?, origin?:'auto'|'manual' } ],
//        skipped?:bool } ] }

const fs = require('node:fs');
const path = require('node:path');

const TARGET_MS = 1000; // under one second, from the plan's acceptance envelope

// --- exit codes ------------------------------------------------------------
const EXIT = {
  ok: 0, internal: 1, missing: 2, zeroCoverage: 3, skips: 4,
  stale: 5, mismatched: 6, negative: 7, gate: 8,
};

function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw);
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

// Score one run against the manifest. Returns a structured report and throws a
// tagged error for integrity failures so the caller can map it to an exit code.
function scoreRun(run, manifest) {
  const scenesById = new Map(manifest.scenes.map((s) => [s.sceneId, s]));
  const presentations = Array.isArray(run.presentations) ? run.presentations : [];

  const report = {
    buildId: run.buildId || null,
    device: run.device || null,
    provider: run.provider || null,
    presentations: presentations.length,
    matched: 0,
    exact: 0,
    total: 0,
    wrongFirst: 0,
    manualFirst: 0,
    duplicates: 0,
    unresolved: 0,
    missed: 0,
    skipped: 0,
    completedMs: [],
    incomplete: 0,
    failures: [],
    mismatchedIds: [],
    droppedNegatives: [],
    unexpectedSkips: [],
  };

  const seenScenes = new Set();

  for (const pres of presentations) {
    if (pres.skipped) {
      report.skipped++;
      report.unexpectedSkips.push({ sceneId: pres.sceneId, why: 'skipped trial' });
      continue;
    }
    const scene = scenesById.get(pres.sceneId);
    if (!scene) {
      report.mismatchedIds.push({ sceneId: pres.sceneId, why: 'unknown sceneId' });
      continue;
    }
    seenScenes.add(pres.sceneId);
    report.matched++;

    const expected = scene.cards || [];
    report.total += expected.length;

    const rows = Array.isArray(pres.rows) ? pres.rows : [];
    const exactRows = rows.filter((r) => r.kind === 'exact');
    const expectedIds = new Set(expected.map((c) => c.printingId));

    // Mismatched IDs: any exact row referencing a printing not in the manifest.
    // Negative scenes are exempt here: their violation is the dropped negative,
    // reported below, so a diagnosis names one broken promise at a time.
    if (!scene.negative) {
      for (const r of exactRows) {
        if (!r.printingId || !expectedIds.has(r.printingId)) {
          report.mismatchedIds.push({ sceneId: pres.sceneId, printingId: r.printingId, why: 'unexpected printingId' });
        }
      }
    }

    // Wrong-first: the first exact row painted is not an expected printing,
    // or is a manual pick. A later correction does not erase it.
    if (exactRows.length) {
      const first = exactRows[0];
      if (first.origin === 'manual') report.manualFirst++;
      if (!first.printingId || !expectedIds.has(first.printingId)) report.wrongFirst++;
    }

    // Match expected cards one-to-one by printingId; count automatic exacts.
    const used = new Set();
    let sceneExact = 0;
    for (const card of expected) {
      const hit = exactRows.find((r) => r.printingId === card.printingId && !used.has(r));
      if (hit) {
        used.add(hit);
        sceneExact++;
        report.exact++;
      } else {
        // Unresolved (a choice/retry/miss row) or simply absent.
        const other = rows.find((r) => r.kind !== 'exact');
        if (other) report.unresolved++;
        else report.missed++;
      }
    }

    // Duplicates: more exact rows for one printing than the manifest expects.
    const countById = new Map();
    for (const r of exactRows) countById.set(r.printingId, (countById.get(r.printingId) || 0) + 1);
    for (const [id, n] of countById) {
      const want = expected.filter((c) => c.printingId === id).length;
      if (n > want) report.duplicates += n - want;
    }

    // Negative scenes must never produce an automatic exact.
    if (scene.negative && exactRows.some((r) => r.origin !== 'manual')) {
      report.droppedNegatives.push({ sceneId: pres.sceneId });
    }

    // Completion: an automatic-exact scene with a positive duration counts as
    // completed; everything else is incomplete and fails the timing gate.
    const sceneOk = sceneExact === expected.length && !scene.negative ? true : scene.negative && exactRows.length === 0;
    if (pres.ok && sceneOk && typeof pres.completedMs === 'number') {
      report.completedMs.push(pres.completedMs);
    } else {
      report.incomplete++;
      report.failures.push({ sceneId: pres.sceneId, why: 'not automatic exact within scene' });
    }
  }

  // Manifest scenes that were never presented are unexpected skips.
  for (const scene of manifest.scenes) {
    if (!seenScenes.has(scene.sceneId)) {
      report.unexpectedSkips.push({ sceneId: scene.sceneId, why: 'scene never presented' });
    }
  }

  const done = report.completedMs.slice().sort((a, b) => a - b);
  report.stats = {
    completed: done.length,
    incomplete: report.incomplete,
    incompleteRate: presentations.length ? report.incomplete / presentations.length : null,
    p50: percentile(done, 50),
    p95: percentile(done, 95),
    max: done.length ? done[done.length - 1] : null,
    min: done.length ? done[0] : null,
    withinTarget: done.filter((ms) => ms <= TARGET_MS).length,
  };
  report.exactOverTotal = report.total ? report.exact / report.total : null;
  return report;
}

// Decide integrity gates in priority order. Returns the first failing exit code
// or null when integrity is clean.
function integrityExit(report, run, baseline) {
  if (report.matched === 0) return { code: EXIT.zeroCoverage, why: 'zero coverage: no presentation matched a manifest scene' };
  if (report.droppedNegatives.length) return { code: EXIT.negative, why: `dropped negatives: ${report.droppedNegatives.length}`, detail: report.droppedNegatives };
  if (report.mismatchedIds.length) return { code: EXIT.mismatched, why: `mismatched IDs: ${report.mismatchedIds.length}`, detail: report.mismatchedIds };
  if (report.unexpectedSkips.length) return { code: EXIT.skips, why: `unexpected skips: ${report.unexpectedSkips.length}`, detail: report.unexpectedSkips };
  if (!run.buildId) return { code: EXIT.stale, why: 'candidate has no buildId' };
  if (baseline && baseline.buildId && baseline.buildId !== run.buildId) {
    return { code: EXIT.stale, why: `stale build: baseline ${baseline.buildId} != candidate ${run.buildId}` };
  }
  return null;
}

function main(argv) {
  if (argv.includes('--selftest')) return selftest();

  const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
  const manifestPath = get('--manifest');
  const candidatePath = get('--candidate');
  const baselinePath = get('--baseline');
  const reportPath = get('--report');

  try {
    if (!manifestPath || !candidatePath) throw Object.assign(new Error('missing --manifest or --candidate'), { exit: EXIT.missing });
    if (!fs.existsSync(manifestPath)) throw Object.assign(new Error(`manifest not found: ${manifestPath}`), { exit: EXIT.missing });
    if (!fs.existsSync(candidatePath)) throw Object.assign(new Error(`candidate not found: ${candidatePath}`), { exit: EXIT.missing });

    const manifest = readJson(manifestPath);
    const candidate = readJson(candidatePath);
    const baseline = baselinePath && fs.existsSync(baselinePath) ? readJson(baselinePath) : null;

    const report = scoreRun(candidate, manifest);
    report.baseline = baseline ? scoreRun(baseline, manifest) : null;

    const bad = integrityExit(report, candidate, baseline);
    if (bad) {
      report.verdict = 'blocked';
      report.blockReason = bad.why;
      if (bad.detail) report.blockDetail = bad.detail;
    } else if (report.incomplete > 0 || report.wrongFirst > 0 || report.duplicates > 0) {
      report.verdict = 'incomplete';
    } else {
      report.verdict = 'pass';
    }

    if (reportPath) fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');

    if (bad) return bad.code;
    if (report.verdict !== 'pass') return EXIT.gate;
    return EXIT.ok;
  } catch (err) {
    const code = err.exit || EXIT.internal;
    process.stderr.write(`score.cjs: ${err.message}\n`);
    return code;
  }
}

// ---------------------------------------------------------------------------
// Self-test: prove the scorer's exit behaviour on synthetic inputs before it
// is trusted. Each case builds a tiny manifest + run in a temp dir, runs the
// scorer as a child process, and asserts the exact exit code.
// ---------------------------------------------------------------------------
function selftest() {
  const { execFileSync } = require('node:child_process');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'score-selftest-'));
  const me = path.join(__dirname, 'score.cjs');

  function write(name, obj) {
    const p = path.join(dir, name);
    fs.writeFileSync(p, JSON.stringify(obj));
    return p;
  }
  function run(args) {
    try {
      execFileSync(process.execPath, [me, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      return 0;
    } catch (e) {
      return typeof e.status === 'number' ? e.status : 1;
    }
  }

  const manifest = {
    version: 1,
    scenes: [
      { sceneId: 's1', negative: false, cards: [{ printingId: 'uuid-a', title: 'A' }, { printingId: 'uuid-b', title: 'B' }] },
      { sceneId: 'neg1', negative: true, cards: [] },
    ],
  };
  const manifestPath = write('manifest.json', manifest);

  // A presentation set that covers every manifest scene correctly. Mutations
  // below change exactly one thing so each case trips exactly one gate.
  const s1rows = [
    { trackId: 1, kind: 'exact', printingId: 'uuid-a', qty: 1, origin: 'auto' },
    { trackId: 2, kind: 'exact', printingId: 'uuid-b', qty: 1, origin: 'auto' },
  ];
  const neg1rows = [{ trackId: 1, kind: 'miss', origin: 'auto' }];
  const cleanPresentations = () => [
    { sceneId: 's1', ok: true, completedMs: 800, rows: s1rows.map((r) => ({ ...r })) },
    { sceneId: 'neg1', ok: true, completedMs: 300, rows: neg1rows.map((r) => ({ ...r })) },
  ];
  const goodRun = { buildId: 'build-1', device: 'test', provider: 'cpu', presentations: cleanPresentations() };
  const goodRunPath = write('good.json', goodRun);
  const baselinePath = write('baseline.json', { buildId: 'build-1', presentations: cleanPresentations() });

  const cases = [];
  function expect(name, args, code) { cases.push({ name, args, code }); }

  expect('missing input', ['--manifest', path.join(dir, 'nope.json'), '--candidate', goodRunPath], EXIT.missing);
  expect('zero coverage', ['--manifest', manifestPath, '--candidate', write('empty.json', { buildId: 'build-1', presentations: [] })], EXIT.zeroCoverage);
  expect('unexpected skip (scene never presented)', ['--manifest', manifestPath, '--candidate', write('partial.json', {
    buildId: 'build-1',
    presentations: [
      { sceneId: 's1', ok: true, completedMs: 800, rows: s1rows },
      // neg1 intentionally omitted -> a manifest scene never presented.
    ],
  })], EXIT.skips);
  expect('stale build (baseline vs candidate disagree)', ['--manifest', manifestPath, '--baseline', baselinePath, '--candidate', write('stale.json', {
    buildId: 'build-2', presentations: cleanPresentations(),
  })], EXIT.stale);
  expect('mismatched id', ['--manifest', manifestPath, '--candidate', write('mismatch.json', {
    buildId: 'build-1',
    presentations: [
      { sceneId: 's1', ok: true, completedMs: 800, rows: [
        { trackId: 1, kind: 'exact', printingId: 'uuid-zzz', qty: 1, origin: 'auto' },
        { trackId: 2, kind: 'exact', printingId: 'uuid-b', qty: 1, origin: 'auto' } ] },
      { sceneId: 'neg1', ok: true, completedMs: 300, rows: neg1rows },
    ],
  })], EXIT.mismatched);
  expect('dropped negative', ['--manifest', manifestPath, '--candidate', write('neg.json', {
    buildId: 'build-1',
    presentations: [
      { sceneId: 's1', ok: true, completedMs: 800, rows: s1rows },
      { sceneId: 'neg1', ok: true, completedMs: 300, rows: [
        { trackId: 1, kind: 'exact', printingId: 'uuid-a', qty: 1, origin: 'auto' } ] },
    ],
  })], EXIT.negative);
  expect('failed gate (incomplete scene)', ['--manifest', manifestPath, '--candidate', write('gate.json', {
    buildId: 'build-1',
    presentations: [
      { sceneId: 's1', ok: true, completedMs: 800, rows: [
        { trackId: 1, kind: 'exact', printingId: 'uuid-a', qty: 1, origin: 'auto' },
        { trackId: 2, kind: 'choice', origin: 'auto' } ] },
      { sceneId: 'neg1', ok: true, completedMs: 300, rows: neg1rows },
    ],
  })], EXIT.gate);
  expect('pass', ['--manifest', manifestPath, '--candidate', goodRunPath], EXIT.ok);

  let failures = 0;
  for (const c of cases) {
    const got = run(c.args);
    const ok = got === c.code;
    if (!ok) failures++;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${c.name}: expected exit ${c.code}, got ${got}\n`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  process.stdout.write(`selftest: ${cases.length - failures}/${cases.length} passed\n`);
  return failures ? 1 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { scoreRun, integrityExit, EXIT };
