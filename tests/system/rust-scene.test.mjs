// Rust scene orchestration tests (C lane, plan §3 / C2).
//
// The bridge facade is faked with scripted envelopes, so these tests pin the
// host-side contract that keeps a silent JS fallback impossible:
//   - every engine answer must echo the key it was issued under;
//   - a lifecycle reset mid-pass reports staleness instead of applying
//     answers from a dead epoch;
//   - engine failures surface as honest read errors, never as JS results;
//   - invalid strips are skipped and reported, never silently clamped;
//   - the trace records which Rust methods actually ran.
// R4 adds what the read itself is made of, per region and not per scene:
//   - every band is cut from the geometry the control would use for it (the
//     inset for a title, the card for a footer), and the trace says which;
//   - the engine's role and the control's role for the same band are both
//     reported, so a raw read can be compared band for band with the baseline;
//   - a stacked rail composes its title strips with the control's own reflow
//     instead of cropping a band that cannot hold upright letters;
//   - a band with no readable pixels is journalled unavailable, never deleted;
//   - a shutter pass and an Auto pass say which one produced the evidence.
// The recognizer stays the real ONNX-free shape here: a fake session whose
// output the fake bridge decodes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRustScene } from '../../frontend/src/engine/host/rustScene.mjs';
import { buildCatalogDump } from '../../frontend/src/engine/host/catalogDump.mjs';
import { encodeRegions } from '../../frontend/src/engine/vision/adapter.mjs';
import { reflow } from '../../frontend/src/scanlab/stack.mjs';
import { packRecBatch } from '../../shared/clientScan/pipeline.mjs';

const CONTRACT = {
  contract_version: 1,
  role: 'bridge',
  capabilities: ['scalar', 'cpu'],
  engines: ['vision', 'identity'],
  build_id: 'test-rust-scene',
};

const REGION = {
  regionId: 1,
  trackId: 1,
  generation: 0,
  corners: [
    { x: 10, y: 10 },
    { x: 110, y: 10 },
    { x: 110, y: 160 },
    { x: 10, y: 160 },
  ],
  rotationCW: 0,
  layout: 'standard',
  quality: 1,
  priority: 0,
};

function frameOf(width = 200, height = 200) {
  const data = new Uint8Array(width * height * 4);
  data.fill(90);
  return { data, width, height };
}

/**
 * B's own band order for a layout, exactly as `identity::layout::strips_for`
 * emits it: a card face samples its collector number in the first two footer
 * bands and its set code in the last two, while a rail and an inset keep the
 * column order they actually sample.
 */
const BANDS = {
  standard: ['title', 'title', 'collector', 'collector', 'set', 'set'],
  paper: ['title', 'title', 'collector', 'collector', 'set', 'set'],
  stack: ['title', 'title', 'set', 'set', 'collector', 'collector'],
  inset: ['title', 'title', 'set', 'set', 'collector', 'collector'],
};

/** One strip request, as the engine's plan answers it. */
function planBands(region, layout = region.layout) {
  return BANDS[layout].map((kind, i) => ({
    stripId:
      kind === 'title'
        ? `${region.regionId}:title:${i}`
        : `${region.regionId}:footer:${i - 2}`,
    kind,
    treatment: kind === 'title' ? 'title' : 'footer',
    rect: [0.02, 0.76, 0.035, 0.091],
    outH: 48,
    quad: region.quad,
  }));
}

/** A bridge facade with scripted engine answers. */
/**
 * The fields the sample ABI takes (rust/bridge/src/abi.rs): a request with
 * anything else is invalid input for the whole call, which the real bridge
 * rejects and a lenient fake would silently accept. The host keeps its own
 * account of a band - the control's role, the quad it assigned - OUT of the
 * request; these fakes say so too.
 */
const SAMPLE_FIELDS = new Set(['stripId', 'key', 'quad', 'rect', 'treatment', 'outH', 'kind']);
function guard(requests) {
  for (const request of requests) {
    for (const field of Object.keys(request)) {
      assert.ok(
        SAMPLE_FIELDS.has(field),
        `the sampler was handed a field the ABI does not take: ${field}`,
      );
    }
  }
  return requests;
}

function fakeBridge(overrides = {}) {
  const calls = { plan: [], sample: [], decode: [], resolve: [] };
  const bridge = {
    available: true,
    handshake: { ok: true, version: 1, abi: CONTRACT },
    roles: { vision: true, identity: true },
    checkFrameMeta: () => ({ ok: true, value: null }),
    visionLocate: (meta) => {
      assert.equal(meta.strideBytes, meta.width * 4);
      return { ok: true, value: encodeRegions([REGION]) };
    },
    identityPlan: (regions, epoch, frameId) => {
      calls.plan.push({ regions, epoch, frameId });
      const region = regions[0];
      const requests = planBands(region);
      return {
        ok: true,
        value: {
          regions: [{
            regionId: region.regionId,
            layout: region.layout,
            key: { epoch, frameId, regionId: region.regionId, trackId: region.trackId, generation: region.generation, attempt: region.attempt },
            requests,
          }],
        },
      };
    },
    visionSample: (requests) => {
      guard(requests);
      calls.sample.push(requests);
      return {
        ok: true,
        value: {
          strips: requests.map((r, i) => ({
            index: i,
            stripId: r.stripId,
            treatment: r.treatment,
            width: 320,
            height: 48,
            valid: true,
            visible: 1,
          })),
          count: requests.length,
        },
      };
    },
    stripRgb: () => new Uint8Array(320 * 48 * 3).fill(120),
    releaseStrips: () => ({ ok: true, value: null }),
    identityDecode: (logits, steps, classes, batchIndex, charset) => {
      calls.decode.push({ steps, classes, batchIndex, charset });
      // Two title bands, the collector number twice, the set code twice.
      const texts = ['clear skies', 'clear skies', '23', '23', 'ema', 'ema'];
      return { ok: true, value: { text: texts[batchIndex] ?? '', confidence: 0.95, steps, keptSteps: steps } };
    },
    identityResolve: (key, layout, reads) => {
      calls.resolve.push({ key, layout, reads });
      return {
        ok: true,
        value: {
          kind: 'exact',
          key,
          // The engine called this a proof.
          proof: true,
          finish: 'unknown',
          finishSource: 'unknown',
          printing: { scryfallId: '11111111-1111-1111-1111-111111111111', set: 'abc', collector: '23', title: 'clear skies' },
        },
      };
    },
    engineReset: () => ({ ok: true, value: null }),
    ...overrides,
  };
  return { bridge, calls };
}

function fakeEnv() {
  return {
    ort: { Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } } },
    chars: ['', 'a', 'b', ' '],
    rec: {
      inputNames: ['image'],
      outputNames: ['logits'],
      run: async () => ({ logits: { data: new Float32Array(6 * 4 * 40), dims: [6, 4, 40] } }),
    },
  };
}

function sceneOf(deps) {
  return createRustScene({
    clock: { now: () => 1000 },
    currentEpoch: () => 0,
    isCurrent: () => true,
    rawIndex: { byTitle: { 'clear skies': [0, 1, 2] } },
    catalog: { printings: 3, names: 2, charset: 9, format: 1 },
    ...deps,
  });
}

test('the exact path runs every Rust method and proves the printing', async () => {
  const { bridge, calls } = fakeBridge();
  const scene = sceneOf({ bridge, env: fakeEnv() });
  const out = await scene.scan(frameOf(), true);
  assert.equal(out.ok, true);
  assert.equal(out.results.length, 1);
  const result = out.results[0];
  assert.equal(result.ok, true);
  assert.equal(result.via, 'rust regional proof');
  assert.equal(result.title, 'clear skies');
  assert.equal(result.set, 'abc');
  assert.equal(result.num, '23');
  assert.equal(result.alts, 3);
  // Which Rust methods actually ran, with the ONNX recognizer counted apart.
  const m = out.timings.engine.methods;
  assert.equal(m.locate.count, 1);
  assert.equal(m.plan.count, 1);
  assert.equal(m.sample.count, 1);
  assert.equal(m.decode.count, 6);
  assert.equal(m.resolve.count, 1);
  assert.equal(m.recJs.calls, 1);
  assert.equal(m.recJs.strips, 6);
  // Key ownership: one key issued, one applied, no mismatch, no staleness.
  assert.deepEqual(out.timings.engine.keys, { issued: 1, applied: 1, stale: 0, mismatch: 0 });
  assert.deepEqual(out.timings.engine.decisions, [
    {
      number: 1,
      regionId: 1,
      trackId: 1,
      generation: 0,
      attempt: 1,
      layout: 'standard',
      rotation: 0,
      kind: 'exact',
      // The engine called this a proof; a picker never will.
      proof: true,
      title: 'clear skies',
      printing: { scryfallId: '11111111-1111-1111-1111-111111111111', set: 'abc', collector: '23', title: 'clear skies' },
    },
  ]);
  // The reads B received carry the full key and the decoded text.
  assert.equal(calls.resolve.length, 1);
  assert.deepEqual(calls.resolve[0].key, { epoch: 0, frameId: 1, regionId: 1, trackId: 1, generation: 0, attempt: 1 });
  assert.equal(calls.resolve[0].reads.length, 6);
  assert.equal(calls.resolve[0].reads[0].kind, 'title');
  assert.equal(calls.resolve[0].reads[0].text, 'clear skies');
  // Every decode carried the compacted alphabet snapshot.
  assert.equal(calls.decode.length, 6);
  assert.deepEqual(calls.decode[0].charset, ['', 'a', 'b', ' ']);
  // Timings keep the raw reads, like the baseline scene.
  assert.equal(out.timings.regions.length, 1);
  assert.deepEqual(out.timings.regions[0].titles[0], ['clear skies', 0.95, 1, 'bridge-sample']);
  assert.deepEqual(out.timings.regions[0].footer, ['23', '23', 'ema', 'ema']);
  assert.equal(out.timings.engine.mode, 'rust');
  assert.equal(out.timings.engine.buildId, 'test-rust-scene');
  assert.deepEqual(out.timings.engine.catalog, { printings: 3, names: 2, charset: 9, format: 1 });
});

test('a decision that echoes a different key is a mismatch, never a result', async () => {
  const { bridge } = fakeBridge({
    identityResolve: (key) => ({
      ok: true,
      value: {
        kind: 'exact',
        key: { ...key, attempt: key.attempt + 1 },
        finish: 'unknown',
        finishSource: 'unknown',
        printing: { scryfallId: 'x', set: 'abc', collector: '23', title: 'clear skies' },
      },
    }),
  });
  const scene = sceneOf({ bridge, env: fakeEnv() });
  const out = await scene.scan(frameOf(), true);
  assert.equal(out.ok, false);
  assert.match(out.error, /key mismatch: decision/);
});

test('a plan that echoes a different key is a mismatch, never a sample', async () => {
  const { bridge } = fakeBridge({
    identityPlan: (regions) => {
      const region = regions[0];
      return {
        ok: true,
        value: {
          regions: [{
            regionId: region.regionId,
            layout: region.layout,
            key: { epoch: region.epoch ?? 99, frameId: 99, regionId: 99, trackId: 99, generation: 99, attempt: 99 },
            requests: [],
          }],
        },
      };
    },
  });
  const scene = sceneOf({ bridge, env: fakeEnv() });
  const out = await scene.scan(frameOf(), true);
  assert.equal(out.ok, false);
  assert.match(out.error, /key mismatch: plan/);
});

test('a reset mid-pass reports staleness instead of applying stale answers', async () => {
  let live = 0;
  const { bridge } = fakeBridge();
  const scene = createRustScene({
    bridge,
    env: fakeEnv(),
    clock: { now: () => 1000 },
    rawIndex: {},
    catalog: { printings: 1, names: 1, charset: 2, format: 1 },
    currentEpoch: () => live,
    isCurrent: (epoch) => epoch === live,
  });
  const pending = scene.scan(frameOf(), true);
  live = 1; // the lifecycle reset lands while the ONNX read is in flight
  const out = await pending;
  assert.equal(out.ok, false);
  assert.equal(out.stale, true);
  assert.match(out.error, /epoch changed/);
});

test('an invalid strip is skipped and reported, never clamped', async () => {
  const { bridge, calls } = fakeBridge({
    visionSample: (requests) => (guard(requests), {
      ok: true,
      value: {
        strips: requests.map((r, i) => ({
          index: i,
          stripId: r.stripId,
          treatment: r.treatment,
          width: 320,
          height: 48,
          valid: i !== 3, // one footer band falls outside the card
        })),
        count: requests.length,
      },
    }),
  });
  const scene = sceneOf({ bridge, env: fakeEnv() });
  const out = await scene.scan(frameOf(), true);
  assert.equal(out.timings.engine.methods.decode.count, 5);
  assert.equal(calls.resolve[0].reads.length, 5);
  assert.equal(calls.resolve[0].reads.some((r) => r.kind === 'collector' && r.text === '23'), true);
  assert.equal(
    calls.resolve[0].reads.some((r) => r.stripId === '1:footer:1'),
    false,
    'the band the sampler refused is not evidence',
  );
});

test('an engine failure surfaces as an honest error, never a JS result', async () => {
  const { bridge } = fakeBridge({
    identityResolve: () => ({ ok: false, code: 'invalid_input', key: 'evidence: empty' }),
  });
  const scene = sceneOf({ bridge, env: fakeEnv() });
  const out = await scene.scan(frameOf(), true);
  assert.equal(out.ok, false);
  assert.equal(out.error, 'rust resolve failed: invalid_input:evidence: empty');
});

test('a locate failure surfaces with its outcome code', async () => {
  const { bridge } = fakeBridge({
    visionLocate: () => ({ ok: false, code: 'invalid_input', key: 'frame' }),
  });
  const scene = sceneOf({ bridge, env: fakeEnv() });
  const out = await scene.scan(frameOf(), true);
  assert.equal(out.ok, false);
  assert.equal(out.error, 'rust locate failed: invalid_input:frame');
});

test('no regions is a null answer, exactly like the baseline scene', async () => {
  const { bridge } = fakeBridge({
    visionLocate: () => ({ ok: true, value: encodeRegions([]) }),
  });
  const scene = sceneOf({ bridge, env: fakeEnv() });
  assert.equal(await scene.scan(frameOf(), true), null);
});

test('resetEngine clears the scheduler and the frame serial', async () => {
  const { bridge } = fakeBridge();
  const scene = sceneOf({ bridge, env: fakeEnv() });
  await scene.scan(frameOf(), true);
  scene.resetEngine();
  const out = await scene.scan(frameOf(), true);
  assert.equal(out.timings.engine.frameId, 1);
  assert.equal(out.timings.engine.epoch, 0);
});

test('every read names the band it was read from and how much was visible', async () => {
  const { bridge, calls } = fakeBridge();
  const scene = sceneOf({ bridge, env: fakeEnv() });
  await scene.scan(frameOf(), true);
  const reads = calls.resolve[0].reads;
  assert.equal(reads.length, 6);
  for (const read of reads) {
    assert.equal(typeof read.stripId, 'string');
    assert.ok(read.stripId.length > 0, 'a read without a band id is not evidence');
    assert.equal(read.visible, 1, 'the sampler account must travel with the read');
  }
  // The ids are the plan's own: the engine can refuse a strip it never asked
  // for instead of trusting positional order.
  assert.deepEqual(
    reads.map((r) => r.stripId).sort(),
    calls.resolve[0].reads.map((r) => r.stripId).sort(),
  );
});

test('a batch with nothing sampled goes to the engine, never to a local verdict', async () => {
  const { bridge, calls } = fakeBridge({
    visionSample: (requests) => (guard(requests), {
      ok: true,
      value: {
        strips: requests.map((r, i) => ({
          index: i,
          stripId: r.stripId,
          treatment: r.treatment,
          width: 320,
          height: 48,
          valid: false, // the sampler saw only part of every band
          visible: 0.42,
        })),
        count: requests.length,
      },
    }),
    identityResolve: (key, layout, reads) => ({
      ...(() => {
        calls.resolve.push({ key, layout, reads });
        return {};
      })(),
      ok: true,
      value: {
        kind: 'retry',
        key,
        proof: false,
        reason: 'no evidence yet',
        reasonText: 'no evidence yet',
        finish: 'unknown',
        finishSource: 'unknown',
      },
    }),
  });
  const scene = sceneOf({ bridge, env: fakeEnv() });
  const out = await scene.scan(frameOf(), true);
  // Invalid strips are not fed to the recognizer at all: a partial read is a
  // retry the engine owns, never a thinner proof — and the host does not
  // invent that verdict itself, it asks the engine with an empty batch.
  assert.equal(calls.decode.length, 0, 'a clipped band is never recognized');
  assert.equal(calls.resolve.length, 1, 'the engine is still asked to decide');
  assert.deepEqual(calls.resolve[0].reads, []);
  assert.equal(out.results[0].ok, false);
  assert.equal(out.results[0].retry, true);
});

test('a choice decision becomes a labeled picker, never an exact', async () => {
  const { bridge } = fakeBridge({
    identityResolve: (key) => ({
      ok: true,
      value: {
        kind: 'choice',
        key,
        title: 'field of the dead',
        proof: false,
        finish: 'unknown',
        finishSource: 'unknown',
        candidates: [
          { index: 0, scryfallId: 'aaaa', set: 'ema', number: '233' },
          { index: 1, scryfallId: 'bbbb', set: 'mh2', number: '080' },
        ],
      },
    }),
  });
  const scene = sceneOf({ bridge, env: fakeEnv() });
  const out = await scene.scan(frameOf(), true);
  const result = out.results[0];
  assert.equal(result.ok, false, 'a picker is not a proven card');
  assert.equal(result.title, 'field of the dead');
  assert.equal(result.alts, 2);
  assert.equal(result.choices.length, 2);
  assert.deepEqual(result.choices[0], { scryfallId: 'aaaa', set: 'ema', num: '233' });
  assert.ok(result.trayPixels, 'the picker keeps the camera crop of the owning card');
  assert.equal(out.timings.engine.decisions[0].kind, 'choice');
  assert.equal(out.timings.engine.decisions[0].proof, false);
  assert.equal(out.timings.engine.decisions[0].candidates, 2);
});

test('a proved card rests while a picker settles without re-reading', async () => {
  const choices = {
    identityResolve: (key) => ({
      ok: true,
      value: {
        kind: 'choice',
        key,
        title: 'field of the dead',
        proof: false,
        candidates: [
          { index: 0, scryfallId: 'aaaa', set: 'ema', number: '233' },
          { index: 1, scryfallId: 'bbbb', set: 'mh2', number: '080' },
        ],
      },
    }),
  };
  const { bridge } = fakeBridge(choices);
  const scene = sceneOf({ bridge, env: fakeEnv() });
  await scene.scan(frameOf(), true);
  // A second pass over the same still frame: the picker is settled as far as
  // this frame can settle it, so the loop must not re-read the same footer.
  const out = await scene.scan(frameOf(), true);
  assert.equal(out.results.length, 0, 'a settled picker is not re-examined on the next pass');
});

// ---- catalog dump --------------------------------------------------------

test('the catalog dump carries every record the engine parses, escaped', () => {
  const dump = buildCatalogDump({
    names: ['clear skies', 'tab\tname', 'line\nname', 'back\\slash'],
    canon: { 0: 'clear skies' },
    excluded: ['promo card'],
    sets: ['abc'],
    printings: [
      ['11111111-1111-1111-1111-111111111111', 'abc', '23', 20040701, 0],
      ['22222222-2222-2222-2222-222222222222', 'abc', '24', 20040701, 1],
    ],
    byTitle: { 'clear skies': [0, 1] },
    uniqueAlias: { 'clear skies': [['cs', 1]] },
  });
  const lines = dump.split('\n');
  assert.equal(lines[0], 'v\t1');
  assert.ok(lines.includes('name\tclear skies'));
  assert.ok(lines.includes('name\ttab\\tname'));
  assert.ok(lines.includes('name\tline\\nname'));
  assert.ok(lines.includes('name\tback\\\\slash'));
  assert.ok(lines.includes('canon\t0\tclear skies'));
  assert.ok(lines.includes('excluded\tpromo card'));
  assert.ok(lines.includes('set\tabc'));
  assert.ok(lines.includes('printing\t11111111-1111-1111-1111-111111111111\tabc\t23\t20040701\t0'));
  assert.ok(lines.includes('title\tclear skies\t0,1'));
  assert.ok(lines.includes('alias\tclear skies\tcs\t1'));
  assert.ok(dump.endsWith('\n'));
});

test('the catalog dump refuses a partial index instead of proving half-truths', () => {
  assert.throws(() => buildCatalogDump({ printings: [] }), /missing "names"/);
  assert.throws(() => buildCatalogDump({ names: [] }), /missing "printings"/);
  assert.throws(() => buildCatalogDump(null), /missing/);
});

// --- R3: one pass over the whole scene -------------------------------------

/** The same card three times across the frame, so a pass has work to do. */
const REGION_AT = (regionId, x) => ({
  ...REGION,
  regionId,
  trackId: regionId,
  corners: REGION.corners.map((p) => ({ x: p.x + x, y: p.y })),
});

const TEXTS = ['clear skies', 'clear skies', 'abc', 'abc', '23', '23'];

/** A three-card frame with a bridge that answers per region, not per pass. */
function sceneOfThree(overrides = {}) {
  const calls = { plan: [], sample: [], decode: [], resolve: [] };
  const { bridge: base } = fakeBridge();
  const bridge = {
    ...base,
    visionLocate: () => ({
      ok: true,
      value: encodeRegions([REGION_AT(1, 0), REGION_AT(2, 130), REGION_AT(3, 260)]),
    }),
    identityPlan: (regions, epoch, frameId) => {
      calls.plan.push(regions);
      const requests = regions.map((region) => ({
        regionId: region.regionId,
        layout: region.layout,
        key: {
          epoch,
          frameId,
          regionId: region.regionId,
          trackId: region.trackId,
          generation: region.generation,
          attempt: region.attempt,
        },
        requests: planBands(region),
      }));
      return { ok: true, value: { regions: requests } };
    },
    visionSample: (requests) => {
      guard(requests);
      calls.sample.push(requests.length);
      return {
        ok: true,
        value: {
          strips: requests.map((r, i) => ({
            index: i,
            stripId: r.stripId,
            treatment: r.treatment,
            width: 320,
            height: 48,
            valid: true,
            visible: 1,
          })),
          count: requests.length,
        },
      };
    },
    identityDecode: (logits, steps, classes, batchIndex, charset) => {
      calls.decode.push({ batchIndex, charset });
      return { ok: true, value: { text: TEXTS[batchIndex % 6] ?? '', confidence: 0.95, steps, keptSteps: steps } };
    },
    identityResolve: (key, layout, reads) => {
      calls.resolve.push({ key, layout, reads });
      return {
        ok: true,
        value: {
          kind: 'exact',
          key,
          proof: true,
          finish: 'unknown',
          finishSource: 'unknown',
          printing: { scryfallId: '11111111-1111-1111-1111-111111111111', set: 'abc', collector: '23', title: 'clear skies' },
        },
      };
    },
    ...overrides,
  };
  const scene = createRustScene({
    clock: { now: () => 1000 },
    currentEpoch: () => 0,
    isCurrent: () => true,
    rawIndex: { byTitle: { 'clear skies': [0, 1, 2] } },
    catalog: { printings: 3, names: 2, charset: 9, format: 1 },
    bridge,
    env: fakeEnv(),
  });
  return { scene, calls, bridge };
}

test('one pass examines every region the scheduler puts forward', async () => {
  const { scene, calls } = sceneOfThree();
  const out = await scene.scan(frameOf(600, 200), true);
  // All three cards were planned, sampled and proved in one pass: the old
  // scheduler stopped after the first region and left the others unattempted.
  // R5: the pass asks the engine once for the whole scene instead of once per
  // card. Every region is still in that one request, under its own key.
  assert.equal(calls.plan.length, 1, 'one plan call for the whole pass');
  assert.deepEqual(calls.plan[0].map((r) => r.regionId), [1, 2, 3], 'every region is in that call');
  assert.deepEqual(calls.sample, [18], 'one sample call for the whole pass');
  assert.equal(calls.resolve.length, 3);
  assert.equal(out.results.length, 3);
  assert.deepEqual(out.results.map((r) => r.number).sort(), [1, 2, 3]);
  // Recognition is one invocation for the pass, not one per card.
  const engine = out.timings.engine;
  assert.equal(engine.methods.recJs.calls, 1);
  assert.equal(engine.methods.recJs.strips, 18);
  assert.equal(engine.pass.examined, 3);
  assert.equal(engine.pass.skipped, 0);
  assert.equal(engine.keys.issued, 3);
  assert.equal(engine.keys.applied, 3);
  // Every region is journalled, proved or not.
  assert.equal(engine.jobs.length, 3);
  assert.deepEqual(engine.jobs.map((j) => j.number).sort(), [1, 2, 3]);
  for (const job of engine.jobs) assert.equal(job.outcome, 'exact');
});

test('a region the engine refuses costs its own row, not the scene', async () => {
  const { scene } = sceneOfThree({
    identityResolve: (key) =>
      key.regionId === 2
        ? { ok: false, code: 'invalid_input', key: 'evidence: empty' }
        : {
            ok: true,
            value: {
              kind: 'exact',
              key,
              proof: true,
              finish: 'unknown',
              finishSource: 'unknown',
              printing: { scryfallId: 'x', set: 'abc', collector: '23', title: 'clear skies' },
            },
          },
  });
  const out = await scene.scan(frameOf(600, 200), true);
  // The two readable cards still reach the tray.
  assert.equal(out.ok, true, 'a refusal beside a proof is not the scene failing');
  assert.deepEqual(out.results.map((r) => r.number).sort(), [1, 3]);
  // And the refusal is named, with the bands it was made of.
  assert.equal(out.failures.length, 1);
  assert.equal(out.failures[0].number, 2);
  const job = out.timings.engine.jobs.find((j) => j.number === 2);
  assert.equal(job.outcome, 'error');
  assert.match(job.reason, /rust resolve failed: invalid_input:evidence/);
  assert.equal(job.reads.length, 6, 'a refusal is journalled with the raw bands');
});

test('a band that decoded to nothing is dropped from the evidence, not sent', async () => {
  const { scene, calls } = sceneOfThree({
    identityDecode: (logits, steps, classes, batchIndex, charset) => ({
      ok: true,
      value: {
        text: batchIndex % 6 === 4 ? '' : TEXTS[batchIndex % 6],
        confidence: 0.95,
        steps,
        keptSteps: steps,
      },
    }),
  });
  const out = await scene.scan(frameOf(600, 200), true);
  // The engine is asked about five bands: a blank is not evidence and handing
  // it over invalidates the whole region.
  assert.equal(calls.resolve.length, 3);
  assert.equal(calls.resolve[0].reads.length, 5);
  assert.equal(calls.resolve[0].reads.some((r) => r.stripId === '1:footer:2'), false, 'the blank band is not evidence');
  assert.equal(calls.resolve[0].reads.length, 5);
  const job = out.timings.engine.jobs[0];
  assert.equal(job.outcome, 'exact');
  // The drop is named in the trace, so a shorter evidence set is never silent.
  // The engine's own role for the band is reported next to the control's role
  // for the same band: this region fitted a card face on the table, and the
  // control samples a footer only for light paper (`regionRead.mjs`
  // `readRegion`), so there is no control read to compare and the trace says
  // so with `null` rather than inventing a role.
  assert.deepEqual(job.discarded, [{ stripId: '1:footer:2', kind: 'set', role: null }]);
  assert.equal(job.reads.length, 6, 'the raw read of a blank band is still journalled');
});

// --- R4: one geometry per region, per band ---------------------------------

/** The corners of `corners` grown by `d` pixels on every side (negative shrinks). */
function padQuad(corners, d) {
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const x0 = Math.min(...xs) + d;
  const x1 = Math.max(...xs) - d;
  const y0 = Math.min(...ys) + d;
  const y1 = Math.max(...ys) - d;
  return [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
}

/** A measured sleeve rail with six upright letters, as `findStack` returns it. */
function railStack(w = 140, h = 720) {
  const pixels = new Uint8Array(w * h);
  for (let y = 60; y < 60 + 6 * 22; y++) for (let x = 56; x < 76; x++) pixels[y * w + x] = 210;
  return {
    x: 66, start: 60, end: 60 + 6 * 22, radius: 12, score: 900, slope: 0, pixels, w, h,
    letters: Array.from({ length: 6 }, (_, i) => ({ start: 60 + i * 22, end: 60 + i * 22 + 14 })),
  };
}

/**
 * A recorded orientation fit: what `scanlab/regionRead.mjs` `orient` returns
 * for a region of this kind. The host injects it in tests only - the shipped
 * worker passes no fit and gets `orient` itself - so each layout can be put in
 * front of the host without a photograph.
 */
function fitFor(region, kind) {
  const quad = region.corners;
  if (kind === 'stack') return { quad, rotation: 0, stack: railStack() };
  // An inset: the title is read from the text box, the footer from the rim the
  // locator restored around it.
  if (kind === 'inset') return { quad: padQuad(quad, -6), inset: quad, rotation: 0 };
  if (kind === 'paper') return { quad, paper: true, rotation: 0 };
  return { quad, rotation: 0 };
}

/** A scene of `kinds` cards, each fitted the layout the test asked for. */
function sceneOfKinds(kinds, overrides = {}) {
  const calls = { plan: [], sample: [], decode: [], resolve: [], rgb: 0 };
  const tensors = [];
  const { bridge: base } = fakeBridge();
  const regions = kinds.map((kind, i) => REGION_AT(i + 1, i * 130));
  const bridge = {
    ...base,
    visionLocate: () => ({ ok: true, value: encodeRegions(regions) }),
    identityPlan: (regionList, epoch, frameId) => {
      calls.plan.push(regionList);
      return {
        ok: true,
        value: {
          regions: regionList.map((region) => ({
            regionId: region.regionId,
            layout: region.layout,
            key: {
              epoch,
              frameId,
              regionId: region.regionId,
              trackId: region.trackId,
              generation: region.generation,
              attempt: region.attempt,
            },
            requests: planBands(region, region.layout),
          })),
        },
      };
    },
    visionSample: (requests) => {
      guard(requests);
      calls.sample.push(requests);
      return {
        ok: true,
        value: {
          strips: requests.map((r, i) => ({
            index: i, stripId: r.stripId, treatment: r.treatment,
            width: 320, height: 48, valid: true, visible: 1,
          })),
          count: requests.length,
        },
      };
    },
    stripRgb: () => {
      calls.rgb += 1;
      return new Uint8Array(320 * 48 * 3).fill(200);
    },
    identityDecode: (logits, steps, classes, batchIndex, charset) => {
      calls.decode.push({ batchIndex });
      return { ok: true, value: { text: TEXTS[batchIndex % 6], confidence: 0.95, steps, keptSteps: steps } };
    },
    identityResolve: (key, layout, reads) => {
      calls.resolve.push({ key, layout, reads });
      return {
        ok: true,
        value: {
          kind: 'exact', key, proof: true, finish: 'unknown', finishSource: 'unknown',
          printing: { scryfallId: 'x', set: 'abc', collector: '23', title: 'clear skies' },
        },
      };
    },
    ...overrides,
  };
  const env = fakeEnv();
  env.rec = {
    inputNames: ['image'],
    outputNames: ['logits'],
    run: async ({ image }) => {
      tensors.push({ type: image.type, dims: image.dims, data: image.data });
      return { logits: { data: new Float32Array(6 * 4 * 40), dims: [6, 4, 40] } };
    },
  };
  const scene = createRustScene({
    clock: { now: () => 1000 },
    currentEpoch: () => 0,
    isCurrent: () => true,
    rawIndex: { byTitle: { 'clear skies': [0, 1] } },
    catalog: { printings: 3, names: 2, charset: 9, format: 1 },
    bridge,
    env,
    // The fit is handed what `orient` is: the region's corners, not the
    // located record, so the kind is looked up by those corners.
    fit: (frame, region) => {
      const index = regions.findIndex((candidate) =>
        candidate.corners.every((p, i) => p.x === region.quad[i].x && p.y === region.quad[i].y));
      assert.ok(index >= 0, 'the host fitted a region this test did not locate');
      return fitFor(regions[index], kinds[index]);
    },
  });
  return { scene, calls, tensors };
}

test('every region is sampled from the geometry its own layout reads', async () => {
  const { scene, calls } = sceneOfKinds(['inset', 'paper', 'standard']);
  const out = await scene.scan(frameOf(600, 200), true);
  assert.equal(out.ok, true);
  assert.equal(calls.plan.length, 1, 'one plan call for the whole pass');
  assert.deepEqual(calls.plan[0].map((r) => r.regionId), [1, 2, 3], 'all three regions are in it');
  const jobs = out.timings.engine.jobs;
  assert.deepEqual(jobs.map((job) => job.layout), ['inset', 'paper', 'standard']);

  // One region, two geometries: an inset's title comes from the text box and
  // its footer from the rim the locator restored. Sampling every band from a
  // single quad is how rules text gets read as a footer line.
  const inset = jobs[0];
  assert.deepEqual(inset.quads.title, [[10, 10], [110, 10], [110, 160], [10, 160]]);
  assert.deepEqual(inset.quads.card, [[4, 4], [116, 4], [116, 166], [4, 166]]);
  assert.deepEqual(
    calls.sample[0].slice(0, 6).map((r) => [r.treatment, r.quad]),
    [
      ['title', REGION.corners],
      ['title', REGION.corners],
      ['footer', inset.quads.card.map(([x, y]) => ({ x, y }))],
      ['footer', inset.quads.card.map(([x, y]) => ({ x, y }))],
      ['footer', inset.quads.card.map(([x, y]) => ({ x, y }))],
      ['footer', inset.quads.card.map(([x, y]) => ({ x, y }))],
    ],
    'each band carries the source quad the control would sample it from',
  );

  // Every region, not just the first: role, treatment and source per band.
  for (const job of jobs) {
    assert.equal(job.reads.length, 6, `${job.layout} has six bands`);
    for (const read of job.reads) {
      assert.equal(read.treatment, read.kind === 'title' ? 'title' : 'footer');
      assert.equal(read.source, 'bridge-sample');
      assert.equal(
        read.quadSource,
        read.kind === 'title' && job.layout === 'inset' ? 'inset' : 'card',
      );
    }
  }

  // Light paper is the one layout where the control samples a footer, and
  // there its own band order and the engine's agree band for band.
  const paper = jobs[1].reads.filter((r) => r.treatment === 'footer').map((r) => [r.kind, r.role]);
  assert.deepEqual(paper, [
    ['collector', 'collector'], ['collector', 'collector'], ['set', 'set'], ['set', 'set'],
  ]);
  // A card face on the table and a rail are not: the control reads no footer
  // for them, so the trace says so instead of inventing a role.
  assert.deepEqual(jobs[2].reads.filter((r) => r.treatment === 'footer').map((r) => r.role), [null, null, null, null]);
});

test('a stacked rail composes its title bands with the control reflow', async () => {
  const { scene, calls, tensors } = sceneOfKinds(['stack']);
  const out = await scene.scan(frameOf(200, 200), true);
  const job = out.timings.engine.jobs[0];
  assert.equal(job.layout, 'stack');
  assert.equal(job.strips.planned, 6, 'the plan still asked for six bands');
  assert.equal(job.strips.sampled, 4, 'the rail composed its own titles');
  assert.equal(calls.sample[0].length, 4);
  assert.deepEqual(calls.sample[0].map((r) => r.treatment), ['footer', 'footer', 'footer', 'footer']);
  assert.equal(calls.rgb, 4, 'the sampler cut only the bands it was asked for');

  // The composed strips keep the plan's own ids and roles, and say where they
  // came from: the rail's pixels, not a band crop.
  assert.deepEqual(
    job.reads.filter((r) => r.source === 'rail-reflow').map((r) => [r.stripId, r.quadSource, r.kind, r.role]),
    [['1:title:0', 'rail', 'title', 'title'], ['1:title:1', 'rail', 'title', 'title']],
  );
  // A composed strip was never sampled, so it reports no visibility instead of
  // an invented one: the engine is told the field is absent.
  const titles = calls.resolve[0].reads.filter((r) => r.kind === 'title');
  assert.equal(titles.length, 2);
  for (const read of titles) assert.equal('visible' in read, false);
  for (const read of calls.resolve[0].reads) if (read.kind !== 'title') assert.equal(read.visible, 1);

  // What reached the recognizer is the control's own reflow of that rail,
  // byte for byte: the same function, the same sharpening, the same pixels.
  const stack = railStack();
  const grey = { data: new Uint8Array(320 * 48 * 3).fill(200), w: 320, h: 48 };
  const strips = [reflow(stack, 1), reflow(stack, 2), grey, grey, grey, grey];
  assert.deepEqual(tensors[0].dims, [6, 3, 48, 320]);
  assert.deepEqual(tensors[0].data, packRecBatch(strips, [0, 1, 2, 3, 4, 5], 320));
});

test('a band with no readable pixels is named unavailable, never deleted', async () => {
  const { scene } = sceneOfKinds(['standard'], {
    visionSample: (requests) => (guard(requests), {
      ok: true,
      value: {
        strips: requests.map((r, i) => ({
          index: i, stripId: r.stripId, treatment: r.treatment,
          width: 320, height: 48, valid: i !== 5, visible: i === 5 ? 0.31 : 1,
        })),
        count: requests.length,
      },
    }),
  });
  const out = await scene.scan(frameOf(200, 200), true);
  const job = out.timings.engine.jobs[0];
  assert.equal(job.strips.planned, 6);
  assert.equal(job.strips.sampled, 6);
  assert.equal(job.strips.valid, 5);
  assert.equal(job.strips.unavailable, 1);
  // The refused band is in the evidence with the sampler's own account, so a
  // short read is explainable and the plan is never rewritten to look whole.
  assert.deepEqual(job.unavailable, [{
    stripId: '1:footer:3',
    kind: 'set',
    role: null,
    treatment: 'footer',
    visible: 0.31,
    reason: 'the sampler reported this band partly outside the card (visible 0.31)',
  }]);
  assert.equal(job.reads.length, 5);
  assert.equal(job.reads.some((r) => r.stripId === '1:footer:3'), false);
  assert.equal(out.timings.regions[0].unavailable.length, 1);
  assert.equal(out.results[0].ok, true, 'five readable bands still proved the card');
});

test('a shutter pass examines what an Auto pass lets rest', async () => {
  const { bridge } = fakeBridge();
  const scene = sceneOf({ bridge, env: fakeEnv() });
  const shutter = await scene.scan(frameOf(), false);
  assert.equal(shutter.timings.engine.capture, 'single', 'the trace names the pass it came from');
  assert.equal(shutter.timings.engine.pass.examined, 1);
  assert.equal(shutter.results.length, 1);
  // The same still frame in Auto: the proved card rests, and the pass reports
  // that it did rather than reading the same footer again.
  const auto = await scene.scan(frameOf(), true);
  assert.equal(auto.timings.engine.capture, 'auto');
  assert.equal(auto.results.length, 0);
  assert.equal(auto.timings.engine.pass.skipped, 1);
  // A scene that has not seen the card yet reads it in Auto on the first pass.
  const fresh = sceneOf({ bridge: fakeBridge().bridge, env: fakeEnv() });
  const opened = await fresh.scan(frameOf(), true);
  assert.equal(opened.timings.engine.capture, 'auto');
  assert.equal(opened.results.length, 1);
});

test('a picker is labelled with the title the camera read, never a normalized guess', async () => {
  const choiceOf = (title) => (key) => ({
    ok: true,
    value: {
      kind: 'choice', key, title, proof: false, finish: 'unknown', finishSource: 'unknown',
      candidates: [
        { index: 0, scryfallId: 'aaaa', set: 'ema', number: '233' },
        { index: 1, scryfallId: 'bbbb', set: 'mh2', number: '080' },
      ],
    },
  });
  // The camera read the printed spelling; the engine names it normalized.
  const spelled = {
    identityDecode: (logits, steps, classes, batchIndex, charset) => ({
      ok: true,
      value: {
        text: batchIndex < 2 ? 'Clear Skies' : ['23', '23', 'ema', 'ema'][batchIndex - 2],
        confidence: 0.95, steps, keptSteps: steps,
      },
    }),
  };
  const { bridge } = fakeBridge({ identityResolve: choiceOf('clear skies'), ...spelled });
  const out = await sceneOf({ bridge, env: fakeEnv() }).scan(frameOf(), true);
  const result = out.results[0];
  assert.equal(result.title_read, 'Clear Skies');
  assert.equal(result.title, 'clear skies');
  assert.equal(result.title_label, 'Clear Skies');
  assert.deepEqual(result.choices[0], { name: 'Clear Skies', scryfallId: 'aaaa', set: 'ema', num: '233' });

  // A title the catalog does not hold as a title gets no label at all: the
  // host does not dress up a normalized string as a card's name.
  const bare = fakeBridge({ identityResolve: choiceOf('field of the dead'), ...spelled });
  const unlabeled = await sceneOf({ bridge: bare.bridge, env: fakeEnv() }).scan(frameOf(), true);
  assert.equal(unlabeled.results[0].title_read, 'Clear Skies');
  assert.equal(unlabeled.results[0].title_label, null);
  assert.equal(unlabeled.results[0].choices[0].name, undefined);
  assert.equal(unlabeled.results[0].title, 'field of the dead');
});
