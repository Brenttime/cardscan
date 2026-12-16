// Opt-in matrix browser test (C lane, plan §3 / C2-C3).
//
// Drives the served Scan Lab build with the real Brain-saved fixture
// (~/scrybox-ci/lean10/dec15.jpg) through a mocked camera, across the full
// opt-in matrix:
//
//   baseline  no switches            -> validated JS path, NO engine trace
//   rust      vision+identity=rust    -> real Rust locate/plan/sample/decode/
//                                       resolve + JS ONNX recognition
//   mixed-v   vision=rust only       -> recorded JS fallback, never a silent
//                                       downgrade, rows still served by JS
//   mixed-i   identity=rust only      -> recorded JS fallback (same rule)
//   rollback  rust then cleared       -> baseline behaviour returns
//
// A silent JS fallback in the rust cell is a TEST FAILURE, not a feature:
// the rust cell demands the engine trace with mode "rust" and every Rust
// method actually executed. Decisions may honestly be retry/miss (the v1
// Rust scene proves only what lane B can prove); a fabricated ok result is
// impossible because an ok result requires an exact decision that echoes
// the key.
//
// Usage: SCANCAN_ORIGIN=http://127.0.0.1:5300 SCANCAN_FIXTURE=... \
//        node --test tests/system/optin.browser.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const pw = require('../../frontend/node_modules/playwright');

const ORIGIN = process.env.SCANCAN_ORIGIN || 'http://127.0.0.1:5300';
const FIXTURE = process.env.SCANCAN_FIXTURE || path.join(os.homedir(), 'scrybox-ci/lean10/dec15.jpg');
const EVIDENCE = process.env.SCANCAN_EVIDENCE || path.join(os.homedir(), 'scrybox-ci/cardscan-swarm-r1/c/evidence/optin-evidence.json');

const KEYS = { vision: 'scan.engine.vision', identity: 'scan.engine.identity', provider: 'scan.engine.provider' };

const CELLS = [
  { name: 'baseline', switches: {} },
  { name: 'rust', switches: { [KEYS.vision]: 'rust', [KEYS.identity]: 'rust' } },
  { name: 'mixed-v', switches: { [KEYS.vision]: 'rust' } },
  { name: 'mixed-i', switches: { [KEYS.identity]: 'rust' } },
];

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
 * Run one cell: open the lab with the given switches, scan, stop, and return
 * { trace, trayText, rows } read from the app frame.
 */
async function runCell(browser, dataUrl, switches, budgetMs) {
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1330, height: 930 } });
  try {
    await mockCamera(page, dataUrl);
    const entries = Object.entries(switches);
    if (entries.length) {
      await page.addInitScript((pairs) => {
        for (const [k, v] of pairs) window.localStorage.setItem(k, v);
      }, entries);
    }
    await page.goto(`${ORIGIN}/lab/`, { waitUntil: 'domcontentloaded' });
    const f = page.frameLocator('#app');
    const shutter = f.locator('.fs-shutter');
    await f.locator('.fs-shutter:enabled').click({ timeout: 180000 }); // model load is bound by LOAD_TIMEOUT_MS
    // Let the auto loop run a few passes, then stop and read the evidence.
    const started = Date.now();
    while (Date.now() - started < budgetMs) {
      await page.waitForTimeout(2000);
      const rows = await f.locator('.fs-card').count().catch(() => 0);
      if (rows >= 1 && Date.now() - started > 12000) break;
    }
    // The scanner bundle (and its engine trace) lives in the lab iframe.
    const child = page.frames().find(fr => fr !== page.mainFrame());
    const trace = child
      ? await child.evaluate(() => window.__scanEngineTrace ?? null).catch(() => null)
      : null;
    const trayText = await f.locator('.fs-tray').innerText().catch(() => '');
    const rowTexts = await f.locator('.fs-card').allInnerTexts().catch(() => []);
    await shutter.click({ timeout: 10000 }).catch(() => {});
    return { trace, trayText, rows: rowTexts };
  } finally {
    await page.close();
  }
}

test('opt-in matrix over the served build', async (t) => {
  const dataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(FIXTURE).toString('base64');
  const browser = await pw.chromium.launch({ headless: true });
  const evidence = { origin: ORIGIN, fixture: FIXTURE, cells: {} };
  try {
    for (const cell of CELLS) {
      await t.test(`${cell.name}: ${JSON.stringify(cell.switches)}`, async () => {
        const got = await runCell(browser, dataUrl, cell.switches, cell.name === 'rust' ? 60000 : 40000);
        evidence.cells[cell.name] = { switches: cell.switches, trace: got.trace, tray: got.trayText, rows: got.rows };
        if (cell.name === 'baseline' || cell.name === 'rollback') {
          // The default control path is intact: no engine trace, and the JS
          // baseline still produces its normal tray output.
          assert.equal(got.trace, null, 'default path must not carry a rust engine trace');
          assert.ok(got.trayText.length > 0 || got.rows.length > 0, 'baseline tray must still render');
          return;
        }
        if (cell.name === 'rust') {
          assert.ok(got.trace, 'rust cell must produce an engine trace (a silent JS fallback is a failure)');
          assert.equal(got.trace.mode, 'rust', `rust cell served ${JSON.stringify(got.trace)} — silent JS fallback`);
          assert.ok(got.trace.buildId, 'rust build id must be reported');
          const m = got.trace.methods;
          for (const method of ['locate', 'plan', 'sample', 'decode', 'resolve']) {
            assert.ok(m[method].count >= 1, `rust method ${method} must actually run`);
          }
          assert.ok(m.recJs.calls >= 1, 'the JS ONNX recognizer must run inside the rust scene');
          assert.ok(got.trace.keys.applied >= 1, 'at least one keyed answer must be applied');
          assert.equal(got.trace.keys.mismatch, 0, 'no key mismatch is allowed');
          assert.equal(got.trace.keys.stale, 0, 'no stale answer is allowed');
          assert.ok(Array.isArray(got.trace.decisions) && got.trace.decisions.length >= 1, 'decisions must be recorded');
          for (const d of got.trace.decisions) {
            // Every decision shape the contract names, and nothing else: a
            // picker is an honest answer the engine gave, but it is never a
            // proof, so it may not claim one.
            assert.ok(['exact', 'choice', 'retry', 'miss'].includes(d.kind), `decision kind must be honest: ${d.kind}`);
            assert.equal(d.proof === true, d.kind === 'exact', 'only a proof may claim to be one');
            if (d.kind === 'exact') assert.ok(d.printing && d.printing.set && d.printing.collector, 'exact decision must carry the proven printing');
            if (d.kind === 'choice') assert.ok(d.candidates >= 1 && !d.printing, 'a picker names its candidates and proves nothing');
          }
          return;
        }
        // mixed-*: the v1 rust scene serves a read only when BOTH roles are
        // selected; the request must fall back with a recorded reason, and
        // the JS baseline keeps serving the tray.
        assert.ok(got.trace, 'mixed cell must record its fallback');
        assert.equal(got.trace.mode, 'js', 'mixed cell must not claim rust mode');
        const role = cell.name === 'mixed-v' ? 'vision' : 'identity';
        assert.equal(got.trace.requested[role], 'rust');
        assert.ok(Array.isArray(got.trace.fallbacks) && got.trace.fallbacks.length >= 1, 'fallback reason must be recorded');
        assert.ok(got.trace.fallbacks[0].reason, 'fallback must say why');
        assert.ok(got.trayText.length > 0 || got.rows.length > 0, 'JS baseline must still serve the tray in a mixed cell');
      });
    }

    await t.test('rollback: cleared switches return the baseline', async () => {
      const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1330, height: 930 } });
      try {
        await mockCamera(page, dataUrl);
        // The switches are set through the page (not an init script) on
        // purpose: an init script re-applies them on every navigation, so a
        // reload would silently re-opt-in and the rollback would never be
        // observable. localStorage is same-origin shared with the lab iframe.
        await page.goto(`${ORIGIN}/lab/`, { waitUntil: 'domcontentloaded' });
        await page.evaluate((pairs) => {
          for (const [k, v] of pairs) window.localStorage.setItem(k, v);
        }, [[KEYS.vision, 'rust'], [KEYS.identity, 'rust']]);
        const f = page.frameLocator('#app');
        await f.locator('.fs-shutter:enabled').click({ timeout: 180000 });
        await page.waitForTimeout(15000);
        // Operator clears the switches and reloads: the baseline returns.
        await page.evaluate(() => {
          for (const k of Object.values({ vision: 'scan.engine.vision', identity: 'scan.engine.identity', provider: 'scan.engine.provider' })) window.localStorage.removeItem(k);
        });
        await page.reload({ waitUntil: 'domcontentloaded' });
        await f.locator('.fs-shutter:enabled').click({ timeout: 180000 });
        await page.waitForTimeout(20000);
        const child = page.frames().find(fr => fr !== page.mainFrame());
        const trace = child ? await child.evaluate(() => window.__scanEngineTrace ?? null) : null;
        const trayText = await f.locator('.fs-tray').innerText().catch(() => '');
        const rows = await f.locator('.fs-card').allInnerTexts().catch(() => []);
        evidence.cells.rollback = { trace, tray: trayText, rows };
        assert.equal(trace, null, 'rollback must return the untouched JS baseline');
        await f.locator('.fs-shutter').click({ timeout: 10000 }).catch(() => {});
      } finally {
        await page.close();
      }
    });
  } finally {
    await browser.close();
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2));
  }
});
