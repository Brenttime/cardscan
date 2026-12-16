import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// Match Vite's relative imports, as in clientScanFrameOwnership.test.js.
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  try { return await next(spec, ctx); } catch (e) {
    if (/^\\.\\.?\\//.test(spec) && !/\\.[mc]?js$/.test(spec)) return next(spec + '.js', ctx);
    throw e;
  }
}`));

test('Lab captures allocate the second raster only on neural fallback, from the same frozen frame', async () => {
  const canvases = [], draws = [];
  globalThis.window = globalThis;
  globalThis.localStorage = { getItem: () => null };
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width; this.height = height;
      canvases.push([width, height]);
    }
    getContext() {
      return {
        drawImage: src => { draws.push([this.width, src.width]); this.tag = src.tag; },
        getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      };
    }
    convertToBlob() { return Promise.resolve(this.tag); }
  };
  let accepted = true;
  globalThis.Worker = class {
    postMessage(msg) {
      const reply = {
        load: { ready: true, info: { threads: 1 } },
        probe: { quad: [{}], region: { x: 800, y: 900, width: 300 } },
        region: { out: accepted ? { via: 'region' } : null },
        read: { out: { via: 'neural' } },
      }[msg.type];
      queueMicrotask(() => this.onmessage({ data: { ...reply, id: msg.id } }));
    }
  };
  const { readOnDevice, lastFrameJpeg } = await import('../utils/clientScan.js');
  const read = tag => readOnDevice({ tag, width: 3840 }, 3840, 2160, { regional: true });
  assert.equal((await read('a')).via, 'region');
  assert.deepEqual(canvases, [[384, 384], [2560, 1440]]);
  accepted = false;
  assert.equal((await read('b')).via, 'neural');
  assert.deepEqual(canvases.at(-1), [1920, 1080]);
  assert.deepEqual(draws.at(-1), [1920, 2560]);
  assert.equal(await lastFrameJpeg(), 'b');
  accepted = true;
  assert.equal((await read('c')).via, 'region');
  assert.equal(await lastFrameJpeg(), null);
});
