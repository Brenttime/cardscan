// Exercise the built worker without a camera. Blank probes, not scan results.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('../../frontend/node_modules/playwright');

const origin = process.env.SCANCAN_ORIGIN;
const assets = join(__dirname, '../../app/assets');

async function start(t, blockBridge) {
  assert.ok(origin, 'set SCANCAN_ORIGIN and serve the local build');
  const entries = readdirSync(assets).filter(name => /^clientScanWorker-.*\.js$/.test(name));
  assert.equal(entries.length, 1, 'run build.sh before testing');
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let detectorRequests = 0;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (blockBridge && url.pathname === '/engine/cardscan_bridge.js') return route.abort();
    if (url.pathname === '/models/cornelius.onnx' && ++detectorRequests === 1 && !blockBridge) {
      return route.fulfill({ status: 503, body: '' });
    }
    return route.continue();
  });
  // Use a static same-origin document, no app or second worker.
  await page.goto(`${origin}/scan-assets/manifest.json`);
  await page.evaluate(asset => {
    const worker = new Worker(`/assets/${asset}`, { type: 'module' });
    let sequence = 0;
    window.request = args => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => reject(new Error(`timeout: ${args.type}`)), 60000);
      function reply({ data }) {
        if (data.id !== id) return;
        worker.removeEventListener('message', reply);
        clearTimeout(timer);
        resolve(data);
      }
      worker.addEventListener('message', reply);
      worker.postMessage({ ...args, id });
    });
  }, entries[0]);
  const loaded = await page.evaluate(() => window.request({ type: 'load',
    flags: { vision: 'rust', identity: 'rust', provider: 'cpu', labWarm: true } }));
  assert.ok(loaded.ready, loaded.error);
  const probe = () => page.evaluate(async () => {
    const answer = await window.request({ type: 'probe', w: 384, h: 384, small: new ArrayBuffer(384 * 384 * 4) });
    return { error: answer.error, empty: answer.out?.candidates?.length === 0 };
  });
  return { page, info: loaded.info, count: () => detectorRequests, probe };
}

test('Rust keeps the detector cold for picker reads; a failed first probe can retry', async t => {
  const { page, info, count, probe } = await start(t, false);
  assert.equal(info.engine.mode, 'rust');
  assert.equal(info.cornBytes, 0);
  const sizes = await page.evaluate(async () => Promise.all(['Field of the Dead', "Ashnod's Altar"].map(async name => {
    const { choices } = await window.request({ type: 'labPrintings', name });
    return choices.length;
  })));
  assert.deepEqual(sizes, [7, 18]);
  assert.equal(count(), 0);
  assert.match((await probe()).error, /503/);
  assert.ok((await probe()).empty);
  assert.ok((await probe()).empty);
  assert.equal(count(), 2, 'reuse the successful session');
});

test('an unavailable bridge records a fallback and loads a working JS reader', async t => {
  const { info, count, probe } = await start(t, true);
  assert.equal(info.engine.mode, 'js-fallback');
  assert.equal(info.engine.fallback.code, 'unsupported');
  assert.ok(info.cornBytes > 0);
  assert.equal(count(), 1);
  assert.ok((await probe()).empty);
  assert.equal(count(), 1);
});
