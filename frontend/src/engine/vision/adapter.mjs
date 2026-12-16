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
 * above, plus `stripRgb(index) -> Uint8Array | null` for the packed RGB8
 * pixels of the strip at that index (the metadata stream never carries
 * pixels; they travel out-of-band by transfer, per contracts/v1). Passing no
 * backend yields `unsupported` outcomes, never a fake value.
 *
 * @param {{locate?:Function, sample?:Function, stripRgb?:Function}} [backend]
 */
export function createVisionEngine(backend) {
  const have = backend && typeof backend.locate === 'function';
  const havePixels = backend && typeof backend.stripRgb === 'function';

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
    if (!Array.isArray(requests)) return err(OutcomeCode.InvalidInput, 'sample:requests-not-an-array');
    if (!have) return err(OutcomeCode.Unsupported, 'vision-backend');
    let requestsBytes;
    try {
      requestsBytes = encodeRequests(requests);
    } catch (e) {
      // A malformed request is a caller error, surfaced as invalid_input.
      return err(OutcomeCode.InvalidInput, String(e && e.message ? e.message : e));
    }
    // Packed RGB8 pixels travel out-of-band (contracts/v1: buffers move by
    // transfer, never inside the metadata stream). Without the pixel
    // transport this engine cannot sample at all, and says so instead of
    // fabricating strips.
    if (!havePixels) return err(OutcomeCode.Unsupported, 'vision-backend-strip-transport');
    let outBytes;
    try {
      outBytes = backend.sample(frame.rgba8, {
        version: frame.version, epoch: frame.epoch, frameId: frame.frameId,
        capturedMs: frame.capturedMs, width: frame.width, height: frame.height,
        strideBytes: frame.strideBytes, requests, requestsBytes,
      });
    } catch (e) {
      return err(OutcomeCode.Internal, String(e && e.message ? e.message : e));
    }
    let meta;
    try {
      meta = decodeStripMetadata(outBytes);
    } catch (e) {
      return err(OutcomeCode.Internal, String(e && e.message ? e.message : e));
    }
    // Rehydrate the contract Strip shape. A strip that claims to be valid but
    // arrives without its exact pixel payload is an internal failure, never a
    // success with empty rgb8. An out-of-bounds strip stays in the list with
    // valid=false (it vetoes the attempt; it is never silently dropped), and
    // its rgb8 is empty because no in-bounds pixels exist.
    const strips = [];
    for (let i = 0; i < meta.length; i += 1) {
      const m = meta[i];
      let rgb8 = new Uint8Array(0);
      if (m.valid) {
        const expected = m.width * m.height * 3;
        let pixels = null;
        try {
          pixels = backend.stripRgb(i);
        } catch (e) {
          return err(OutcomeCode.Internal, `strip:${m.stripId}:transport:${e && e.message ? e.message : e}`);
        }
        if (!(pixels instanceof Uint8Array) || pixels.byteLength !== expected) {
          return err(OutcomeCode.Internal, `strip:${m.stripId}:missing-pixels`);
        }
        rgb8 = pixels;
      }
      strips.push({
        stripId: m.stripId,
        key: m.key,
        width: m.width,
        height: m.height,
        rgb8,
        valid: m.valid,
        inBounds: m.valid,
      });
    }
    return ok({ epoch: frame.epoch, frameId: frame.frameId, strips });
  }

  return { contractVersion: CONTRACT_VERSION, role: 'vision', locate, sample };
}

// ---------------------------------------------------------------------------
// Sampling wire codec (mirrors rust/vision/src/codec.rs encode_requests /
// encode_strip_metadata). The v1 contract's StripRequest carries a normalized
// { x, y, w, h } rect and a pixel-treatment label; the rlib expects the rect as
// [ x0, x1, y0, y1 ] and a band-role treatment. These helpers translate.
// ---------------------------------------------------------------------------

// rlib StripTreatment wire labels (codec.rs treatment_to_u8). NOTE: the v1
// contract's `treatment` examples ('native' | 'rectified' | 'enhanced') are a
// pixel-processing taxonomy that does not yet line up with these band roles;
// unknown labels fall back to 'preview'. Aligning the two taxonomies is a
// lane-C reconciliation item, tracked in the handoff.
const TREATMENT_WIRE = Object.freeze({ title: 0, footer: 1, art: 2, retro: 3, preview: 4 });
const treatmentWire = (t) => TREATMENT_WIRE[String(t).toLowerCase()] ?? TREATMENT_WIRE.preview;

// The rlib SampleRequest carries the region's source quad, which the v1
// StripRequest omits. When the host supplies it (request.quad / request.corners)
// it is echoed verbatim; otherwise a degenerate placeholder is encoded and the
// real quad must come from the located region at integration.
function requestQuad(r) {
  const q = r.quad ?? r.corners;
  if (Array.isArray(q) && q.length === 4) {
    return q.map((p) => ({ x: Number(p.x) || 0, y: Number(p.y) || 0 }));
  }
  return [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
}

const u32 = (v) => {
  if (!Number.isInteger(v) || v < 0 || v > 0xffffffff) {
    throw new TypeError(`expected u32, got ${v}`);
  }
  return v;
};

/** Integer in [0, max], for the contract's identifier fields. */
function ident(v, name) {
  if (!Number.isSafeInteger(v) || v < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer, got ${v}`);
  }
  return v;
}

/** Encode v1 StripRequest[] into the lane-A request codec. Throws on bad shape. */
export function encodeRequests(requests) {
  if (!Array.isArray(requests)) throw new TypeError('requests must be an array');
  const bytes = [];
  const pushU8 = (v) => bytes.push(v & 0xff);
  const pushU32 = (v) => { for (let i = 0; i < 4; i += 1) pushU8((v >>> (8 * i)) & 0xff); };
  const pushU64 = (v) => { const bi = BigInt(v); for (let i = 0; i < 8; i += 1) pushU8(Number((bi >> BigInt(8 * i)) & 0xffn)); };
  const pushF32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); for (let i = 0; i < 4; i += 1) pushU8(b[i]); };

  pushU32(requests.length);
  for (const r of requests) {
    if (!r || typeof r !== 'object') throw new TypeError('request must be an object');
    // Validate the full v1 StripRequest shape before any byte is encoded: a
    // silent coercion here would let a malformed strip reach the rlib and
    // come back as a plausible-looking wrong answer.
    const k = r.key;
    if (!k || typeof k !== 'object') throw new TypeError('request.key must be an object');
    ident(k.epoch, 'key.epoch');
    ident(k.frameId, 'key.frameId');
    ident(k.regionId, 'key.regionId');
    ident(k.trackId, 'key.trackId');
    ident(k.generation, 'key.generation');
    ident(k.attemptId, 'key.attemptId');
    if (typeof r.treatment !== 'string' || r.treatment.length < 1) {
      throw new TypeError('request.treatment must be a non-empty string');
    }
    if (!Number.isSafeInteger(r.outWidth) || r.outWidth < 1) {
      throw new TypeError(`request.outWidth must be a positive integer, got ${r.outWidth}`);
    }
    if (!Number.isSafeInteger(r.outHeight) || r.outHeight < 1) {
      throw new TypeError(`request.outHeight must be a positive integer, got ${r.outHeight}`);
    }
    if (typeof r.required !== 'boolean') {
      throw new TypeError(`request.required must be a boolean, got ${r.required}`);
    }
    const rect = r.rect;
    if (!rect || typeof rect !== 'object') throw new TypeError('request.rect must be an object');
    const { x, y, w, h } = rect;
    if (![x, y, w, h].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      throw new TypeError('request.rect fields must be finite numbers');
    }
    if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1 || y + h > 1) {
      throw new TypeError(`request.rect must lie in [0,1]: ${JSON.stringify(rect)}`);
    }
    pushU32(u32(r.stripId ?? 0));
    pushU64(BigInt(k.epoch));
    pushU64(BigInt(k.frameId));
    pushU32(u32(k.regionId));
    pushU64(BigInt(k.trackId));
    pushU64(BigInt(k.generation));
    pushU32(u32(k.attemptId));
    for (const p of requestQuad(r)) { pushF32(p.x); pushF32(p.y); }
    // v1 { x, y, w, h } -> rlib [ x0, x1, y0, y1 ].
    pushF32(x);
    pushF32(x + w);
    pushF32(y);
    pushF32(y + h);
    pushU8(treatmentWire(r.treatment));
    // The rlib derives the strip width from the rect aspect and outHeight;
    // outWidth is the contract's declared value and is echoed by the bridge.
    pushU32(u32(r.outHeight));
  }
  return Uint8Array.from(bytes);
}

/** Decode the rlib strip-metadata codec into contract-shaped strip records. */
export function decodeStripMetadata(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) throw new Error('strips: truncated');
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const n = dv.getUint32(0, true);
  const strips = [];
  let o = 4;
  for (let i = 0; i < n; i += 1) {
    const stripId = dv.getUint32(o, true); o += 4;
    const epoch = Number(dv.getBigUint64(o, true)); o += 8;
    const frameId = Number(dv.getBigUint64(o, true)); o += 8;
    const regionId = dv.getUint32(o, true); o += 4;
    const trackId = Number(dv.getBigUint64(o, true)); o += 8;
    const generation = Number(dv.getBigUint64(o, true)); o += 8;
    const attemptId = dv.getUint32(o, true); o += 4;
    const treatment = dv.getUint8(o); o += 1;
    const width = dv.getUint32(o, true); o += 4;
    const height = dv.getUint32(o, true); o += 4;
    const valid = dv.getUint8(o) !== 0; o += 1;
    strips.push({
      stripId,
      key: { epoch, frameId, regionId, trackId, generation, attemptId },
      treatment,
      width,
      height,
      valid,
    });
  }
  return strips;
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

// Named exports required by the plan: locate(frame, mode) and sample(frame,
// requests). They bind to a no-backend engine by default so importing the
// module is side-effect free; the host wires the real backend via
// createVisionEngine.
const _default = createVisionEngine();
export const locate = _default.locate;
export const sample = _default.sample;
export default _default;
