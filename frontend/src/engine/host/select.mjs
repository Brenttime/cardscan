// Engine selection (C lane, plan §3 / C1).
//
// Turns the operator switches (see switches.mjs) plus what this build can
// actually run into the implementation that serves each role. The contract is
// deliberately conservative: a `rust` request that cannot be satisfied falls
// back to the validated JS baseline and records WHY, so a selection is never a
// silent guess and a fallback is never counted as the requested engine.
//
// Pure module: no DOM, no worker globals.

import { BASELINE_SWITCHES } from './switches.mjs';

/** The six failure codes mirrored from contracts/v1/engine.d.ts. */
export const OUTCOME_CODES = Object.freeze([
  'invalid_input',
  'unsupported',
  'cancelled',
  'device_lost',
  'deadline',
  'internal',
]);

/**
 * Resolve the serving implementation for each role.
 *
 * @param {{ vision?: string, identity?: string, provider?: string }} switches
 *        the validated switch set.
 * @param {{ visionRust?: boolean, identityRust?: boolean }} [available]
 *        whether a linked Rust engine exists in this build for each role.
 *        Absent keys mean "not available".
 * @returns {{
 *   vision: string, identity: string, provider: string,
 *   baseline: boolean,
 *   fallbacks: Array<{ role: string, requested: string, served: string, reason: string }>
 * }}
 */
export function selectEngine(switches, available = {}) {
  const wantVision = switches?.vision ?? BASELINE_SWITCHES.vision;
  const wantIdentity = switches?.identity ?? BASELINE_SWITCHES.identity;
  const provider = switches?.provider ?? BASELINE_SWITCHES.provider;
  const fallbacks = [];

  const resolve = (role, wanted, hasRust) => {
    if (wanted === 'rust') {
      if (hasRust === true) return 'rust';
      fallbacks.push({
        role,
        requested: 'rust',
        served: 'js',
        reason: 'rust engine not linked in this build',
      });
      return 'js';
    }
    return 'js';
  };

  const vision = resolve('vision', wantVision, available.visionRust);
  const identity = resolve('identity', wantIdentity, available.identityRust);

  // provider only has an effect on the identity role; a JS identity always runs
  // on the validated CPU/wasm path, so a gpu/auto request is reported as a
  // fallback rather than silently changing behaviour.
  let servedProvider = provider;
  if (identity === 'js' && provider !== 'cpu') {
    fallbacks.push({
      role: 'provider',
      requested: provider,
      served: 'cpu',
      reason: 'JS identity baseline runs on CPU/wasm',
    });
    servedProvider = 'cpu';
  }

  return {
    vision,
    identity,
    servedProvider,
    provider,
    // Baseline means the validated default is running with NO experimental
    // intent and nothing downgraded: any fallback (even a gpu->cpu one) means
    // the operator asked for something, so this is not a baseline run.
    baseline: fallbacks.length === 0 && vision === 'js' && identity === 'js' && servedProvider === 'cpu',
    fallbacks,
  };
}
