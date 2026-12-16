// Camera-only regressions for the stacked title rail. Every frame here is a
// synthetic scene: the assertions are about where the geometry puts the card
// and how the ink is segmented, never about which printing a card is.
import test from 'node:test';
import assert from 'node:assert/strict';
import { orient } from '../../frontend/src/scanlab/regionRead.mjs';
import { findStack, glyphs, reflow } from '../../frontend/src/scanlab/stack.mjs';
import { cardToFrame } from '../../shared/clientScan/imaging.mjs';

const W = 700,
  H = 980;
function image(fill) {
  return { width: W, height: H, data: new Uint8ClampedArray(W * H * 4).fill(fill) };
}
function paint(f, x, y, w, h, v) {
  for (let j = y; j < y + h; j++) f.data.fill(v, 4 * (j * f.width + x), 4 * (j * f.width + x + w));
}
function rect(x, y, w, h) {
  return { quad: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] };
}
const CARD = rect(100, 140, 500, 700);

// A dark sleeved card whose lower edge carries a strong light-to-dark
// transition but no light paper to fit, plus an upright title rail on its
// left. The transition is what the imprint sampler measures; the fit that
// would have confirmed it never succeeds.
function railCard({ rail = true, mirrored = false } = {}) {
  const f = image(230);
  paint(f, 100, 140, 500, 700, 45); // dark card body
  paint(f, 110, 560, 480, 225, 235); // lighter panel above the bottom edge
  paint(f, 110, 786, 480, 50, 20); // the transition itself
  if (rail) {
    const x = mirrored ? W - 185 : 156;
    paint(f, x, 210, 29, 340, 12); // the rail
    for (let i = 0; i < 10; i++) paint(f, (mirrored ? W - 175 : 165), 220 + i * 20 + (i > 4 ? 12 : 0), 10, 13, 230);
  }
  return f;
}

// The imprint sampler is not the layout. A bottom transition that never fits
// light paper must not hide a rail that is plainly there.
test('a bottom transition with no fittable paper still locates the title rail', () => {
  const f = railCard();
  const q = CARD.quad;
  assert.ok(orient(f, CARD).stack, 'the rail was not located');
  const { stack } = orient(f, CARD);
  assert.equal(stack.letters.length, 10);
  assert.ok(stack.x <= stack.w / 2, 'the rail must lead the title on the left');
  // The control composes exactly two treatment strips for a rail.
  for (const sharpen of [1, 2]) {
    const strip = reflow(stack, sharpen);
    assert.equal(strip.h, 48);
    assert.ok(strip.data.length === strip.w * strip.h * 3);
  }
});

// The same scene without the rail must stay a plain card: locating a rail is
// a measurement, not a guess.
test('the same card with no rail locates no rail', () => {
  const f = railCard({ rail: false });
  assert.equal(orient(f, CARD).stack, null);
  assert.equal(findStack(f, cardToFrame(CARD.quad)), null);
});

// A rail leads the title. Found on the right-hand half, the card is still the
// wrong way up, so the fit turns it and re-detects on those pixels.
test('a rail found on the wrong half turns the card before reading it', () => {
  const f = railCard({ mirrored: true });
  const turned = orient(f, CARD);
  assert.equal(turned.rotation, 180, 'the card was still the wrong way up');
  assert.ok(turned.stack, 'the rail was not located after turning');
  assert.ok(turned.stack.x <= turned.stack.w / 2, 'the rail must lead the title');
  assert.equal(turned.stack.letters.length, 10);
  // A quarter turn measured by the locator is preserved underneath the turn.
  assert.equal(orient(f, { ...CARD, rotated: true }).rotation, 270);
});

// Two letters on a sleeve can be welded when the valley between them never
// falls below the threshold. Cut such a run at its deepest interior minimum;
// never assume how many letters a title holds.
const run = (n, v = 60) => Array(n).fill(v);
const welded = [...run(16), 45, 33, 29, 33, 45, ...run(15)];
const profile = [
  ...welded,
  ...run(4, 0),
  ...Array.from({ length: 12 }, () => [...run(16), ...run(4, 0)]).flat(),
];

test('a welded pair of rail letters is cut at the deepest interior minimum', () => {
  const letters = glyphs({ profile, start: 0 });
  assert.equal(letters.length, 14, 'the welded pair must be measured as two letters');
  assert.ok(
    letters.every((l) => l.end - l.start <= 22),
    'no run may still be wider than a letter'
  );
  assert.equal(letters[0].end - letters[0].start, 17);
  assert.equal(letters[1].start - letters[0].end, 2);
});

// The cut is a measurement of the ink, so a run with no minimum inside it is
// left alone and rejected rather than invented into letters.
test('a wide run with no interior minimum is left uncut', () => {
  const flat = glyphs({ profile: [...run(40), ...run(4, 0), ...run(16)], start: 0 });
  assert.equal(flat.length, 2);
  assert.equal(flat[0].end - flat[0].start, 39);
  // Two minima of equal depth still cut once, at the first of them.
  const two = glyphs({ profile: [...run(16), 40, 29, 40, 29, 40, ...run(15)], start: 0 });
  assert.equal(two.length, 2);
});
