import { sampleStrip } from './imaging.mjs';

// Look for upright letters stacked in a framed rail. In rectified space,
// seek two quiet gutters flanked by rules, with ink BETWEEN the gutters.
// The letters don't turn sideways, so rotating this strip loses the text.
export function findStack({ data, width, height }, matrix) {
  const s = sampleStrip(data, width, height, matrix, 0, 1, 0, 0.99, 693);
  const w = s.w,
    h = s.h;
  const pixels = new Uint8Array(w * h);
  for (let i = 0; i < pixels.length; i++)
    pixels[i] = (s.data[i * 3] + s.data[i * 3 + 1] * 2 + s.data[i * 3 + 2]) >> 2;
  let best = null;
  // Sleeve edges need not be parallel to the printed rules. Allow
  // slight residual shear, then sample each letter along the fitted rail.
  for (const slope of [0, -0.005, 0.005, -0.01, 0.01, -0.015, 0.015]) {
    const shift = Int16Array.from({ length: h }, (_, y) => Math.round((y - h / 2) * slope));
    for (let radius = 8; radius <= 16; radius += 2) {
      // Leave room for the edge stencil and up to six pixels of shear.
      const margin = Math.max(2 * radius, radius + 12);
      for (let x = margin; x < w - margin; x++) {
        let start = 0,
          last = -100,
          count = 0,
          sum = 0;
        for (let y = 0; y < h; y += 4) {
          const i = y * w + x + shift[y],
            l = pixels[i - radius],
            r = pixels[i + radius];
          const edge = Math.min(pixels[i - radius - 6] - l, pixels[i + radius + 6] - r);
          if (edge < 32 || Math.abs(l - r) > 36) continue;
          if (y - last > 24) {
            start = y;
            count = sum = 0;
          }
          last = y;
          count++;
          sum += Math.min(80, Math.max(-30, (pixels[i] + pixels[i + 2] + pixels[i - 2]) / 3 - (l + r) / 2));
          if (y - start < 115 || count * 4 < (y - start) * 0.69 || sum / count < 18) continue;
          if (!best || best.score < sum) best = { x, start, end: y, radius, score: sum, slope };
        }
      }
    }
  }
  if (!best) return null;
  const { x, start, end, radius } = best;
  const profile = [];
  for (let y = Math.max(12, start - 12); y <= Math.min(h - 13, end + 12); y++) {
    const i = y * w + x + Math.round((y - h / 2) * best.slope);
    let v = 0,
      hi = 0;
    for (let j = -4; j <= 4; j++) {
      v += pixels[i + j];
      hi = Math.max(hi, pixels[i + j]);
    }
    profile.push(Math.round(v / 18 + hi / 2 - (pixels[i - radius] + pixels[i + radius]) / 2));
  }
  const stack = { ...best, start: Math.max(12, start - 12), profile, pixels, w, h };
  let letters = glyphs(stack);
  if (letters.some((l) => l.end - l.start > 22)) letters = glyphs(stack, 32);
  if (letters.length < 6 || letters.length > 24 || letters.some((l) => l.end - l.start > 22)) return null;
  return { ...stack, letters };
}

/** Ink runs along the fitted rail, cut into letters. Geometry only: it counts
 * strokes, it never knows how many letters a title holds. */
export function glyphs({ profile: p, start }, threshold = 24) {
  const spans = [];
  for (let i = 0; i < p.length; i++) {
    if (p[i] < threshold) continue;
    const prev = spans.at(-1);
    if (prev && start + i - prev.end <= 2) prev.end = start + i;
    else spans.push({ start: start + i, end: start + i });
  }
  return spans.filter((r) => r.end - r.start >= 8).flatMap((r) => split(r, start, p));
}

// Two letters on a sleeve rail can be welded together when the valley
// between them never falls below the threshold: the neighbouring strokes keep
// the brightest pixel of the sampling window bright. A run wider than a
// letter has to hold more than one, so cut it at its deepest interior local
// minimum and keep the halves only while both are still letter-sized. This
// measures the ink; it never assumes how many letters a title holds.
const WIDE = 22;
function split({ start, end }, base, p) {
  if (end - start <= WIDE) return [{ start, end }];
  const a = start - base,
    b = end - base;
  let cut = -1,
    depth = Infinity;
  for (let i = a + 1; i < b; i++) {
    if (p[i] > p[i - 1] || p[i] > p[i + 1]) continue;
    if (p[i] < depth) {
      depth = p[i];
      cut = i;
    }
  }
  if (cut < 0) return [{ start, end }];
  const left = { start, end: base + cut - 1 };
  const right = { start: base + cut + 1, end };
  if (left.end - left.start < 8 || right.end - right.start < 8) return [{ start, end }];
  if (left.end - left.start > WIDE || right.end - right.start > WIDE) return [{ start, end }];
  return [left, right];
}

// Compose a horizontal recognizer strip. Use measured glyph centers, not
// a fixed row count or word pattern. Preserve larger inter-word gaps.
export function reflow(stack, sharpen) {
  const pitch = 16,
    pad = 6,
    gain = 2,
    black = 25,
    space = 8;
  const { x, w, pixels } = stack;
  const letters = stack.letters.map((l) => ({ ...l }));
  let offset = pad,
    prev;
  for (const l of letters) {
    l.cy = Math.round((l.start + l.end) / 2);
    if (prev && l.cy - prev.cy > 24) offset += space;
    l.cx = offset + Math.floor(pitch / 2);
    offset += pitch;
    prev = l;
  }
  const height = 16 + 2 * pad,
    width = offset + pad,
    scale = 48 / height,
    out = Math.round(width * scale);
  const data = new Uint8Array(out * 48 * 3);
  for (const l of letters) {
    for (let j = 0; j < 48; j++)
      for (let i = Math.round((l.cx - pitch / 2) * scale); i < Math.round((l.cx + pitch / 2) * scale); i++) {
        const dx = (i + 0.5) / scale - l.cx,
          dy = (j + 0.5) / scale - height / 2;
        if (Math.abs(dy) > 9 || Math.abs(dx) > 9) continue;
        const a = x + dx + (l.cy - stack.h / 2) * stack.slope,
          b = l.cy + dy,
          fx = a - Math.floor(a),
          fy = b - Math.floor(b);
        const k = Math.floor(a) + Math.floor(b) * w;
        const val = (p) =>
          pixels[p] +
          sharpen * (pixels[p] - (pixels[p - 2] + pixels[p + 2] + pixels[p - 2 * w] + pixels[p + 2 * w]) / 4);
        const row = (p) => val(p) * (1 - fx) + val(p + 1) * fx;
        const v = Math.min(255, Math.max(0, (row(k) * (1 - fy) + row(k + w) * fy - black) * gain));
        const z = 3 * (j * out + i);
        data[z] = data[z + 1] = data[z + 2] = v;
      }
  }
  return { data, w: out, h: 48 };
}
