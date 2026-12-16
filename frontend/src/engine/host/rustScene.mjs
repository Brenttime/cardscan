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
// One pass covers the whole scene (R3, the tray-integration fix): the
// scheduler's fair order is followed through EVERY due region, bounded by a
// job count and a wall-clock deadline, and each region's outcome is recorded
// whether it proved a printing, offered a picker, asked for a retry, missed,
// or the engine refused it. A region the engine refuses never discards the
// rows of the regions beside it: regions are independent evidence, so a
// refusal is that region's honest failure and the pass continues.
//
// Recognition is batched across the whole pass: the strips of every region
// are copied out first (the bridge retains only the last sample), then ONE
// recognizer call reads them together, then each region is decoded and
// proved separately. That is fewer full-width passes over the frame and one
// model invocation per pass instead of one per card, with no strip, key or
// band merged across regions.
//
// Pure orchestration: the bridge facade, the ONNX environment and the clock
// are injected, so the whole scene is testable in Node with a fake bridge.

import { decodeRegions } from '../vision/adapter.mjs';
import { orient, trayPixels } from '../../scanlab/regionRead.mjs';
import { packRecBatch } from '../../../../shared/clientScan/pipeline.mjs';

/**
 * Bounds of one scene pass. A pass may not run forever inside one worker
 * call: the host's scene request has a deadline of its own, so the pass
 * stops scheduling new regions before the caller gives up on it. Both
 * bounds are counts of work, not proof thresholds — nothing is dropped for
 * being hard, it is simply reported as not yet examined.
 */
export const PASS_BOUND = Object.freeze({
  /** Regions examined in one pass; the acceptance envelope is one to three. */
  maxJobs: 8,
  /** Wall-clock budget for one pass, ms; the caller's own timeout is outside. */
  deadlineMs: 5000,
  /** Strips carried by one recognizer invocation. */
  maxStrips: 24,
});

/**
 * The control's own footer geometry, in the order `scanlab/regionRead.mjs`
 * samples it: the first two bands are the collector-number column, the last
 * two the set-code column. Its proof reads that order and nothing else
 * (`scanlab/recovery.mjs` destructures `[title, title, number, number, set,
 * set]`), so it is the reference for what a footer band physically is.
 *
 * The engine plans the same four bands under the opposite role names. The
 * host reports the control's role beside the engine's on every read, so a
 * raw read can be compared band for band against the baseline; it never
 * relabels what it sends the engine and never reorders evidence to suit a
 * proof. The divergence is B's to resolve in `rust/identity`.
 */
const CONTROL_FOOTER_ROLES = Object.freeze(['collector', 'collector', 'set', 'set']);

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

/** One region's refusal: an engine or geometry failure of that region only. */
class EngineRefusal extends Error {}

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
 * @param {object} [deps.bound] - the pass bounds; PASS_BOUND by default.
 * @returns {{ scan: (frame: { data: Uint8Array, width: number, height: number }, auto: boolean) => Promise<object|null>, resetEngine: () => void }}
 */
export function createRustScene({ bridge, env, rawIndex, clock, currentEpoch, isCurrent, catalog, bound }) {
  const queue = scheduler();
  const limits = { ...PASS_BOUND, ...(bound || {}) };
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
      outcome: 'read',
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
      // Every region the scheduler put forward, including the ones this pass
      // did not reach and the ones the engine refused: a tray that came up
      // short must be tellable apart from a scheduler that never looked.
      jobs: [],
      pass: { bound: { ...limits }, examined: 0, skipped: 0, ocrCalls: 0 },
      // Pixels that travelled: the frame in once, and each strip's RGB out.
      copies: { frameIn: frame.data.byteLength, stripsOut: 0, rgbOut: 0 },
    };
    const timings = { detect_ms: 0, regions: [], rec_calls: 0 };
    const timed = async (slot, run) => {
      const t = clock.now();
      const out = await run();
      trace.methods[slot].count += 1;
      trace.methods[slot].ms += Math.round((clock.now() - t) * 100) / 100;
      return out;
    };
    const engineOf = (extra) => ({ ...timings, ...extra, engine: trace });
    const refuse = (op, outcome) => {
      trace.outcome = 'engine-error';
      return { ...fail(op, outcome), timings: engineOf({ total_ms: Math.round(clock.now() - start) }) };
    };
    /** The scheduler's own account of one region, for the trace journal. */
    const journal = (job, outcome, detail) => ({
      number: job.track.number,
      regionId: job.region.regionId,
      trackId: job.region.trackId,
      generation: job.region.generation,
      outcome,
      ...detail,
    });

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
    timings.detect_ms = Math.round(clock.now() - start);
    if (!located.ok) {
      trace.outcome = 'engine-error';
      trace.jobs.push({ number: null, outcome: 'error', stage: 'locate', reason: fail('locate', located).error });
      return refuse('locate', located);
    }
    const regions = decodeRegions(located.value).map((region) => ({ ...region, bounds: boundsOf(region.corners) }));
    const jobs = queue.assign(frame, regions);
    // How much the Rust locator actually saw and what the scheduler made of
    // it, so a tray that came up short can be told apart from a locator that
    // found nothing.
    trace.located = regions.length;
    trace.scheduled = jobs.length;
    trace.layouts = regions.map((region) => region.layout);
    if (!jobs.length) {
      // No card in view: the baseline contract's answer, which the host turns
      // into its single-card probe. Returning anything else here would change
      // what the host does with an empty frame, so the trace of a pass that
      // saw nothing stays inside the engine and does not become a row.
      trace.outcome = 'no-regions';
      trace.jobs.push({ number: null, outcome: 'skipped', stage: 'locate', reason: 'the locator saw no region' });
      return null;
    }

    const candidates = jobs.map(candidate);
    const results = new Map();

    // 2. Choose what this pass examines: the scheduler's fair order, every
    //    region that is due, bounded by the pass. Unseen regions sort first,
    //    so one pass covers the whole scene instead of one card.
    const selected = [];
    for (const job of jobs) {
      const { track } = job;
      let reason = null;
      if (selected.length >= limits.maxJobs) reason = `the pass examined its ${limits.maxJobs}-region bound`;
      else if (auto && track.due > start) reason = 'the region is resting until its next read';
      else if (clock.now() - start >= limits.deadlineMs) reason = 'the pass budget ran out';
      if (reason) {
        trace.pass.skipped += 1;
        trace.jobs.push(journal(job, 'skipped', { stage: 'schedule', reason }));
        continue;
      }
      selected.push(job);
    }

    /**
     * Orient, plan, sample and copy one region's strips.
     *
     * Never throws and never aborts the pass: an engine refusal becomes
     * `entry.error`, and the regions beside it are still read.
     */
    async function prepare(job) {
      const { region, track } = job;
      const opposite = !!track.opposite;
      const entry = {
        job,
        track,
        region,
        opposite,
        attempt: track.attempts + 1,
        recStrips: [],
        strips: [],
        ms: 0,
        error: null,
      };
      const t = clock.now();
      try {
        const oriented = orient(frame, { quad: region.corners, rotated: region.rotationCW !== 0 }, opposite);
        entry.oriented = oriented;
        entry.layout = oriented.stack ? 'stack' : oriented.inset ? 'inset' : oriented.paper ? 'paper' : 'standard';
        entry.rotation = oriented.rotation;
        const key = {
          epoch,
          frameId,
          regionId: region.regionId,
          trackId: region.trackId,
          generation: region.generation,
          attempt: entry.attempt,
        };
        entry.key = key;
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
                  layout: entry.layout,
                  quad: sampleQuad,
                },
              ],
              epoch,
              frameId,
            ),
          ),
        );
        if (!planned.ok) throw new EngineRefusal(fail('plan', planned).error);
        const planRegion = planned.value.regions[0];
        if (!sameKey(planRegion.key, key)) {
          trace.keys.mismatch += 1;
          throw new EngineRefusal('engine key mismatch: plan');
        }
        // What each band physically is per the control's own footer order, so
        // a read can be compared against the baseline band for band. The
        // engine's own role names are reported beside it, never replaced.
        const kindOf = new Map();
        const roleOf = new Map();
        let slot = 0;
        for (const request of planRegion.requests) {
          kindOf.set(request.stripId, request.kind);
          if (request.kind !== 'title') roleOf.set(request.stripId, CONTROL_FOOTER_ROLES[slot++] ?? 'unknown');
        }

        // 2b. Sample: A cuts the strips from the frame it located.
        const sampled = await timed('sample', () => Promise.resolve(bridge.visionSample(planRegion.requests)));
        if (!sampled.ok) throw new EngineRefusal(fail('sample', sampled).error);
        const strips = sampled.value.strips;
        entry.planned = planRegion.requests.length;
        entry.sampled = strips.length;
        // The sampler's own account of each band: an out-of-bounds strip is
        // reported, never clamped, and a layout whose footer is not the card's
        // own needs this fraction before a read from it is evidence.
        const visibleOf = new Map(strips.map((st) => [st.stripId, st.visible]));

        // 2c. Copy this region's strips out before the next region is planned:
        //     the bridge retains only the strips of the most recent sample.
        for (const strip of strips) {
          if (!strip.valid) continue; // out-of-bounds strips are reported, never clamped
          const rgb = bridge.stripRgb(strip.index);
          if (!rgb) throw new EngineRefusal({ ok: false, error: 'rust strip failed: internal:strip-buffer' });
          trace.copies.stripsOut += 1;
          trace.copies.rgbOut += rgb.byteLength;
          entry.recStrips.push({
            data: rgb,
            w: strip.width,
            h: strip.height,
            stripId: strip.stripId,
            kind: kindOf.get(strip.stripId),
            role: roleOf.get(strip.stripId) ?? null,
            visible: visibleOf.get(strip.stripId),
          });
        }
        bridge.releaseStrips();
        entry.valid = strips.filter((strip) => strip.valid).length;
      } catch (err) {
        entry.error =
          err instanceof EngineRefusal ? err.message : `rust prepare failed: ${String(err?.message ?? err)}`;
      }
      entry.ms = Math.round(clock.now() - t);
      return entry;
    }

    /** Decode and prove one region on its own; journal whatever came of it. */
    async function decide(entry, run, cursor) {
      const { track } = entry.job;
      const record = (outcome, detail) => {
        trace.jobs.push({ ...journal(entry.job, outcome, { stage: 'read', ...detail }), ms: entry.ms });
      };
      const readJournal = (decoded) => ({
        reads: decoded.map((d) => ({
          stripId: d.stripId,
          kind: d.kind,
          role: d.role,
          text: d.text,
          confidence: d.confidence,
          visible: d.visible,
        })),
      });
      const failure = (reason, decoded = []) => {
        record('error', {
          ...readJournal(decoded),
          attempt: entry.attempt,
          layout: entry.layout ?? null,
          rotation: entry.rotation ?? null,
          strips: {
            planned: entry.planned ?? null,
            sampled: entry.sampled ?? 0,
            valid: entry.valid ?? null,
            decoded: entry.decoded ?? 0,
          },
          reason,
        });
      };
      if (entry.error) {
        failure(entry.error);
        return;
      }
      // A region with no readable strip still goes to the engine: a clipped
      // band is a retry the engine owns, and the host never decides it itself.
      // With nothing recognized there is nothing to decode, so the reads the
      // engine is asked to judge are simply empty.
      if (!run) entry.decoded = 0;
      const { oriented, layout, key } = entry;
      const t = clock.now();
      // What the recognizer read, so a refusal at any later step can still be
      // diagnosed from the raw bands.
      const decodedSoFar = [];
      try {
        // 3a. Decode: B decodes each of this region's strips under the exact
        //     alphabet the recognizer emitted for this invocation.
        for (let i = 0; run && i < entry.recStrips.length; i++) {
          const strip = entry.recStrips[i];
          const d = await timed('decode', () =>
            Promise.resolve(
              bridge.identityDecode(
                run.logits.data,
                run.logits.dims[1],
                run.logits.dims[2],
                cursor + i,
                // The lab recognizer's compacted winning-class alphabet for
                // the invocation that read this strip, snapshotted with it.
                run.chars,
              ),
            ),
          );
          if (!d.ok) throw new EngineRefusal(fail('decode', d).error);
          decodedSoFar.push({
            ...d.value,
            stripId: strip.stripId,
            kind: strip.kind,
            role: strip.role,
            visible: strip.visible,
          });
        }
        entry.decoded = decodedSoFar.length;

        // 3b. A band the recognizer read as nothing carries no evidence, by
        //     the engine's own definition, and handing it over is invalid
        //     input for the whole region. It is left out of the evidence and
        //     journalled: the proof then asks for the band it is missing
        //     instead of judging a blank as a blank reading.
        const evidence = decodedSoFar.filter((d) => d.text.length > 0);
        const discarded = decodedSoFar.filter((d) => d.text.length === 0);

        // 3c. Resolve: B proves (or refuses) this region's reads.
        const decision = await timed('resolve', () =>
          Promise.resolve(
            bridge.identityResolve(
              key,
              layout,
              // Every read names the band it was read from and how much of that
              // band the sampler saw, so the engine can refuse a strip it never
              // asked for instead of counting positional luck as evidence.
              evidence.map((d) => ({
                kind: d.kind,
                text: d.text,
                confidence: d.confidence,
                stripId: d.stripId,
                visible: d.visible,
              })),
            ),
          ),
        );
        if (!decision.ok) throw new EngineRefusal(fail('resolve', decision).error);
        const answer = decision.value;
        if (!sameKey(answer.key, key)) {
          trace.keys.mismatch += 1;
          throw new EngineRefusal('engine key mismatch: decision');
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
          // A picker, not a proof: the title agreed, the footer did not name
          // one printing. The tray offers the title's printings as labeled
          // alternatives and the camera crop stays on screen; nothing here
          // preselects one and no finish is claimed. Each alternative is
          // labelled with the catalog's own name for that printing — metadata
          // hydrated by ID, never a guess from the read — so the picker shows
          // the same canonical text the baseline picker shows.
          const named = answer.candidates.map((c) => ({ scryfallId: c.scryfallId, set: c.set, num: c.number }));
          result = {
            ok: false,
            number: 1,
            retry: false,
            error: 'exact printing not resolved',
            // Exactly the title the title band read: the tray labels a
            // picker with the card the read named, not a guess from the
            // catalog, and preselects nothing.
            title: answer.title,
            title_read: answer.title,
            sheet_like: true,
            title_choices: named,
            choices: named,
            alts: named.length,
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
          number: track.number,
          regionId: key.regionId,
          trackId: key.trackId,
          generation: key.generation,
          attempt: entry.attempt,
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
        record(answer.kind, {
          attempt: entry.attempt,
          layout,
          rotation: oriented.rotation,
          reason: answer.reason ?? null,
          strips: { planned: entry.planned, sampled: entry.sampled, valid: entry.valid, decoded: decodedSoFar.length },
          ...readJournal(decodedSoFar),
          // Bands the recognizer read as nothing: not evidence, never proof,
          // and named here so a short tray is explainable from the trace.
          discarded: discarded.map((d) => ({ stripId: d.stripId, kind: d.kind, role: d.role })),
        });

        const titleReads = decodedSoFar.filter((d) => d.kind === 'title');
        const footerReads = decodedSoFar.filter((d) => d.kind !== 'title');
        timings.regions.push({
          number: track.number,
          rotation: oriented.rotation,
          layout,
          titles: titleReads.map((r) => [r.text, r.confidence, 1]),
          footer: footerReads.map((r) => r.text),
          ms: Math.round(clock.now() - t),
        });
        timings.rec_calls += footerReads.length ? 2 : 1;
        track.attempts = entry.attempt;
        const hit = answer.kind === 'exact';
        track.known = hit;
        track.probe = !hit || (!result.ok && layout !== 'stack' && oriented.rotation === 0);
        track.opposite = !hit && !entry.opposite && layout === 'standard';
        // A proved card rests; a picker is settled as far as this frame can
        // settle it, so the loop moves on instead of re-reading the same
        // footer; only a retry (incomplete evidence) is worth another pass.
        track.due = clock.now() + (hit || answer.kind === 'choice' ? 5000 : track.opposite ? 0 : Math.min(1500, 200 * entry.attempt));
        const c = candidates.find((c) => c.number === track.number);
        if (c) c.quad = oriented.quad.map((p) => [p.x, p.y]);
        results.set(track.number, {
          ...result,
          number: track.number,
          title_raw: titleReads.map((r) => [r.text, r.confidence, 1]),
          footer_ocr: footerReads.map((r) => r.text),
          // A bounded, oriented preview of the owning card for every
          // unresolved row: the picker shows what was actually seen, never a
          // guess.
          ...(result.ok ? null : { trayPixels: trayPixels(frame, oriented.quad) }),
        });
      } catch (err) {
        failure(
          err instanceof EngineRefusal ? err.message : `rust read failed: ${String(err?.message ?? err)}`,
          decodedSoFar,
        );
      }
    }

    // 3. Examine every region the scheduler put forward, in its own order.
    const prepared = [];
    for (const job of selected) {
      const entry = await prepare(job);
      prepared.push(entry);
      trace.pass.examined += 1;
    }

    // 4. Recognize the whole pass in as few invocations as the batch bound
    //    allows: region-aligned chunks, strips in the order they were
    //    planned, one common width per chunk. Nothing is merged across
    //    regions - each strip keeps its own region, band and key, and a chunk
    //    never splits a region so its strips decode under one alphabet.
    const chunks = [];
    let chunk = { entries: [], strips: [] };
    for (const entry of prepared) {
      if (chunk.strips.length && chunk.strips.length + entry.recStrips.length > limits.maxStrips) {
        chunks.push(chunk);
        chunk = { entries: [], strips: [] };
      }
      chunk.entries.push(entry);
      chunk.strips.push(...entry.recStrips);
      entry.runIndex = chunks.length;
    }
    if (chunk.strips.length) chunks.push(chunk);
    const runs = [];
    // An entry with no strips of its own still needs a chunk index: it has
    // nothing to decode, so it rides the last invocation (or none at all).
    for (const part of chunks) {
      if (!part.strips.length) continue;
      const tRec = clock.now();
      const chunkWidth = Math.max(320, ...part.strips.map((strip) => strip.w));
      const pixels = packRecBatch(
        part.strips,
        part.strips.map((_, i) => i),
        chunkWidth,
      );
      const out = (
        await env.rec.run({
          [env.rec.inputNames[0]]: new env.ort.Tensor(
            'float32',
            pixels,
            [part.strips.length, 3, 48, chunkWidth],
          ),
        })
      )[env.rec.outputNames[0]];
      trace.methods.recJs.calls += 1;
      trace.methods.recJs.strips += part.strips.length;
      trace.methods.recJs.ms += Math.round((clock.now() - tRec) * 100) / 100;
      trace.pass.ocrCalls += 1;
      // The alphabet the recognizer emitted for THIS invocation; a later
      // invocation compacts a different one, so it travels with the logits.
      runs.push({ logits: out, chars: env.chars ? Array.from(env.chars) : null, cursor: part.strips.length });
    }
    if (runs.length && !isCurrent(epoch)) {
      trace.keys.stale += 1;
      return { ok: false, stale: true, error: 'scan epoch changed' };
    }

    // 5. Decode and prove each region on its own.
    let cursor = 0;
    for (const entry of prepared) {
      if (!isCurrent(epoch)) {
        trace.keys.stale += 1;
        return {
          ok: false,
          stale: true,
          error: 'scan epoch changed',
          timings: engineOf({ total_ms: Math.round(clock.now() - start) }),
        };
      }
      await decide(entry, runs[entry.runIndex], cursor);
      cursor += entry.recStrips.length;
    }

    timings.covered = jobs.filter((j) => j.track.known).length;
    // The wall-clock cost of this pass, inside the trace: a pass that is slow
    // must say so where the evidence looks, not only in the read's own span.
    trace.total_ms = Math.round(clock.now() - start);
    const probeSingle = jobs.length === 1 && jobs[0].track.probe && (!auto || !results.size);
    timings.total_ms = Math.round(clock.now() - start);
    const refused = trace.jobs.filter((job) => job.outcome === 'error');
    return {
      // A pass that proved something is a read, even where another region was
      // refused; a pass that proved nothing and was refused is an error.
      ok: refused.length === 0 || results.size > 0,
      ...(refused.length && !results.size ? { error: refused[0].reason } : {}),
      probeSingle,
      engine: 'client',
      frame: { width, height },
      candidates,
      results: [...results.values()],
      ...(refused.length ? { failures: refused.map((job) => ({ number: job.number, reason: job.reason })) } : {}),
      timings: engineOf({ total_ms: timings.total_ms }),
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
