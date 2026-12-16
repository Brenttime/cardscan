// Real Single/shutter and Auto capture browser test (C lane, plan §6 / R4).
//
// The opt-in matrix drives the Auto loop. Nothing covered a *still* capture:
// the operator switches the dock to Single and presses the shutter once, which
// is a different presentation of the same truth standard and the path most
// people actually use. This suite drives both on the served build with the
// real Brain-saved fixture and a mocked camera:
//
//   single   dock switched to Single, one shutter press  -> one pass, then idle
//   auto     dock left on Auto, shutter press             -> the Auto loop
//
// Both cells demand the rust engine (no silent JS fallback), and both read the
// engine trace back out of the app frame to check the read itself:
//   - the trace says which capture mode produced it;
//   - every examined region journals its layout, both source quads, and one
//     row per planned band with the engine's role, the control's role and the
//     source of its pixels;
//   - the plan, the sampler and the recognizer account for every band: a band
//     with no readable pixels is named unavailable, never deleted;
//   - a blank decode is named, and a picker proves nothing.
//
// Usage: SCANCAN_ORIGIN=http://127.0.0.1:5300 SCANCAN_FIXTURE=... \
//        node --test tests/system/single.browser.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const pw = require('../../frontend/node_modules/playwright');

const ORIGIN = process.env.SCANCAN_ORIGIN || 'http://127.0.0.1:5300';
const FIXTURE = process.env.SCANCAN_FIXTURE || path.join(os.homedir(), 'scrybox-ci/lean10/dec15.jpg');
const EVIDENCE = process.env.SCANCAN_EVIDENCE
  || path.join(os.homedir(), 'scrybox-ci/cardscan-swarm-r1/c/evidence/single-evidence.json');

const KEYS = { vision: 'scan.engine.vision', identity: 'scan.engine.identity', provider: 'scan.engine.provider' };
const RUST = { [KEYS.vision]: 'rust', [KEYS.identity]: 'rust' };
const MODE_TOGGLE = '.fs-dock-side[aria-label="Switch scan mode (Single / Auto)"]';

async function mockCamera(page, dataUrl) {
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
}

/**
 * Run one cell: open the lab opted in to rust, optionally switch the dock to
 * Single, press the shutter, and read the evidence back out of the app frame.
 */
async function runCell(browser, dataUrl, { single }) {
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1330, height: 930 } });
  try {
    await mockCamera(page, dataUrl);
    await page.addInitScript((pairs) => {
      for (const [k, v] of pairs) window.localStorage.setItem(k, v);
    }, Object.entries(RUST));
    await page.goto(`${ORIGIN}/lab/`, { waitUntil: 'domcontentloaded' });
    const f = page.frameLocator('#app');
    await f.locator('.fs-shutter:enabled').first().waitFor({ timeout: 180000 });
    const toggle = f.locator(MODE_TOGGLE).first();
    assert.equal(
      await toggle.getAttribute('aria-pressed'),
      'true',
      'the scanner always opens in Auto',
    );
    if (single) {
      await toggle.click();
      assert.equal(await toggle.getAttribute('aria-pressed'), 'false', 'the dock switched to Single');
    }
    // The shutter in Single mode is one read; in Auto it starts the loop.
    const shutter = f.locator('.fs-shutter').first();
    await shutter.click({ timeout: 180000 });
    const running = single ? 'Scan' : 'Stop auto scanning';
    await page
      .waitForFunction(
        (label) => document.querySelector('.fs-shutter')?.getAttribute('aria-label') === label,
        running,
        { timeout: 60000 },
      )
      .catch(() => {});
    const child = () => page.frames().find((fr) => fr !== page.mainFrame());
    const read = async () => ({
      trace: child()
        ? await child().evaluate(() => window.__scanEngineTrace ?? null).catch(() => null)
        : null,
      tray: await f.locator('.fs-tray').innerText().catch(() => ''),
      rows: await f.locator('.fs-card').allInnerTexts().catch(() => []),
    });
    await page.waitForTimeout(single ? 25000 : 45000);
    const first = await read();
    if (!single) {
      // Stopping the loop is a real observable: the shutter goes back to Scan.
      await shutter.click({ timeout: 10000 }).catch(() => {});
    }
    await page.waitForTimeout(8000);
    const last = await read();
    const label = await f.locator('.fs-shutter').first().getAttribute('aria-label').catch(() => null);
    return { first, last, label };
  } finally {
    await page.close();
  }
}

/** The invariants every examined region of a rust pass must account for. */
function assertRegionEvidence(trace, cell) {
  assert.ok(trace, `${cell}: an engine trace must exist (a silent JS fallback is a failure)`);
  assert.equal(trace.mode, 'rust', `${cell}: a silent JS fallback is a test failure`);
  assert.equal(trace.capture, cell === 'single' ? 'single' : 'auto', `${cell}: the trace names its capture mode`);
  assert.ok(trace.buildId, `${cell}: the rust build must be reported`);
  assert.equal(trace.keys.mismatch, 0, `${cell}: no key mismatch`);
  assert.equal(trace.keys.stale, 0, `${cell}: no stale answer`);
  assert.ok(trace.keys.applied >= 1, `${cell}: at least one keyed answer was applied`);
  assert.ok(trace.pass.examined >= 1, `${cell}: the pass examined a region`);

  const examined = trace.jobs.filter((job) => job.outcome !== 'skipped');
  assert.ok(examined.length >= 1, `${cell}: at least one region was examined`);
  for (const job of examined) {
    assert.ok(
      ['standard', 'paper', 'stack', 'inset'].includes(job.layout),
      `${cell}: the region fitted a known layout, got ${job.layout}`,
    );
    assert.ok(job.quads && job.quads.title && job.quads.card, `${cell}: both source quads are journalled`);
    assert.deepEqual(job.quads.title.length, 4);
    assert.deepEqual(job.quads.card.length, 4);
    // The plan, the sampler and the recognizer account for every band: nothing
    // a plan asked for disappears without being named. A region the engine or
    // the geometry refused before the plan is journalled as a refusal with its
    // reason instead, and that reason is the account.
    if (job.strips.planned != null) {
      assert.equal(
        job.strips.decoded + job.strips.unavailable,
        job.strips.planned,
        `${cell}: every planned band is decoded or named unavailable`,
      );
      assert.equal(job.reads.length, job.strips.decoded, `${cell}: one journalled read per decoded band`);
    } else {
      assert.ok(job.reason, `${cell}: a refusal says why`);
    }
    for (const read of job.reads) {
      assert.ok(['title', 'set', 'collector'].includes(read.kind), `${cell}: the engine named the band`);
      assert.equal(read.treatment, read.kind === 'title' ? 'title' : 'footer');
      assert.ok(['bridge-sample', 'rail-reflow'].includes(read.source), `${cell}: the read says where its pixels came from`);
      assert.ok(['card', 'inset', 'rail'].includes(read.quadSource), `${cell}: the read names its source quad`);
      assert.ok(
        read.role === null || ['title', 'set', 'collector'].includes(read.role),
        `${cell}: the control's role is named or honestly absent`,
      );
      assert.equal(
        read.quadSource,
        read.kind === 'title' && read.source === 'rail-reflow'
          ? 'rail'
          : read.kind === 'title'
            ? (read.quadSource === 'inset' ? 'inset' : 'card')
            : 'card',
        `${cell}: a footer band is never cut from the inset`,
      );
    }
    // A band the recognizer read as nothing is named, not dropped quietly.
    for (const blank of job.discarded ?? []) {
      assert.ok(job.reads.some((read) => read.stripId === blank.stripId), `${cell}: a blank is still a read`);
    }
    for (const band of job.unavailable ?? []) {
      assert.ok(band.reason && band.stripId, `${cell}: an unavailable band says why`);
    }
    for (const decision of trace.decisions.filter((d) => d.regionId === job.regionId)) {
      assert.ok(['exact', 'choice', 'retry', 'miss'].includes(decision.kind));
      assert.equal(decision.proof === true, decision.kind === 'exact', 'only a proof claims to be one');
      if (decision.kind === 'choice') assert.ok(!decision.printing, 'a picker proves nothing');
    }
  }
}

test('a real Single capture and the Auto loop, on the served build', async (t) => {
  const dataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(FIXTURE).toString('base64');
  const browser = await pw.chromium.launch({ headless: true });
  const evidence = { origin: ORIGIN, fixture: FIXTURE, cells: {} };
  try {
    for (const cell of ['single', 'auto']) {
      await t.test(`${cell}: ${cell === 'single' ? 'one shutter press' : 'the auto loop'}`, async () => {
        const got = await runCell(browser, dataUrl, { single: cell === 'single' });
        evidence.cells[cell] = { ...got.first, shutterLabel: got.label, secondTrace: got.last.trace };
        assertRegionEvidence(got.first.trace, cell);
        assert.ok(
          got.first.tray.length > 0 || got.first.rows.length > 0,
          `${cell}: the tray rendered something, proved or honestly unresolved`,
        );
        if (cell === 'single') {
          // A Single pass is one read: the shutter is idle afterwards and the
          // evidence of that pass is still the evidence when the operator
          // looks again - nothing scheduled another pass behind their back.
          assert.equal(got.label, 'Scan', 'a Single shutter never leaves a loop running');
          assert.equal(
            got.last.trace?.frameId,
            got.first.trace?.frameId,
            'a Single pass is not re-run on its own',
          );
        } else {
          assert.equal(
            got.label,
            'Start auto scanning',
            'stopping the loop leaves the shutter offering to start one again',
          );
          assert.equal(got.first.trace.capture, 'auto');
        }
      });
    }
  } finally {
    await browser.close();
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2));
  }
});
