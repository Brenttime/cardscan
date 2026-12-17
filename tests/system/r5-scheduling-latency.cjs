// R5 paired latency measurement: time to first proven card and to all three
// cards proven, on the served build with the real Rust engine.
//
// The camera is a mocked stream of one still fixture, so the pixels are the
// same on every frame and the only thing a run can differ by is scheduling,
// batching and how many passes the scene needed. Nothing here is a proof: the
// reading itself is checked by tests/system/rust-scene.test.mjs and the engine
// suites. This measures the control path only.
//
//   SCANCAN_ORIGIN=http://127.0.0.1:18683 \
//   SCANCAN_FIXTURE=... SCANCAN_LABEL=before SCANCAN_OUT=/tmp/r5/before.json \
//   node tests/system/r5-scheduling-latency.cjs
const fs = require('node:fs');
const path = require('node:path');
const pw = require(path.join(__dirname, '..', '..', 'frontend', 'node_modules', 'playwright'));

const ORIGIN = process.env.SCANCAN_ORIGIN || 'http://127.0.0.1:18683';
const FIXTURE = process.env.SCANCAN_FIXTURE;
const LABEL = process.env.SCANCAN_LABEL || 'run';
const OUT = process.env.SCANCAN_OUT;
const SECONDS = Number(process.env.SCANCAN_SECONDS || 20);
const KEYS = { vision: 'scan.engine.vision', identity: 'scan.engine.identity' };
const RUST = { [KEYS.vision]: 'rust', [KEYS.identity]: 'rust' };

if (!FIXTURE) {
  console.error('SCANCAN_FIXTURE is required: a still frame of the cards on the table');
  process.exit(2);
}

(async () => {
  const dataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(FIXTURE).toString('base64');
  const browser = await pw.chromium.launch({ headless: true, executablePath: process.env.LAB_BROWSER || undefined });
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1330, height: 930 } });
  const telemetry = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/telemetry') && r.postData()) {
      try { telemetry.push(...r.postDataJSON().records); } catch { /* not our packet */ }
    }
  });
  try {
    await page.addInitScript((src) => {
      Object.defineProperty(navigator, 'mediaDevices', {
        value: {
          enumerateDevices: async () => [],
          getUserMedia: async () => {
            const img = new Image();
            img.src = src;
            await img.decode();
            const c = document.createElement('canvas');
            c.width = img.width;
            c.height = img.height;
            const ctx = c.getContext('2d');
            const draw = () => ctx.drawImage(img, 0, 0);
            draw();
            setInterval(draw, 80);
            return c.captureStream(12);
          },
        },
      });
    }, dataUrl);
    await page.addInitScript((pairs) => {
      for (const [k, v] of pairs) window.localStorage.setItem(k, v);
    }, Object.entries(RUST));
    await page.goto(`${ORIGIN}/lab/`, { waitUntil: 'domcontentloaded' });
    const f = page.frameLocator('#app');
    await f.locator('.fs-shutter:enabled').first().waitFor({ timeout: 180000 });
    const child = () => page.frames().find((fr) => fr !== page.mainFrame());
    // One probe in the app frame: how many rows are proven (a proven row is
    // neither a guess nor a picker), how many rows there are, and what the
    // engine last reported.
    const probe = `(() => {
      const d = document;
      const cards = [...d.querySelectorAll('.fs-card')];
      const proven = cards.filter((el) => !el.classList.contains('is-guessed')
        && !el.classList.contains('is-choice')
        && (el.querySelector('.fs-card-name')?.textContent || '').trim() !== '');
      return {
        rows: cards.length,
        proven: proven.length,
        names: proven.map((el) => el.querySelector('.fs-card-name').textContent.trim()),
        guessed: cards.filter((el) => el.classList.contains('is-guessed')).length,
        choices: cards.filter((el) => el.classList.contains('is-choice')).length,
      };
    })()`;
    const t0 = Date.now();
    await f.locator('.fs-shutter').first().click();
    const timeline = [];
    let first = null;
    let all = null;
    let last = null;
    const deadline = t0 + SECONDS * 1000;
    while (Date.now() < deadline) {
      const state = await child().evaluate(probe).catch(() => null);
      if (state) {
        const ms = Date.now() - t0;
        last = { ...state, ms };
        if (state.proven >= 1 && first == null) first = ms;
        if (state.proven >= 3 && all == null) all = ms;
        timeline.push({ ms, rows: state.rows, proven: state.proven, guessed: state.guessed, choices: state.choices });
        if (all != null && Date.now() - t0 - all > 3000) break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    // Stop the loop, then read the engine's own account back out of the frame.
    await f.locator('.fs-shutter').first().click({ timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const trace = child() ? await child().evaluate(() => window.__scanEngineTrace ?? null).catch(() => null) : null;
    const summary = {
      label: LABEL,
      origin: ORIGIN,
      fixture: path.basename(FIXTURE),
      seconds: SECONDS,
      firstProvenMs: first,
      allProvenMs: all,
      end: last,
      // The engine keeps the trace of the last pass that examined a region, so
      // this is the last real read, not an idle one.
      trace: trace
        ? {
            capture: trace.capture,
            epoch: trace.epoch,
            frameId: trace.frameId,
            outcome: trace.outcome,
            pass: trace.pass,
            keys: trace.keys,
            copies: trace.copies,
            methods: trace.methods,
            jobs: (trace.jobs || []).map((j) => ({
              number: j.number, outcome: j.outcome, stage: j.stage, reason: j.reason,
              next: j.next, layout: j.layout, strips: j.strips,
            })),
            decisions: (trace.decisions || []).map((d) => ({
              number: d.number, kind: d.kind, attempt: d.attempt, title: d.title, reason: d.reason,
            })),
          }
        : null,
      // What the run cost: a pass that examined a region is one that read the
      // engine (its worker read takes real time); a pass with nothing to read
      // is a pass that let a region rest. Duplicate work is the count of
      // engine passes over cards that were already settled.
      cost: (() => {
        const records = telemetry;
        const engine = records.filter((r) => (r.ms?.worker_read_ms ?? 0) > 100);
        const sum = (list) => list.reduce((a, r) => a + (r.ms?.worker_read_ms ?? 0), 0);
        const outcomes = {};
        for (const r of records) outcomes[r.outcome] = (outcomes[r.outcome] || 0) + 1;
        return {
          records: records.length,
          outcomes,
          enginePasses: engine.length,
          enginePassMs: sum(engine),
          allPassMs: sum(records),
          medianEnginePassMs: engine.length
            ? engine.map((r) => r.ms.worker_read_ms).sort((a, b) => a - b)[Math.floor(engine.length / 2)]
            : 0,
        };
      })(),
      telemetryRecords: telemetry.map((r) => ({
        outcome: r.outcome, why: r.why, ms: r.ms, examined: r.timings?.engine?.pass?.examined,
        skipped: r.timings?.engine?.pass?.skipped, ocr: r.timings?.engine?.pass?.ocrCalls,
        total: r.total_ms, hits: r.hits,
      })).slice(-80),
      telemetry: telemetry.length,
    };
    console.log(JSON.stringify({ ...summary, timeline: timeline.slice(0, 400) }, null, 1));
    if (OUT) fs.writeFileSync(OUT, JSON.stringify(summary, null, 1));
  } finally {
    await browser.close();
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });
