// Geometry only. Work on an isotropic luma pyramid level rather than the
// stretched detector input. A line can belong to either polarity of border
// (black frame, white paper, transparent sleeve or inset artwork).
function reduce({ data, width, height }) {
  const step = Math.max(1, Math.round(Math.max(width, height) / 1152));
  const w = Math.floor(width / step),
    h = Math.floor(height / step);
  const pixels = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const k = 4 * (y * width + x) * step;
      let sum = 0;
      for (let j = 0; j < step; j++) {
        for (let i = 0, p = k + j * width * 4; i < step; i++, p += 4) {
          sum += data[p] + 2 * data[p + 1] + data[p + 2];
        }
      }
      pixels[y * w + x] = sum / (4 * step * step);
    }
  }
  return { pixels, w, h, step };
}

// Follow local gradient maxima in both scan directions. Keep a track
// through small gaps but break on drift from the accumulated line fit.
function trace({ pixels, w, h, step }, vertical, reverse = false) {
  const n = vertical ? w : h,
    rows = vertical ? h : w;
  const dx = vertical ? 1 : w,
    dy = vertical ? w : 1;
  const lines = [],
    peaks = new Int16Array(n);
  const min = Math.max(30, Math.round(126 / step));
  let active = [];
  function finish(l) {
    const length = (l.end - l.start + 1) * Math.sqrt(1 + l.s * l.s);
    const density = l.count / (l.end - l.start + 1);
    if (length >= min && density >= 0.64 && Math.abs(l.s) < 1.1) {
      if (reverse) {
        l.b += (l.end - l.start) * l.s;
        l.s = -l.s;
        [l.start, l.end] = [rows - 1 - l.end, rows - 1 - l.start];
      }
      lines.push({ start: l.start, end: l.end, s: l.s, b: l.b, length, vertical });
    }
  }
  for (let y = 1; y < rows - 1; y++) {
    let a = 0,
      b = 0;
    for (let x = 1, k = (reverse ? rows - 1 - y : y) * dy + dx; x < n - 1; x++, k += dx) {
      const g = pixels[k + dx] - pixels[k - dx];
      peaks[x - 1] = Math.abs(b) >= 12 && Math.abs(b) >= Math.abs(a) && Math.abs(b) > Math.abs(g) ? b : 0;
      a = b;
      b = g;
    }
    let keep = 0;
    for (let i = 0; i < active.length; i++) {
      const l = active[i],
        t = y - l.start,
        pred = l.b + l.s * t;
      let best = 0,
        p;
      for (let x = Math.ceil(pred - 1.85); x <= pred + 1.85; x++) {
        if (x < 1 || x >= n - 2) continue;
        const strength = peaks[x] * l.sign;
        if (strength > 0) {
          const score = Math.min(40, strength) + 20 - 14 * Math.abs(pred - x);
          if (score > best) {
            best = score;
            p = x;
          }
        }
      }
      if (best) {
        peaks[p] = 0;
        l.end = y;
        l.count++;
        l.tt += t * t;
        l.tx += t * p;
        l.x += p;
        l.t += t;
        l.s = (l.tx * l.count - l.t * l.x) / (l.tt * l.count - l.t * l.t);
        l.b = (l.x - l.t * l.s) / l.count;
      }
      if (y - l.end > (l.count >= 10 ? 6 : 2)) finish(l);
      else active[keep++] = l;
    }
    active.length = keep;
    for (let x = 1; x < n - 2; x++) {
      if (peaks[x])
        active.push({ start: y, end: y, count: 1, sign: Math.sign(peaks[x]), tt: 0, tx: 0, x, t: 0, s: 0, b: x });
    }
  }
  active.forEach(finish);
  return lines;
}

function inspect(level) {
  const lines = [
    ...trace(level, true),
    ...trace(level, false),
    ...trace(level, true, true),
    ...trace(level, false, true),
  ].sort((a, b) => b.length - a.length);
  return { ...level, lines };
}

function cross(v, h) {
  const x = (v.b + v.s * (h.b - h.start * h.s - v.start)) / (1 - v.s * h.s);
  return { x, y: h.b + (x - h.start) * h.s };
}

// A line found only on the inner white title frame can be shorter than
// the card; prefer complete borders with corners near the line endpoints.
function support(l, a, b) {
  const len = b - a;
  const overlap = Math.min(b, l.end) - Math.max(a, l.start);
  return overlap / Math.max(len, l.end - l.start);
}

function faces(level) {
  const { lines, w, h } = level;
  // Bidirectional traces often recover the same edge twice. Remove
  // subpixel duplicates before pairing; cap clutter per axis.
  const vs = [],
    hs = [];
  for (const l of lines) {
    const axis = l.vertical ? vs : hs;
    if (
      axis.length === 112 ||
      axis.some(
        (k) =>
          Math.abs(k.s - l.s) * l.length < 1.2 &&
          Math.abs(k.start - l.start) < 5 &&
          Math.abs(k.end - l.end) < 5 &&
          Math.abs(k.b + (l.start - k.start) * k.s - l.b) < 0.8
      )
    )
      continue;
    axis.push(l);
  }
  const out = [];
  for (const left of vs)
    for (const right of vs) {
      if (Math.abs(left.s - right.s) > 0.09) continue;
      if (
        Math.min(left.end, right.end) - Math.max(left.start, right.start) <
        0.38 * Math.max(left.length, right.length)
      )
        continue;
      const mid = (left.start + left.end + right.start + right.end) / 4;
      const span =
        (right.b + (mid - right.start) * right.s - left.b - (mid - left.start) * left.s) / Math.hypot(1, left.s);
      const height = Math.max(left.length, right.length);
      if (span < 0.58 * height || span > 1.78 * height) continue;
      const edges = [];
      for (const l of hs) {
        if (l.length < span * 0.5 || l.length > span * 1.5 || Math.abs(l.s + (left.s + right.s) / 2) > 0.13)
          continue;
        const a = cross(left, l),
          b = cross(right, l);
        if (a.x < 0 || b.x > w || Math.min(a.y, b.y) < 0 || Math.max(a.y, b.y) > h) continue;
        const fit = support(l, a.x, b.x);
        if (fit > 0.56) edges.push({ a, b, l, fit });
      }
      // For a given pair of sides, nearby double borders do not
      // need to materialize thousands of near-identical quads.
      let winner = null;
      for (const t of edges)
        for (const u of edges) {
          if (Math.abs(t.l.s - u.l.s) > 0.09 || t.a.y >= u.a.y) continue;
          const v1 = support(left, t.a.y, u.a.y),
            v2 = support(right, t.b.y, u.b.y);
          if (Math.min(v1, v2) < 0.57) continue;
          const tall = ((u.a.y - t.a.y + u.b.y - t.b.y) * Math.hypot(1, left.s)) / 2;
          const ratio = Math.min(span, tall) / Math.max(span, tall);
          if (ratio < 0.63 || ratio > 0.8) continue;
          const square = Math.abs(left.s + right.s + t.l.s + u.l.s) / 4;
          const skew = Math.abs(left.s - right.s) + Math.abs(t.l.s - u.l.s);
          // Reward support and near-parallel edges. Prefer an outer frame
          // over a smaller inner panel, with diminishing returns for size.
          const score =
            v1 +
            v2 +
            t.fit +
            u.fit -
            9 * Math.abs(ratio - 0.716) -
            10 * square -
            9 * skew +
            Math.min(tall + span, 405) / 166 +
            Math.min(tall + span, 850) / 625;
          if (score >= 4.05 && (!winner || winner.score < score)) winner = { t, u, score };
        }
      if (winner) {
        const { t, u, score } = winner;
        const quad = [t.a, t.b, u.b, u.a].map((p) => ({
          x: (p.x + 0.5) * level.step,
          y: (p.y + 0.5) * level.step,
        }));
        out.push({ quad, score });
      }
    }
  return out.sort((a, b) => b.score - a.score);
}

function box(q) {
  const xs = q.map((p) => p.x),
    ys = q.map((p) => p.y);
  const x = Math.min(...xs),
    y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function overlaps(a, b) {
  const x = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const y = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return x > 0 && y > 0 && x * y > 0.56 * Math.min(a.w * a.h, b.w * b.h);
}

function select(level) {
  const found = [];
  for (const { quad, score } of faces(inspect(level))) {
    const bounds = box(quad);
    if (found.some((r) => overlaps(r.bounds, bounds))) continue;
    const rotated = bounds.w > bounds.h;
    found.push({ quad: rotated ? [quad[3], ...quad.slice(0, 3)] : quad, bounds, score, rotated });
    if (found.length === 12) break;
  }
  return found;
}

export function detect(frame) {
  return select(reduce(frame));
}

// Exact memoization of geometry only. In particular, a static stream (or
// a camera slower than Auto) shouldn't have to re-trace a million pixels
// for every job. Keep just one luma level; OCR always sees the new RGBA.
export function detector() {
  let previous, regions;
  return (frame) => {
    const level = reduce(frame);
    if (
      !previous ||
      level.step !== previous.step ||
      level.w !== previous.w ||
      level.h !== previous.h ||
      !equal(level.pixels, previous.pixels)
    ) {
      regions = select(level);
      previous = level;
    }
    return regions;
  };
}

function equal(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
