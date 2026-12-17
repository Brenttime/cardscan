// R5 incremental-scanner memory measurement (C lane).
//
// Measures the resident set of a FRESH isolated Chromium process tree with
// /proc/<pid>/smaps_rollup, at the stages the plan names, so "incremental
// scanner PSS" is a measured number and not a claim:
//
//   camera   a page that runs the mocked camera feed and NOTHING else: the
//            control that says what the browser costs before any scanner
//            model, index or engine exists.
//   warm     the served /lab/ with the Rust engine opted in, worker loaded and
//            the first-inference warm-up paid: the resident set the scanner
//            adds on top of the camera control.
//   peak     the largest tree PSS sampled while an Auto pass is in flight.
//   steady   the tree PSS after the pass settles and the loop is stopped: what
//            the scanner retains once the transient pixels are gone.
//
// incremental = warm|peak|steady minus the camera control, per run. The paired
// before/after comparison subtracts two runs of THIS tool, same fixture, same
// flags, so a number only moves when the build moved.
//
// It never edits the tree and never commits private data: the fixture path and
// evidence path arrive from the environment, and the evidence is written where
// the caller points it (outside the checkout by convention).
//
// Usage (on the compute host, server already running):
//   SCANCAN_ORIGIN=http://127.0.0.1:18682 \
//   SCANCAN_FIXTURE=~/scrybox-ci/lean10/dec15.jpg \
//   SCANCAN_EVIDENCE=/tmp/r5-memory/baseline.json \
//   R5_LABEL=baseline node experiments/r5-memory/pss.cjs
//
// Exit 0 on success; nonzero when the scanner never reached a Rust read (a
// silent JS fallback invalidates the memory numbers, so it is a failure).

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ORIGIN = process.env.SCANCAN_ORIGIN || 'http://127.0.0.1:18682';
const FIXTURE = process.env.SCANCAN_FIXTURE || path.join(process.env.HOME, 'scrybox-ci/lean10/dec15.jpg');
const EVIDENCE = process.env.SCANCAN_EVIDENCE || '/tmp/r5-memory/evidence.json';
const LABEL = process.env.R5_LABEL || 'run';
// How long the Auto loop is left running before the peak is sampled and the
// loop is stopped, and how long after that before the steady set is read.
const SCAN_MS = Number(process.env.R5_SCAN_MS || 30000);
const SETTLE_MS = Number(process.env.R5_SETTLE_MS || 12000);

// Which engine the page is asked to use. 'rust' is the measured configuration;
// 'js' is a control that keeps the same JS index and ONNX models but never
// builds the WASM engine/catalog, so the two runs bracket the WASM-side cost.
const ENGINE = process.env.R5_ENGINE || 'rust';
const RUST = ENGINE === 'js'
  ? { 'scan.engine.vision': 'js', 'scan.engine.identity': 'js' }
  : { 'scan.engine.vision': 'rust', 'scan.engine.identity': 'rust' };
const MODE_TOGGLE = '.fs-dock-side[aria-label="Switch scan mode (Single / Auto)"]';

const pw = require(path.join(__dirname, '..', '..', 'frontend', 'node_modules', 'playwright'));

// ---------------------------------------------------------------------------
// Process-tree PSS
// ---------------------------------------------------------------------------

function allPids() {
  return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number);
}

function ppidOf(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(rest[1]);
  } catch {
    return null;
  }
}

function pssOf(pid) {
  try {
    const m = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+) kB/m);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function exeOf(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return '';
  }
}

/** Every process in the tree rooted at this Node process's Chromium children. */
function chromiumTree() {
  const me = process.pid;
  const child = new Map();
  for (const pid of allPids()) {
    const pp = ppidOf(pid);
    if (pp == null) continue;
    if (!child.has(pp)) child.set(pp, []);
    child.get(pp).push(pid);
  }
  const descendants = [];
  const stack = [me];
  while (stack.length) {
    const pid = stack.pop();
    for (const c of child.get(pid) || []) {
      descendants.push(c);
      stack.push(c);
    }
  }
  const rows = [];
  let total = 0;
  for (const pid of descendants) {
    const exe = exeOf(pid);
    if (!/chrom|headless/.test(exe)) continue;
    const pss = pssOf(pid);
    total += pss;
    rows.push({ pid, pssKb: pss, exe: exe.split('/').pop(), cmdline: safeCmdline(pid) });
  }
  return { totalKb: total, processes: rows };
}

function safeCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Camera mock (shared with the single-capture suite): a canvas painted with
// the fixture, streamed as a MediaStream, so the camera path is real and the
// pixels are the private fixture without it being committed anywhere.
// ---------------------------------------------------------------------------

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

/** A page that runs the mocked camera and nothing else: the PSS control. */
async function cameraBaselinePss(browser, dataUrl) {
  const page = await browser.newPage();
  try {
    await mockCamera(page, dataUrl);
    await page.goto('about:blank');
    await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      const video = document.createElement('video');
      video.srcObject = stream;
      video.muted = true;
      video.autoplay = true;
      document.body.appendChild(video);
      await video.play();
    });
    await page.waitForTimeout(4000);
    return chromiumTree();
  } finally {
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// Scanner stages on the served build
// ---------------------------------------------------------------------------

async function measureScanner(browser, dataUrl) {
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1330, height: 930 } });
  const stages = {};
  try {
    await mockCamera(page, dataUrl);
    // Capture the worker's own load report (which now carries the browser's
    // JS-vs-WASM memory attribution) without touching the app's worker code:
    // wrap the constructor so the first message carrying `info` is stashed.
    await page.addInitScript(() => {
      const Native = window.Worker;
      window.__scanWorkerInfo = null;
      window.Worker = class extends Native {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', (e) => {
            const d = e.data;
            if (d && d.info && !window.__scanWorkerInfo) window.__scanWorkerInfo = d.info;
          });
        }
      };
    });
    await page.addInitScript((pairs) => {
      for (const [k, v] of pairs) window.localStorage.setItem(k, v);
    }, Object.entries(RUST));
    await page.goto(`${ORIGIN}/lab/`, { waitUntil: 'domcontentloaded' });
    const f = page.frameLocator('#app');
    await f.locator('.fs-shutter:enabled').first().waitFor({ timeout: 180000 });

    // warm: the worker is loaded and the shutter is live, nothing captured yet.
    await page.waitForTimeout(2000);
    stages.warm = chromiumTree();

    // peak: drive the Auto loop and sample the tree while it works.
    const shutter = f.locator('.fs-shutter').first();
    await shutter.click({ timeout: 180000 });
    let peak = { totalKb: 0, processes: [] };
    const deadline = Date.now() + SCAN_MS;
    while (Date.now() < deadline) {
      await page.waitForTimeout(250);
      const sample = chromiumTree();
      if (sample.totalKb > peak.totalKb) peak = sample;
    }
    stages.peak = peak;

    // Stop the loop, let transient pixels go, read the retained set.
    await shutter.click({ timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(SETTLE_MS);
    stages.steady = chromiumTree();

    const child = () => page.frames().find((fr) => fr !== page.mainFrame());
    const trace = child()
      ? await child().evaluate(() => window.__scanEngineTrace ?? null).catch(() => null)
      : null;
    const workerInfo = await page.evaluate(() => window.__scanWorkerInfo ?? null).catch(() => null);
    const rows = await f.locator('.fs-card').allInnerTexts().catch(() => []);
    const tray = await f.locator('.fs-tray').innerText().catch(() => '');
    return { stages, trace, rows, tray, workerInfo };
  } finally {
    await page.close();
  }
}

// ---------------------------------------------------------------------------

function summary(evidence) {
  const cam = evidence.camera.totalKb;
  const out = { label: evidence.label, cameraPssKb: cam, incrementalKb: {}, totalPssKb: {} };
  for (const stage of ['warm', 'peak', 'steady']) {
    const v = evidence.scanner.stages[stage]?.totalKb ?? 0;
    out.totalPssKb[stage] = v;
    out.incrementalKb[stage] = v - cam;
  }
  return out;
}

(async () => {
  const dataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(FIXTURE).toString('base64');
  const evidence = { label: LABEL, origin: ORIGIN, fixture: FIXTURE, at: new Date().toISOString() };

  const cameraBrowser = await pw.chromium.launch({ headless: true });
  try {
    evidence.camera = await cameraBaselinePss(cameraBrowser, dataUrl);
  } finally {
    await cameraBrowser.close();
  }

  const scanBrowser = await pw.chromium.launch({ headless: true });
  let scanner;
  try {
    scanner = await measureScanner(scanBrowser, dataUrl);
  } finally {
    await scanBrowser.close();
  }
  evidence.scanner = { stages: scanner.stages, trace: scanner.trace, rows: scanner.rows, tray: scanner.tray, workerInfo: scanner.workerInfo };

  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2));

  const s = summary(evidence);
  const mode = scanner.trace?.mode ?? 'none';
  console.log(JSON.stringify(s, null, 2));
  console.log(`engine.mode=${mode} buildId=${scanner.trace?.buildId ?? 'none'} rows=${scanner.rows.length}`);
  const mem = scanner.workerInfo?.mem;
  if (mem) {
    const tot = {};
    for (const b of mem.breakdown) for (const t of b.types) tot[t.type] = (tot[t.type] || 0) + t.bytes;
    const mb = (n) => Math.round(n / 104857.6) / 10;
    console.log('worker.mem.totalMB=' + mb(mem.bytes) + ' ' +
      Object.entries(tot).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + '=' + mb(v) + 'MB').join(' '));
  } else {
    console.log('worker.mem=unattributed');
  }
  if (ENGINE !== 'js' && mode !== 'rust') {
    console.error('FATAL: the scanner did not reach a Rust read; memory numbers are not valid for this run');
    process.exit(2);
  }
})().catch((err) => {
  console.error('r5-memory pss run failed:', err);
  process.exit(1);
});
