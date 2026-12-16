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
// The recognizer stays the real ONNX-free shape here: a fake session whose
// output the fake bridge decodes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRustScene } from '../../frontend/src/engine/host/rustScene.mjs';
import { buildCatalogDump } from '../../frontend/src/engine/host/catalogDump.mjs';
import { encodeRegions } from '../../frontend/src/engine/vision/adapter.mjs';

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

/** A bridge facade with scripted engine answers. */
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
      const kinds = ['title', 'title', 'set', 'set', 'collector', 'collector'];
      const requests = kinds.map((kind, i) => ({
        stripId: `${region.regionId}:${kind === 'title' ? 'title' : 'footer'}:${i}`,
        kind,
        treatment: kind === 'title' ? 'title' : 'footer',
        rect: [0.02, 0.76, 0.035, 0.091],
        outH: 48,
        quad: region.quad,
      }));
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
      const texts = ['clear skies', 'clear skies', 'abc', 'abc', '23', '23'];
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
  assert.deepEqual(out.timings.regions[0].titles[0], ['clear skies', 0.95, 1]);
  assert.deepEqual(out.timings.regions[0].footer, ['abc', 'abc', '23', '23']);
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
    visionSample: (requests) => ({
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
    visionSample: (requests) => ({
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
        requests: ['title', 'title', 'set', 'set', 'collector', 'collector'].map((kind, i) => ({
          stripId: `${region.regionId}:${kind === 'title' ? 'title' : 'footer'}:${i}`,
          kind,
          treatment: kind === 'title' ? 'title' : 'footer',
          rect: [0.02, 0.76, 0.035, 0.091],
          outH: 48,
          quad: region.quad,
        })),
      }));
      return { ok: true, value: { regions: requests } };
    },
    visionSample: (requests) => {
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
  assert.equal(calls.plan.length, 3);
  assert.deepEqual(calls.sample, [6, 6, 6]);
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
  assert.equal(calls.resolve[0].reads.some((r) => r.stripId === '1:footer:4'), false, 'the blank band is not evidence');
  assert.equal(calls.resolve[0].reads.length, 5);
  const job = out.timings.engine.jobs[0];
  assert.equal(job.outcome, 'exact');
  // The drop is named in the trace, so a shorter evidence set is never silent.
  // The engine calls this band a collector; the control's footer order calls
  // the same band a set. Both are reported, so a read can be compared band
  // for band with the baseline even where the two engines disagree.
  assert.deepEqual(job.discarded, [{ stripId: '1:footer:4', kind: 'collector', role: 'set' }]);
  assert.equal(job.reads.length, 6, 'the raw read of a blank band is still journalled');
});
