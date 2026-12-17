// Bitwise comparison of CPU CTC winners across worker thread pools. Spawn
// separately: ort.env.wasm.numThreads only takes effect before initialization.
// SCAN_REC=... node experiments/r6-runtime/shapes.mjs 4 6
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runSceneBatch, withWinners } from '../../frontend/src/scanlab/recognizer.mjs';
import { cpuSession } from '../../frontend/src/scanlab/runtime.mjs';

const require = createRequire(new URL('../../frontend/package.json', import.meta.url));
const small = [320, 400, 401, 442, 447].flatMap(width =>
  [1, 2, 3, 4, 5, 6, 7, 8, 9].map(batch => [batch, width]));
const shapes = [...small, [12,400], [13,413],
  [18,512], [24,320], [24,400], [24,442], [24,447], [24,640]];

async function infer(threads, split) {
  const ort = require('onnxruntime-web/wasm');
  ort.env.wasm.numThreads = threads;
  const bytes = new Uint8Array(readFileSync(process.env.SCAN_REC));
  const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const session = await ort.InferenceSession.create(withWinners(bytes, true), opts);
  const cpu = cpuSession(session);
  const results = [];
  try {
    for (const [batch, width] of shapes) {
      const data = Float32Array.from({ length: batch * 144 * width }, (_, i) => (i * 547 % 251) / 125 - 1);
      const input = new ort.Tensor('float32', data, [batch, 3, 48, width]);
      const feeds = { [cpu.inputNames[0]]: input };
      const out = split ? await runSceneBatch(ort, cpu, feeds) : await cpu.run(feeds);
      const hash = key => createHash('sha256').update(out[key].data).digest('hex');
      results.push({ batch, width, classes: hash('scanlab_class'), probabilities: hash('scanlab_probability') });
    }
  } finally { await session.release(); }
  console.log(JSON.stringify(results));
}

function run(threads, split) {
  const p = spawnSync(process.execPath, [process.argv[1], 'infer', threads, split], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}

if (process.argv[2] === 'infer') {
  await infer(Number(process.argv[3]), process.argv[4] === 'true');
} else {
  const baseline = run(4, false);
  for (const threads of process.argv.slice(2)) {
    const candidate = run(threads, true);
    const mismatches = candidate.filter((result, i) => JSON.stringify(result) !== JSON.stringify(baseline[i]));
    if (mismatches.length) {
      console.error(`${threads} threads: differences at`, mismatches.map(({batch, width}) => `${batch}x${width}`));
      process.exitCode = 1;
      continue;
    }
    console.log(`All ${shapes.length} shapes exact at ${threads} threads`);
  }
}
