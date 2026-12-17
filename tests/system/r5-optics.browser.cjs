// R5 camera optics replay (r5-optics): one fixture, the served rust build,
// polled instead of slept, with the tray's per-card decisions asserted.
//
//   SCANCAN_ORIGIN   served lab origin (default http://127.0.0.1:18681)
//   SCANCAN_FIXTURE  jpeg the mocked camera feeds (default: the 194031 scene)
//   SCANCAN_EVIDENCE  where the raw read-back is written
//   SCANCAN_MODE      single (default) | auto
//   SCANCAN_EXPECT     JSON {"cards":[{"title","set","num"}...]} exact tray rows
//   SCANCAN_NEGATIVE    1 -> feed a card-free crop of the fixture; no card may appear
//   SCANCAN_CROP        x,y,w,h source rect for the negative crop (pixels)
//   SCANCAN_TIMEOUT_MS  polling budget (default 30000)
//
// External art is blocked: any request that is not same-origin is aborted, so a
// tray that only looks full because of a network fetch cannot pass here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const pw = require('../../frontend/node_modules/playwright');

const ORIGIN = process.env.SCANCAN_ORIGIN || 'http://127.0.0.1:18681';
const FIXTURE = process.env.SCANCAN_FIXTURE || path.join(os.homedir(), 'scrybox-ci/live-issues/20261216-194031-r5-camera/frames/snap-1797468037299.jpg');
const EVIDENCE = process.env.SCANCAN_EVIDENCE || '/tmp/r5-optics-evidence.json';
const MODE = process.env.SCANCAN_MODE || 'single';
const EXPECT = process.env.SCANCAN_EXPECT_FILE
    ? JSON.parse(fs.readFileSync(process.env.SCANCAN_EXPECT_FILE, 'utf8'))
    : process.env.SCANCAN_EXPECT
      ? JSON.parse(process.env.SCANCAN_EXPECT)
      : null;
const NEGATIVE = process.env.SCANCAN_NEGATIVE === '1';
const CROP = (process.env.SCANCAN_CROP || '').split(',').map(Number);
const BUDGET = Number(process.env.SCANCAN_TIMEOUT_MS || 30000);
const KEYS = { vision: 'scan.engine.vision', identity: 'scan.engine.identity', provider: 'scan.engine.provider' };
const RUST = { [KEYS.vision]: 'rust', [KEYS.identity]: 'rust', [KEYS.provider]: 'cpu' };
const MODE_TOGGLE = '.fs-dock-side[aria-label="Switch scan mode (Single / Auto)"]';

async function run(browser) {
  const dataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(FIXTURE).toString('base64');
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1330, height: 930 } });
  const external = [];
  try {
    await page.route('**/*', (route) => {
      const url = route.request().url();
      const same = url.startsWith(ORIGIN) || url.startsWith('data:') || url.startsWith('blob:');
      if (!same) external.push(url);
      return same ? route.continue() : route.abort();
    });
    await page.addInitScript(({ src, crop }) => {
      Object.defineProperty(navigator, 'mediaDevices', {
        value: {
          enumerateDevices: async () => [],
          getUserMedia: async () => {
            const img = new Image();
            img.src = src;
            await img.decode();
            const rect = crop && crop.length === 4 ? { x: crop[0], y: crop[1], w: crop[2], h: crop[3] } : { x: 0, y: 0, w: img.width, h: img.height };
            const c = document.createElement('canvas');
            c.width = rect.w;
            c.height = rect.h;
            const ctx = c.getContext('2d');
            const draw = () => ctx.drawImage(img, rect.x, rect.y, rect.w, rect.h, 0, 0, rect.w, rect.h);
            draw();
            setInterval(draw, 80);
            return c.captureStream(12);
          },
        },
      });
    }, { src: dataUrl, crop: NEGATIVE ? CROP : null });
    await page.addInitScript((pairs) => {
      for (const [k, v] of pairs) window.localStorage.setItem(k, v);
    }, Object.entries(RUST));
    await page.goto(`${ORIGIN}/lab/`, { waitUntil: 'domcontentloaded' });
    const f = page.frameLocator('#app');
    await f.locator('.fs-shutter:enabled').first().waitFor({ timeout: 180000 });
    if (MODE === 'single') {
      const toggle = f.locator(MODE_TOGGLE).first();
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    }
    const t0 = Date.now();
    await f.locator('.fs-shutter').first().click({ timeout: 180000 });
    const child = () => page.frames().find((fr) => fr !== page.mainFrame());
    const readTrace = async () =>
      child() ? await child().evaluate(() => window.__scanEngineTrace ?? null).catch(() => null) : null;
    let trace = null;
    const deadline = t0 + BUDGET;
    while (Date.now() < deadline) {
      trace = await readTrace();
      const decisions = trace?.decisions?.length ?? 0;
      const settled = trace && (trace.outcome === 'no-regions' || trace.outcome === 'engine-error' ||
        (MODE === 'single' && decisions > 0 && trace.pass?.examined >= decisions));
      if (settled || (EXPECT && decisions >= EXPECT.cards.length)) break;
      await page.waitForTimeout(120);
    }
    const wall = Date.now() - t0;
    const tray = await f.locator('.fs-tray').innerText().catch(() => '');
    const names = await f.locator('.fs-card-name').allInnerTexts().catch(() => []);
    const metas = await f.locator('.fs-card-meta').allInnerTexts().catch(() => []);
    // Let a second pass land in auto mode so intermittent layouts show up.
    if (MODE === 'auto') {
      await page.waitForTimeout(4000);
      trace = (await readTrace()) || trace;
    }
    return { wall, trace, tray, names, metas, external: [...new Set(external)] };
  } finally {
    await page.close();
  }
}

test('r5 optics: per-card decisions on the served rust build', async (t) => {
  const browser = await pw.chromium.launch({ headless: true });
  const got = await run(browser);
  await browser.close();
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, JSON.stringify({ origin: ORIGIN, fixture: FIXTURE, mode: MODE, negative: NEGATIVE, ...got }, null, 2));
  const trace = got.trace;
  assert.deepEqual(got.external, [], 'no external request may be needed (external art blocked and unused)');
  if (NEGATIVE) {
    // An empty pass publishes no trace at all; either shape is a pass as long
    // as nothing was decided.
    if (trace) {
      assert.equal(trace.mode, 'rust', 'the pass must run the rust engine');
      assert.ok(!trace.decisions.length, 'a card-free crop must not decide a card');
    }
    return;
  }
  assert.ok(trace, 'an engine trace must exist (a silent JS fallback is a failure)');
  assert.equal(trace.mode, 'rust', 'the pass must run the rust engine');
  assert.ok(EXPECT, 'SCANCAN_EXPECT names the cards this scene holds');
  const exact = trace.decisions.filter((d) => d.kind === 'exact');
  for (const card of EXPECT.cards) {
    const hit = exact.find(
      (d) =>
        d.title && d.title.toLowerCase() === card.title.toLowerCase() &&
        String(d.printing?.set ?? '').toLowerCase() === card.set.toLowerCase() &&
        String(d.printing?.num ?? d.printing?.collector ?? '') === String(card.num),
    );
    assert.ok(hit, `${card.title} ${card.set} ${card.num} must be an exact proof; got ${JSON.stringify(trace.decisions)}`);
  }
  assert.equal(trace.keys.mismatch, 0, 'no key mismatch');
  // Per-card engine latency: every examined region must decide inside one second.
  for (const job of trace.jobs.filter((j) => j.outcome !== 'skipped')) {
    assert.ok(
      job.ms == null || job.ms < 1000,
      `region ${job.regionId} took ${job.ms}ms to prepare; the card budget is 1s`,
    );
  }
  if (EXPECT.cards.length) {
    assert.ok(got.names.length >= EXPECT.cards.length, `the tray must hold every card: ${got.tray}`);
  }
});
