import test from 'node:test';
import assert from 'node:assert/strict';
import { resizeLanczos3 as resize } from './imaging.mjs';
import { resizeLanczos3Reference } from '../../../shared/clientScan/imaging.mjs';
import { sampleStrip } from './imaging.mjs';
import { sampleStrip as referenceStrip } from '../../../shared/clientScan/imaging.mjs';

test('ring Lanczos is byte-exact at edges, fractional scales, orientation and content changes', () => {
  let seed = 42979;
  for (const [W, H, w, h] of [[1, 1, 3, 8], [49, 51, 23, 17], [511, 93, 384, 384],
    [99, 101, 1, 1], [1920, 1080, 384, 384], [1080, 1920, 384, 384]]) {
    for (const ch of [3, 4]) {
      const src = new Uint8ClampedArray(W * H * ch);
      for (let i = 0; i < src.length; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        src[i] = seed >>> 24;
      }
      assert.deepEqual(resize(src, W, H, ch, w, h), resizeLanczos3Reference(src, W, H, ch, w, h));
    }
  }
});

test('projected RGB, pre-stretch range and contrast match across densities and edge clamps', () => {
  const w = 889, h = 1200;
  const src = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < src.length; i++) src[i] = i % 4 === 1 ? 92 : (i * 313 + (i >>> 3)) & 255;
  for (const z of [0.35, 0.8, 1, 1.49, 1.5, 1.6, 3.7]) {
    for (const rect of [[0, .91, .02, .08], [.1, .23, .95, 1], [0, .4, .5, .56, 24]]) {
      const matrix = [z, .01, -11, -.05, z, 2, -.00001, .00003, 1];
      const args = [src, w, h, matrix, ...rect];
      assert.deepEqual(sampleStrip(...args), referenceStrip(...args));
    }
  }
});

test('packed horizontal taps respect typed-array bounds and unaligned subviews', () => {
  const size = 89 * 64 * 4;
  const bytes = Uint8Array.from({ length: size + 8 }, (_, i) => (i * 61 + (i >> 4)) & 255);
  for (const offset of [1, 4]) {
    const args = [bytes.subarray(offset, offset + size), 89, 64, 4, 61, 31];
    assert.deepEqual(resize(...args), resizeLanczos3Reference(...args));
  }
});
