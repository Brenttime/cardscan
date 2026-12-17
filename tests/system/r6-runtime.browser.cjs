// Real worker, private four-card camera replay. SCANCAN_REFERENCE points at
// r5-optics evidence saved BEFORE the optimization. Never persist frame data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { chromium } = require('../../frontend/node_modules/playwright');
const { SCANCAN_ORIGIN: origin, SCANCAN_FIXTURE: fixture, SCANCAN_REFERENCE: reference } = process.env;

const rows = [
  ['Demonic Consultation', 'SLC · #4'],
  ["Samut, Hazoret's Champion", 'FRA · #251'],
  ['Field of the Dead', '7 printings', 'SLC · #33'],
  ["Ashnod's Altar", '18 printings', 'CMM · #368'],
];

async function openScanner(page, threads) {
  const blocked = [];
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    blocked.push([url.hostname, route.request().resourceType()]);
    return route.abort();
  });
  await page.addInitScript(({ src, threads }) => {
    localStorage.setItem('scan.engine.vision', 'rust');
    localStorage.setItem('scan.engine.identity', 'rust');
    localStorage.setItem('scan.engine.provider', 'cpu');
    if (threads) localStorage.setItem('scan.threads', threads);
    const Native = window.Worker;
    window.Worker = class extends Native {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (data.info?.threads) window.workerReady = { threads: data.info.threads, loadMs: data.loadMs };
        });
      }
    };
    Object.defineProperty(navigator, 'mediaDevices', { value: {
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
    } });
  }, { src: 'data:image/jpeg;base64,' + fs.readFileSync(fixture).toString('base64'), threads });
  const started = Date.now();
  await page.goto(`${origin}/lab/`, { waitUntil: 'domcontentloaded' });
  const frame = await (await page.waitForSelector('#app')).contentFrame();
  await frame.locator('.fs-shutter:enabled').first().waitFor({ timeout: 180000 });
  const readyMs = Date.now() - started;
  const toggle = frame.locator('.fs-dock-side[aria-label="Switch scan mode (Single / Auto)"]').first();
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  return { frame, readyMs, blocked };
}

async function capture(frame, referenceTrace) {
  const shutter = frame.locator('.fs-shutter').first();
  await shutter.evaluate(el => el.addEventListener('click', () => {
    window.shutterAt = performance.now();
    window.previousTrace = window.__scanEngineTrace;
  }, { once: true, capture: true }));
  await shutter.click();
  // Require all four visible, resolved labels on the same capture, not just
  // the first proof or the worker message. Allow a paint between two rAFs.
  await frame.waitForFunction(expected => {
    if (!window.shutterAt || window.previousTrace === window.__scanEngineTrace) return false;
    const cards = Array.from(document.querySelectorAll('.fs-tray .fs-card'));
    return cards.length === expected.length && expected.every(([name, meta, choice]) => cards.some(card =>
      card.getClientRects().length && !card.classList.contains('is-pending') &&
      card.classList.contains('is-choice') === !!choice &&
      card.querySelector('.fs-card-name')?.innerText.toLowerCase() === name.toLowerCase() &&
      card.querySelector('.fs-card-meta')?.innerText === meta));
  }, rows);
  const { elapsed, trace, worker } = await frame.evaluate(async () => {
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
    return { elapsed: Math.round(performance.now() - window.shutterAt), trace: window.__scanEngineTrace,
      worker: window.workerReady };
  });
  assert.equal(trace.mode, 'rust');
  assert.equal(trace.keys.mismatch, 0);
  assert.equal(trace.pass.skipped, 0);
  assert.equal(trace.pass.examined, 6);
  assert.equal(trace.methods.recJs.strips, 36);
  const reads = trace.jobs.map(job => job.reads);
  if (referenceTrace) {
    assert.deepEqual(reads, referenceTrace.jobs.map(job => job.reads));
    assert.deepEqual(trace.decisions, referenceTrace.decisions);
  }
  // Later Singles prioritize unresolved regions and change attempt IDs.
  // Compare their complete ordered evidence to the corresponding baseline
  // pass, not against a different schedule or a rounded score.
  const digest = createHash('sha256').update(JSON.stringify([reads, trace.decisions])).digest('hex');
  assert.deepEqual(trace.decisions.filter(d => d.proof).map(d => [d.printing.set, d.printing.collector]),
    [['fra', '251'], ['slc', '4']]);
  assert.deepEqual(trace.decisions.filter(d => d.kind === 'choice').map(d => [d.title, d.layout, d.candidates]),
    [['field of the dead', 'stack', 7], ['ashnod s altar', 'inset', 18]]);
  return { digest, elapsed, ...worker, total: trace.total_ms, ocr: Math.round(trace.methods.recJs.ms),
    locate: Math.round(trace.methods.locate.ms) };
}

async function verifyPickers(frame) {
  for (const [name, meta, target] of rows.filter(row => row[2])) {
    const row = frame.locator('.fs-tray .fs-card').filter({ hasText: name });
    const sheet = frame.locator('.lab-printings');
    const option = sheet.locator('.fs-print').filter({ hasText: target });
    await row.locator('.fs-card-edit').click();
    await option.waitFor();
    assert.equal(await sheet.locator('.fs-print').count(), parseInt(meta, 10));
    assert.equal(await sheet.locator('[aria-pressed=true]').count(), 0);
    await option.click();
    await row.locator('.fs-card-meta').filter({ hasText: target }).waitFor();
    await row.locator('.fs-card-edit').click();
    await option.waitFor();
    assert.equal(await option.getAttribute('aria-pressed'), 'true');
    await sheet.locator('.fs-sheet-head .fs-ghost').click();
  }
}

test('four-card scene preserves every read and both printing choices', async t => {
  assert.ok(origin && fixture && reference, 'set SCANCAN_ORIGIN, SCANCAN_FIXTURE and SCANCAN_REFERENCE');
  const baseline = JSON.parse(fs.readFileSync(reference, 'utf8')).trace;
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1330, height: 930 } });
  const { frame, readyMs, blocked } = await openScanner(page, process.env.SCAN_THREADS);
  const runs = Number(process.env.SCAN_RUNS || 1);
  const record = process.env.SCANCAN_RECORD_DIGESTS;
  const expected = process.env.SCANCAN_DIGESTS;
  const digests = [];
  if (runs > 1) assert.ok(!!record !== !!expected, 'record or compare warm reference digests');
  assert.ok(Number.isInteger(runs) && runs > 0);
  for (let i = 0; i < runs; i++) {
    if (i) {
      await frame.locator('.fs-tray-head .fs-ghost').click();
      await frame.locator('.fs-tray-empty').waitFor();
    }
    const { digest, ...timing } = await capture(frame, i === 0 ? baseline : null);
    digests.push(digest);
    t.diagnostic(JSON.stringify({ run: i + 1, readyMs, ...timing }));
  }
  if (expected) assert.deepEqual(digests, JSON.parse(fs.readFileSync(expected, 'utf8')));
  await verifyPickers(frame);
  t.diagnostic(`Blocked external art attempts (including picker): ${blocked.length}`);
  for (const request of blocked) assert.deepEqual(request, ['cards.scryfall.io', 'image']);
  if (record) fs.writeFileSync(record, JSON.stringify(digests), { flag: 'wx' });
});
