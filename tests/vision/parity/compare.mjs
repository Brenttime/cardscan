// Compare the JavaScript control's detector stages against the Rust port's
// dump on identical pixels. Exact where both sides compute the same values
// (pyramid pixels, line endpoints), float64-tolerant where the two runtimes
// may differ by an ulp (line fits, intersection scores). Any structural
// mismatch (different counts, different endpoints, a candidate crossing a
// threshold differently) is a hard failure with the first divergence reported.
//
//   node compare.mjs <js-trace.json> <rust-dump.json>
import { readFileSync } from 'node:fs';

const [jsPath, rustPath] = process.argv.slice(2);
if (!jsPath || !rustPath) {
  console.error('usage: node compare.mjs <js.json> <rust.json>');
  process.exit(2);
}
const js = JSON.parse(readFileSync(jsPath, 'utf8'));
const rust = JSON.parse(readFileSync(rustPath, 'utf8'));

const failures = [];
const note = (msg) => failures.push(msg);
const relTol = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const eq = (a, b) => a === b;

// --- pyramid ---
if (!eq(js.step, rust.step)) note(`reduce.step js=${js.step} rust=${rust.step}`);
if (!eq(js.w, rust.w)) note(`reduce.w js=${js.w} rust=${rust.w}`);
if (!eq(js.h, rust.h)) note(`reduce.h js=${js.h} rust=${rust.h}`);
if (js.pixels.length !== rust.pixels.length) {
  note(`reduce.pixels length js=${js.pixels.length} rust=${rust.pixels.length}`);
} else {
  for (let i = 0; i < js.pixels.length; i += 1) {
    if (js.pixels[i] !== rust.pixels[i]) {
      const x = i % js.w;
      const y = Math.floor(i / js.w);
      note(`reduce.pixels first divergence at (x=${x}, y=${y}): js=${js.pixels[i]} rust=${rust.pixels[i]}`);
      break;
    }
  }
}

// --- traces ---
for (const dir of ['vf', 'hf', 'vr', 'hr']) {
  const a = js.traces[dir];
  const b = rust.traces[dir];
  if (a.length !== b.length) {
    note(`trace.${dir} line count js=${a.length} rust=${b.length}`);
    continue;
  }
  for (let i = 0; i < a.length; i += 1) {
    const l = a[i];
    const r = b[i];
    if (!eq(l.start, r.start) || !eq(l.end, r.end)) {
      note(`trace.${dir}[${i}] endpoints js=(${l.start},${l.end}) rust=(${r.start},${r.end})`);
    }
    if (eq(l.vertical, r.vertical) === false) {
      note(`trace.${dir}[${i}] vertical js=${l.vertical} rust=${r.vertical}`);
    }
    if (!relTol(l.s, r.s)) note(`trace.${dir}[${i}] s js=${l.s} rust=${r.s}`);
    if (!relTol(l.b, r.b)) note(`trace.${dir}[${i}] b js=${l.b} rust=${r.b}`);
    if (!relTol(l.length, r.length)) note(`trace.${dir}[${i}] length js=${l.length} rust=${r.length}`);
  }
}
if (!eq(js.traces.inspect_count, rust.traces.inspect_count)) {
  note(`inspect count js=${js.traces.inspect_count} rust=${rust.traces.inspect_count}`);
}

// --- selected candidates ---
if (js.selected.length !== rust.selected.length) {
  note(`selected count js=${js.selected.length} rust=${rust.selected.length}`);
} else {
  for (let i = 0; i < js.selected.length; i += 1) {
    const a = js.selected[i];
    const b = rust.selected[i];
    if (!eq(a.rotated, b.rotated)) note(`selected[${i}] rotated js=${a.rotated} rust=${b.rotated}`);
    if (!relTol(a.score, b.score)) note(`selected[${i}] score js=${a.score} rust=${b.score}`);
    for (const k of ['x', 'y', 'w', 'h']) {
      if (!relTol(a.bounds[k], b.bounds[k])) {
        note(`selected[${i}] bounds.${k} js=${a.bounds[k]} rust=${b.bounds[k]}`);
      }
    }
    for (let c = 0; c < 4; c += 1) {
      if (!relTol(a.quad[c].x, b.quad[c].x)) {
        note(`selected[${i}] quad[${c}].x js=${a.quad[c].x} rust=${b.quad[c].x}`);
      }
      if (!relTol(a.quad[c].y, b.quad[c].y)) {
        note(`selected[${i}] quad[${c}].y js=${a.quad[c].y} rust=${b.quad[c].y}`);
      }
    }
  }
}

if (failures.length === 0) {
  console.log(JSON.stringify({ pass: true, failures: 0 }));
} else {
  console.log(JSON.stringify({ pass: false, failures: failures.length, first: failures.slice(0, 10) }, null, 2));
  process.exit(1);
}
