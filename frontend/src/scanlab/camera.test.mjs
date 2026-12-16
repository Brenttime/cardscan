import assert from 'node:assert/strict';
import test from 'node:test';
import { half, rgba, drawCamera, deferredFrame } from './camera.mjs';

test('video mip: floor each channel independently, including carries', () => {
  for (const [w,h] of [[2,2],[18,12],[320,240],[1920,1080]]) {
    const src = Uint8Array.from({ length: w*h*4 }, (_,i) => (i*i + 137*i + (i>>10)) % 256);
    const out = new Uint8Array(w*h), ref = new Uint8Array(out.length);
    half(new Uint32Array(src.buffer), w, new Uint32Array(out.buffer));
    let j = 0;
    for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
      const at = 4*(y*w+x);
      for (let i = at; i < at+4; i++) ref[j++] = Math.floor((src[i]+src[i+4]+src[i+w*4]+src[i+w*4+4])/4);
    }
    assert.deepEqual(out, ref);
  }
});

test('packed planes: reorder BGRA exactly and reject nonopaque pixels', () => {
  const a = Uint32Array.of(0xff012345, 0xfffedcba);
  assert.equal(rgba(a,true), true);
  assert.deepEqual(a, Uint32Array.of(0xff452301, 0xffbadcfe));
  assert.equal(rgba(a,false), true);
  assert.equal(rgba(Uint32Array.of(0xff000000, 0x7fffffff, 0xffffffff),false), false);
});

test('calibrate per stream, retain reference on mismatch, close even on copy failure', async () => {
  const camera = () => ({ videoWidth: 2, videoHeight: 2, srcObject: {} });
  const video = camera();
  let closes = 0, error = false;
  const pixels = Uint32Array.of(0xff0000ff, 0xff00ff00, 0xffff0000, 0xffffffff);
  globalThis.ImageData = class {
    constructor(w,h) { this.width = w; this.data = new Uint8ClampedArray(w*h*4); }
  };
  globalThis.VideoFrame = class {
    codedWidth = 2; codedHeight = 2; visibleRect = { width: 2, height: 2 }; format = 'I420';
    async copyTo(data) {
      if (error) throw new Error('no conversion');
      new Uint32Array(data.buffer).set(pixels);
      return [{offset:0,stride:8}];
    }
    close() { closes++; }
  };
  globalThis.OffscreenCanvas = class {};
  const draws = [];
  const capture = {
    canvas: {}, drawImage: src => draws.push(src),
    getImageData: () => ({data:pixels.slice()}), putImageData: () => draws.push('copy'),
  };
  let mismatch = false, restored = false;
  const probe = {
    drawImage(src) { this.src = src; },
    getImageData() { return {data:mismatch && this.src === capture.canvas ? new Uint32Array(4) : pixels.slice()}; },
    putImageData(ref) { assert.deepEqual(ref.data, pixels); restored = true; },
  };
  const run = () => drawCamera(video, capture, probe, 2, 2, 2);
  assert.equal(await run(), true);
  assert.equal(await run(), true);
  assert.deepEqual(draws, [video,'copy']);
  video.srcObject = {}; mismatch = true;
  assert.equal(await run(), true);
  assert.equal(restored, true);
  assert.equal(await run(), false);
  video.srcObject = {}; error = true;
  assert.equal(await run(), true);
  assert.ok(draws.at(-1) instanceof VideoFrame);
  assert.equal(probe.src, draws.at(-1));
  assert.equal(closes, 5);
  assert.equal(await drawCamera(video, capture, probe, 1, 1, 2), false);
});

test('frozen packed frame: own the ROI, keep the original bytes until fallback', () => {
  for (const blue of [false, true]) {
    const full = Uint32Array.from({ length: 32 }, (_, i) => 0xff804000 + i);
    const image = { width: 8, data: new Uint8ClampedArray(full.buffer) };
    const expected = full.slice();
    rgba(expected, blue);
    const mip = new Uint32Array(8), reference = new Uint32Array(8);
    assert.equal(half(full, 8, mip, blue), true);
    half(expected, 8, reference);
    assert.deepEqual(mip, reference);
    let painted;
    const snapshot = deferredFrame({ image, full }, blue, { putImageData: im => { painted = im; } });
    const roi = new Uint32Array(snapshot.crop(5, 2, 3, 2));
    assert.deepEqual([...roi], [...expected.slice(21, 24), ...expected.slice(29)]);
    roi.fill(0);
    assert.equal(painted, undefined);
    snapshot.paint();
    assert.equal(painted, image);
    assert.deepEqual(full, expected);
    full[31] &= 0xfeffffff;
    assert.equal(half(full, 8, mip, blue), false);
  }
});
