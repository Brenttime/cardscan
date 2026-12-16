// Rust scene orchestration (C lane, plan §3 / C2): the opt-in scene capture
// that runs the LINKED Rust engines — vision (A) locate + sample, identity
// (B) plan + decode + resolve — behind the bridge facade, with the existing
// ONNX JS inference as the recognizer (there is no B JS-side recognition
// model in this build; B owns decoding and proof, A owns geometry and
// sampling, and the recognizer stays the validated JS ONNX path).
//
// This is the default control path's sibling, never its replacement: the JS
// baseline (scanlab/scene.mjs) keeps serving unless the operator switches ask
// for Rust per role. A silent JS fallback is a test failure, not a feature:
// every engine call here answers through the bridge envelope, and any engine
// failure surfaces as an honest read error instead of a JS result.
//
// Key ownership (plan §3): every plan/sample/decode/resolve call carries the
// full outstanding-request key (epoch, frame, region, track, generation,
// attempt); every answer must echo the key it was issued under, and a scan
// aborted by a lifecycle reset reports staleness instead of applying answers
// from a dead epoch.
//
// Pure orchestration: the bridge facade, the ONNX environment and the clock
// are injected, so the whole scene is testable in Node with a fake bridge.

import { decodeRegions } from '../vision/adapter.mjs';
import { orient, trayPixels } from '../../scanlab/regionRead.mjs';
import { packRecBatch } from '../../../../shared/clientScan/pipeline.mjs';

/** Bounds of a region quad, in frame pixels (the scheduler's footprint). */
function boundsOf(corners) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of corners) {
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function signature({ data, width }, { bounds: { x, y, w, h } }) {
  // Interior patches; tolerate edge jitter but let a swap in the same
  // sleeve/position jump back to the front of the queue. (Ported from
  // scanlab/scene.mjs; the Rust scene keeps the same track semantics.)
  const values = [];
  for (let j = 1; j < 8; j++)
    for (let i = 1; i < 8; i++) {
      let v = 0;
      for (let b = -1; b <= 1; b++)
        for (let a = -1; a <= 1; a++) {
          const u = Math.floor(x + ((i + a / 5) * w) / 8);
          const t = Math.floor(y + ((j + b / 5) * h) / 8);
          v += data[4 * (t * width + u) + 1];
        }
      values.push(v / 9);
    }
  return values;
}

function distance(track, { bounds: b }, sig) {
  const a = track.bounds;
  const drift = Math.hypot((a.x - b.x) / b.w, (a.y - b.y) / b.h, (a.w - b.w) / b.w, (a.h - b.h) / b.h);
  if (drift > 0.32) return Infinity;
  const change = sig.reduce((s, v, i) => s + Math.abs(v - track.sig[i]), 0) / sig.length;
  return change > 32 ? Infinity : drift + change / 100;
}

/** The baseline scene scheduler, operating on Rust-located regions. */
function scheduler() {
  let tracks = [],
    serial = 0;
  function assign(frame, regions) {
    const spare = new Set(tracks);
    const jobs = regions.map((region) => {
      const sig = signature(frame, region);
      let track,
        best = Infinity;
      for (const t of spare) {
        const d = distance(t, region, sig);
        if (d < best) {
          best = d;
          track = t;
        }
      }
      if (track) spare.delete(track);
      else track = { number: ++serial, attempts: 0, due: 0 };
      Object.assign(track, { bounds: region.bounds, sig, missed: 0 });
      return { region, track };
    });
    tracks = jobs.map((j) => j.track).concat([...spare].filter((t) => ++t.missed < 3));
    const tier = (t) => (!t.attempts ? 0 : t.known ? 2 : 1);
    return jobs.sort(({ track: a }, { track: b }) => tier(a) - tier(b) || a.due - b.due || a.number - b.number);
  }
  return {
    assign,
    reset() {
      tracks = [];
      serial = 0;
    },
  };
}

function candidate({ track, region }) {
  const { x, y, w, h } = region.bounds;
  return {
    number: track.number,
    box: [x, y, w, h].map(Math.round),
    quad: region.corners.map((p) => [p.x, p.y]),
    eligible: true,
    status: 'ready',
  };
}

function sameKey(a, b) {
  return (
    a && b &&
    a.epoch === b.epoch && a.frameId === b.frameId && a.regionId === b.regionId &&
    a.trackId === b.trackId && a.generation === b.generation && a.attempt === b.attempt
  );
}

function fail(op, outcome) {
  return {
    ok: false,
    error: `rust ${op} failed: ${outcome.code}${outcome.key ? `:${outcome.key}` : ''}`,
  };
}

/**
 * Build the Rust scene.
 *
 * @param {object} deps
 * @param {object} deps.bridge - the bridge facade (engine/host/bridge.mjs).
 * @param {object} deps.env - the ONNX environment { ort, rec } used by the
 *   validated JS recognizer; `chars` is NOT used because decoding is B's.
 * @param {object} deps.rawIndex - the raw client index (for `alts` counts in
 *   exact results; the catalog the engine proves against is loaded separately
 *   from the same snapshot).
 * @param {{ now: () => number }} deps.clock - monotonic clock (performance.now).
 * @param {() => number} deps.currentEpoch - the live engine epoch.
 * @param {(epoch: number) => boolean} deps.isCurrent - whether an epoch is
 *   still the live one; a scan whose epoch changed mid-pass reports staleness.
 * @param {object} deps.catalog - the engine's loaded catalog report
 *   { printings, names, charset, format } for telemetry.
 * @returns {{ scan: (frame: { data: Uint8Array, width: number, height: number }, auto: boolean) => Promise<object|null>, resetEngine: () => void }}
 */
export function createRustScene({ bridge, env, rawIndex, clock, currentEpoch, isCurrent, catalog }) {
  const queue = scheduler();
  let frameSerial = 0;

  async function scan(frame, auto) {
    const start = clock.now();
    const { width, height } = frame;
    const epoch = currentEpoch();
    const frameId = ++frameSerial;
    const trace = {
      mode: 'rust',
      buildId: bridge.handshake.abi.build_id,
      abi: {
        contractVersion: bridge.handshake.abi.contract_version,
        role: bridge.handshake.abi.role,
        engines: bridge.roles,
        capabilities: bridge.handshake.abi.capabilities,
      },
      epoch,
      frameId,
      methods: {
        locate: { count: 0, ms: 0 },
        plan: { count: 0, ms: 0 },
        sample: { count: 0, ms: 0 },
        decode: { count: 0, ms: 0 },
        resolve: { count: 0, ms: 0 },
        recJs: { calls: 0, strips: 0, ms: 0 },
      },
      catalog,
      keys: { issued: 0, applied: 0, stale: 0, mismatch: 0 },
      decisions: [],
      copies: { frameIn: frame.data.byteLength, stripsOut: 0, rgbOut: 0 },
    };
    const timed = async (slot, run) => {
      const t = clock.now();
      const out = await run();
      trace.methods[slot].count += 1;
      trace.methods[slot].ms += Math.round((clock.now() - t) * 100) / 100;
      return out;
    };

    // 1. Locate: Rust vision (A) over the frozen frame; pixels travel once,
    //    as the transferable buffer the host already holds.
    const located = await timed('locate', () =>
      Promise.resolve(
        bridge.visionLocate(
          {
            epoch,
            frameId,
            // The wasm boundary requires exact whole numbers for the frame
            // key; performance.now() is fractional, so round to whole ms.
            capturedMs: Math.round(clock.now()),
            width,
            height,
            strideBytes: width * 4,
            mode: auto ? 'auto' : 'single',
          },
          frame.data,
        ),
      ),
    );
    if (!located.ok) return fail('locate', located);
    const regions = decodeRegions(located.value).map((region) => ({ ...region, bounds: boundsOf(region.corners) }));
    const jobs = queue.assign(frame, regions);
    if (!jobs.length) return null;
    // How much the Rust locator actually saw and what the scheduler made of
    // it, so a tray that came up short can be told apart from a locator that
    // found nothing.
    trace.located = regions.length;
    trace.scheduled = jobs.length;
    trace.layouts = regions.map((region) => region.layout);

    const timings = { detect_ms: Math.round(clock.now() - start), regions: [], rec_calls: 0 };
    const candidates = jobs.map(candidate);
    const results = new Map();

    // 2. Examine: orient (JS geometry, unchanged), plan + sample (Rust),
    //    recognize (existing ONNX JS inference), decode + resolve (Rust B).
    async function examine({ region, track }, opposite) {
      const t = performanceNow();
      const { number } = track;
      const oriented = orient(frame, { quad: region.corners, rotated: region.rotationCW !== 0 }, opposite);
      const layout = oriented.stack ? 'stack' : oriented.inset ? 'inset' : oriented.paper ? 'paper' : 'standard';
      const attempt = track.attempts + 1;
      const key = {
        epoch,
        frameId,
        regionId: region.regionId,
        trackId: region.trackId,
        generation: region.generation,
        attempt,
      };
      trace.keys.issued += 1;

      // The sampling quad: titles for an inset come from the inset; every
      // other layout samples the oriented card.
      const sampleQuad = (oriented.inset || oriented.quad).map((p) => ({ x: p.x, y: p.y }));

      // 2a. Plan: B's bands for the fitted layout, bound to the key.
      const planned = await timed('plan', () =>
        Promise.resolve(
          bridge.identityPlan(
            [
              {
                regionId: key.regionId,
                trackId: key.trackId,
                generation: key.generation,
                attempt: key.attempt,
                layout,
                quad: sampleQuad,
              },
            ],
            epoch,
            frameId,
          ),
        ),
      );
      if (!planned.ok) return fail('plan', planned);
      const planRegion = planned.value.regions[0];
      if (!sameKey(planRegion.key, key)) {
        trace.keys.mismatch += 1;
        return { ok: false, error: 'engine key mismatch: plan' };
      }

      // 2b. Sample: A cuts the strips from the frame it located.
      const sampled = await timed('sample', () => Promise.resolve(bridge.visionSample(planRegion.requests)));
      if (!sampled.ok) return fail('sample', sampled);
      const strips = sampled.value.strips;
      const kindOf = new Map(planRegion.requests.map((r) => [r.stripId, r.kind]));
      // The sampler's own account of each band: an out-of-bounds strip is
      // reported, never clamped, and a layout whose footer is not the card's
      // own needs this fraction before a read from it is evidence.
      const visibleOf = new Map(strips.map((st) => [st.stripId, st.visible]));

      // 2c. Recognize: the validated ONNX JS path over A's strips.
      const recStrips = [];
      for (const strip of strips) {
        if (!strip.valid) continue; // out-of-bounds strips are reported, never clamped
        const rgb = bridge.stripRgb(strip.index);
        if (!rgb) return { ok: false, error: `rust strip failed: internal:strip-buffer` };
        trace.copies.rgbOut += rgb.byteLength;
        recStrips.push({
          data: rgb,
          w: strip.width,
          h: strip.height,
          stripId: strip.stripId,
          kind: kindOf.get(strip.stripId),
          visible: visibleOf.get(strip.stripId),
        });
      }
      const decoded = [];
      if (recStrips.length) {
        const tRec = clock.now();
        const width2 = Math.max(320, ...recStrips.map((s) => s.w));
        const pixels = packRecBatch(recStrips, recStrips.map((_, i) => i), width2);
        const out = (
          await env.rec.run({ [env.rec.inputNames[0]]: new env.ort.Tensor('float32', pixels, [recStrips.length, 3, 48, width2]) })
        )[env.rec.outputNames[0]];
        trace.methods.recJs.calls += 1;
        trace.methods.recJs.strips += recStrips.length;
        trace.methods.recJs.ms += Math.round((clock.now() - tRec) * 100) / 100;
        if (!isCurrent(epoch)) {
          trace.keys.stale += 1;
          return { ok: false, stale: true, error: 'scan epoch changed' };
        }
        for (let i = 0; i < recStrips.length; i++) {
          const d = await timed('decode', () =>
            Promise.resolve(
              bridge.identityDecode(
                out.data,
                out.dims[1],
                out.dims[2],
                i,
                // The lab recognizer's compacted winning-class alphabet for
                // THIS run, snapshotted before the next run mutates it.
                env.chars ? Array.from(env.chars) : null,
              ),
            ),
          );
          if (!d.ok) return fail('decode', d);
          decoded.push({
            ...d.value,
            stripId: recStrips[i].stripId,
            kind: recStrips[i].kind,
            visible: recStrips[i].visible,
          });
        }
      }
      bridge.releaseStrips();

      // 2d. Resolve: B proves (or refuses) the region's reads.
      const decision = await timed('resolve', () =>
        Promise.resolve(
          bridge.identityResolve(
            key,
            layout,
            // Every read names the band it was read from and how much of that
            // band the sampler saw, so the engine can refuse a strip it never
            // asked for instead of counting positional luck as evidence.
            decoded.map((d) => ({
              kind: d.kind,
              text: d.text,
              confidence: d.confidence,
              stripId: d.stripId,
              visible: d.visible,
            })),
          ),
        ),
      );
      if (!decision.ok) return fail('resolve', decision);
      const answer = decision.value;
      if (!sameKey(answer.key, key)) {
        trace.keys.mismatch += 1;
        return { ok: false, error: 'engine key mismatch: decision' };
      }
      trace.keys.applied += 1;

      let result;
      if (answer.kind === 'exact') {
        result = {
          ok: true,
          number: 1,
          title: answer.printing.title,
          scryfallId: answer.printing.scryfallId,
          set: answer.printing.set,
          num: answer.printing.collector,
          alts: (rawIndex?.byTitle?.[answer.printing.title] || []).length,
          via: 'rust regional proof',
        };
      } else if (answer.kind === 'retry') {
        result = { ok: false, number: 1, retry: true, error: answer.reason };
      } else if (answer.kind === 'choice') {
        // A picker, not a proof: the title agreed, the footer did not name one
        // printing. The tray offers the title's printings as labeled
        // alternatives and the camera crop stays on screen; nothing here
        // preselects one and no finish is claimed.
        result = {
          ok: false,
          number: 1,
          retry: false,
          error: 'exact printing not resolved',
          title: answer.title,
          sheet_like: true,
          title_choices: answer.candidates.map((c) => ({ scryfallId: c.scryfallId, set: c.set, num: c.number })),
          choices: answer.candidates.map((c) => ({ scryfallId: c.scryfallId, set: c.set, num: c.number })),
          alts: answer.candidates.length,
          via: 'rust title picker',
        };
      } else if (answer.kind === 'miss') {
        result = { ok: false, number: 1, retry: false, error: answer.reason, title: answer.title ?? null };
      } else {
        // Every decision shape the contract names is handled above; anything
        // else is surfaced honestly instead of being guessed at.
        result = { ok: false, number: 1, retry: false, error: `unexpected decision ${answer.kind}` };
      }
      trace.decisions.push({
        number,
        regionId: key.regionId,
        trackId: key.trackId,
        generation: key.generation,
        attempt,
        layout,
        rotation: oriented.rotation,
        kind: answer.kind,
        // Whether the engine called this a proof. A picker is never one.
        proof: answer.proof === true,
        ...(answer.kind === 'exact'
          ? { title: answer.printing.title, printing: answer.printing }
          : answer.kind === 'choice'
            ? { title: answer.title, candidates: answer.candidates.length, reason: answer.reason }
            : { reason: answer.reason }),
      });

      const titleReads = decoded.filter((d) => d.kind === 'title');
      const footerReads = decoded.filter((d) => d.kind !== 'title');
      timings.regions.push({
        number,
        rotation: oriented.rotation,
        layout,
        titles: titleReads.map((r) => [r.text, r.confidence, 1]),
        footer: footerReads.map((r) => r.text),
        ms: Math.round(clock.now() - t),
      });
      timings.rec_calls += footerReads.length ? 2 : 1;
      track.attempts = attempt;
      const hit = answer.kind === 'exact';
      track.known = hit;
      const chose = answer.kind === 'choice';
      track.probe = !hit || (!result.ok && layout !== 'stack' && oriented.rotation === 0);
      track.opposite = !hit && !opposite && layout === 'standard';
      // A proved card rests; a picker is settled as far as this frame can
      // settle it, so the loop moves on instead of re-reading the same footer;
      // only a retry (incomplete evidence) is worth another pass.
      track.due = clock.now() + (hit || chose ? 5000 : track.opposite ? 0 : Math.min(1500, 200 * track.attempts));
      const c = candidates.find((c) => c.number === number);
      c.quad = oriented.quad.map((p) => [p.x, p.y]);
      results.set(number, {
        ...result,
        number,
        title_raw: titleReads.map((r) => [r.text, r.confidence, 1]),
        footer_ocr: footerReads.map((r) => r.text),
        // A bounded, oriented preview of the owning card for every unresolved
        // row: the picker shows what was actually seen, never a guess.
        ...(result.ok ? null : { trayPixels: trayPixels(frame, oriented.quad) }),
      });
      return null;
    }

    const performanceNow = () => clock.now();
    for (const job of jobs) {
      if (auto && job.track.due > start) continue;
      const stale = await examine(job, !!job.track.opposite);
      if (stale) return stale;
      if (auto) break;
    }
    if (!auto)
      for (const job of jobs)
        if (job.track.opposite) {
          const stale = await examine(job, true);
          if (stale) return stale;
        }
    timings.covered = jobs.filter((j) => j.track.known).length;
    const probeSingle = jobs.length === 1 && jobs[0].track.probe && (!auto || !results.size);
    timings.total_ms = Math.round(clock.now() - start);
    return {
      ok: true,
      probeSingle,
      engine: 'client',
      frame: { width, height },
      candidates,
      results: [...results.values()],
      timings: { ...timings, engine: trace },
    };
  }

  return {
    scan,
    resetEngine() {
      queue.reset();
      frameSerial = 0;
    },
  };
}
