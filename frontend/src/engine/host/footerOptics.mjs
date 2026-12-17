import { CARD_W, CARD_H, cardToFrame } from '../../../../shared/clientScan/imaging.mjs';

const luma = (rgb, i) => .299 * rgb[i] + .587 * rgb[i + 1] + .114 * rgb[i + 2];

function stretch(gray, invert, gamma = 1) {
  let low = Infinity, high = -Infinity;
  for (const value of gray) {
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  if (!(high - low >= 16)) return null;
  const out = new Uint8ClampedArray(gray.length * 3);
  for (let i = 0; i < gray.length; i++) {
    const level = (gray[i] - low) / (high - low);
    const value = 255 * (invert ? 1 - level : level) ** gamma;
    out[3 * i] = out[3 * i + 1] = out[3 * i + 2] = value;
  }
  return out;
}

// Truncated symmetric Wiener filter. Integrate H/(H² + noise) for Gaussian
// blur H once per axis. Regularization keeps the gain bounded even near Nyquist.
const RADIUS = 14;
function kernel(sigma) {
  const taps = new Float64Array(RADIUS + 1);
  const samples = 100;
  for (let i = 0; i < samples; i++) {
    const omega = i * Math.PI / samples;
    const h = Math.exp(-.5 * (sigma * omega) ** 2);
    const gain = h / (h * h + .02);
    for (let j = 0; j <= RADIUS; j++) taps[j] += gain * Math.cos(j * omega) / samples;
  }
  return taps;
}

// On the 48px recognition grid, the fine horizontal strokes of the numbers
// need more separation than the vertical stems. Never cross a strip boundary.
const horizontal = kernel(2.5), vertical = kernel(5.5);
export function restoreDigits(rgb, w, h) {
  const gray = new Float32Array(w * h), temp = new Float32Array(w * h);
  for (let i = 0; i < gray.length; i++) gray[i] = luma(rgb, i * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -RADIUS; k <= RADIUS; k++) {
        sum += gray[y * w + Math.min(w - 1, Math.max(0, x + k))] * horizontal[Math.abs(k)];
      }
      temp[y * w + x] = sum;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -RADIUS; k <= RADIUS; k++) {
        sum += temp[Math.min(h - 1, Math.max(0, y + k)) * w + x] * vertical[Math.abs(k)];
      }
      gray[y * w + x] = sum;
    }
  }
  return stretch(gray, false) ?? rgb;
}

// Cubic convolution on source texels, before quantization. The sharper axis
// separates neighboring letters; the other uses Catmull-Rom interpolation.
function weight(x, a) {
  return x < 1 ? ((a + 2) * x - (a + 3)) * x * x + 1
    : ((a * x - 5 * a) * x + 8 * a) * x - 4 * a;
}

/** Only for an already validated band. Decline if even a kernel tap clips. */
export function cubicSetLine(frame, quad, rect, w, h, lightInk) {
  if (frame.data.length < frame.width * frame.height * 4) return null;
  const [left, right, top, bottom] = rect;
  const vertical = Math.abs(quad[2].y - quad[3].y) > Math.abs(quad[2].x - quad[3].x);
  const m = cardToFrame(quad);
  const gray = new Float32Array(w * h);
  for (let j = 0; j < h; j++) {
    const v = (top + (bottom - top) * (j + .5) / h) * CARD_H;
    for (let i = 0; i < w; i++) {
      const u = (left + (right - left) * (i + .5) / w) * CARD_W;
      const den = m[6] * u + m[7] * v + 1;
      const x = (m[0] * u + m[1] * v + m[2]) / den - .5;
      const y = (m[3] * u + m[4] * v + m[5]) / den - .5;
      if (!(x >= 1 && y >= 1 && x < frame.width - 2 && y < frame.height - 2)) return null;
      let value = 0;
      for (let sy = Math.floor(y) - 1; sy <= Math.floor(y) + 2; sy++) {
        const wy = weight(Math.abs(sy - y), vertical ? -2 : -.5);
        for (let sx = Math.floor(x) - 1; sx <= Math.floor(x) + 2; sx++) {
          const wx = weight(Math.abs(sx - x), vertical ? -.5 : -2);
          value += wx * wy * luma(frame.data, (sy * frame.width + sx) * 4);
        }
      }
      gray[j * w + i] = value;
    }
  }
  // Darken the antialiased strokes without clipping the background.
  return stretch(gray, lightInk, 1.5);
}

/** Neutralize color fringes and soften the sampler's full-range stretch. */
export function normalizeSetLine(rgb, lightInk) {
  const result = new Uint8ClampedArray(rgb.length);
  for (let i = 0; i < rgb.length; i += 3) {
    const gray = 127.5 + (luma(rgb, i) - 127.5) * (lightInk ? -.7 : .7);
    result[i] = result[i + 1] = result[i + 2] = gray;
  }
  return result;
}

/** No new requests: process only the current, already validated band. */
export function footerPixels(frame, { layout, setLine }, request, strip, rgb) {
  const original = { data: rgb, source: 'bridge-sample' };
  if (!setLine || request.treatment !== 'footer') return original;
  const { width, height } = strip;
  if (layout === 'stack' && request.kind === 'set') {
    const data = cubicSetLine(frame, request.quad, request.rect, width, height, setLine.lightInk);
    return data ? { data, source: 'footer-cubic' } : original;
  }
  if (layout === 'stack' && request.kind === 'collector') {
    return { data: restoreDigits(rgb, width, height), source: 'bridge-sample' };
  }
  if (layout === 'inset' && request.kind === 'set') {
    return { data: normalizeSetLine(rgb, setLine.lightInk), source: 'bridge-sample' };
  }
  return original;
}
