// The WASM bridge host side (C lane, plan §3 / C1).
//
// Responsibilities, in order, before any engine work is dispatched:
//   1. ABI handshake — the build must implement the contract version the host
//      expects (contracts/v1/engine.d.ts CONTRACT_VERSION). A mismatch is a
//      hard stop, never a silent downgrade.
//   2. Capability detection — read what the build can actually run.
//   3. Envelope parsing — every call returns the `{ ok, value }` /
//      `{ ok, code, key }` JSON shape; this module is the single parser so a
//      malformed envelope is surfaced, not swallowed.
//
// The native module is injected so the handshake and envelope logic are fully
// testable in Node without a real WASM build; the browser wiring supplies the
// wasm-bindgen exports (rust/wasm/pkg/cardscan_bridge.js).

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
 * @param {{ contract_version?: unknown, abi_json?: unknown } | null | undefined} native
 *        the wasm-bindgen exports, or null/undefined when the bridge is absent.
 * @returns {{ ok: true, version: number, abi: object }
 *          | { ok: false, code: string, detail: string }}
 */
export function handshake(native) {
  if (!native || typeof native.contract_version !== 'function' || typeof native.abi_json !== 'function') {
    return { ok: false, code: 'unsupported', detail: 'bridge wasm not available' };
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
 * Build a bridge facade once the handshake has succeeded, or an unavailable
 * facade that reports the failure instead of throwing. The returned object
 * never lets a wasm exception escape: calls surface typed outcomes.
 *
 * @param {object | null | undefined} native - wasm-bindgen exports.
 * @returns {{
 *   available: boolean,
 *   handshake: { ok: true, version: number, abi: object } | { ok: false, code: string, detail: string },
 *   checkFrameMeta: (meta: object) => object,
 *   engineCall: (op: string) => object
 * }}
 */
export function createBridge(native) {
  const hand = handshake(native);
  if (!hand.ok) {
    return {
      available: false,
      handshake: hand,
      checkFrameMeta: () => ({ ok: false, code: 'unsupported' }),
      engineCall: () => ({ ok: false, code: 'unsupported' }),
    };
  }
  return {
    available: true,
    handshake: hand,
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
    /** Dispatch an engine operation; returns the parsed boundary envelope. */
    engineCall: op => parseEnvelope(native.engine_call(op)),
  };
}
