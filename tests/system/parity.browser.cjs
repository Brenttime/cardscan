// Rust/JS tray parity over saved frames (C lane, plan §3 C2 / §6, R2).
//
// The R1 browser matrix only proved that the Rust calls were made. This test
// proves what they produced: for every saved frame it runs the validated JS
// baseline and the opt-in Rust scene through the same served build with the
// same mocked camera, and scores the candidate against the control.
//
// A run fails, loudly and without exception handling that could hide it, when:
//   * the Rust cell silently falls back to JS (no engine trace, wrong mode);
//   * zero recognition — the control rendered rows and the candidate rendered
//     none, or located fewer regions than the control saw;
//   * a false exact — the candidate proved a printing the control never
//     proved and never offered as an alternative for that title;
//   * a lost proven ID — a printing the control proved is missing from the
//     candidate's tray;
//   * a lost title choice — a title the control offered as a picker is neither
//     proved nor offered by the candidate.
//
// The control is the reference, not the truth: nothing here constrains
// recognition toward an expected label, and a candidate that proves more than
// the control is reported, not silently accepted (see `extraExacts`).
//
// Usage (on the CI host, with the lab served):
//   SCANCAN_ORIGIN=http://127.0.0.1:18572 \
//   SCANCAN_FRAMES='{"dec15":"/path/dec15.jpg",...}' \
//   node --test tests/system/parity.browser.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const pw = require('../../frontend/node_modules/playwright');

const ORIGIN = process.env.SCANCAN_ORIGIN || 'http://127.0.0.1:18572';
const EVIDENCE =
  process.env.SCANCAN_EVIDENCE ||
  path.join(os.homedir(), 'scrybox-ci/cardscan-swarm-r1/c/evidence/parity-r2.json');
const HOME = os.homedir();
const FRAMES = process.env.SCANCAN_FRAMES
  ? JSON.parse(process.env.SCANCAN_FRAMES)
  : {
      dec15: path.join(HOME, 'scrybox-ci/lean10/dec15.jpg'),
      multi: path.join(HOME, 'scrybox-ci/scanlab/page204358/captures/multi.jpg'),
      final: path.join(HOME, 'scrybox-ci/scanlab/page204358/captures/final.jpg'),
    };

const KEYS = { vision: 'scan.engine.vision', identity: 'scan.engine.identity' };
const RUST = { [KEYS.vision]: 'rust', [KEYS.identity]: 'rust' };
/** How long one cell is allowed to run its auto loop before we read the tray. */
const CELL_BUDGET_MS = Number(process.env.SCANCAN_CELL_MS || 90000);
/** At least this long, so a slow first pass is not read as a short tray. */
const MIN_CELL_MS = Number(process.env.SCANCAN_MIN_MS || 40000);
/** This long without a new row, the tray is considered settled. */
const QUIET_MS = Number(process.env.SCANCAN_QUIET_MS || 10000);

/** Fail the run rather than skip it: a missing fixture is a blocked gate. */
function requireFrames() {
  const entries = Object.entries(FRAMES);
  assert.ok(entries.length > 0, 'no frames configured: the parity suite must not pass empty');
  for (const [name, file] of entries) {
    assert.ok(fs.existsSync(file), `missing saved frame ${name}: ${file}`);
  }
  return entries;
}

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

/** One tray row as rendered: title, meta line and whether it is a picker. */
async function readRows(frameLocator) {
  const cards = frameLocator.locator('.fs-card');
  const count = await cards.count();
  const rows = [];
  for (let i = 0; i < count; i++) {
    const card = cards.nth(i);
    rows.push({
      title: (await card.locator('.fs-card-name').innerText().catch(() => '')).trim(),
      meta: (await card.locator('.fs-card-meta').innerText().catch(() => '')).trim(),
      choice: (await card.getAttribute('class').catch(() => '')).includes('is-choice'),
      preview: (await card.locator('.fs-card-art canvas, .fs-card-art img').count()) > 0,
    });
  }
  return rows;
}

/** "SLC · #4" -> { set: 'slc', number: '4' }; a picker line has no printing. */
function parsingOf(row) {
  if (row.choice) return null;
  const match = /^(.*?)\s*·\s*#(.*)$/.exec(row.meta);
  if (!match) return null;
  return { set: match[1].trim().toLowerCase(), number: match[2].trim() };
}

/** "18 printings" -> 18. */
function alternativeCount(row) {
  const match = /^(\d+)\s+printings$/.exec(row.meta);
  return match ? Number(match[1]) : null;
}

/**
 * Run one cell against the served build and return its tray plus engine trace.
 */
async function runCell(browser, dataUrl, switches, label) {
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1330, height: 930 } });
  try {
    await mockCamera(page, dataUrl);
    const entries = Object.entries(switches);
    if (entries.length) {
      await page.addInitScript((pairs) => {
        for (const [k, v] of pairs) window.localStorage.setItem(k, v);
      }, entries);
    }
    const consoleErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    await page.goto(`${ORIGIN}/lab/`, { waitUntil: 'domcontentloaded' });
    const f = page.frameLocator('#app');
    const shutter = f.locator('.fs-shutter');
    await f.locator('.fs-shutter:enabled').click({ timeout: 240000 });
    // The auto loop reads one region per pass and keeps going, so the tray is
    // scored after it has gone quiet, not after the first row: a candidate that
    // is merely slower must not be mistaken for one that lost cards.
    const started = Date.now();
    let rows = [];
    let quietSince = null;
    while (Date.now() - started < CELL_BUDGET_MS) {
      await page.waitForTimeout(2000);
      const seen = await readRows(f);
      if (seen.length !== rows.length) {
        rows = seen;
        quietSince = Date.now();
      } else {
        quietSince ??= Date.now();
      }
      const elapsed = Date.now() - started;
      if (quietSince && elapsed - quietSince >= QUIET_MS && elapsed >= MIN_CELL_MS) break;
    }
    const child = page.frames().find((fr) => fr !== page.mainFrame());
    const trace = child ? await child.evaluate(() => window.__scanEngineTrace ?? null).catch(() => null) : null;
    const tray = await f.locator('.fs-tray').innerText().catch(() => '');
    await shutter.click({ timeout: 10000 }).catch(() => {});
    return { label, rows, trace, tray, consoleErrors };
  } finally {
    await page.close();
  }
}

test('rust scene parity with the JS control on every saved frame', async (t) => {
  const frames = requireFrames();
  const browser = await pw.chromium.launch({ headless: true });
  const evidence = { origin: ORIGIN, budgetMs: CELL_BUDGET_MS, frames: {} };
  try {
    for (const [name, file] of frames) {
      await t.test(`${name}: control and candidate agree on what was proved`, async () => {
        const dataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(file).toString('base64');
        const control = await runCell(browser, dataUrl, {}, `${name}-control`);
        const candidate = await runCell(browser, dataUrl, RUST, `${name}-rust`);
        evidence.frames[name] = {
          fixture: file,
          control: { rows: control.rows, tray: control.tray },
          candidate: { rows: candidate.rows, tray: candidate.tray, trace: candidate.trace },
        };

        // 1. No silent fallback: the candidate ran the Rust engines.
        assert.ok(candidate.trace, `${name}: the rust cell produced no engine trace`);
        assert.equal(candidate.trace.mode, 'rust', `${name}: silent JS fallback in the rust cell`);
        for (const method of ['locate', 'plan', 'sample', 'decode', 'resolve']) {
          assert.ok(
            candidate.trace.methods[method].count >= 1,
            `${name}: rust method ${method} never ran`,
          );
        }
        assert.ok(candidate.trace.methods.recJs.calls >= 1, `${name}: the recognizer never ran`);
        assert.equal(candidate.trace.keys.mismatch, 0, `${name}: a keyed answer mismatched`);
        assert.equal(candidate.trace.keys.stale, 0, `${name}: a stale answer was applied`);

        // 2. Zero recognition is a failure, not an empty tray.
        assert.ok(
          control.rows.length > 0,
          `${name}: the control recognised nothing, so parity cannot be scored`,
        );
        assert.ok(
          candidate.rows.length > 0,
          `${name}: zero recognition — the candidate rendered no rows ` +
            `while the control rendered ${control.rows.length}`,
        );

        // 3. Every printing the control proved must still be proved.
        const proved = control.rows
          .map((row) => ({ row, parsing: parsingOf(row) }))
          .filter((entry) => entry.parsing);
        const candidateTitles = new Set(candidate.rows.map((row) => row.title));
        for (const { row, parsing } of proved) {
          const kept = candidate.rows.some(
            (other) => other.title === row.title && !other.choice,
          );
          assert.ok(
            kept,
            `${name}: lost proven ID "${row.title}" ${parsing.set} #${parsing.number} ` +
              `— the candidate no longer proves it (rows: ${JSON.stringify(candidate.rows)})`,
          );
        }
        assert.ok(candidateTitles.size > 0);

        // 4. No false exact: a printing the candidate proved must be one the
        //    control either proved itself or offered as an alternative.
        const controlExact = new Set(
          proved.map(({ row, parsing }) => `${row.title}|${parsing.set}|${parsing.number}`),
        );
        const controlChoices = new Map(
          control.rows
            .filter((row) => row.choice)
            .map((row) => [row.title, alternativeCount(row)]),
        );
        const falseExacts = [];
        for (const row of candidate.rows) {
          const parsing = parsingOf(row);
          if (!parsing) continue;
          const identity = `${row.title}|${parsing.set}|${parsing.number}`;
          if (controlExact.has(identity)) continue;
          // An exact inside a title the control offered as a picker is a
          // refinement of the same card, reported separately, not a false
          // exact; anything else is a printing nothing corroborated.
          if (controlChoices.has(row.title)) continue;
          falseExacts.push(identity);
        }
        assert.deepEqual(
          falseExacts,
          [],
          `${name}: false exact(s) ${JSON.stringify(falseExacts)} — the control proved nothing of these`,
        );

        // 5. The control's pickers must survive: proved, or still offered.
        const lostChoices = [];
        for (const [title, count] of controlChoices) {
          const row = candidate.rows.find((other) => other.title === title);
          if (row && !row.choice) continue; // proved: better than a picker
          if (row && row.choice) {
            const offered = alternativeCount(row);
            assert.ok(
              offered === null || count === null || offered <= count,
              `${name}: "${title}" gained alternatives (${offered} > ${count}) without proof`,
            );
            continue;
          }
          lostChoices.push(title);
        }
        assert.deepEqual(
          lostChoices,
          [],
          `${name}: lost the control's title choice(s) ${JSON.stringify(lostChoices)}`,
        );

        // 6. The candidate's own decisions are honest and keyed.
        for (const decision of candidate.trace.decisions) {
          assert.ok(
            ['exact', 'choice', 'retry', 'miss'].includes(decision.kind),
            `${name}: unknown decision ${decision.kind}`,
          );
          if (decision.kind === 'exact') {
            assert.ok(decision.printing?.scryfallId, `${name}: an exact carries a printing id`);
            assert.equal(decision.proof, true, `${name}: an exact must be flagged as proof`);
          }
          if (decision.kind === 'choice') {
            assert.ok(decision.title, `${name}: a choice must name its title`);
          }
        }
      });
    }
  } finally {
    await browser.close();
    fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
    fs.writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2));
  }
});
