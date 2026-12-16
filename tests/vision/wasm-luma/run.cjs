#!/usr/bin/env node
// Lane-A wasm execution driver (test tooling).
//
// Instantiates the harness .wasm in Node and verifies that BOTH the scalar and
// vectorized luma kernels are byte-identical to an independent JavaScript
// reference across odd widths, padded strides, ragged tails and colour
// extremes. Run with the wasm produced for either the plain or +simd128 target;
// the same battery must pass for both.
//
// Usage: node run.cjs <path-to-.wasm> [label]

const fs = require("node:fs");

const wasmPath = process.argv[2];
const label = process.argv[3] || "wasm";
if (!wasmPath || !fs.existsSync(wasmPath)) {
  console.error(`usage: node run.cjs <path-to-.wasm> [label]; got ${wasmPath}`);
  process.exit(2);
}

// Independent scalar reference: the ITU-R BT.601 integer luma, clamped.
function lumaRef(r, g, b) {
  const v = (r * 19595 + g * 38470 + b * 7471 + 0x8000) >> 16;
  return v > 255 ? 255 : v;
}

const bytes = fs.readFileSync(wasmPath);
const wasmModule = new WebAssembly.Module(bytes);

// Case battery: [w, h, stridePad, mode]. Covers odd widths, the 16-pixel
// padded stride of the identity fixture, ragged tails and colour extremes.
const CASES = [
  [1, 1, 0, 0], [3, 2, 0, 0], [5, 5, 13, 1], [15, 9, 0, 2],
  [17, 3, 7, 0], [63, 17, 0, 1], [65, 33, 5, 2], [129, 7, 0, 0],
  [257, 131, 0, 0], [9, 5, 9 * 4 + 13, 1], [127, 1, 0, 2], [640, 3, 37, 1],
];

const {
  setup_case, input_len, output_len, input_byte, scalar_byte, vectorized_byte,
} = new WebAssembly.Instance(wasmModule, { env: {} }).exports;

let failures = 0;
let checks = 0;
for (const [w, h, pad, mode] of CASES) {
  const stride = w * 4 + pad;
  const rc = setup_case(w, h, pad, mode);
  if (rc !== 0) {
    console.error(`FAIL setup ${w}x${h} pad=${pad} mode=${mode}: setup_case=${rc}`);
    failures += 1;
    continue;
  }
  const inLen = input_len();
  const outLen = output_len();
  if (inLen !== stride * h || outLen !== w * h) {
    console.error(`FAIL lengths ${w}x${h}: input=${inLen} (want ${stride * h}) output=${outLen} (want ${w * h})`);
    failures += 1;
    continue;
  }
  const input = new Uint8Array(inLen);
  const scalar = new Uint8Array(outLen);
  const vectorized = new Uint8Array(outLen);
  for (let i = 0; i < inLen; i += 1) input[i] = input_byte(i);
  for (let i = 0; i < outLen; i += 1) {
    scalar[i] = scalar_byte(i);
    vectorized[i] = vectorized_byte(i);
  }
  let caseFail = 0;
  for (let y = 0; y < h && caseFail < 5; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = y * stride + x * 4;
      const ref = lumaRef(input[o], input[o + 1], input[o + 2]);
      const idx = y * w + x;
      checks += 1;
      if (scalar[idx] !== ref) {
        console.error(`FAIL scalar ${w}x${h} (${x},${y}): got ${scalar[idx]} want ${ref}`);
        caseFail += 1;
      } else if (vectorized[idx] !== ref) {
        console.error(`FAIL vectorized ${w}x${h} (${x},${y}): got ${vectorized[idx]} want ${ref}`);
        caseFail += 1;
      }
    }
  }
  if (caseFail > 0) failures += 1;
}

if (failures === 0) {
  console.log(`OK ${label}: ${CASES.length} cases, ${checks} pixel checks, scalar+vectorized == JS reference`);
  process.exit(0);
}
console.error(`NOT OK ${label}: ${failures} failing case(s)`);
process.exit(1);
