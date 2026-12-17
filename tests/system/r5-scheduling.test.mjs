// R5 scheduling and inference-batch tests (time-to-entire-scene latency).
//
// The host's job is to read a scene without doing the same work twice and
// without crossing the engine boundary more times than the evidence needs:
//   - a pass plans and samples every region it examines in ONE call each, with
//     every region under its own key, and recognizes the pass in as few
//     invocations as the strip bound allows;
//   - a batch the engine refuses is that batch's failure: the regions are then
//     asked for on their own, so one unreadable region costs its own row and
//     never the scene;
//   - a pass with nothing to read makes NO engine call at all, and a region the
//     scheduler let rest says how long it has left to wait;
//   - a band decodes from the row it was actually packed into, so packing is a
//     cost measure and never a change to the evidence.
//
// The bridge is faked with scripted envelopes; the reading itself is pinned by
// tests/system/rust-scene.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRustScene } from '../../frontend/src/engine/host/rustScene.mjs';
import { encodeRegions } from '../../frontend/src/engine/vision/adapter.mjs';

const CONTRACT = { contract_version: 1, role: 'bridge', capabilities: ['scalar', 'cpu'], engines: ['vision', 'identity'], build_id: 'r5' };
const BANDS = ['title', 'title', 'collector', 'collector', 'set', 'set'];
const TEXTS = ['demonic consultation', 'demonic consultation', 'slc', 'slc', '4', '4'];
const CORNERS = (dx) => [{ x: 10 + dx, y: 10 }, { x: 110 + dx, y: 10 }, { x: 110 + dx, y: 160 }, { x: 10 + dx, y: 160 }];

/** Three cards side by side, each with its own place on the frame. */
const REGIONS = [0, 130, 260].map((dx, i) => ({
  regionId: i + 1,
  trackId: i + 1,
  generation: 0,
  corners: CORNERS(dx),
  rotationCW: 0,
  layout: 'standard',
  quality: 1,
  priority: 0,
}));

function fakeEnv() {
  const tensors = [];
  return {
    tensors,
    ort: { Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } } },
    chars: TEXTS,
    rec: {
      inputNames: ['image'],
      outputNames: ['logits'],
      run: async ({ image }) => {
        tensors.push(image);
        return { logits: { data: new Float32Array(image.dims[0] * 4 * TEXTS.length), dims: [image.dims[0], 4, TEXTS.length] } };
      },
    },
  };
}

/**
 * A bridge facade that records every engine call, and answers a batch of
 * several regions only when `batchPlan`/`batchSample` allow it.
 */
function fakeBridge({ batchPlan = true, batchSample = true, overrides = {} } = {}) {
  const calls = { plan: [], sample: [], decode: [], resolve: [], release: 0, strip: 0 };
  const bands = (region) =>
    BANDS.map((kind, i) => ({
      stripId: kind === 'title' ? `${region.regionId}:title:${i}` : `${region.regionId}:footer:${i - 2}`,
      kind,
      treatment: kind === 'title' ? 'title' : 'footer',
      rect: [0.02, 0.76, 0.035, 0.091],
      outH: 48,
      quad: region.quad,
    }));
  const bridge = {
    available: true,
    handshake: { ok: true, version: 1, abi: CONTRACT },
    roles: { vision: true, identity: true },
    checkFrameMeta: () => ({ ok: true, value: null }),
    visionLocate: () => ({ ok: true, value: encodeRegions(REGIONS) }),
    identityPlan: (regions, epoch, frameId) => {
      calls.plan.push(regions);
      if (regions.length > 1 && !batchPlan) return { ok: false, code: 'unsupported', key: 'batch' };
      return {
        ok: true,
        value: {
          regions: regions.map((region) => ({
            regionId: region.regionId,
            layout: region.layout,
            key: { epoch, frameId, regionId: region.regionId, trackId: region.trackId, generation: region.generation, attempt: region.attempt },
            requests: bands(region),
          })),
        },
      };
    },
    visionSample: (requests) => {
      calls.sample.push(requests);
      if (requests.length > 6 && !batchSample) return { ok: false, code: 'unsupported', key: 'batch' };
      return {
        ok: true,
        value: {
          strips: requests.map((r, i) => ({ index: i, stripId: r.stripId, treatment: r.treatment, width: 320, height: 48, valid: true, visible: 1 })),
          count: requests.length,
        },
      };
    },
    stripRgb: () => { calls.strip += 1; return new Uint8Array(320 * 48 * 3).fill(120); },
    releaseStrips: () => { calls.release += 1; return { ok: true, value: null }; },
    identityDecode: (logits, steps, classes, batchIndex) => {
      calls.decode.push(batchIndex);
      return { ok: true, value: { text: TEXTS[batchIndex % TEXTS.length], confidence: 0.95, steps, keptSteps: steps } };
    },
    identityResolve: (key, layout, reads) => {
      calls.resolve.push({ key, layout, reads });
      return {
        ok: true,
        value: {
          kind: 'exact', key, proof: true, finish: 'unknown', finishSource: 'unknown',
          printing: { scryfallId: `0000000${key.regionId}`, set: 'slc', collector: '4', title: 'demonic consultation' },
        },
      };
    },
    engineReset: () => ({ ok: true, value: null }),
    ...overrides,
  };
  return { bridge, calls };
}

function sceneOf({ bridge, env, isCurrent = () => true, clock = { now: () => 1000 } } = {}) {
  return createRustScene({
    bridge,
    env,
    clock,
    currentEpoch: () => 0,
    isCurrent,
    rawIndex: { byTitle: { 'demonic consultation': [0, 1, 2] } },
    catalog: { printings: 3, names: 2, charset: TEXTS.length, format: 1 },
  });
}

const frameOf = () => ({ data: new Uint8Array(200 * 400 * 4).fill(90), width: 400, height: 200 });

test('a pass asks the engine once for every region it examines', async () => {
  const { bridge, calls } = fakeBridge();
  const env = fakeEnv();
  const out = await sceneOf({ bridge, env }).scan(frameOf(), true);
  assert.equal(out.ok, true);
  assert.equal(out.results.length, 3, 'all three cards were proved in one pass');
  // One plan for the whole pass, with every region under its own key.
  assert.equal(calls.plan.length, 1);
  assert.deepEqual(calls.plan[0].map((r) => r.regionId), [1, 2, 3]);
  for (const record of calls.plan[0]) {
    assert.deepEqual(Object.keys(record).sort(), ['attempt', 'generation', 'layout', 'quad', 'regionId', 'trackId']);
  }
  // One sample for the whole pass: eighteen bands, each its own request.
  assert.equal(calls.sample.length, 1);
  assert.equal(calls.sample[0].length, 18);
  assert.equal(new Set(calls.sample[0].map((r) => r.stripId)).size, 18);
  // One release for the strips of the whole pass, not one per region.
  assert.equal(calls.release, 1);
  // One recognition for the pass, and every region proved under its own key.
  assert.equal(env.tensors.length, 1);
  assert.deepEqual(env.tensors[0].dims, [18, 3, 48, 320]);
  assert.equal(calls.resolve.length, 3);
  const engine = out.timings.engine;
  assert.equal(engine.methods.plan.count, 1);
  assert.equal(engine.methods.sample.count, 1);
  assert.equal(engine.pass.ocrCalls, 1);
  assert.deepEqual(engine.jobs.map((j) => j.outcome), ['exact', 'exact', 'exact']);
});

test('narrow footer runs preserve the card key, band identities and source rows', async () => {
  const { bridge, calls } = fakeBridge();
  const env = fakeEnv();
  const sample = bridge.visionSample;
  bridge.visionSample = requests => {
    const answer = sample(requests);
    for (const strip of answer.value.strips) if (strip.treatment === 'footer') strip.width = 154;
    return answer;
  };
  bridge.stripRgb = i => new Uint8Array((i % 6 < 2 ? 320 : 154) * 48 * 3).fill(120);
  const out = await sceneOf({ bridge, env }).scan(frameOf(), true);
  assert.equal(out.ok, true);
  assert.deepEqual(env.tensors.map(t => t.dims), [[6, 3, 48, 320], [12, 3, 48, 160]]);
  assert.deepEqual(calls.decode, [0,1,0,1,2,3, 2,3,4,5,6,7, 4,5,8,9,10,11]);
  assert.equal(calls.resolve.length, 3);
  for (const {key, reads} of calls.resolve) {
    assert.equal(reads.length, 6);
    assert.ok(reads.every(r => r.stripId.startsWith(`${key.regionId}:`)));
  }
});

test('every band decodes from the row it was packed into', async () => {
  const { bridge, calls } = fakeBridge();
  const out = await sceneOf({ bridge, env: fakeEnv() }).scan(frameOf(), true);
  // The recognizer's rows arrive in plan order: region 1's bands, then region
  // 2's, then region 3's. A band decodes from its own row, never from the
  // region's position in the pass.
  assert.deepEqual(calls.decode, Array.from({ length: 18 }, (_, i) => i));
  const job = out.timings.engine.jobs[2];
  assert.deepEqual(job.reads.map((r) => r.text), TEXTS);
  assert.equal(job.strips.planned, 6);
  assert.equal(job.strips.sampled, 6);
  assert.equal(job.strips.valid, 6);
});

test('a plan the engine refuses for the batch is asked per region', async () => {
  const { bridge, calls } = fakeBridge({ batchPlan: false });
  const out = await sceneOf({ bridge, env: fakeEnv() }).scan(frameOf(), true);
  // The refusal is the batch's: one batch call, then each region on its own.
  assert.equal(calls.plan.length, 4);
  assert.equal(calls.plan[0].length, 3);
  for (const call of calls.plan.slice(1)) assert.equal(call.length, 1);
  // And every region is still read: one bad batch never costs the scene.
  assert.equal(out.results.length, 3);
  assert.deepEqual(out.timings.engine.jobs.map((j) => j.outcome), ['exact', 'exact', 'exact']);
  assert.equal(out.timings.engine.pass.batch.plan.refused, true);
  assert.equal(out.timings.engine.pass.batch.plan.fallback, 3);
});

test('a sample the engine refuses for the batch is asked per region', async () => {
  const { bridge, calls } = fakeBridge({ batchSample: false });
  const out = await sceneOf({ bridge, env: fakeEnv() }).scan(frameOf(), true);
  assert.equal(calls.sample.length, 4, 'one refused batch, then one call per region');
  assert.equal(calls.sample[0].length, 18);
  for (const call of calls.sample.slice(1)) assert.equal(call.length, 6);
  assert.equal(out.results.length, 3);
  assert.equal(out.timings.engine.pass.batch.sample.fallback, 3);
  // Each region's strips were released before the next region was sampled: the
  // bridge retains only the most recent sample, and a refused batch retained
  // nothing, so one release per region that was actually cut.
  assert.equal(calls.release, 3);
});

test('a pass with nothing to read makes no engine call at all', async () => {
  const { bridge, calls } = fakeBridge();
  const scene = sceneOf({ bridge, env: fakeEnv() });
  await scene.scan(frameOf(), true);
  const before = { plan: calls.plan.length, sample: calls.sample.length, strip: calls.strip };
  // The same still frame again: every region is proved and resting, so the pass
  // asks the engine for nothing rather than re-reading settled pixels.
  const out = await scene.scan(frameOf(), true);
  assert.equal(out.results.length, 0);
  assert.equal(calls.plan.length, before.plan, 'no plan for a pass with nothing to read');
  assert.equal(calls.sample.length, before.sample, 'no sample for a pass with nothing to read');
  assert.equal(calls.strip, before.strip);
  const engine = out.timings.engine;
  assert.equal(engine.pass.examined, 0);
  assert.equal(engine.pass.skipped, 3);
  assert.equal(engine.methods.recJs.calls, 0);
  // A region at rest says how long it has left, so a slow scene is explainable.
  for (const job of engine.jobs) {
    assert.equal(job.outcome, 'skipped');
    assert.match(job.reason, /resting until its next read \(\d+ ms from now\)/);
  }
});

test('an epoch that changes mid-pass applies nothing', async () => {
  const { bridge } = fakeBridge();
  let live = true;
  const scene = sceneOf({ bridge, env: fakeEnv(), isCurrent: (epoch) => live && epoch === 0 });
  const reading = scene.scan(frameOf(), true);
  live = false;
  const out = await reading;
  assert.equal(out.ok, false);
  assert.equal(out.stale, true);
  assert.equal(out.results, undefined, 'a late answer is never applied');
});
