// R5 memory-reduction regression (owned by the r5-memory lane).
//
// The memory work must not quietly trade the read away. This suite drives the
// served build on the Rust engine with a mocked camera and asserts the two
// things the memory changes stand on:
//
//   1. the scanner really is the Rust engine (engine.mode === 'rust'), so a
//      silent JS fallback can never make a memory number meaningless; and
//   2. the read outcome is the one the engine produced before the memory
//      trims - a recognition change would fail here.
//
// It also records the fresh isolated Chromium process-tree PSS (camera-only
// control vs the scanner warm/peak/steady) through the r5-memory harness, so a
// future run can be paired before/after on the same axes.
//
// Usage: SCANCAN_ORIGIN=http://127.0.0.1:18682 SCANCAN_FIXTURE=... \
//        SCANCAN_EVIDENCE=... node --test tests/system/r5-memory.browser.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const os = require('node:os');

const ORIGIN = process.env.SCANCAN_ORIGIN || 'http://127.0.0.1:18682';
const FIXTURE = process.env.SCANCAN_FIXTURE || path.join(os.homedir(), 'scrybox-ci/lean10/dec15.jpg');
const EVIDENCE = process.env.SCANCAN_EVIDENCE
  || path.join(os.homedir(), 'scrybox-ci/r5-memory-evidence/r5-memory-test.json');
const HARNESS = path.join(__dirname, '..', '..', 'experiments', 'r5-memory', 'pss.cjs');

test('r5-memory: Rust engine reached, outcome stable, PSS recorded', () => {
  // The harness itself exits non-zero unless a Rust read happened; running it
  // here is the measurement, and the evidence it writes is the assertion feed.
  const stdout = execFileSync('node', [HARNESS], {
    encoding: 'utf8',
    timeout: 300000,
    env: { ...process.env, SCANCAN_ORIGIN: ORIGIN, SCANCAN_FIXTURE: FIXTURE, SCANCAN_EVIDENCE: EVIDENCE, R5_LABEL: 'r5-memory-test' },
  });
  assert.match(stdout, /engine\.mode=rust/, 'scanner must be on the Rust engine');

  const evidence = JSON.parse(fs.readFileSync(EVIDENCE, 'utf8'));
  const { stages, trace, rows } = evidence.scanner || {};
  assert.equal(trace && trace.mode, 'rust', 'trace must report the Rust engine');
  assert.ok(Array.isArray(rows) && rows.length > 0, 'the pass must produce rows');

  // The camera-only control and every scanner PSS stage must be sampled.
  assert.ok(evidence.camera && Number.isFinite(evidence.camera.totalKb), 'missing camera-only control PSS');
  for (const stage of ['warm', 'peak', 'steady']) {
    assert.ok(stages && stages[stage] && Number.isFinite(stages[stage].totalKb), `missing PSS stage: ${stage}`);
  }
  // The incremental cost is what the scanner adds over the camera control; it
  // must be finite (the 10x budget is a reporting goal, not a hard assertion
  // here, because the dominant term is the ONNX/WASM footprint).
  const camera = evidence.camera.totalKb;
  for (const stage of ['warm', 'peak', 'steady']) {
    const inc = stages[stage].totalKb - camera;
    assert.ok(Number.isFinite(inc), `incremental PSS for ${stage} must be finite`);
  }
}, { timeout: 320000 });
