import { CARD_W, CARD_H } from '../../../shared/clientScan/imaging.mjs';
import { cardToFrame, padQuad, sampleStrip } from './imaging.mjs';
import { ctcDecode, normName, foldConfusions } from '../../../shared/clientScan/text.mjs';
import { packRecBatch } from '../../../shared/clientScan/pipeline.mjs';
import { resolve } from './recovery.mjs';
import { refine } from './paper.mjs';
import { findStack, reflow } from './stack.mjs';

async function recognize({ ort, rec, chars }, strips) {
  const width = Math.max(320, ...strips.map((s) => s.w));
  const pixels = packRecBatch(
    strips,
    strips.map((_, i) => i),
    width
  );
  const input = new ort.Tensor('float32', pixels, [strips.length, 3, 48, width]);
  const out = (await rec.run({ [rec.inputNames[0]]: input }))[rec.outputNames[0]];
  return strips.map((_, i) => ctcDecode(out.data, out.dims[1], out.dims[2], chars, i));
}

// Test the two short ends for a sustained light-to-dark transition into
// the imprint. This is geometry only, never a prediction of the printing.
export function imprint({ data, width, height }, quad) {
  const m = cardToFrame(quad);
  const pixel = (x, y) => {
    const d = m[6] * x + m[7] * y + 1;
    const u = Math.floor((m[0] * x + m[1] * y + m[2]) / d);
    const v = Math.floor((m[3] * x + m[4] * y + m[5]) / d);
    return u >= 0 && v >= 0 && u < width && v < height ? data[4 * (v * width + u) + 1] : NaN;
  };
  let score = 0,
    bar = null;
  for (let y = 610; y < 721; y += 2) {
    let sum = 0,
      n = 0;
    for (let x = 50; x <= 450; x += 20) {
      const a = pixel(x, y - 5),
        b = pixel(x, y + 5);
      if (a > 130 && b < 125 && a - b > 52 && pixel(x, y - 65) > 105 && pixel(x, y + 21) < 130) {
        sum += a - b;
        n++;
      }
    }
    if (n >= 13 && sum > score) {
      score = sum;
      bar = { score, y };
    }
  }
  return bar;
}

// Fit the light paper in upright coordinates. Transpose just the padded
// region (integer pixels, no resampling), then map the fitted corners back
// to the source. OCR still samples the original full-resolution pixels.
function paperQuad(frame, points, bar, rotation) {
  let { data, width, height } = frame;
  let back = (p) => p;
  if (rotation) {
    const xs = points.map((p) => p.x),
      ys = points.map((p) => p.y);
    const pad = Math.ceil(Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * 0.24);
    const x0 = Math.max(0, Math.floor(Math.min(...xs)) - pad);
    const y0 = Math.max(0, Math.floor(Math.min(...ys)) - pad);
    const x1 = Math.min(width - 1, Math.ceil(Math.max(...xs)) + pad);
    const y1 = Math.min(height - 1, Math.ceil(Math.max(...ys)) + pad);
    const w = x1 - x0 + 1,
      h = y1 - y0 + 1;
    const flipped = rotation === 180;
    width = flipped ? w : h;
    height = flipped ? h : w;
    const turn = ({ x, y }) =>
      flipped ? { x: x1 - x, y: y1 - y } : rotation === 90 ? { x: y1 - y, y: x - x0 } : { x: y - y0, y: x1 - x };
    back = ({ x, y }) =>
      flipped ? { x: x1 - x, y: y1 - y } : rotation === 90 ? { x: y + x0, y: y1 - x } : { x: x1 - y, y: x + y0 };
    points = points.map(turn);
    const { x, y } = back({ x: 0, y: 0 });
    // Pixel indices reflect around (size - 1)/2, whereas sampleStrip's
    // coordinates refer to pixel boundaries.
    const pixelBack = back;
    back = (p) => {
      const a = pixelBack(p);
      return { x: a.x + Number(rotation !== 90), y: a.y + Number(rotation !== 270) };
    };
    const step = flipped ? -1 : rotation === 90 ? -frame.width : frame.width;
    const stride = flipped ? -frame.width : rotation === 90 ? 1 : -1;
    data = new Uint8Array(width * height * 4);
    for (let j = 0; j < height; j++) {
      let src = 4 * (x + y * frame.width + j * stride) + 1;
      for (let i = 0; i < width; i++, src += 4 * step) data[4 * (j * width + i) + 1] = frame.data[src];
    }
  }
  const [tl, tr, , bl] = points;
  const q = refine(data, width, height, {
    x: tl.x,
    y: tl.y + ((bl.y - tl.y) * bar.y) / 700,
    width: tr.x - tl.x,
  });
  if (!q) return null;
  // Re-seed in pixel centres. A second fit with integer anchors makes
  // the contrast samples insensitive to small shifts in the initial box.
  const [a, b, c, d] = q;
  const span = Math.round((b.x + c.x - a.x - d.x) / 2);
  const stable = refine(data, width, height, {
    x: Math.round((a.x + d.x) / 2),
    width: span,
    y: Math.round((c.y + d.y) / 2 - span * 0.098),
  });
  return (stable || q).map(back);
}

const reverse = (q) => [q[2], q[3], q[0], q[1]];
export function orient(frame, region, opposite = false) {
  const a = region.quad,
    b = reverse(a);
  const bottom = imprint(frame, a),
    top = imprint(frame, b);
  let turn = (top?.score || 0) > (bottom?.score || 0);
  let stack = null;
  if (!bottom && !top) {
    stack = findStack(frame, cardToFrame(a));
    // Try a left-hand title rail first. Re-detect on the actual rotated
    // pixels (in particular, don't just reverse the order of glyphs).
    if (stack && stack.x > stack.w / 2) turn = true;
  }
  if (opposite) turn = !turn;
  let quad = turn ? b : a;
  if (stack && turn) stack = findStack(frame, cardToFrame(quad));
  const bar = turn ? top : bottom;
  let rotation = (region.rotated ? 90 : 0) + (turn ? 180 : 0);
  if (bar && bar.y > 670) {
    // An inset border: the bottom line was the end of the text box.
    // Restore the black rim for the footer; title still uses the inset.
    const pad = (bar.y - 648) / 700;
    const outer = padQuad(quad, { l: 0.055, r: 0.055, t: 0.035, b: pad });
    return { quad: outer, inset: quad, rotation };
  }
  if (bar) {
    const q = paperQuad(frame, quad, bar, rotation);
    if (q) return { quad: q, paper: true, rotation };
    // The bar is only evidence once its light-paper fit succeeds, and a dark
    // sleeved card has no light paper to fit. A title rail is an independent
    // geometric observation, so look for one before falling back to the
    // standard bands, which are not readable text on a stacked card.
    let rail = findStack(frame, cardToFrame(quad));
    // A rail leads the title, so it belongs on the left-hand half. While it
    // does not, this orientation is still the wrong way up: turn the card and
    // re-detect on the pixels that orientation actually shows.
    if (rail && rail.x > rail.w / 2 && !opposite) {
      turn = !turn;
      quad = turn ? b : a;
      rotation = (region.rotated ? 90 : 0) + (turn ? 180 : 0);
      rail = findStack(frame, cardToFrame(quad));
    }
    if (rail) return { quad, stack: rail, rotation };
  }
  return { quad, stack, rotation };
}

// Title evidence can open a picker, NEVER an accepted result. Require the
// same exact, unambiguous catalog key on both title treatments. Stack
// treatments sharpen the same letters differently; neither proves a print.
export function picker(ix, reads) {
  if (reads.length !== 2 || !reads.every((r) => r.conf >= 0.9)) return null;
  const name = normName(reads[0].text);
  if (
    name.length < 6 ||
    reads.some((r) => normName(r.text) !== name) ||
    !ix.nameIx.has(name) ||
    ix.excluded.has(name) ||
    ix.prefixOfLonger?.has(name)
  )
    return null;
  // Refuse clipped fragments and OCR lookalikes too. Unlike a proof,
  // the picker only names a card, so a duplicated face of the same
  // name is not a different title. Do not accept aliases or fuzzy matches.
  const key = foldConfusions(name);
  if (
    ix.canonOf(ix.nameIx.get(name)) !== name ||
    ix.names.some((n, i) => ix.canonOf(i) !== name && foldConfusions(n).includes(key))
  )
    return null;
  for (const n of ix.excluded) if (n !== name + ' ' + name && foldConfusions(n).includes(key)) return null;
  const rows = ix.byTitle[name];
  if (!rows || rows.length < 2 || rows.length > 64) return null;
  const choices = rows.map((i) => {
    const [id, set, num] = ix.printings[i];
    return { id: `mtg-${id}`, scryfall_id: id, name: reads[0].text.trim(), set_id: set, number: num };
  });
  return {
    ok: false,
    title: name,
    choices,
    localChoices: true,
    via: 'regional title (printing picker)',
    error: 'printing needs a choice',
  };
}

// Normalized card-space [left,right,top,bottom]. The inset and sleeve
// profiles keep the full title; light paper also samples beyond the initial
// flourish. Batch the short number and set bands apart from the titles.
const header = [
  [0.02, 0.76, 0.035, 0.091],
  [0.2, 0.72, 0.04, 0.097],
];
const full = [
  [0.038, 0.76, 0.036, 0.092],
  [0.005, 0.81, 0.028, 0.098],
];
const footer = [
  [0.016, 0.172, 0.928, 0.958],
  [0.016, 0.172, 0.931, 0.961],
  [0.044, 0.192, 0.944, 0.972],
  [0.048, 0.192, 0.947, 0.971],
];

// Display only. Sample the oriented card, not a catalog candidate or the
// surrounding desk. Do not apply OCR contrast or retain the source frame.
export function trayPixels({ data, width, height }, quad) {
  const m = cardToFrame(quad);
  const w = 160, h = 224;
  const rgba = new Uint8ClampedArray(w * h * 4);
  if (!m || !m.every(Number.isFinite)) return null;
  for (let j = 0; j < h; j++) {
    const y = (j + .5) * CARD_H / h;
    for (let i = 0; i < w; i++) {
      const x = (i + .5) * CARD_W / w;
      const d = m[6] * x + m[7] * y + 1;
      const u = Math.floor((m[0] * x + m[1] * y + m[2]) / d);
      const v = Math.floor((m[3] * x + m[4] * y + m[5]) / d);
      if (!(u >= 0 && v >= 0 && u < width && v < height)) continue;
      const src = (v * width + u) * 4, dst = (j * w + i) * 4;
      rgba[dst] = data[src]; rgba[dst + 1] = data[src + 1]; rgba[dst + 2] = data[src + 2]; rgba[dst + 3] = 255;
    }
  }
  return { w, h, rgba };
}

export async function readRegion(env, frame, region, opposite = false) {
  const { quad, rotation, paper, stack, inset } = orient(frame, region, opposite);
  const sample = (q) => {
    const m = cardToFrame(q);
    return (band) => sampleStrip(frame.data, frame.width, frame.height, m, ...band);
  };
  const titles = stack
    ? [reflow(stack, 1), reflow(stack, 2)]
    : (paper ? header : full).map(sample(inset || quad));
  const titleReads = await recognize(env, titles);
  // A non-paper footer cannot affect this read. Don't even sample its
  // strips unless explicitly collecting diagnostic OCR (empty = skipped).
  const footerReads = paper || env.diagnosticFooters
    ? await recognize(env, footer.map(sample(quad)))
    : [];
  // Only the fitted light-paper layout is eligible for the existing
  // same-frame six-read proof. Never resolve a rail or inset by title.
  const proof = paper && resolve(env.index, [...titleReads, ...footerReads]);
  const result = proof ||
    picker(env.index, titleReads) || { ok: false, retry: true, error: 'regional evidence unresolved' };
  return {
    quad,
    rotation,
    layout: stack ? 'stack' : inset ? 'inset' : paper ? 'paper' : 'standard',
    titles: titleReads,
    footer: footerReads,
    result: result.choices ? { ...result, trayPixels: trayPixels(frame, quad) } : result,
  };
}
