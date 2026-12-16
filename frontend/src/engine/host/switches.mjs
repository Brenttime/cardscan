// Engine feature switches (C lane, plan §3 / C1).
//
// Three independent opt-in switches decide which implementation serves each
// role:
//
//   vision    js | rust      card detection / strip sampling
//   identity js | rust       printing identification / proof
//   provider cpu | gpu | auto ONNX execution provider for identity
//
// Every switch DEFAULTS TO THE VALIDATED JS BASELINE (js/js/cpu). The Rust
// engines (A vision, B identity) are linked at integration; until then a rust
// request is declined by the boundary and the host keeps the JS path, so an
// experimental flag can never silently change a default scan.
//
// This module is pure (no DOM, no worker globals) so both the main thread and
// the Node test suite can exercise it.

/** The allowed values for each switch, in declaration order. */
export const VISION_MODES = Object.freeze(['js', 'rust']);
export const IDENTITY_MODES = Object.freeze(['js', 'rust']);
export const PROVIDER_MODES = Object.freeze(['cpu', 'gpu', 'auto']);

/** The baseline configuration: the behaviour every release has always had. */
export const BASELINE_SWITCHES = Object.freeze({ vision: 'js', identity: 'js', provider: 'cpu' });

/** localStorage keys an operator can use to opt in for A/B tests. */
export const STORAGE_KEYS = Object.freeze({
  vision: 'scan.engine.vision',
  identity: 'scan.engine.identity',
  provider: 'scan.engine.provider',
});

const ALLOWED = Object.freeze({
  vision: VISION_MODES,
  identity: IDENTITY_MODES,
  provider: PROVIDER_MODES,
});

/**
 * Validate one switch value. Returns the value when it is one of the allowed
 * modes, otherwise the baseline for that role. Never throws: a stale or
 * hand-edited localStorage value must not be able to wedge the scanner.
 *
 * @param {string} role - 'vision' | 'identity' | 'provider'
 * @param {unknown} value - the raw value to validate
 * @returns {{ value: string, problem: string | null }}
 */
export function validateSwitch(role, value) {
  const allowed = ALLOWED[role];
  if (!allowed) {
    return { value: BASELINE_SWITCHES[role], problem: `unknown role ${String(role)}` };
  }
  if (typeof value === 'string' && allowed.includes(value)) {
    return { value, problem: null };
  }
  return { value: BASELINE_SWITCHES[role], problem: `invalid ${role} ${JSON.stringify(value)}` };
}

/**
 * Parse a full switch set from an arbitrary object (already read from
 * localStorage, a URL query, or an explicit config). Unknown or invalid
 * entries fall back to the baseline and are recorded in `problems` so a
 * telemetry event can surface a misconfiguration instead of hiding it.
 *
 * @param {Record<string, unknown> | null | undefined} input
 * @returns {{ vision: string, identity: string, provider: string, problems: string[] }}
 */
export function parseSwitches(input) {
  const src = input && typeof input === 'object' ? input : {};
  const problems = [];
  const out = {};
  for (const role of Object.keys(ALLOWED)) {
    const { value, problem } = validateSwitch(role, src[role]);
    out[role] = value;
    if (problem) problems.push(problem);
  }
  return { ...out, problems };
}

/** True when the switch set differs from the validated baseline. */
export function isBaseline(switches) {
  return switches.vision === BASELINE_SWITCHES.vision
    && switches.identity === BASELINE_SWITCHES.identity
    && switches.provider === BASELINE_SWITCHES.provider;
}

/**
 * Read the switches from localStorage if a storage object is supplied. A
 * missing or throwing storage yields the baseline with no problems, so the
 * scanner always has a usable configuration.
 *
 * @param {{ getItem: (k: string) => unknown } | null | undefined} storage
 * @returns {{ vision: string, identity: string, provider: string, problems: string[] }}
 */
export function readSwitches(storage) {
  if (!storage || typeof storage.getItem !== 'function') {
    return parseSwitches(BASELINE_SWITCHES);
  }
  let raw;
  try {
    raw = {
      vision: storage.getItem(STORAGE_KEYS.vision),
      identity: storage.getItem(STORAGE_KEYS.identity),
      provider: storage.getItem(STORAGE_KEYS.provider),
    };
  } catch {
    return parseSwitches(BASELINE_SWITCHES);
  }
  return parseSwitches(raw);
}
