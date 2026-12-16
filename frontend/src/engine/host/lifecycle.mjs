// Scan lifecycle / epoch tracking (C lane, plan §3 / C1).
//
// A scanner restart, a manual reset or a new presentation must make every
// in-flight result from the previous epoch stale, so a delayed or reordered
// worker response can never repopulate state for the wrong presentation. The
// worker already guards this internally (pendingReset); this module is the
// host-side counterpart and the single place the epoch semantics are defined
// and tested.
//
// Pure module: no DOM, no worker globals.

/**
 * Create an epoch tracker. Each `begin()` opens a new presentation epoch;
 * `isCurrent(epoch)` reports whether a value still belongs to the live epoch,
 * which is exactly the test a delayed response must pass before it is applied.
 *
 * @returns {{
 *   epoch: () => number,
 *   begin: () => number,
 *   reset: () => void,
 *   isCurrent: (epoch: number) => boolean
 * }}
 */
export function createLifecycle() {
  let current = 0;
  return {
    /** The live epoch number. */
    epoch: () => current,
    /** Open a new epoch and return it. */
    begin: () => ++current,
    /** Collapse back to the initial epoch (a hard restart). */
    reset: () => {
      current = 0;
    },
    /** True when `epoch` is still the live epoch. */
    isCurrent: epoch => epoch === current,
  };
}

/**
 * A registry of in-flight calls bound to a lifecycle. Each call is tagged with
 * the epoch that issued it; `settle(id)` applies the result only while that
 * epoch is still the live one, so a response that arrives after a restart is
 * dropped instead of repopulating the wrong presentation.
 *
 * @param {{ epoch: () => number, isCurrent: (e: number) => boolean }} lifecycle
 * @returns {{
 *   track: (id: string | number) => void,
 *   settle: (id: string | number) => boolean,
 *   outstanding: () => number,
 *   clear: () => void
 * }}
 */
export function createInflight(lifecycle) {
  /** @type {Map<string | number, number>} */
  const pending = new Map();
  return {
    /** Record a call under the current epoch. */
    track: (id) => {
      pending.set(id, lifecycle.epoch());
    },
    /** Apply a result iff its id is outstanding and its epoch is still live. */
    settle: (id) => {
      if (!pending.has(id)) return false;
      if (!lifecycle.isCurrent(pending.get(id))) return false; // stale epoch: drop
      pending.delete(id);
      return true;
    },
    /** How many calls are outstanding. */
    outstanding: () => pending.size,
    /** Discard every outstanding call. */
    clear: () => {
      pending.clear();
    },
  };
}
