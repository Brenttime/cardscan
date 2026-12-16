// A fresh drawImage(video) can leave one full decoded image per frame in
// Chromium's shared raster cache. Copy into owned storage instead. Keep the
// *video* filter for the Cornelius input: directly resizing the full canvas
// changes the probe, even at the same smoothing quality.

// One mip level: floor the mean of each 2x2, independently per channel.
// Accumulate alternating bytes in 16-bit lanes. Works in either byte order.
export function half(src, width, dst, blueFirst = false) {
  const mask = 0x00ff00ff;
  let j = 0, opaque = -1;
  for (let row = 0; row < src.length; row += 2 * width) {
    for (let i = row; i < row + width; i += 2) {
      const a = src[i], b = src[i+1], c = src[i+width], d = src[i+width+1];
      const lo = (a & mask) + (b & mask) + (c & mask) + (d & mask);
      const hi = ((a >>> 8) & mask) + ((b >>> 8) & mask) + ((c >>> 8) & mask) + ((d >>> 8) & mask);
      const avg = ((lo >>> 2) & mask) | (((hi >>> 2) & mask) << 8);
      opaque &= avg; // floor(mean(alpha)) == 255 iff all four pixels are opaque
      dst[j++] = blueFirst ? swap(avg) : avg;
    }
  }
  return (opaque >>> 24) === 255;
}

function swap(p) {
  return (p & 0xff00ff00) | ((p & 255) << 16) | ((p >>> 16) & 255);
}

function storage(w, h, mip) {
  const image = new ImageData(w, h);
  const full = new Uint32Array(image.data.buffer);
  if (!mip) return { image, full };
  const level = new ImageData(w/2, h/2);
  const ctx = new OffscreenCanvas(w/2, h/2).getContext('2d', { willReadFrequently: true });
  return { image, full, level, pixels: new Uint32Array(level.data.buffer), ctx };
}

// Packed sRGB frames can use the native plane copy instead of asking the
// browser to paint another full-size surface for color conversion.
export function rgba(words, blueFirst) {
  let opaque = -1;
  for (let i = 0; i < words.length; i++) {
    const p = words[i];
    opaque &= p;
    if (blueFirst) words[i] = swap(p);
  }
  return (opaque >>> 24) === 255;
}

const littleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
async function copy(frame, image) {
  const color = frame.colorSpace;
  const packed = (frame.format === 'BGRA' || frame.format === 'RGBA') && color?.matrix === 'rgb'
    && color.fullRange && color.transfer === 'iec61966-2-1' && color.primaries === 'bt709';
  // Reject engines that ignore format and return multiple YUV planes.
  const planes = await frame.copyTo(image.data, packed ? undefined : { format: 'RGBA' });
  if (planes.length !== 1 || planes[0].offset !== 0 || planes[0].stride !== image.width * 4) {
    throw new Error('unsupported video layout');
  }
  return packed && frame.format === 'BGRA';
}

// Only for a frozen native capture with a separate mip for the probe.
// Worker messages own their region; the larger slab stays here until the
// serialized read finishes. Materialize the canvas only on neural fallback.
export function deferredFrame({ image, full }, blueFirst, capture) {
  return {
    crop(x, y, w, h) {
      const out = new Uint32Array(w * h);
      for (let i = 0; i < h; i++) {
        const start = (y + i) * image.width + x;
        out.set(full.subarray(start, start + w), i * w);
      }
      if (blueFirst) rgba(out, true);
      return out.buffer;
    },
    paint() {
      if (blueFirst) rgba(full, true);
      capture.putImageData(image, 0, 0);
    },
  };
}

function equal(a, b) {
  const u = new Uint32Array(a.data.buffer), v = new Uint32Array(b.data.buffer);
  for (let i = 0; i < u.length; i++) if (u[i] !== v[i]) return false;
  return true;
}

// Calls are serialized. Re-check compatibility at changes of video format,
// color space or dimensions. Never apply this filter to already scaled
// captures, odd mipmaps, rotated/cropped video or unverified decoders.
const streams = new WeakMap();
export async function drawCamera(video, capture, probe, w, h, size, native = false) {
  const scale = Math.min(w, h) / size;
  if (!littleEndian || typeof VideoFrame === 'undefined' || typeof OffscreenCanvas === 'undefined'
      || video.videoWidth !== w || video.videoHeight !== h || scale >= 4
      || (scale >= 2 && ((w | h) & 1))) return false;
  let frame;
  try { frame = new VideoFrame(video); } catch { return false; }
  try {
    if (frame.codedWidth !== w || frame.codedHeight !== h || frame.rotation || frame.flip
        || frame.visibleRect?.width !== w || frame.visibleRect?.height !== h || !frame.format) return false;
    const stream = video.srcObject || video;
    const key = [w, h, size, frame.format, JSON.stringify(frame.colorSpace)].join(':');
    let state = streams.get(stream);
    if (state?.key !== key) streams.set(stream, state = { key });
    if (state.disabled) return false;
    const check = !state.buffers;
    try {
      if (check) {
        capture.drawImage(video, 0, 0, w, h);
        probe.drawImage(video, 0, 0, size, size);
        state.buffers = storage(w, h, scale >= 2);
      }
      const { image, full, level, pixels, ctx } = state.buffers;
      const blueFirst = await copy(frame, image);
      if (native && level && !check) {
        if (!half(full, w, pixels, blueFirst)) throw new Error('nonopaque camera');
        ctx.putImageData(level, 0, 0);
        probe.drawImage(ctx.canvas, 0, 0, size, size);
        return deferredFrame(state.buffers, blueFirst, capture);
      }
      if (!rgba(full, blueFirst)) throw new Error('nonopaque camera');
      if (check && !equal(image, capture.getImageData(0, 0, w, h))) {
        streams.set(stream, { key, disabled: true });
        return true; // the original capture and probe are already in place
      }
      const reference = check && probe.getImageData(0, 0, size, size);
      if (check) {
        // A blank camera startup frame tells us nothing about the filter.
        const ref = new Uint32Array(reference.data.buffer);
        if (!ref.some(pixel => pixel !== ref[0])) {
          streams.delete(stream);
          return true;
        }
      }
      if (!check) capture.putImageData(image, 0, 0);
      if (level) {
        half(full, w, pixels);
        ctx.putImageData(level, 0, 0);
      }
      probe.drawImage((ctx || capture).canvas, 0, 0, size, size);
      if (check && !equal(reference, probe.getImageData(0, 0, size, size))) {
        streams.set(stream, { key, disabled: true });
        probe.putImageData(reference, 0, 0);
      }
    } catch {
      // Some engines cannot copy to RGBA. Never re-sample the live video
      // after the await: the clock, probe and capture must stay in sync.
      streams.set(stream, { key, disabled: true });
      capture.drawImage(frame, 0, 0, w, h);
      probe.drawImage(frame, 0, 0, size, size);
    }
    return true;
  } finally { frame.close(); }
}
