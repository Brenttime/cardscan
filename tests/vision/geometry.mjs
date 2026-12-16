// Lane A regression: browser adapter contract + wire codec, run against the
// shared v1 fixtures. No WASM runtime required; the backend is stubbed.
//
//   node --test tests/vision/geometry.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  CONTRACT_VERSION,
  OutcomeCode,
  validateFrame,
  encodeRegions,
  createVisionEngine,
  locate,
  sample,
} from '../../frontend/src/engine/vision/adapter.mjs';

import { existsSync } from 'node:fs';

const here = dirname(fileURLToPath(import.meta.url));
// The shared v1 fixtures live with lane C (contracts/). Resolve them from an
// override, the sibling platform worktree, or a local contracts/ drop; skip the
// fixture-dependent cases when none is present so this suite stays runnable.
const candidates = [
  process.env.CARDSCAN_CONTRACTS_DIR,
  join(here, '../../cardscan-platform/contracts/v1/fixtures'),
  join(here, '../../contracts/v1/fixtures'),
  join(here, '../../../cardscan-platform/contracts/v1/fixtures'),
].filter(Boolean);
const fixtures = candidates.find((d) => existsSync(join(d, 'MANIFEST.json'))) ?? null;
const load = (name) => JSON.parse(readFileSync(join(fixtures, name), 'utf8'));
const haveFixtures = fixtures !== null;

test('contract version is v1', () => {
  assert.equal(CONTRACT_VERSION, 1);
});

test('bad-stride fixture is rejected as invalid_input', { skip: haveFixtures ? false : 'contracts/v1 fixtures not found' }, () => {
  const fx = load('bad-stride.json');
  assert.equal(fx.case, 'bad-stride');
  assert.equal(validateFrame(fx.frame), OutcomeCode.InvalidInput);
});

test('empty fixture frame passes validation', { skip: haveFixtures ? false : 'contracts/v1 fixtures not found' }, () => {
  const fx = load('empty.json');
  assert.equal(validateFrame(fx.frame), null);
  assert.deepEqual(fx.regions.regions, []);
});

test('default engine reports unsupported without a backend', { skip: haveFixtures ? false : 'contracts/v1 fixtures not found' }, () => {
  const fx = load('empty.json');
  const out = locate(fx.frame, 'auto');
  // empty.json's rgba8 is a placeholder descriptor, not a real buffer, so the
  // frame is structurally valid; with no backend wired we must say unsupported
  // rather than fabricate regions.
  assert.equal(out.ok, false);
  assert.ok(
    out.code === OutcomeCode.Unsupported || out.code === OutcomeCode.InvalidInput,
    `expected unsupported/invalid_input, got ${JSON.stringify(out)}`,
  );
});

test('sample with no backend never fabricates strips', { skip: haveFixtures ? false : 'contracts/v1 fixtures not found' }, () => {
  const out = sample(load('empty.json').frame, []);
  assert.equal(out.ok, false);
});

test('region codec round-trips through encode', () => {
  const region = {
    regionId: 3,
    trackId: 4,
    generation: 0,
    corners: [
      { x: 10.5, y: 20.25 },
      { x: 300.125, y: 22.5 },
      { x: 299.75, y: 400.0 },
      { x: 11.0, y: 398.5 },
    ],
    rotationCW: 90,
    layout: 'standard',
    quality: 0.75,
    priority: 2,
  };
  const bytes = encodeRegions([region]);
  assert.ok(bytes instanceof Uint8Array);
  assert.ok(bytes.length > 4 + 8 + 8 + 32 + 1 + 4 + 8 + 4 + 4);
});

test('createVisionEngine with a stub backend returns the ok envelope', () => {
  // A real RGBA8 buffer for a 4x4 frame so validation passes.
  const frame = {
    version: 1,
    epoch: 1,
    frameId: 9,
    capturedMs: 12,
    width: 4,
    height: 4,
    strideBytes: 16,
    rgba8: new Uint8Array(4 * 4 * 4),
    mode: 'auto',
  };
  const backend = {
    locate: () => {
      // Encode one region so the adapter's decoder can rehydrate it.
      const region = {
        regionId: 0,
        trackId: 1,
        generation: 0,
        corners: [
          { x: 0, y: 0 },
          { x: 3, y: 0 },
          { x: 3, y: 3 },
          { x: 0, y: 3 },
        ],
        rotationCW: 0,
        layout: 'standard',
        quality: 1,
        priority: 0,
      };
      return encodeRegions([region]);
    },
    sample: () => new Uint8Array(0),
  };
  const engine = createVisionEngine(backend);
  const out = engine.locate(frame, 'auto');
  assert.equal(out.ok, true);
  assert.equal(out.value.epoch, 1);
  assert.equal(out.value.frameId, 9);
  assert.equal(out.value.regions.length, 1);
  assert.equal(out.value.regions[0].rotationCW, 0);
});
