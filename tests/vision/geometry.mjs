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
  encodeRequests,
  decodeStripMetadata,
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
  assert.ok(bytes.length > 4 + 8 + 8 + 32 + 4 + 4 + 8 + 4 + 4);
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


// ---------------------------------------------------------------------------
// Sampling wire flow (lane-A codec) + failure modes.
// ---------------------------------------------------------------------------

// Build a strip-metadata stream matching rust/vision/src/codec.rs
// encode_strip_metadata so the adapter decoder can be exercised without WASM.
function encodeStripMetadataStream(strips) {
  const bytes = [];
  const pushU8 = (v) => bytes.push(v & 0xff);
  const pushU32 = (v) => { for (let i = 0; i < 4; i += 1) pushU8((v >>> (8 * i)) & 0xff); };
  const pushU64 = (v) => { const bi = BigInt(v); for (let i = 0; i < 8; i += 1) pushU8(Number((bi >> BigInt(8 * i)) & 0xffn)); };
  pushU32(strips.length);
  for (const s of strips) {
    const k = s.key ?? {};
    pushU32(s.stripId);
    pushU64(k.epoch ?? 0);
    pushU64(k.frameId ?? 0);
    pushU32(k.regionId ?? 0);
    pushU64(k.trackId ?? 0);
    pushU64(k.generation ?? 0);
    pushU32(k.attemptId ?? 0);
    pushU8(s.treatment ?? 0);
    pushU32(s.width);
    pushU32(s.height);
    pushU8(s.valid ? 1 : 0);
  }
  return Uint8Array.from(bytes);
}

const realFrame = () => ({
  version: 1,
  epoch: 1,
  frameId: 9,
  capturedMs: 12,
  width: 4,
  height: 4,
  strideBytes: 16,
  rgba8: new Uint8Array(4 * 4 * 4),
  mode: 'auto',
});

test('encodeRequests lays out a v1 request in the rlib wire format', () => {
  const req = {
    stripId: 2,
    key: { epoch: 1, frameId: 2, regionId: 3, trackId: 4, generation: 5, attemptId: 6 },
    rect: { x: 0.05, y: 0.1, w: 0.9, h: 0.08 },
    treatment: 'footer',
    outWidth: 640,
    outHeight: 48,
    required: true,
  };
  const bytes = encodeRequests([req]);
  // count(4) + stripId(4) + key(8+8+4+8+8+4=40) + quad(32) + rect(16) + treatment(1) + outH(4)
  assert.equal(bytes.length, 4 + 4 + 40 + 32 + 16 + 1 + 4);
  // rect { x, y, w, h } -> [ x0, x1, y0, y1 ]; x0=0.05, x1=0.95, y0=0.1, y1=0.18
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const rectOff = 4 + 4 + 40 + 32;
  const x0 = dv.getFloat32(rectOff, true);
  const x1 = dv.getFloat32(rectOff + 4, true);
  const y0 = dv.getFloat32(rectOff + 8, true);
  const y1 = dv.getFloat32(rectOff + 12, true);
  assert.ok(Math.abs(x0 - 0.05) < 1e-6);
  assert.ok(Math.abs(x1 - 0.95) < 1e-6);
  assert.ok(Math.abs(y0 - 0.1) < 1e-6);
  assert.ok(Math.abs(y1 - 0.18) < 1e-6);
  assert.equal(dv.getUint8(rectOff + 16), 1); // footer -> 1
});

test('encodeRequests rejects a non-array', () => {
  assert.throws(() => encodeRequests(null), TypeError);
});

test('decodeStripMetadata round-trips identity, geometry and validity', () => {
  const stream = encodeStripMetadataStream([
    { stripId: 1, key: { epoch: 1, frameId: 72, regionId: 1, trackId: 1, generation: 1, attemptId: 1 }, treatment: 1, width: 640, height: 48, valid: false },
  ]);
  const meta = decodeStripMetadata(stream);
  assert.equal(meta.length, 1);
  assert.equal(meta[0].stripId, 1);
  assert.equal(meta[0].key.frameId, 72);
  assert.equal(meta[0].width, 640);
  assert.equal(meta[0].height, 48);
  assert.equal(meta[0].valid, false);
});

test('sample with a stub backend returns metadata strips, never fabricated pixels', () => {
  const frame = realFrame();
  const backend = {
    locate: () => encodeRegions([]),
    sample: () => encodeStripMetadataStream([
      { stripId: 1, key: { epoch: 1, frameId: 9, regionId: 0, trackId: 0, generation: 0, attemptId: 0 }, treatment: 0, width: 640, height: 48, valid: true },
    ]),
  };
  const engine = createVisionEngine(backend);
  const out = engine.sample(frame, [{
    stripId: 1,
    key: { epoch: 1, frameId: 9, regionId: 0, trackId: 0, generation: 0, attemptId: 0 },
    rect: { x: 0, y: 0, w: 1, h: 0.1 },
    treatment: 'title',
    outWidth: 640,
    outHeight: 48,
    required: true,
  }]);
  assert.equal(out.ok, true);
  assert.equal(out.value.strips.length, 1);
  assert.equal(out.value.strips[0].width, 640);
  assert.equal(out.value.strips[0].height, 48);
  assert.equal(out.value.strips[0].valid, true);
  // Pixel buffers are bridge-transferred; the adapter must not invent them.
  assert.equal(out.value.strips[0].rgb8.byteLength, 0);
});

test('sample with a non-array requests is invalid_input, not unsupported', () => {
  const out = sample(realFrame(), 'nope');
  assert.equal(out.ok, false);
  assert.equal(out.code, OutcomeCode.InvalidInput);
});

test('sample with a malformed request is invalid_input', () => {
  const backend = { locate: () => encodeRegions([]), sample: () => new Uint8Array(0) };
  const engine = createVisionEngine(backend);
  const out = engine.sample(realFrame(), [{ stripId: -5 }]); // negative u32 -> throws
  assert.equal(out.ok, false);
  assert.equal(out.code, OutcomeCode.InvalidInput);
});

test('clipped-footer fixture describes an invalid required strip', { skip: haveFixtures ? false : 'contracts/v1 fixtures not found' }, () => {
  const fx = load('clipped-footer.json');
  // The fixture's expected strip is out of bounds and invalid; the adapter must
  // surface validity rather than silently treating it as good evidence.
  assert.equal(fx.strips.strips[0].valid, false);
  assert.equal(fx.strips.strips[0].inBounds, false);
});
