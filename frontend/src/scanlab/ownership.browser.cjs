// Run with `node --test .../ownership.browser.cjs` against a loopback Scan Lab
// build. Fixture the worker boundary, NOT tray logic or hydration decisions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const origin = 'http://localhost:18571';
const cards = ['1', '2'].map((number) => ({ id: 'mtg-' + number, name: 'Clear Skies', set_id: 'abc', number }));
const catalog = cards.map((c) => ({
  ...c,
  scryfall_id: c.number,
  set_name: 'Example set',
  price_normal: '3.25',
  price_holofoil: '5.00',
  image_url: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
}));
const picker = (number) => ({ ok: false, number, title: 'clear skies', localChoices: true, choices: cards });
const proof = (number) => ({ ok: true, number, title: 'clear skies', scryfallId: '2', set: 'abc', num: '2' });
const left = { number: 1, eligible: true, box: [20, 40, 180, 252] };
const right = { ...left, number: 2, box: [700, 40, 180, 252] };

async function fixture(t, manual = false, holdCards, lookup = (ids) => catalog.filter((c) => ids.includes(c.scryfall_id))) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  let requests = 0;
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.method() === 'GET') return route.continue();
    if (url.pathname === '/api/cardscan/telemetry') return route.fulfill({ json: { ok: true } });
    if (url.pathname === '/api/cardscan/choices') {
      const found = await lookup(req.postDataJSON().ids);
      if (!found) return route.fulfill({ status: 404, json: { ok: false, error: 'Printing missing from lab snapshot' } });
      return route.fulfill({ json: { ok: true, cards: found } });
    }
    if (url.pathname === '/api/cardscan/cards') {
      requests++;
      if (holdCards) await holdCards;
      const results = req
        .postDataJSON()
        .results.map(({ number, scryfallId }) => ({ number, ok: true, card: cards[Number(scryfallId) - 1] }));
      return route.fulfill({ json: { ok: true, results } });
    }
    errors.push(url.pathname);
    return route.abort();
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        enumerateDevices: async () => [],
        getUserMedia: async () => {
          const canvas = document.createElement('canvas');
          canvas.width = 1000;
          canvas.height = 800;
          const ctx = canvas.getContext('2d');
          setInterval(() => ctx.fillRect(0, 0, 1000, 800), 50);
          return canvas.captureStream(20);
        },
      },
    });
    window.Worker = class {
      postMessage({ id, type }) {
        if (type === 'load') this.onmessage({ data: { id, ready: true } });
        else if (type === 'scene') window.respond = (out) => this.onmessage({ data: { id, out } });
      }
      terminate() {}
    };
  });
  await page.goto(origin);
  await page.waitForSelector('.fs-shutter:not([disabled])');
  if (manual) await page.locator('.fs-dock button[aria-pressed]').click();
  await page.locator('.fs-shutter').click();
  const waiting = () => page.waitForFunction(() => !!window.respond);
  const send = async (candidates, ...results) => {
    await waiting();
    await page.evaluate(
      (out) => {
        const send = window.respond;
        delete window.respond;
        send(out);
      },
      {
        ok: true,
        frame: { width: 1000, height: 800 },
        candidates,
        results,
        timings: { regions: [] },
      }
    );
  };
  const pass = async (...args) => {
    await send(...args);
    if (manual) await page.waitForSelector('.fs-tray .fs-card');
    else await waiting(); // A new Auto pass means the preceding one has committed.
    await page.locator('.fs-tray .is-pending').first().waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  };
  const rows = () =>
    page
      .locator('.fs-tray .fs-card')
      .evaluateAll((els) =>
        els.map((e) => (e.classList.contains('is-choice') ? '?' : e.querySelector('.fs-card-meta').textContent))
      );
  const chooseFirst = async () => {
    await page.locator('.is-choice .fs-card-edit').first().click({ force: true });
    await page.locator('.fs-print').first().click({ force: true });
  };
  return { pass, rows, chooseFirst, send, page, waiting, requests: () => requests };
}

test('shutter: same-title proof and picker both reach tray, once per region', async (t) => {
  const { pass, rows } = await fixture(t, true);
  await pass([left, right], picker(1), proof(2));
  assert.deepEqual(await rows(), ['ABC · #2', '?']);
});

test('Auto: a proof cannot fix a different, temporarily missing picker', async (t) => {
  const { pass, rows, chooseFirst } = await fixture(t);
  await pass([left, right], picker(1));
  await pass([right], proof(2));
  assert.deepEqual(await rows(), ['ABC · #2', '?']);
  await chooseFirst();
  for (let i = 0; i < 3; i++) await pass([right], proof(2));
  const back = { ...left, number: 7 };
  await pass([right, back], proof(7));
  await pass([back, right], picker(7));
  assert.deepEqual(await rows(), ['ABC · #2', 'ABC · #1']);
});

test('Auto: same picker twice, last pick locked; only the other region may upgrade', async (t) => {
  const { pass, rows, chooseFirst } = await fixture(t);
  await pass([left, right], picker(1));
  await pass([right, left], picker(2));
  assert.deepEqual(await rows(), ['?', '?']);
  await chooseFirst(); // right row most recently prepended
  await pass([right], proof(2));
  assert.deepEqual(await rows(), ['ABC · #1', '?']);
  await pass([right, left], proof(1));
  await pass([left, right], proof(1));
  assert.deepEqual(await rows(), ['ABC · #1', 'ABC · #2']);
});

test('Auto: adjacent copies, renumbered after a miss, keep their own rows even with identical proofs', async (t) => {
  const { pass, rows } = await fixture(t);
  const a = { ...left, box: [30, 50, 70, 98] };
  const b = { ...right, box: [110, 50, 70, 98] };
  await pass([a, b], proof(1));
  // A single-reader fallback can report the second card as number 1.
  await pass([{ ...b, number: 1 }], proof(1));
  await pass([b, a], proof(2));
  await pass([a, b], proof(1));
  assert.deepEqual(await rows(), ['ABC · #2', 'ABC · #2']);
});

test('Auto: locked picker does not suppress a new same-title proof elsewhere', async (t) => {
  const { pass, rows, chooseFirst } = await fixture(t);
  await pass([left], picker(1));
  await chooseFirst();
  await pass([right], proof(2));
  await pass([right, left], proof(1));
  assert.deepEqual(await rows(), ['ABC · #2', 'ABC · #1']);
});

test('shutter joins background Auto hydration without losing a companion picker', async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { page, send, rows, waiting, requests } = await fixture(t, false, gate);
  await send([right], proof(2));
  await page.waitForSelector('.fs-tray .is-pending');
  await waiting();
  // Stop the Auto run, complete the already-started pass, and deliberately
  // take a separate shutter shot while the first row still lacks metadata.
  await page.locator('.fs-dock button[aria-pressed]').click();
  await send([right]);
  await page.locator('.fs-shutter').click();
  const other = {
    ...picker(1),
    title: 'morning',
    choices: cards.map((c) => ({ ...c, id: `other-${c.id}`, name: 'Morning' })),
  };
  await send([left, right], other, proof(2));
  await page.waitForSelector('.fs-shutter.is-busy');
  release();
  await page.waitForSelector('.fs-shutter:not(.is-busy)');
  await page.locator('.fs-tray .is-pending').first().waitFor({ state: 'detached' });
  assert.equal(requests(), 1);
  assert.deepEqual(await rows(), ['ABC · #2', '?', 'ABC · #2']);
});

test('no implicit printing, art or value; the chosen catalog card and original alternatives survive Auto', async (t) => {
  const calls = [];
  const { pass, page, rows } = await fixture(t, false, null, (ids) => {
    calls.push(ids);
    return [...catalog].reverse(); // lookup order must not change picker order
  });
  await pass([left], { ...picker(1), choices: catalog });
  const row = page.locator('.fs-tray .fs-card');
  assert.equal(await row.locator('img, .fs-card-price').count(), 0);
  assert.equal(await page.locator('.fs-tray-total').count(), 0);
  assert(await row.locator('.fs-foil').isDisabled());
  assert.deepEqual(calls, []);
  await row.locator('.fs-qty button').last().click();
  await row.locator('.fs-card-edit').click();
  const opts = page.locator('.fs-print');
  await opts.first().waitFor();
  assert.deepEqual(calls, [['1', '2']]);
  assert.equal(await page.locator('.fs-print[aria-pressed=true], .is-current, .fs-card-badge').count(), 0);
  assert.deepEqual(await opts.locator('.fs-card-meta').allTextContents(), ['ABC · #1', 'ABC · #2']);
  await opts.last().click();
  assert.equal(await row.locator('.fs-card-price').innerText(), '$6.50');
  await row.locator('.fs-foil').click();
  assert.equal(await page.locator('.fs-tray-total').innerText(), '$10.00');
  await row.locator('.fs-card-edit').click();
  await opts.first().waitFor();
  assert.equal(await opts.count(), 2);
  assert.equal(await page.locator('.fs-print[aria-pressed=true] .fs-card-meta').innerText(), 'ABC · #2');
  await opts.first().click();
  await pass([left], proof(1));
  assert.deepEqual(await rows(), ['ABC · #1']);
  assert.equal(await row.locator('.fs-card-price').innerText(), '$10.00');
});

test('one missing footer twin cannot hide or mislabel another printing; retry restores eligibility', async (t) => {
  let missing = true;
  const calls = [];
  const { pass, page } = await fixture(t, false, null, (ids) => {
    calls.push(ids);
    if (missing && ids.includes('1')) return null;
    return catalog.filter((c) => ids.includes(c.scryfall_id));
  });
  const choices = cards.map((c) => ({ scryfallId: c.number, set: c.set_id, num: c.number }));
  await pass([left], { ...picker(1), localChoices: false, choices });
  assert.deepEqual(calls, []);
  await page.locator('.is-choice .fs-card-edit').click();
  const opts = page.locator('.fs-print');
  await opts.last().waitFor();
  assert.equal(await opts.count(), 2);
  assert(await opts.first().isDisabled());
  assert.match(await opts.first().innerText(), /ABC · #1/);
  assert(await opts.last().isEnabled());
  assert.equal(await page.locator('.fs-sheet .is-current').count(), 0);
  missing = false;
  await page.getByRole('button', { name: 'Retry' }).click();
  await opts.first().click();
  assert.equal(await page.locator('.fs-tray .fs-card-meta').innerText(), 'ABC · #1');
});

test('closing a slow picker and opening a different region cannot transplant options or overwrite a pick', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const other = catalog.map((c) => ({ ...c, id: `mtg-b${c.number}`, scryfall_id: `b${c.number}`, name: 'Rain', set_id: 'def' }));
  const { pass, page } = await fixture(t, false, null, async (ids) => {
    if (ids.includes('b1')) return other;
    await gate;
    return catalog;
  });
  await pass([left, right], picker(1), { ...picker(2), title: 'rain', choices: other });
  const first = page.locator('.fs-tray .fs-card').filter({ hasText: 'Skies' });
  const second = page.locator('.fs-tray .fs-card').filter({ hasText: 'Rain' });
  const pending = page.waitForRequest('**/api/cardscan/choices');
  await first.locator('.fs-card-edit').click();
  await pending;
  await page.locator('.fs-sheet-head button').click();
  await second.locator('.fs-card-edit').click();
  await page.locator('.fs-print').last().waitFor();
  release();
  await pass([left, right], picker(1));
  assert.deepEqual(await page.locator('.fs-print .fs-card-meta').allTextContents(), ['DEF · #1', 'DEF · #2']);
  await page.locator('.fs-print').last().click();
  assert.equal(await second.locator('.fs-card-meta').innerText(), 'DEF · #2');
  assert.equal(await first.locator('.fs-card-choose').count(), 1);
});

test('proof upgrade while a picker is waiting invalidates the sheet and its request', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { pass, page, rows } = await fixture(t, false, null, async () => { await gate; return catalog; });
  await pass([left], picker(1));
  const pending = page.waitForRequest('**/api/cardscan/choices');
  await page.locator('.is-choice .fs-card-edit').click();
  await pending;
  await pass([left], proof(1));
  release();
  await page.locator('.fs-sheet').waitFor({ state: 'detached' });
  await pass([left], picker(1));
  assert.deepEqual(await rows(), ['ABC · #2']);
});

test('missing set label, art or quote stays explicit without substituting title or another finish', async (t) => {
  const { pass, page } = await fixture(t, false, null, () => [
    { ...catalog[0], set_name: null, image_url: '', price_normal: null, price_holofoil: null, price_trend: '5.00' },
    { ...catalog[1], image_url: 'data:image/png;base64,broken' },
  ]);
  await pass([left], picker(1));
  await page.locator('.fs-card-edit').click();
  const opts = page.locator('.fs-print');
  await opts.last().getByText('No art').waitFor();
  assert.equal(await opts.first().locator('.fs-card-name').innerText(), 'ABC');
  assert.equal(await opts.first().locator('.lab-quote').count(), 0);
  assert.equal(await opts.last().locator('.fs-card-name').innerText(), 'Example set');
  await opts.first().click();
  assert.equal(await page.locator('.fs-card-meta').innerText(), 'ABC · #1');
  assert.equal(await page.locator('.fs-tray .lab-no-art').innerText(), 'No art');
  assert.equal(await page.locator('.fs-tray-total, .fs-card-price').count(), 0);
  assert(await page.locator('.fs-foil').isDisabled());
});

test('Auto: independent same-title sheets start blank, keep distinct choices and show the right pick on reopen', async (t) => {
  const { pass, rows, page } = await fixture(t);
  await pass([left, right], picker(1), picker(2));
  const edit = page.locator('.fs-tray .fs-card-edit');
  const buttons = page.locator('.fs-print');
  const checked = page.locator('.fs-print[aria-pressed=true]');
  for (const i of [0, 1]) {
    await edit.nth(i).click();
    await buttons.last().waitFor();
    assert.equal(await checked.count(), 0);
    await buttons.nth(i).click();
  }
  await pass([right, left], proof(2), proof(1));
  assert.deepEqual(await rows(), ['ABC · #1', 'ABC · #2']);
  for (const i of [1, 0]) {
    await edit.nth(i).click();
    await checked.waitFor();
    assert.equal(await checked.locator('.fs-card-meta').innerText(), `ABC · #${i + 1}`);
    await page.keyboard.press('Escape');
    await page.locator('.fs-sheet').waitFor({ state: 'detached' });
  }
});
