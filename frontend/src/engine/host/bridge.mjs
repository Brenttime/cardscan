// The WASM bridge host side (C lane, plan §3 / C2).
//
// Responsibilities, in order, before any engine work is dispatched:
//   1. ABI handshake — the build must implement the contract version the host
//      expects (contracts/v1/engine.d.ts CONTRACT_VERSION) and export every
//      engine function this facade calls. A mismatch or a missing export is a
//      hard stop, never a silent downgrade and never a stale-bundle guess.
//   2. Capability detection — read which engine roles the build actually
//      linked (abi.engines); a role that is not advertised is `unsupported`.
//   3. Envelope parsing — every call returns the `{ ok, value }` /
//      `{ ok, code, key }` JSON shape; this module is the single parser so a
//      malformed envelope is surfaced, not swallowed.
//
// The native module is injected so the handshake and envelope logic are fully
// testable in Node without a real WASM build; the browser wiring supplies the
// wasm-bindgen exports (rust/wasm/pkg/cardscan_bridge.js, served at
// /engine/ by the build). Pixels travel as transferable buffers, never as
// JSON or base64.

/** Must equal contracts/v1/engine.d.ts CONTRACT_VERSION and abi.rs CONTRACT_VERSION. */
export const CONTRACT_VERSION = 1;

/** The six failure codes mirrored from contracts/v1/engine.d.ts OutcomeCode. */
export const OUTCOME_CODES = Object.freeze([
  'invalid_input',
  'unsupported',
  'cancelled',
  'device_lost',
  'deadline',
  'internal',
]);

/**
 * The native exports every build of the bridge must provide. A bundle built
 * from an older tree (or a partial copy) fails the handshake instead of
 * throwing at first dispatch.
 */
const REQUIRED_EXPORTS = Object.freeze([
  'contract_version',
  'abi_json',
  'check_frame_meta',
  'vision_locate',
  'vision_sample',
  'strip_rgb',
  'release_strips',
  'identity_load',
  'identity_plan',
  'identity_decode',
  'identity_resolve',
  'engine_reset',
]);

const OUTCOME_SET = new Set(OUTCOME_CODES);

/**
 * Parse a boundary envelope string into a typed result.
 *
 * @param {string} json - the raw envelope from a wasm call.
 * @returns {{ ok: true, value: unknown } | { ok: false, code: string, key?: string }
 *          | { ok: false, code: 'internal', key: 'malformed_envelope' }}
 */
export function parseEnvelope(json) {
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, code: 'internal', key: 'malformed_envelope' };
  }
  if (parsed === null || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
    return { ok: false, code: 'internal', key: 'malformed_envelope' };
  }
  if (parsed.ok) {
    return { ok: true, value: parsed.value };
  }
  const code = typeof parsed.code === 'string' && OUTCOME_SET.has(parsed.code) ? parsed.code : 'internal';
  const result = { ok: false, code };
  if (typeof parsed.key === 'string') result.key = parsed.key;
  return result;
}

/**
 * Perform the ABI handshake against a native module.
 *
 * @param {object | null | undefined} native
 *        the wasm-bindgen exports, or null/undefined when the bridge is absent.
 * @returns {{ ok: true, version: number, abi: object }
 *          | { ok: false, code: string, detail: string }}
 */
export function handshake(native) {
  if (!native || typeof native.contract_version !== 'function' || typeof native.abi_json !== 'function') {
    return { ok: false, code: 'unsupported', detail: 'bridge wasm not available' };
  }
  const missing = REQUIRED_EXPORTS.filter(name => typeof native[name] !== 'function');
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'unsupported',
      detail: `bridge build is stale or partial: missing ${missing.join(', ')}`,
    };
  }
  let version;
  try {
    version = native.contract_version();
  } catch (err) {
    return { ok: false, code: 'internal', detail: `contract_version threw: ${String(err?.message ?? err)}` };
  }
  if (version !== CONTRACT_VERSION) {
    return {
      ok: false,
      code: 'unsupported',
      detail: `bridge implements v${version}, host expects v${CONTRACT_VERSION}`,
    };
  }
  let abi;
  try {
    abi = JSON.parse(native.abi_json());
  } catch (err) {
    return { ok: false, code: 'internal', detail: `abi_json invalid: ${String(err?.message ?? err)}` };
  }
  if (!abi || abi.contract_version !== CONTRACT_VERSION) {
    return { ok: false, code: 'unsupported', detail: 'abi contract_version mismatch' };
  }
  return { ok: true, version, abi };
}

/**
 * Which engine roles a handed-shake ABI advertises. An absent `engines` field
 * means an older build that linked nothing: both roles are unavailable.
 *
 * @param {object} abi - the parsed `abi_json` descriptor.
 * @returns {{ vision: boolean, identity: boolean }}
 */
export function engineRoles(abi) {
  const list = Array.isArray(abi?.engines) ? abi.engines : [];
  return { vision: list.includes('vision'), identity: list.includes('identity') };
}

/** The unavailable facade: every call answers `unsupported`, nothing throws. */
function unavailable(hand) {
  const decline = () => ({ ok: false, code: 'unsupported', key: 'bridge-unavailable' });
  return {
    available: false,
    handshake: hand,
    roles: { vision: false, identity: false },
    checkFrameMeta: decline,
    visionLocate: decline,
    visionSample: decline,
    stripRgb: () => null,
    releaseStrips: decline,
    identityLoad: decline,
    identityPlan: decline,
    identityDecode: decline,
    identityResolve: decline,
    engineReset: decline,
  };
}

/**
 * Build a bridge facade once the handshake has succeeded, or an unavailable
 * facade that reports the failure instead of throwing. The returned object
 * never lets a wasm exception escape: calls surface typed outcomes.
 *
 * @param {object | null | undefined} native - wasm-bindgen exports.
 * @returns {{
 *   available: boolean,
 *   handshake: { ok: true, version: number, abi: object } | { ok: false, code: string, detail: string },
 *   roles: { vision: boolean, identity: boolean },
 *   checkFrameMeta: (meta: object) => object,
 *   visionLocate: (meta: object, pixels: Uint8Array) => object,
 *   visionSample: (requests: object[]) => object,
 *   stripRgb: (index: number) => Uint8Array | null,
 *   releaseStrips: () => object,
 *   identityLoad: (dump: string, dictionary: string) => object,
 *   identityPlan: (regions: object[], epoch: number, frameId: number) => object,
 *   identityDecode: (logits: Float32Array, steps: number, classes: number, batchIndex: number) => object,
 *   identityResolve: (key: object, layout: string, reads: object[]) => object,
 *   engineReset: () => object
 * }}
 */
export function createBridge(native) {
  const hand = handshake(native);
  if (!hand.ok) return unavailable(hand);
  const roles = engineRoles(hand.abi);
  return {
    available: true,
    handshake: hand,
    roles,
    /** Validate frame layout metadata; returns the parsed boundary envelope. */
    checkFrameMeta: meta =>
      parseEnvelope(
        native.check_frame_meta(
          meta.width,
          meta.height,
          meta.strideBytes,
          meta.byteLength,
          meta.mode ?? 'auto',
        ),
      ),
    /**
     * Locate one frame's regions with the vision engine (A).
     * On success `value` is the lane-A codec byte stream (Uint8Array); the
     * caller decodes it with the same codec the adapter speaks.
     */
    visionLocate: (meta, pixels) => {
      const out = native.vision_locate(
        pixels,
        meta.epoch,
        meta.frameId,
        meta.capturedMs,
        meta.width,
        meta.height,
        meta.strideBytes,
        meta.mode ?? 'auto',
      );
      if (typeof out === 'string') return parseEnvelope(out);
      return { ok: true, value: out };
    },
    /** Sample every request against the frame the last locate saw. */
    visionSample: requests => parseEnvelope(native.vision_sample(JSON.stringify(requests))),
    /** Copy one retained strip's RGB8 buffer out, or null past the end. */
    stripRgb: index => {
      try {
        return native.strip_rgb(index) ?? null;
      } catch {
        return null;
      }
    },
    /** Drop retained strips; geometry state and catalog survive. */
    releaseStrips: () => parseEnvelope(native.release_strips()),
    /** Load the catalog dump and recognition dictionary once. */
    identityLoad: (dump, dictionary) => parseEnvelope(native.identity_load(dump, dictionary)),
    /** Build the sampling plan for one examined region set. */
    identityPlan: (regions, epoch, frameId) =>
      parseEnvelope(native.identity_plan(JSON.stringify(regions), epoch, frameId)),
    /**
     * CTC-decode one recognition batch row. `charset` optionally overrides
     * the loaded dictionary with the exact alphabet the model emitted for
     * this batch (the lab recognizer compacts per batch); null uses the
     * dictionary loaded with `identityLoad`.
     */
    identityDecode: (logits, steps, classes, batchIndex, charset) =>
      parseEnvelope(
        native.identity_decode(
          logits,
          steps,
          classes,
          batchIndex,
          charset ? JSON.stringify(charset) : null,
        ),
      ),
    /** Prove one region's reads; the decision echoes the key, never a finish. */
    identityResolve: (key, layout, reads) =>
      parseEnvelope(native.identity_resolve(JSON.stringify(key), layout, JSON.stringify(reads))),
    /** Clear geometry state, buffers and strips (catalog survives). */
    engineReset: () => parseEnvelope(native.engine_reset()),
  };
}
