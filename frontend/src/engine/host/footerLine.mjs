import { CARD_H, CARD_W, cardToFrame, sampleStrip } from '../../../../shared/clientScan/imaging.mjs';

// Compare the middle of each column with its own background. The sign of
// that difference across the line tells us which way to read the contrast.
function profile({ data, w, h }) {
  const green = (x, y) => data[3 * (y * w + x) + 1];
  const contrast = (x, y) => green(x, y) - (green(x, 0) + green(x, h - 1)) / 2;
  const ink = new Float32Array(w);
  let signed = 0;
  for (let x = 0; x < w; x++) {
    for (let y = h / 4; y < 3 * h / 4; y++) ink[x] += contrast(x, y);
    ink[x] /= h / 2;
    signed += ink[x];
  }
  const sign = signed > 0 ? 1 : -1;
  for (let x = 0; x < w; x++) ink[x] *= sign;
  return { ink, sign, contrast };
}

/**
 * Locate the set + language line in upright card fractions. A probe only:
 * the bridge must still cut and validate each requested band individually.
 * The two rows' spacing supplies the scale even on a rotated card.
 */
export function fitSetLine({ data, width, height }, quad, rows) {
  const pitch = rows.set - rows.collector;
  // imprintRows uses a rounded 1.9% pitch. Don't run a clamping geometry
  // probe on a partial card, or enlarge an implausibly small interval.
  if (!(pitch >= .016 && pitch <= .022) || data.length < width * height * 4) return null;
  if (quad.some(({ x, y }) => !(x >= 0 && x <= width && y >= 0 && y <= height))) return null;
  const start = .03, end = .24;
  const top = rows.set - pitch / 2;
  if (!(top >= 0 && top + pitch <= .99)) return null;
  const probe = sampleStrip(data, width, height, cardToFrame(quad), start, end, top, top + pitch, 32);
  if (probe.range < 32) return null;
  const { w, h } = probe;
  const { ink, sign, contrast } = profile(probe);
  const threshold = Math.max(24, Math.max(...ink) * .22);
  const first = ink.findIndex(v => v > threshold);
  if (first < 0 || first > w / 3) return null;

  // The set, separator and language occupy about four row pitches. Require
  // ink at the far end, then a clear gutter before the artist credit.
  let right = first + 4 * h;
  if (right >= w || ink[right] <= threshold) return null;
  while (right < w && ink[right] > threshold) right++;
  let next = right;
  while (next < w && ink[next] <= threshold) next++;
  if (next === w || next - right < h / 5) return null;

  // Endpoints alone can be two unrelated marks. Require ink across the span.
  let occupied = 0, weight = 0, moment = 0;
  for (let x = first; x < right; x++) {
    if (ink[x] > threshold) occupied++;
    for (let y = 0; y < h; y++) {
      const value = Math.max(0, sign * contrast(x, y) - threshold);
      moment += value * (y + .5);
      weight += value;
    }
  }
  if (!weight || occupied < (right - first) / 2) return null;
  const unit = (end - start) / w;
  return {
    left: start + (first - h / 2) * unit,
    right: start + (right + next) / 2 * unit,
    center: top + pitch * moment / (weight * h),
    lightInk: sign > 0,
  };
}

/** Return two distinct cuts per role, never changing which row a role reads. */
export function footerRect(layout, rows, line, kind, alternate) {
  const isSet = kind === 'set';
  if (line && layout === 'stack') {
    const { left, right, center } = line;
    const pitch = rows.set - rows.collector;
    const step = pitch * CARD_H / CARD_W;
    const margin = alternate ? step / 8 : 0;
    if (isSet) return [left + margin, right, center - .012, center + .012];
    // From the half-pitch left gutter, skip the rarity mark and leave
    // space after the last digit. Transfer only the baseline correction.
    const y = center - pitch;
    return [left + 1.5 * step - margin, right - .4 * step - margin, y - .011, y + .011];
  }
  if (line && layout === 'inset' && isSet) {
    const margin = alternate ? (rows.set - rows.collector) / 3 : 0;
    return [line.left - margin, line.right, line.center - .011, line.center + .011];
  }

  // Original row-only bands for standard faces and inconclusive probes.
  const y = rows[kind];
  const pad = alternate ? .011 : .010;
  const shift = layout === 'inset' ? .025 : 0;
  return [(isSet ? .038 : .076) + shift, (isSet ? .196 : .175) + shift, y - pad, y + pad];
}
