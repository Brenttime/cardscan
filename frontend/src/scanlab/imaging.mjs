import { CARD_W, CARD_H, REC_H, sampleStrip as supersampledStrip } from '../../../shared/clientScan/imaging.mjs';
// Scan Lab worker only. Leave the reader and all of its crop and gate
// decisions alone. The Lanczos refinement needs only the horizontal rows
// inside the current vertical support, not a full H x output-width raster.
export * from '../../../shared/clientScan/imaging.mjs';

function taps(input, output) {
  const scale = input / output, radius = Math.max(1, scale);
  const rows = [];
  let max = 0;
  for (let i = 0; i < output; i++) {
    const center = (i + 0.5) * scale - 0.5;
    const lo = Math.max(0, Math.ceil(center - 3 * radius));
    const hi = Math.min(input - 1, Math.floor(center + 3 * radius));
    const weights = [];
    let sum = 0;
    for (let j = lo; j <= hi; j++) {
      const x = (j - center) / radius, p = Math.PI * x;
      const k = x === 0 ? 1 : Math.abs(x) >= 3 ? 0 : 3 * Math.sin(p) * Math.sin(p / 3) / (p * p);
      weights.push(k);
      sum += k;
    }
    rows.push({ lo, weights: Float32Array.from(weights, k => k / sum) });
    max = Math.max(max, weights.length);
  }
  const weights = new Float32Array(max * rows.length);
  const starts = new Uint32Array(rows.length), lengths = new Uint32Array(rows.length);
  rows.forEach((row, i) => {
    starts[i] = row.lo;
    lengths[i] = row.weights.length;
    weights.set(row.weights, i * max);
  });
  return { weights, starts, lengths, max };
}

let plan;
function makePlan(W, H, w, h) {
  const x = taps(W, w), y = taps(H, h);
  return {
    W, H, w, h, x, y,
    ring: new Float32Array(3 * w * y.max),
    offsets: new Uint32Array(y.max),
  };
}

function horizontal(src, start, ch, { weights, starts, lengths, max }, out, dst) {
  for (let x = 0; x < starts.length; x++) {
    let pos = start + starts[x] * ch, r = 0, g = 0, b = 0;
    const end = x * max + lengths[x];
    // Four taps per iteration; keep every addition left to right in double.
    let j = x * max;
    for (; j + 3 < end; j += 4, pos += 4 * ch) {
      const k0 = weights[j], k1 = weights[j + 1], k2 = weights[j + 2], k3 = weights[j + 3];
      const p1 = pos + ch, p2 = pos + 2 * ch, p3 = pos + 3 * ch;
      r += src[pos] * k0; g += src[pos + 1] * k0; b += src[pos + 2] * k0;
      r += src[p1] * k1; g += src[p1 + 1] * k1; b += src[p1 + 2] * k1;
      r += src[p2] * k2; g += src[p2 + 1] * k2; b += src[p2 + 2] * k2;
      r += src[p3] * k3; g += src[p3 + 1] * k3; b += src[p3 + 2] * k3;
    }
    for (; j < end; j++, pos += ch) {
      const k = weights[j];
      r += src[pos] * k;
      g += src[pos + 1] * k;
      b += src[pos + 2] * k;
    }
    out[dst++] = r;
    out[dst++] = g;
    out[dst++] = b;
  }
}

// Camera ImageData: one packed load instead of three channel loads per tap.
// Only the loads change; retain the double accumulator and original order.
const littleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
function horizontalRGBA(src, start, { weights, starts, lengths, max }, out, dst) {
  for (let x = 0; x < starts.length; x++) {
    let pos = start + starts[x], r = 0, g = 0, b = 0;
    let j = x * max;
    const end = j + lengths[x];
    for (; j + 3 < end; j += 4, pos += 4) {
      const a = src[pos], d = src[pos + 1], e = src[pos + 2], f = src[pos + 3];
      const k0 = weights[j], k1 = weights[j + 1], k2 = weights[j + 2], k3 = weights[j + 3];
      r += (a & 255) * k0; g += ((a >>> 8) & 255) * k0; b += ((a >>> 16) & 255) * k0;
      r += (d & 255) * k1; g += ((d >>> 8) & 255) * k1; b += ((d >>> 16) & 255) * k1;
      r += (e & 255) * k2; g += ((e >>> 8) & 255) * k2; b += ((e >>> 16) & 255) * k2;
      r += (f & 255) * k3; g += ((f >>> 8) & 255) * k3; b += ((f >>> 16) & 255) * k3;
    }
    for (; j < end; j++, pos++) {
      const p = src[pos], k = weights[j];
      r += (p & 255) * k; g += ((p >>> 8) & 255) * k; b += ((p >>> 16) & 255) * k;
    }
    out[dst++] = r;
    out[dst++] = g;
    out[dst++] = b;
  }
}

export function resizeLanczos3(src, W, H, ch, w, h) {
  if (!plan || plan.W !== W || plan.H !== H || plan.w !== w || plan.h !== h) plan = makePlan(W, H, w, h);
  const { ring, offsets, y: { max, weights, starts, lengths } } = plan;
  const stride = 3 * w, out = new Uint8Array(stride * h);
  const packed = ch === 4 && littleEndian && !(src.byteOffset & 3)
    && (src instanceof Uint8ClampedArray || src instanceof Uint8Array) && src.length >= W * H * 4
    ? new Uint32Array(src.buffer, src.byteOffset, W * H) : null;
  let next = 0, dst = 0;
  for (let y = 0; y < h; y++) {
    const lo = starts[y], count = lengths[y], base = y * max;
    // Support intervals advance monotonically. Overwrite only expired rows.
    while (next < lo + count) {
      if (packed) horizontalRGBA(packed, next * W, plan.x, ring, (next % max) * stride);
      else horizontal(src, next * W * ch, ch, plan.x, ring, (next % max) * stride);
      next++;
    }
    for (let j = 0; j < count; j++) offsets[j] = ((lo + j) % max) * stride;
    for (let i = 0; i < stride; i += 3) {
      let r = 0, g = 0, b = 0;
      for (let j = 0; j < count; j++) {
        const pos = offsets[j] + i, k = weights[base + j];
        r += ring[pos] * k;
        g += ring[pos + 1] * k;
        b += ring[pos + 2] * k;
      }
      out[dst++] = Math.max(0, Math.min(255, Math.round(r)));
      out[dst++] = Math.max(0, Math.min(255, Math.round(g)));
      out[dst++] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }
  return out;
}

// The common case is one sample per pixel. Preserve the exact projection,
// interpolation and rounding order. Larger crops use the shared supersampler.
export function sampleStrip(rgba, w, h, m, x0, x1, y0, y1, outH = REC_H) {
  const left = x0 * CARD_W, right = x1 * CARD_W;
  const top = y0 * CARD_H, bottom = Math.min(.99, y1) * CARD_H;
  const outW = Math.max(16, Math.round((right - left) * outH / (bottom - top)));
  const sx = (right - left) / outW, sy = (bottom - top) / outH;
  const cx = (left + right) / 2, cy = (top + bottom) / 2;
  const px = (x, y) => (m[0] * x + m[1] * y + m[2]) / (m[6] * x + m[7] * y + 1);
  const py = (x, y) => (m[3] * x + m[4] * y + m[5]) / (m[6] * x + m[7] * y + 1);
  const ax = px(cx, cy), ay = py(cx, cy);
  const scale = (x, y) => Math.hypot(px(x, y) - ax, py(x, y) - ay);
  const density = Math.max(scale(cx + 1, cy), scale(cx, cy + 1)) * Math.max(sx, sy);
  if (!(density < 1.5)) return supersampledStrip(rgba, w, h, m, x0, x1, y0, y1, outH);

  const data = new Uint8Array(outW * outH * 3);
  const lo = [255, 255, 255], hi = [0, 0, 0];
  let dst = 0;
  for (let row = 0; row < outH; row++) {
    const y = top + (row + .5) * sy;
    const dy = m[7] * y, xy = m[1] * y, yy = m[4] * y;
    for (let col = 0; col < outW; col++) {
      const x = left + (col + .5) * sx;
      const den = m[6] * x + dy + 1;
      const u = Math.max(0, Math.min(w - 1, (m[0] * x + xy + m[2]) / den - .5));
      const v = Math.max(0, Math.min(h - 1, (m[3] * x + yy + m[5]) / den - .5));
      const ix = u | 0, iy = v | 0, fx = u - ix, fy = v - iy;
      const a = (iy * w + ix) * 4, b = ix + 1 < w ? a + 4 : a;
      const stride = iy + 1 < h ? w * 4 : 0;
      for (let c = 0; c < 3; c++) {
        data[dst] = (rgba[a + c] * (1 - fx) + rgba[b + c] * fx) * (1 - fy)
          + (rgba[a + stride + c] * (1 - fx) + rgba[b + stride + c] * fx) * fy + .5;
        const value = data[dst++];
        if (value < lo[c]) lo[c] = value;
        if (value > hi[c]) hi[c] = value;
      }
    }
  }
  // Range and autocontrast use the same per-channel extrema. Round each
  // possible byte just once rather than repeating the stretch per pixel.
  const lut = new Uint8Array(256);
  let range = 0;
  for (let c = 0; c < 3; c++) {
    const delta = hi[c] - lo[c];
    if (!delta) continue;
    range = Math.max(range, delta);
    const factor = 255 / delta;
    for (let v = lo[c]; v <= hi[c]; v++) lut[v] = Math.round((v - lo[c]) * factor);
    for (let i = c; i < data.length; i += 3) data[i] = lut[data[i]];
  }
  return { data, w: outW, h: outH, range };
}
