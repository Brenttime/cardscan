import test from 'node:test';
import assert from 'node:assert/strict';
import { loadIndex } from '../../../shared/clientScan/text.mjs';
import { detector, detect } from './regions.mjs';
import { createScene } from './scene.mjs';
import { picker, orient } from './regionRead.mjs';
import { reflow } from './stack.mjs';

function image(width = 960, height = 512) {
  return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(72) };
}
function paint(f, x, y, w, h, v) {
  for (let j = y; j < y + h; j++) f.data.fill(v, 4 * (j * f.width + x), 4 * (j * f.width + x + w));
}
function rect(x, y, w, h) {
  return {
    bounds: { x, y, w, h },
    quad: [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
    ],
  };
}

test('independent frame edges: both polarities, duplicate borders, non-card clutter and a sideways card', () => {
  const f = image();
  const locate = detector();
  assert.deepEqual(locate(f), []);
  paint(f, 90, 110, 180, 252, 10);
  paint(f, 98, 118, 164, 236, 160);
  paint(f, 430, 85, 280, 200, 225);
  paint(f, 35, 390, 850, 25, 0);
  const found = locate(f)
    .slice()
    .sort((a, b) => a.bounds.x - b.bounds.x);
  assert.equal(found.length, 2);
  assert.deepEqual(
    found.map((x) => x.rotated),
    [false, true]
  );
  for (const { quad: q } of found) {
    const length = (i) => Math.hypot(q[i].x - q[0].x, q[i].y - q[0].y);
    assert.ok(length(3) > length(1));
  }
  assert.deepEqual(locate(f), detect(f));
  paint(f, 420, 80, 300, 220, 72);
  assert.equal(locate(f).length, 1);
});

test('quarter turns order the corners; the imprint disambiguates the opposite end without OCR', () => {
  const f = image();
  paint(f, 150, 120, 350, 250, 202);
  paint(f, 150, 120, 28, 250, 5);
  const [r] = detect(f);
  const a = orient(f, r);
  assert.equal(a.rotation, 270);
  paint(f, 150, 120, 350, 250, 202);
  paint(f, 472, 120, 28, 250, 5);
  assert.equal(orient(f, r).rotation, 90);
});

const ix = {
  names: ['clear skies'],
  sets: ['abc'],
  canon: {},
  excluded: [],
  uniqueAlias: {},
  byTitle: { 'clear skies': [0, 1] },
  printings: [
    ['x', 'abc', '1'],
    ['y', 'abc', '2'],
  ],
};
const title = (text = 'Clear Skies', conf = 0.94) => ({ text, conf });
test('two exact catalog reads can offer options but cannot prove any printing', () => {
  const reads = [title(), title('CLEAR SKIES')];
  const p = picker(loadIndex(ix), reads);
  assert.equal(p.ok, false);
  assert.equal(p.scryfallId, undefined);
  assert.deepEqual(
    p.choices.map((r) => r.id),
    ['mtg-x', 'mtg-y']
  );
  for (const invalid of [
    [title()],
    [title(), title('Clear Skies', 0.89)],
    [title('Different'), title()],
    [title('Clear Skles'), title('Clear Skles')],
  ])
    assert.equal(picker(loadIndex(ix), invalid), null);
  for (const changes of [
    { names: [...ix.names, 'clear skies tomorrow'] },
    { names: [...ix.names, 'clear skles'] },
    { excluded: ['clear skies'] },
    { excluded: ['not clear skies'] },
    { byTitle: { 'clear skies': [0] } },
  ])
    assert.equal(picker(loadIndex({ ...ix, ...changes }), reads), null);
});

const first = rect(5, 10, 45, 63),
  second = rect(70, 10, 45, 63),
  third = rect(130, 20, 45, 63);
function replay() {
  const calls = [];
  const scene = createScene(
    null,
    (frame) => frame.regions,
    async (_, frame, r, opposite) => {
      calls.push([r, opposite]);
      const result =
        r === second
          ? { ok: true, title: 'known' }
          : r === third
          ? { ok: false, choices: [{}, {}] }
          : { ok: false };
      return {
        rotation: opposite ? 180 : 0,
        layout: 'standard',
        quad: r.quad,
        titles: [title(frame.text), title('')],
        footer: [title(''), title('unclear')],
        result,
      };
    }
  );
  const frame = { ...image(190, 110), text: 'first' };
  return {
    frame,
    calls,
    reset: scene.reset,
    scan: (regions, auto = true) => scene.scan({ ...frame, regions }, auto),
  };
}

test('Auto reads one fresh place before retries despite reordering and a missed outline; tracks retain no evidence', async () => {
  const { frame, calls, scan, reset } = replay();
  const a = await scan([first, second]);
  assert.equal(a.results.length, 1);
  assert.equal(a.results[0].ok, false);
  assert.equal(a.timings.regions[0].titles[0].text, 'first');
  await scan([second]);
  const c = await scan([second, first, third]);
  assert.equal(c.timings.covered, 2);
  frame.text = 'new pixels';
  const d = await scan([third, second, first]);
  assert.deepEqual(calls, [
    [first, false],
    [second, false],
    [third, false],
    [first, true],
  ]);
  assert.equal(d.results[0].number, a.results[0].number);
  assert.equal(d.results[0].ok, false);
  assert.deepEqual(d.results[0].footer_ocr, ['', 'unclear']);
  assert.deepEqual(
    d.timings.regions[0].titles.map((x) => x.text),
    ['new pixels', '']
  );
  assert.deepEqual((await scan([second, third])).results, []);
  paint(frame, 70, 10, 45, 63, 225);
  assert.equal((await scan([third, second])).results[0].title, 'known');
  reset();
  assert.equal((await scan([third, second])).results.length, 1);
});

test('three missing passes expire work, and shutter examines all jobs before retrying a single opposite end', async () => {
  const { scan, calls } = replay();
  await scan([second]);
  for (let i = 0; i < 3; i++) assert.equal(await scan([]), null);
  assert.equal((await scan([second])).results.length, 1);
  const out = await scan([first, second, third], false);
  assert.equal(out.results.length, 3);
  assert.equal(new Set(out.results.map((x) => x.number)).size, 3);
  assert.deepEqual(calls.slice(2), [
    [first, false],
    [second, false],
    [third, false],
    [first, true],
  ]);
  assert.deepEqual(
    out.timings.regions.map((r) => r.number),
    [1, 2, 3, 1]
  );
  assert.equal(out.timings.rec_calls, 8);
  assert.equal((await scan([second])).results.length, 0);
});

test('rail segmentation measures glyph count and word gaps, not a fixed name or template', () => {
  const f = image(500, 700);
  paint(f, 56, 70, 29, 340, 12);
  const q = rect(0, 0, 500, 700);
  assert.equal(orient(f, q).stack, null);
  for (let i = 0; i < 10; i++) paint(f, 65, 80 + i * 20 + (i > 4 ? 12 : 0), 10, 13, 230);
  const { stack } = orient(f, q);
  assert.equal(stack.letters.length, 10);
  const line = reflow(stack, 1);
  assert.equal(line.h, 48);
  assert.equal(line.w, Math.round(((10 * 16 + 12 + 8) * 48) / 28));
  assert.equal(line.data.length, line.w * line.h * 3);
  assert.ok(line.data.includes(255));
});

test('non-paper OCR skips unused footer batches unless explicitly requested for diagnostics', async () => {
  const calls = [];
  const env = {
    ort: {
      Tensor: class {
        constructor(type, pixels, dims) {
          this.dims = dims;
        }
      },
    },
    rec: {
      inputNames: ['x'],
      outputNames: ['y'],
      async run({ x }) {
        const batch = x.dims[0];
        calls.push(batch);
        return { y: { data: new Float32Array(batch), dims: [batch, 1, 1] } };
      },
    },
  };
  const frame = image();
  const scene = createScene(env, () => [rect(20, 40, 180, 252)]);
  const normal = await scene.scan(frame, true);
  assert.deepEqual(calls, [2]);
  assert.equal(normal.timings.rec_calls, 1);
  assert.equal(normal.timings.regions[0].layout, 'standard');
  assert.deepEqual(normal.timings.regions[0].footer, []);
  assert.equal(normal.results[0].ok, false);
  env.diagnosticFooters = true;
  scene.reset();
  const diagnostic = await scene.scan(frame, true);
  assert.deepEqual(calls, [2, 2, 4]);
  assert.equal(diagnostic.timings.rec_calls, 2);
  assert.equal(diagnostic.timings.regions[0].footer.length, 4);
  assert.deepEqual(diagnostic.results[0].footer_ocr, ['', '', '', '']);
  assert.equal(diagnostic.results[0].ok, false);
});
