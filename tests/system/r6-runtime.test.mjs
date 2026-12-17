import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSceneBatch, compactPrediction } from '../../frontend/src/scanlab/recognizer.mjs';
import { cpuSession } from '../../frontend/src/scanlab/runtime.mjs';

class Tensor {
  constructor(type, data, dims) { Object.assign(this, { type, data, dims, disposals: 0 }); }
  dispose() { this.disposals++; }
}

function setup(batch, fault) {
  const width = 413, stride = 3 * 48 * width;
  const data = Float32Array.from({ length: batch * stride }, (_, i) => i);
  const feeds = { image: new Tensor('float32', data, [batch, 3, 48, width]) };
  const tensors = [feeds.image], sizes = [];
  let seen = 0;
  const session = cpuSession({
    inputNames: ['image'],
    async run({ image }) {
      if (image !== feeds.image) tensors.push(image);
      const [n] = image.dims;
      sizes.push(n);
      assert.equal(image.data.buffer, data.buffer);
      assert.equal(image.data.byteOffset, seen * stride * 4);
      assert.equal(image.data.length, n * stride);
      assert.deepEqual(image.dims, [n, 3, 48, width]);
      if (fault === 'error' && seen) throw new Error('failed inference');
      const dims = [n, fault === 'shape' && seen ? 1 : 2, 1];
      const probabilities = Float32Array.from({ length: n * 2 }, (_, t) => (seen * 2 + t) / 128);
      const classes = BigInt64Array.from({ length: n * 2 }, (_, t) => BigInt(seen * 2 + t));
      seen += n;
      const out = {
        scanlab_probability: new Tensor('float32', probabilities, dims),
        scanlab_class: new Tensor('int64', classes, dims),
      };
      tensors.push(...Object.values(out));
      return out;
    },
  });
  return { run: () => runSceneBatch({ Tensor }, session, feeds), sizes,
    disposed: () => tensors.forEach(t => assert.equal(t.disposals, 1)) };
}

test('bound scene slices without changing stride, order, confidence or alphabet', async () => {
  for (const batch of [1, 4, 7, 8, 9, 12, 13, 18, 19, 24]) {
    const { run, sizes, disposed } = setup(batch);
    const { scanlab_probability: probs, scanlab_class: ids } = await run();
    disposed();
    if (batch < 8) assert.deepEqual(sizes, [batch]);
    else {
      assert.ok(sizes.every(n => n >= 4 && n <= 7));
      assert.ok(sizes.slice(0, -1).every(n => n === 4));
    }
    assert.deepEqual(ids.dims, [batch, 2, 1]);
    assert.deepEqual(probs.dims, ids.dims);
    const chars = [], dict = Array.from({ length: batch * 2 }, (_, t) => `glyph${t}`);
    const dense = compactPrediction(probs, ids, dict, chars);
    assert.deepEqual(chars, dict);
    for (let t = 0; t < batch * 2; t++) {
      assert.equal(ids.data[t], BigInt(t));
      assert.equal(dense.data[t * chars.length + t], t / 128);
    }
  }
});

test('reject incomplete or inconsistent inference and release all tensors', async () => {
  for (const fault of ['error', 'shape']) {
    const { run, disposed } = setup(18, fault);
    await assert.rejects(run, fault === 'error' ? /failed inference/ : /batch shape/);
    disposed();
  }
});
