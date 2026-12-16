// B2 scene-path harness: drive the REAL browser clientScanWorker scene path
// (createScene -> regionRead -> ONNX) against saved JPEG frames, with
// scanlab.diagnosticFooters set before load, and collect the per-region raw
// title/number/set reads (including blanks and confidence).
//
// Two capture channels, both sanctioned by the task:
//   1. window.__b2local - private, noncommitted test instrumentation stashed in
//      the Brain copy's FastScanner right after tel.local(local). It is the full
//      readOnDevice answer: candidates + per-region results (the JS control) +
//      timings.regions (the raw reads). Telemetry only summarizes results[0].
//   2. the telemetry POST body, which carries timings.regions too.
//
// Nothing here is committed evidence of a printing. This harness produces the
// raw reads that experiments/identity/resolve-reads.cjs feeds to Rust
// proof::resolve; the reads are never the expected IDs.
//
// Usage:
//   B2_ROOT=<scan-root> node experiments/identity/scene-b2.cjs \
//       http://127.0.0.1:18584/lab/ <out.json> [frame ...]
'use strict';
const pw = require('../../frontend/node_modules/playwright');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = process.env.B2_ROOT || process.cwd();
const SITE = process.argv[2] || 'http://127.0.0.1:18584/lab/';
const OUT = process.argv[3] || 'experiments/identity/scene-b2-out.json';
const ORIGIN = new URL(SITE).origin;
const FRAMES = process.argv.length > 4
  ? process.argv.slice(4)
  : ['lean10/dec15.jpg', 'scanlab/page204358/captures/multi.jpg', 'scanlab/page204358/captures/final.jpg'];

const log = (...a) => console.log('[b2]', ...a);

async function captureFrame(framePath) {
  const abs = path.isAbsolute(framePath) ? framePath : path.join(ROOT, framePath);
  if (!fs.existsSync(abs)) throw new Error('frame not found: ' + abs);
  const data = 'data:image/jpeg;base64,' + fs.readFileSync(abs).toString('base64');
  const browser = await pw.chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1330, height: 930 } });
  const telemetry = [];
  const errors = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/cardscan/telemetry')) {
      try { telemetry.push(JSON.parse(req.postData())); } catch { /* partial */ }
    }
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  // localStorage must be set before any scanner script reads it; the camera must
  // be faked in EVERY frame (the scanner lives in iframe#app, src="/").
  await page.addInitScript((d) => {
    try { localStorage.setItem('scanlab.diagnosticFooters', '1'); } catch { /* ignore */ }
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      enumerateDevices: async () => [],
      getUserMedia: async () => {
        const img = new Image(); img.src = d; await img.decode();
        const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
        const ctx = c.getContext('2d');
        const draw = () => ctx.drawImage(img, 0, 0);
        draw(); setInterval(draw, 80);
        return c.captureStream(12);
      },
    } });
  }, data);

  const out = { frame: framePath, bytes: fs.statSync(abs).size, scene_local: null, telemetry_scenes: [], errors, notes: [] };
  const scannerFrame = () => page.frames().find((fr) => fr.url() === ORIGIN + '/' || fr.url() === ORIGIN);
  try {
    await page.goto(SITE, { waitUntil: 'domcontentloaded' });
    const f = page.frameLocator('#app');
    const shutter = f.locator('.fs-shutter');
    await shutter.first().waitFor({ state: 'attached', timeout: 30000 });
    await f.locator('.fs-shutter:enabled').first().waitFor({ timeout: 60000 });
    log(framePath, 'shutter enabled');

    // The lab opens in Auto. A shutter press in Single mode examines every region
    // in one scene pass - the cleanest one-shot capture of all six strips.
    const modeToggle = f.locator('.fs-dock .fs-icon').first();
    if (await modeToggle.count()) {
      if ((await modeToggle.getAttribute('aria-pressed').catch(() => null)) === 'true') {
        await modeToggle.click(); await page.waitForTimeout(150);
      }
    }
    await shutter.first().click({ timeout: 10000 });
    log(framePath, 'shutter clicked (single mode)');

    // Wait for the full scene answer to be stashed (private instrumentation),
    // forcing telemetry flushes in the meantime so the backup channel fills.
    const deadline = Date.now() + 120000;
    let local = null;
    while (Date.now() < deadline) {
      const fr = scannerFrame();
      if (fr) {
        local = await fr.evaluate(() => window.__b2local || null).catch(() => null);
        if (local) break;
      }
      for (const fr2 of page.frames()) {
        await fr2.evaluate(() => { try { window.flushLab && window.flushLab(); } catch {} }).catch(() => {});
      }
      await page.waitForTimeout(300);
    }
    for (let i = 0; i < 8; i++) {
      for (const fr2 of page.frames()) {
        await fr2.evaluate(() => { try { window.flushLab && window.flushLab(); } catch {} }).catch(() => {});
      }
      await page.waitForTimeout(250);
    }

    if (local) {
      out.scene_local = {
        engine: local.engine, probeSingle: local.probeSingle, frame: local.frame,
        error: local.error ?? null,
        candidates: (local.candidates || []).map((c) => ({ number: c.number, status: c.status, sharpness: c.sharpness, layout: c.layout })),
        results: (local.results || []).map((r) => ({
          number: r.number, ok: !!r.ok, title: r.title ?? null, set: r.set ?? null, num: r.num ?? null,
          via: r.via ?? null, error: r.error ?? null, choices: Array.isArray(r.choices) ? r.choices.length : 0,
          title_raw: r.title_raw ?? null, footer_ocr: r.footer_ocr ?? null,
        })),
        timings: local.timings ?? null,
      };
    } else {
      out.notes.push('window.__b2local never appeared (instrumentation missing?)');
    }
    for (const t of telemetry) {
      for (const r of (t.records || [])) {
        const l = r.local || {}; const tm = l.timings || {};
        out.telemetry_scenes.push({
          mode: r.mode, id: r.id, hasSceneTimings: !!(tm && tm.regions),
          rec_calls: tm.rec_calls, covered: tm.covered,
          ok: l.ok, printing: l.printing, title: l.title,
          regions: tm.regions || null,
        });
      }
    }
  } catch (e) {
    out.notes.push('harness error: ' + String((e && e.message) || e));
    errors.push(String((e && e.stack) || e));
  } finally {
    await browser.close();
  }
  return out;
}

(async () => {
  const all = [];
  for (const frame of FRAMES) { log('capturing', frame); all.push(await captureFrame(frame)); }
  fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
  fs.writeFileSync(path.resolve(OUT), JSON.stringify({ url: SITE, frames: all }, null, 1));
  log('wrote', path.resolve(OUT));
  for (const fr of all) {
    const sl = fr.scene_local;
    log(fr.frame, 'scene_local=' + (sl ? 'yes' : 'NO'), 'telemetry=' + fr.telemetry_scenes.length, 'errors=' + fr.errors.length);
    if (sl && sl.timings) {
      const regions = sl.timings.regions || [];
      log('  regions=' + regions.length, 'rec_calls=' + sl.timings.rec_calls, 'covered=' + sl.timings.covered);
      for (const rg of regions) log('   #' + rg.number, rg.layout, 'rot=' + rg.rotation, 'titles=' + (rg.titles || []).length, 'footer=' + (rg.footer || []).length);
      for (const r of (sl.results || [])) log('   result #' + r.number, 'ok=' + r.ok, r.title ? '"' + r.title + '"' : '', r.set ? r.set + ' #' + r.num : '', r.error ? 'err=' + r.error : '', 'choices=' + r.choices);
    }
    if (fr.notes.length) log('  notes:', fr.notes.join(' | '));
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
