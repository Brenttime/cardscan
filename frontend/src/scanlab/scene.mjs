// Scan Lab only. Tracks own *work*, never titles, footers, or proof. Every
// answer (including an opposite-end retry) comes from one frozen capture.
import { detector } from './regions.mjs';
import { readRegion } from './regionRead.mjs';

function signature({ data, width }, { bounds: { x, y, w, h } }) {
  // Interior patches; tolerate edge jitter but let a swap in the same
  // sleeve/position jump back to the front of the queue.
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
    // Fresh regions first. Then retries (oldest due first). Successful
    // reads only need an occasional refresh, even if they were pickers.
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
    quad: region.quad.map((p) => [p.x, p.y]),
    eligible: true,
    status: 'ready',
  };
}

export function createScene(env, locate = detector(), read = readRegion) {
  const queue = scheduler();
  async function scan(frame, auto) {
    const start = performance.now();
    const { width, height } = frame;
    const jobs = (auto ? queue : scheduler()).assign(frame, locate(frame));
    if (!jobs.length) return null;
    const timings = { detect_ms: Math.round(performance.now() - start), regions: [], rec_calls: 0 };
    const candidates = jobs.map(candidate),
      results = new Map();
    async function examine({ region, track }, opposite) {
      const t = performance.now();
      const { number } = track;
      const { rotation, layout, titles, footer, result, quad } = await read(env, frame, region, opposite);
      // Keep every raw string (including blanks, dissent and failed attempts)
      // in timings: the standard telemetry summary only shows results[0].
      timings.regions.push({ number, rotation, layout, titles, footer, ms: Math.round(performance.now() - t) });
      timings.rec_calls += footer.length ? 2 : 1;
      track.attempts++;
      const hit = result.ok || result.choices?.length > 1;
      track.known = hit;
      // The established single-card reader can still prove conventional
      // upright cards. Give it spare Auto passes, or the same shutter frame.
      track.probe = !hit || (!result.ok && layout !== 'stack' && rotation === 0);
      track.opposite = !hit && !opposite && layout === 'standard';
      track.due = performance.now() + (hit ? 5000 : track.opposite ? 0 : Math.min(1500, 200 * track.attempts));
      const c = candidates.find((c) => c.number === number);
      c.quad = quad.map((p) => [p.x, p.y]);
      results.set(number, {
        ...result,
        number,
        title_raw: titles.map((r) => [r.text, r.conf, 1]),
        footer_ocr: footer.map((r) => r.text),
      });
    }
    for (const job of jobs) {
      if (auto && job.track.due > start) continue;
      await examine(job, !!job.track.opposite);
      if (auto) break;
    }
    // Shutter has no next pass. Only retry uncertain orientation, after
    // all the first looks; never rotate or OCR the entire scene.
    if (!auto)
      for (const job of jobs)
        if (job.track.opposite) {
          await examine(job, true);
        }
    timings.covered = jobs.filter((j) => j.track.known).length;
    const probeSingle = jobs.length === 1 && jobs[0].track.probe && (!auto || !results.size);
    timings.total_ms = Math.round(performance.now() - start);
    return {
      ok: true,
      probeSingle,
      engine: 'client',
      frame: { width, height },
      candidates,
      results: [...results.values()],
      timings,
    };
  }
  return { scan, reset: queue.reset };
}
