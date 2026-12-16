// Test-only driver: run the JavaScript geometry detector over the same raw
// RGBA frame the Rust harness consumes, and print the quads it finds so the
// two implementations can be compared on identical pixels.
import { readFileSync } from "node:fs";
import { detect } from "../../../frontend/src/scanlab/regions.mjs";

const [rgbaPath, wStr, hStr] = process.argv.slice(2);
if (!rgbaPath || !wStr || !hStr) {
  console.error("usage: node run-js.mjs <rgba> <width> <height>");
  process.exit(2);
}
const width = Number(wStr);
const height = Number(hStr);
const data = new Uint8Array(readFileSync(rgbaPath));
if (data.length !== width * height * 4) {
  console.error(`expected ${width * height * 4} bytes, got ${data.length}`);
  process.exit(2);
}
const regions = detect({ data, width, height });
const out = {
  width,
  height,
  region_count: regions.length,
  regions: regions.map((r) => ({
    quad: r.quad.map((p) => ({ x: +p.x.toFixed(2), y: +p.y.toFixed(2) })),
    bounds: {
      x: +r.bounds.x.toFixed(2),
      y: +r.bounds.y.toFixed(2),
      w: +r.bounds.w.toFixed(2),
      h: +r.bounds.h.toFixed(2),
    },
    score: +r.score.toFixed(4),
    rotated: r.rotated,
  })),
};
console.log(JSON.stringify(out));
