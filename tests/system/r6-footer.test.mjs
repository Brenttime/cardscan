import test from 'node:test';
import assert from 'node:assert/strict';
import { fitSetLine, footerRect } from '../../frontend/src/engine/host/footerLine.mjs';
import { restoreDigits, cubicSetLine, normalizeSetLine, footerPixels } from '../../frontend/src/engine/host/footerOptics.mjs';

// Synthetic card with the next printed mark just beyond the set line.
function fixture(left, darkInk = false, symbols = 6, sparse = false) {
  const width = 500, height = 700;
  const data = new Uint8ClampedArray(width * height * 4).fill(darkInk ? 205 : 30);
  const q = [{x: 0, y: 0}, {x: width, y: 0}, {x: width, y: height}, {x: 0, y: height}];
  function stroke(x, y, w, h) {
    for (let j = y; j < y + h; j++) {
      data.fill(darkInk ? 30 : 205, (width * j + x) * 4, (width * j + x + w) * 4);
    }
  }
  if (left != null) {
    for (let i = 0; i < symbols; i++) {
      if (!sparse || i === 0 || i === symbols - 1) stroke(left + i * 10, 661, 6, 8);
    }
    stroke(left + 62, 661, 10, 8);
  }
  return fitSetLine({width, height, data}, q, {collector: 651 / 700, set: 664 / 700});
}

test('fit follows shifted set ink, leaves the adjacent artist mark outside and centers between pixels', () => {
  for (const x of [28, 40]) {
    const line = fixture(x);
    assert.ok(line.left * 500 < x && line.left * 500 >= x - 10);
    assert.ok(line.right * 500 > x + 56 && line.right * 500 < x + 62);
    assert.ok(Math.abs(line.center * 700 - 665) < .5);
    assert.equal(line.lightInk, true);
  }
  assert.equal(fixture(32, true).lightInk, false);
});

test('flat stock gives no measured set bounds', () => {
  assert.equal(fixture(null), null);
});

test('normalization yields dark, neutral type without changing the input buffer', () => {
  const input = Uint8Array.of(5, 30, 10, 200, 240, 230);
  const copy = input.slice();
  const out = normalizeSetLine(input, true);
  assert.deepEqual(input, copy);
  assert.equal(out.length, input.length);
  assert.ok(out[0] > out[3]);
  assert.equal(out[0], out[1]);
  assert.equal(out[4], out[5]);
  assert.ok(normalizeSetLine(input, false)[0] < normalizeSetLine(input, false)[3]);
});

test('bounded numeral restoration preserves flat strips and is symmetric across a blurred stroke', () => {
  const width = 80, height = 48;
  const rgb = new Uint8Array(width * height * 3).fill(80);
  assert.deepEqual(restoreDigits(rgb, width, height), rgb);
  for (let y = 0; y < height; y++) {
    const value = Math.round(80 + 120 * Math.exp(-(((y - 23.5) / 6) ** 2)));
    rgb.fill(value, y * width * 3, (y + 1) * width * 3);
  }
  const restored = restoreDigits(rgb, width, height);
  const at = y => restored[y * width * 3];
  assert.equal(restored.length, rgb.length);
  assert.equal(at(20), at(27));
  assert.ok(at(23) > at(18));
  assert.ok(at(23) > rgb[23 * width * 3]);
});

test('cubic set treatment rejects a clipped kernel or flat signal, and preserves orientation', () => {
  const width = 64, height = 64;
  const data = new Uint8ClampedArray(width * height * 4).fill(20);
  const quad = [{x: 0, y: 0}, {x: 64, y: 0}, {x: 64, y: 64}, {x: 0, y: 64}];
  const sample = left => cubicSetLine({width, height, data}, quad, [left, .9, .2, .8], 64, 48, true);
  assert.equal(sample(.1), null);
  for (let y = 0; y < height; y++) data.fill(180, y * width * 4, (y * width + 30) * 4);
  assert.equal(sample(0), null);
  const result = sample(.1);
  assert.equal(result.length, 64 * 48 * 3);
  assert.ok(result[0] < result[63 * 3]);
});

test('reject a short fragment followed by an unrelated mark, not a full set line', () => {
  assert.equal(fixture(32, false, 2), null);
});

test('an incomplete frame is never sampled into a cubic strip', () => {
  const width = 64, height = 64;
  const data = new Uint8ClampedArray(width * height * 4 - 1);
  data.fill(200, 0, data.length / 2);
  const q = [{x: 0, y: 0}, {x: 64, y: 0}, {x: 64, y: 64}, {x: 0, y: 64}];
  assert.equal(cubicSetLine({width, height, data}, q, [.1, .9, .2, .8], 64, 48, false), null);
});

test('two distant spots do not establish a set line even with plausible endpoints', () => {
  assert.equal(fixture(32, false, 6, true), null);
});

test('each measured cut follows the ink without borrowing the other row', () => {
  const rows = { collector: .93, set: .949 };
  const line = fixture(32);
  for (const kind of ['collector', 'set']) {
    const cut = alternate => footerRect('stack', rows, line, kind, alternate);
    assert.notDeepEqual(cut(false), cut(true));
    for (const alternate of [true, false]) {
      const [left, right, top, bottom] = cut(alternate);
      assert.ok(right > left && left >= line.left && right <= line.right);
      assert.ok(top < rows[kind] && bottom > rows[kind]);
      assert.ok(kind === 'set' ? top > rows.collector : bottom < rows.set);
    }
  }
});

test('only fitted footer strips get treatments, never titles or the inset collector', () => {
  const rgb = Uint8Array.of(40, 170, 20, 80, 20, 120);
  const setLine = fixture(32);
  const strip = { width: 2, height: 1 };
  const apply = (entry, kind) => footerPixels(null, entry,
    { kind, treatment: kind === 'title' ? 'title' : 'footer' }, strip, rgb).data;
  const entry = { layout: 'inset', setLine };
  assert.notEqual(apply(entry, 'set'), rgb);
  assert.equal(apply(entry, 'collector'), rgb);
  assert.equal(apply({ layout: 'stack', setLine }, 'title'), rgb);
  assert.equal(apply({ layout: 'stack', setLine: null }, 'set'), rgb);
  assert.equal(apply({ layout: 'standard', setLine: null }, 'collector'), rgb);
  const rows = { collector: .93, set: .949 };
  assert.deepEqual(footerRect('inset', rows, setLine, 'collector', true),
    footerRect('inset', rows, null, 'collector', true));
});
