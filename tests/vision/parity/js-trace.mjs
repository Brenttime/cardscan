// Test-only driver: run the JavaScript control detector over a raw RGBA frame
// and dump EVERY intermediate stage (pyramid, per-direction traces, inspected
// line count, selected candidates) as JSON, matching the field names of the
// Rust `parity-dump` harness. The donor file is read-only, so its internals
// are exposed by re-exporting from a temporary copy — the algorithms executed
// are the donor's own bytes, never a reimplementation.
//
//   node js-trace.mjs <rgba> <width> <height> > js-trace.json
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const donorPath = join(here, '../../../frontend/src/scanlab/regions.mjs');
const donor = readFileSync(donorPath, 'utf8');
// No imports exist in the donor (verified), so a copy elsewhere still runs the
// exact same module body.
const augmented = `${donor}\nexport { reduce, trace, inspect, faces, select, box, overlaps, cross, support };\n`;
const dir = mkdtempSync(join(tmpdir(), 'cardscan-parity-'));
const modulePath = join(dir, 'regions-internal.mjs');
writeFileSync(modulePath, augmented);
const mod = await import(modulePath);

const [rgbaPath, wStr, hStr] = process.argv.slice(2);
if (!rgbaPath || !wStr || !hStr) {
  console.error('usage: node js-trace.mjs <rgba> <width> <height>');
  process.exit(2);
}
const width = Number(wStr);
const height = Number(hStr);
const data = new Uint8Array(readFileSync(rgbaPath));
if (data.length !== width * height * 4) {
  console.error(`expected ${width * height * 4} bytes, got ${data.length}`);
  process.exit(2);
}
const frame = { data, width, height };
const level = mod.reduce(frame);
const traces = {
  vf: mod.trace(level, true, false),
  hf: mod.trace(level, false, false),
  vr: mod.trace(level, true, true),
  hr: mod.trace(level, false, true),
};
const inspected = mod.inspect(level);
const selected = mod.select(level);
const out = {
  step: level.step,
  w: level.w,
  h: level.h,
  pixels: Array.from(level.pixels),
  traces: {
    ...traces,
    inspect_count: inspected.lines.length,
  },
  selected: selected.map((s) => ({
    score: s.score,
    rotated: s.rotated,
    bounds: s.bounds,
    quad: s.quad,
  })),
};
console.log(JSON.stringify(out));
