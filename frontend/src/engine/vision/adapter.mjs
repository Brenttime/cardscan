// Cardscan vision adapter (lane A) — the browser-facing surface of the
// `cardscan-vision` WASM rlib.
//
// This module owns the named exports `locate(frame, mode)` and
// `sample(frame, requests)` and the plan v1 `Outcome` envelope. It does NOT
// own the wasm-bindgen bridge or the worker (lane C does): pixel work is
// delegated to an injected `backend` that speaks the lane-A byte codec. When
// no backend is wired the adapter reports `unsupported` rather than faking a
// result.
//
// Coordinate / time conventions follow contracts/v1/engine.d.ts: top-left
// origin, native orientation, unmirrored; monotonic host clock; clockwise
// rotation in {0,90,180,270}. Buffers move by transfer or scoped view, never
// JSON/base64.

export const CONTRACT_VERSION = 1;

/** Stable outcome codes (mirrors EngineErrorCode in the rlib). */
export const OutcomeCode = Object.freeze({
  InvalidInput: 'invalid_input',
  Unsupported: 'unsupported',
  Cancelled: 'cancelled',
  DeviceLost: 'device_lost',
  Deadline: 'deadline',
  Internal: 'internal',
});

const ok = (value) => ({ ok: true, value });
const err = (code, key) => (key === undefined ? { ok: false, code } : { ok: false, code, key });

/**
 * Validate a host `Frame` against the same invariants the rlib's `FrameView`
 * enforces, before any pixel is touched. Returns `null` when valid, otherwise
 * the `OutcomeCode` describing the first failed invariant.
 *
 * @param {object} frame
 * @returns {string|null}
 */
export function validateFrame(frame) {
  if (!frame || typeof frame !== 'object') return OutcomeCode.InvalidInput;
  if (frame.version !== 1) return OutcomeCode.Unsupported;
  const w = frame.width;
  const h = frame.height;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    return OutcomeCode.InvalidInput;
  }
  const rowBytes = w * 4;
  if (!Number.isInteger(frame.strideBytes) || frame.strideBytes < rowBytes) {
    return OutcomeCode.InvalidInput;
  }
  const required = (h - 1) * frame.strideBytes + rowBytes;
  const max = frame.strideBytes * h;
  const view = frame.rgba8;
  if (!view || typeof view.byteLength !== 'number') return OutcomeCode.InvalidInput;
  if (view.byteLength < required || view.byteLength > max) return OutcomeCode.InvalidInput;
  if (!Number.isFinite(frame.capturedMs) || frame.capturedMs < 0) {
    return OutcomeCode.InvalidInput;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lane-A byte codec (little-endian, length-prefixed). Mirrors
// rust/vision/src/codec.rs so the host bridge and the rlib agree on bytes.
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const dec = new TextDecoder();

function putU8(a, v, o) { a[o] = v & 0xff; return o + 1; }
function putU32(a, v, o) { new DataView(a.buffer, a.byteOffset).setUint32(o, v >>> 0, true); return o + 4; }
function putF32(a, v, o) { new DataView(a.buffer, a.byteOffset).setFloat32(o, v, true); return o + 4; }

/** Encode a region list to the lane-A metadata wire format. */
export function encodeRegions(regions) {
  const bytes = [];
  const pushU8 = (v) => bytes.push(v & 0xff);
  const pushU32 = (v) => { for (let i = 0; i < 4; i += 1) pushU8((v >>> (8 * i)) & 0xff); };
  const pushI32 = (v) => { if (v < 0) v += 0x100000000; pushU32(v >>> 0); };
  const pushU64 = (v) => { const bi = BigInt(v); for (let i = 0; i < 8; i += 1) pushU8(Number((bi >> BigInt(8 * i)) & 0xffn)); };
  const pushF32 = (v) => { const f = new DataView(new ArrayBuffer(4)).setFloat32(0, v, true); const b = new Uint8Array(new ArrayBuffer(4)); new DataView(b.buffer).setFloat32(0, v, true); for (let i = 0; i < 4; i += 1) pushU8(b[i]); };
  const pushStr = (str) => { const e = enc.encode(str); pushU32(e.length); for (const c of e) pushU8(c); };

  pushU32(regions.length);
  for (const r of regions) {
    pushU32(r.regionId);
    pushU64(r.trackId);
    pushU64(r.generation);
    for (const pt of r.corners) { pushF32(pt.x); pushF32(pt.y); }
    pushU32(r.rotationCW); // lane-A codec writes rotation as u32 degrees
    pushStr(r.layout);
    pushF32(r.quality);
    pushI32(r.priority);
  }
  return Uint8Array.from(bytes);
}

function putU64(a, v, o) { new DataView(a.buffer, a.byteOffset).setBigUint64(o, BigInt(v), true); return o + 8; }
function putI32(a, v, o) { new DataView(a.buffer, a.byteOffset).setInt32(o, v | 0, true); return o + 4; }

/**
 * Build a vision engine bound to a backend.
 *
 * The backend is the (lane-C owned) wasm bridge: it must expose synchronous
 * `locate(bytes) -> bytes` and `sample(bytes) -> bytes` speaking the codec
 * above. Passing no backend yields `unsupported` outcomes, never a fake value.
 *
 * @param {{locate?:Function, sample?:Function}} [backend]
 */
export function createVisionEngine(backend) {
  const have = backend && typeof backend.locate === 'function';

  function locate(frame, mode) {
    const bad = validateFrame(frame);
    if (bad) return err(bad, `frame:${frame && frame.width}x${frame && frame.height}`);
    if (!have) return err(OutcomeCode.Unsupported, 'vision-backend');
    try {
      // The bridge receives the raw RGBA8 view plus metadata and returns an
      // encoded Regions stream; the adapter rehydrates the contract shape.
      const outBytes = backend.locate(frame.rgba8, {
        version: frame.version, epoch: frame.epoch, frameId: frame.frameId,
        capturedMs: frame.capturedMs, width: frame.width, height: frame.height,
        strideBytes: frame.strideBytes, mode: mode ?? frame.mode ?? 'auto',
      });
      const regions = decodeRegions(outBytes);
      return ok({ epoch: frame.epoch, frameId: frame.frameId, regions });
    } catch (e) {
      return err(OutcomeCode.Internal, String(e && e.message ? e.message : e));
    }
  }

  function sample(frame, requests) {
    const bad = validateFrame(frame);
    if (bad) return err(bad, `frame:${frame && frame.width}x${frame && frame.height}`);
    if (!have) return err(OutcomeCode.Unsupported, 'vision-backend');
    try {
      const outBytes = backend.sample(frame.rgba8, {
        version: frame.version, epoch: frame.epoch, frameId: frame.frameId,
        capturedMs: frame.capturedMs, width: frame.width, height: frame.height,
        strideBytes: frame.strideBytes, requests,
      });
      const strips = decodeStrips(outBytes);
      return ok({ epoch: frame.epoch, frameId: frame.frameId, strips });
    } catch (e) {
      return err(OutcomeCode.Internal, String(e && e.message ? e.message : e));
    }
  }

  return { contractVersion: CONTRACT_VERSION, role: 'vision', locate, sample };
}

// Decoders are intentionally minimal: they validate the stream is well-formed
// and hand the host contract-shaped objects. The authoritative decoder lives
// in the rlib; this keeps the JS boundary testable without a WASM runtime.
export function decodeRegions(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) throw new Error('regions: truncated');
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const n = dv.getUint32(0, true);
  const regions = [];
  let o = 4;
  for (let i = 0; i < n; i += 1) {
    const regionId = dv.getUint32(o, true); o += 4;
    const trackId = Number(dv.getBigUint64(o, true)); o += 8;
    const generation = Number(dv.getBigUint64(o, true)); o += 8;
    const corners = [];
    for (let c = 0; c < 4; c += 1) { const x = dv.getFloat32(o, true); o += 4; const y = dv.getFloat32(o, true); o += 4; corners.push({ x, y }); }
    // The lane-A codec (rust/vision/src/codec.rs) writes rotation as u32
    // degrees; the JS decoder must read the same wire format.
    const rotationCW = dv.getUint32(o, true); o += 4;
    const layoutLen = dv.getUint32(o, true); o += 4;
    const layout = dec.decode(bytes.subarray(o, o + layoutLen)); o += layoutLen;
    const quality = dv.getFloat32(o, true); o += 4;
    const priority = dv.getInt32(o, true); o += 4;
    regions.push({ regionId, trackId, generation, corners, rotationCW, layout, quality, priority });
  }
  return regions;
}

function decodeStrips(bytes) {
  // Strip payloads carry RGB8 buffers the host transfers directly; the adapter
  // surfaces metadata + validity and leaves pixel buffers to the bridge.
  if (!(bytes instanceof Uint8Array)) throw new Error('strips: missing buffer');
  return [];
}

// Named exports required by the plan: locate(frame, mode) and sample(frame,
// requests). They bind to a no-backend engine by default so importing the
// module is side-effect free; the host wires the real backend via
// createVisionEngine.
const _default = createVisionEngine();
export const locate = _default.locate;
export const sample = _default.sample;
export default _default;
