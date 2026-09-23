// Real Chromium tests with synthetic camera frames and stub APIs. No scans or
// history writes are sent to the running application.
// node tests/browser_scene.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ||
  path.join(process.env.USERPROFILE, 'browser-tools/node_modules/playwright-core'));
const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const base = 'http://127.0.0.1:8321';

(async () => {
  const browser = await chromium.launch({headless: true, channel: 'chrome'});
  const context = await browser.newContext();
  const batches = [];
  let eligible = true;
  let rejectBatch = false;
  try {
    await context.addInitScript(() => {
      const c = document.createElement('canvas'); c.width = 640; c.height = 480;
      const ctx = c.getContext('2d');
      window.setCameraColor = color => {ctx.fillStyle=color;ctx.fillRect(0,0,640,480);};
      window.setCameraColor('red');
      const stream = c.captureStream(30);
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {value: async () => stream});
      Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', {value: async () => []});
    });
    await context.route('**/*', async route => {
      const p = new URL(route.request().url()).pathname;
      if (p === '/') return route.fulfill({contentType:'text/html', body:html});
      if (p === '/api/state') return route.fulfill({json:{ocr_backend:'test', physical_printings:100, history:0, last:null}});
      if (p === '/api/history') return route.fulfill({json:{entries:[]}});
      if (p === '/api/detect-cards') {
        // Change the live video AFTER the overview was submitted. The crop must
        // still contain the red pixels from the frozen overview, never blue.
        await route.request().frame().page().evaluate(() => setCameraColor('blue'));
        await new Promise(r => setTimeout(r, 180));
        return route.fulfill({json:{ok:true, frame:{width:640,height:480}, request_ms:180,
          candidates:[{number:1, box:[100,80,200,300], eligible, status:'too blurry',
            warnings:eligible?[]:['too blurry'], signature:[1,2,3]}]}});
      }
      if (p === '/api/scan-scene') {
        const payload = route.request().postDataJSON(); batches.push(payload);
        await new Promise(r => setTimeout(r, 80));
        if (rejectBatch) return route.fulfill({json:{ok:false,error:'test batch failure'}});
        return route.fulfill({json:{ok:true, matched:1, attempted:1, request_ms:80,
          timings:{total_ms:80,title_batch_ms:30,footer_batch_ms:40,publish_ms:3},
          results:[{ok:true,printing_exact:true,scene_number:1,ts:'2026-01-01T00:00:00',file:'/test.jpg',
            identified:{name:'Test card',score:1},card:{id:'test',name:'Test card',set:'test',num:'1'},
            timings:{total_ms:3}, history:null}]}});
      }
      if (p === '/api/scene-complete') return route.fulfill({json:{ok:true}});
      return route.fulfill({status:404,body:''});
    });
    const page = await context.newPage();
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(base);
    await page.waitForFunction(() => document.getElementById('live').videoWidth === 640);
    await page.click('#sceneBtn');
    await page.waitForFunction(() => document.getElementById('sceneSummary').textContent.includes('1 exact printings'));
    await page.waitForFunction(() => !scanBusy);
    assert.equal(batches.length, 1);
    const pixels = await page.evaluate(async encoded => {
      const im = await createImageBitmap(await (await fetch('data:image/jpeg;base64,'+encoded)).blob());
      const c=document.createElement('canvas');c.width=im.width;c.height=im.height;
      const x=c.getContext('2d');x.drawImage(im,0,0);
      return [...x.getImageData(100,100,1,1).data];
    }, batches[0].cards[0].image);
    assert(pixels[0] > 240 && pixels[2] < 10, `ROI came from the wrong video frame: ${pixels}`);
    const observation = await page.evaluate(() => ({elapsed:lastRes.observed_ms, summary:document.getElementById('sceneSummary').textContent, snapshot:sceneSnapshotReady}));
    assert(observation.elapsed >= 250, JSON.stringify(observation));
    assert(observation.summary.includes('1 card regions detected'));
    assert(observation.summary.includes('1 titles read'));
    assert.equal(observation.snapshot, false);
    assert.equal(await page.evaluate(() => lastRes.scene_timings.total_ms), 80);
    console.log('PASS immutable overview/ROI frame, real scene timing, snapshot cleanup');

    eligible = false;
    await page.click('#sceneBtn');
    await page.waitForFunction(() => scanBusy);
    await page.waitForFunction(() => !scanBusy);
    assert.equal(batches.length, 1, 'Ineligible cards must not submit an empty batch');
    console.log('PASS no-eligible-card scene');

    eligible = true; rejectBatch = true;
    await page.click('#sceneBtn');
    await page.waitForFunction(() => scanBusy);
    await page.waitForFunction(() => !scanBusy);
    assert((await page.textContent('#scannerLog')).includes('test batch failure'));
    assert.equal(await page.evaluate(() => sceneSnapshotReady), false);
    rejectBatch = false;
    console.log('PASS batch API error and busy-state recovery');

    await page.click('#autoBtn');
    await page.waitForFunction(() => autoOn && !scanBusy && autoSeenSignatures.length === 1);
    assert.equal(await page.evaluate(() => Boolean(seenAutoCard({box:[400,80,200,300], signature:[1,2,3]}))), false,
      'A second physical copy elsewhere must not be suppressed');
    const jitter = await page.evaluate(() => {
      const a = Array.from({length:288}, (_,i) => ((i*73+i*i*19)%199)-99);
      const b = a.map((_,i) => Math.floor(i/3)%12 ? a[i-3] : 0);
      return signatureSimilarity(a,b);
    });
    assert(jitter > .99, `Detector shift should not recount the same card: ${jitter}`);
    console.log('PASS position-aware duplicate tracking and one-cell jitter tolerance');
    const second = await context.newPage();
    await second.goto(base);
    await second.waitForFunction(() => document.getElementById('live').videoWidth === 640);
    await second.click('#autoBtn');
    await second.waitForFunction(() => document.getElementById('scannerLog').textContent.includes('another tab'));
    assert.equal(await second.evaluate(() => autoOn), false);
    await page.click('#autoBtn');
    await page.waitForFunction(() => !autoOn && autoLockRelease === null);
    await second.click('#autoBtn');
    await second.waitForFunction(() => autoOn && !scanBusy && autoSeenSignatures.length === 1);
    await second.click('#autoBtn');
    console.log('PASS exclusive auto ownership and transfer between tabs');
    assert.deepEqual(errors, []);
    console.log('ALL BROWSER TESTS PASSED');
  } finally { await browser.close(); }
})().catch(error => {console.error(error);process.exitCode=1;});
