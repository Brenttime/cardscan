import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compactPrediction, withWinners } from './recognizer.mjs';
import { fields } from './pointwise.mjs';
import { ctcDecode } from '../../../shared/clientScan/text.mjs';

test('compact CTC retains blank runs, confidence and distinct classes with identical glyphs', () => {
  const dict = ['', 'a', 'b', 'a', 'c'];
  const ids = [3, 3, 0, 3, 1, 2, 2, 2, 0, 0, 0, 0];
  const values = Float32Array.from(ids, (_, i) => (i + 1) / 13);
  const full = new Float32Array(ids.length * dict.length);
  ids.forEach((v, i) => { full[i * dict.length + v] = values[i]; });
  const chars = [];
  const pred = compactPrediction({ data: values, dims: [3, 4, 1] }, { data: BigInt64Array.from(ids, BigInt) }, dict, chars);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(ctcDecode(pred.data, 4, pred.dims[2], chars, i), ctcDecode(full, 4, dict.length, dict, i));
  }
});

const path = process.env.SCAN_REC;
test('WASM: exact winning class and float32 softmax probability at every step', { skip: !path }, async () => {
  const ort = await import('onnxruntime-web');
  ort.env.wasm.numThreads = Number(process.env.SCAN_THREADS || 1);
  const bytes = new Uint8Array(readFileSync(path));
  const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const before = await ort.InferenceSession.create(bytes, opts);
  const after = await ort.InferenceSession.create(withWinners(bytes, ort.env.wasm.numThreads === 4), opts);
  try {
    for (const [n, w] of [[1, 320], [2, 401], [2, 442], [6, 320], [4, 447]]) {
      const data = Float32Array.from({ length: n * 144 * w }, (_, i) => n === 1 ? 0 : (i * 547 % 256) / 127.5 - 1);
      const feeds = { [before.inputNames[0]]: new ort.Tensor('float32', data, [n, 3, 48, w]) };
      const full = (await before.run(feeds))[before.outputNames[0]];
      const { scanlab_probability: probs, scanlab_class: ids } = await after.run(feeds);
      const [, steps, classes] = full.dims;
      assert.deepEqual(probs.dims, [n, steps, 1]);
      assert.deepEqual(ids.dims, probs.dims);
      for (let t = 0; t < n * steps; t++) {
        const offset = t * classes;
        let best = 0;
        for (let i = 1; i < classes; i++) if (full.data[offset + i] > full.data[offset + best]) best = i;
        assert.equal(ids.data[t], BigInt(best));
        assert.equal(probs.data[t], full.data[offset + best]);
      }
    }
  } finally {
    await before.release();
    await after.release();
  }
});

test('owned model patches without duplication and restores original bytes on ORT rejection', { skip: !path }, async () => {
  const { readRecognizer, createRecognizer } = await import('./recognizer.mjs');
  const bytes = new Uint8Array(readFileSync(path));
  const expected = withWinners(bytes, true);
  const model = await readRecognizer(new Response(bytes, { headers: { 'content-length': bytes.length } }));
  let calls = 0, inPlace = false, equal = false;
  const ort = { env: { wasm: { numThreads: 4 } }, InferenceSession: { async create(b) {
    if (++calls === 1) {
      inPlace = b.buffer === model.buffer;
      equal = Buffer.compare(expected, b) === 0;
      throw new Error('unsupported graph');
    }
    assert.deepEqual(b, bytes);
    return {};
  } } };
  await createRecognizer(ort, model, {}, []);
  assert.equal(calls, 2);
  assert.ok(inPlace && equal);
});

test('pointwise folding preserves every initializer and restores each batch dimension', { skip: !path }, () => {
  const bytes = new Uint8Array(readFileSync(path));
  const graph = model => fields(model, 58)[0].value;
  const input = graph(bytes), output = graph(withWinners(bytes, true));
  const name = f => new TextDecoder().decode(f.value);
  const weights = g => new Map(fields(g, 42).map(({ value }) => [name(fields(value, 66)[0]), value]));
  const after = weights(output);
  for (const [key, value] of weights(input)) assert.deepEqual(after.get(key), value, key);
  const outputs = new Set(fields(output, 10).flatMap(f => fields(f.value, 18).map(name)));
  const packed = [...outputs].filter(n => /^lab_\d+_in$/.test(n));
  assert.ok(packed.length > 0);
  for (const key of packed) assert.ok(outputs.has(key.replace(/in$/, 'back')));
});
