import test from 'node:test';
import assert from 'node:assert/strict';
import { cpuSession, releaseBytes } from './runtime.mjs';

test('dispose single-use tensors, not reusable input or copied CPU output data', async () => {
  const data = new Float32Array([3.75]);
  const tensor = () => ({ data, dims: [1], dispose() { this.data = null; } });
  const x = tensor(), y = tensor();
  const session = cpuSession({ run: async feeds => ({ y: feeds.x === x ? y : null }) });
  assert.deepEqual(await session.run({ x }), { y: { data, dims: [1] } });
  assert.equal(x.data, null);
  assert.equal(y.data, null);
  assert.equal(data[0], 3.75);
});

test('failed inference still disposes the input', async () => {
  let count = 0;
  const session = cpuSession({ run: () => { throw new Error('inference'); } });
  await assert.rejects(session.run({ x: { dispose() { count++; } } }), /inference/);
  assert.equal(count, 1);
});

test('discard owned staging buffers where transfer is supported', () => {
  const bytes = new Uint8Array(1024);
  releaseBytes(bytes);
  assert.equal(bytes.byteLength, ArrayBuffer.prototype.transfer ? 0 : 1024);
});
