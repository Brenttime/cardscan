// WASM CPU scheduling sweep. One configuration per process so WASM high
// water and thread pool aren't inherited. Synthetic inputs; not a scan time.
// SCAN_REC=... node experiments/r6-runtime/ort.mjs threads chunk width [fold] [arena] [pattern]
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { withWinners } from '../../frontend/src/scanlab/recognizer.mjs';

const require = createRequire(new URL('../../frontend/package.json', import.meta.url));
const ort = require('onnxruntime-web/wasm');
const [threads, chunk, width, fold = +(threads === 4), arena = 0, pattern = 0] = process.argv.slice(2).map(Number);
if (![threads, chunk, width].every(n => Number.isInteger(n) && n > 0)) throw new Error('expected threads chunk width');
ort.env.wasm.numThreads = threads;
const weights = new Uint8Array(readFileSync(process.env.SCAN_REC));
const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all', enableCpuMemArena: !!arena, enableMemPattern: !!pattern };
const session = await ort.InferenceSession.create(withWinners(weights, !!fold), opts);
const stride = 3 * 48 * width;
const data = Float32Array.from({ length: 36 * stride }, (_, i) => (i * 547 % 251) / 125 - 1);
async function pass(n) {
  const hash = createHash('sha256');
  for (let i = 0; i < data.length; i += n * stride) {
    const input = data.subarray(i, i + n * stride);
    const tensor = new ort.Tensor('float32', input, [input.length / stride, 3, 48, width]);
    const result = await session.run({ [session.inputNames[0]]: tensor });
    tensor.dispose();
    const { scanlab_probability: probs, scanlab_class: ids } = result;
    const steps = probs.dims[1];
    for (let j = 0; j < probs.data.length; j += steps) {
      hash.update(probs.data.subarray(j, j + steps));
      hash.update(ids.data.subarray(j, j + steps));
    }
    for (const t of Object.values(result)) t.dispose();
  }
  return hash.digest('hex');
}
try {
  const runs = [];
  for (let i = 0; i < 3; ++i) {
    const start = performance.now();
    const digest = await pass(chunk);
    runs.push({ ms: Math.round(performance.now() - start), digest, peakKiB: process.resourceUsage().maxRSS });
  }
  console.log(JSON.stringify({ threads, chunk, width, fold, arena, pattern, runs }));
} finally {
  await session.release();
}
