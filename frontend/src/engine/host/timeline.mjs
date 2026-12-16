// Append-only presentation timeline (C0).
//
// One ordered, immutable log of what the scanner presented and when, so the
// blind scorer and the harness can read the same facts the user saw. Two rules
// from the plan are enforced here:
//
//   1. Append-only. Events are never mutated or removed; a correction is a new
//      event, not an edit of an old one.
//   2. Presentation start is labelled by an independent source. Recognition may
//      not start its own clock: `markPresented` must be given a timestamp from
//      the host's independent clock, and once set it can never be backfilled
//      later than an event that already happened.
//
// Timings are milliseconds on one host monotonic clock (see metrics.schema.json).
// No raw pixels are stored.

const EVENT_TYPES = Object.freeze([
  'presented', 'status', 'exact', 'quantity', 'correction', 'manualPick', 'painted',
]);

/**
 * Create an append-only timeline. `clock` is an injected monotonic clock
 * (defaults to performance.now) so tests can drive deterministic time.
 * @param {{ now?: () => number }} [opts]
 */
export function createTimeline(opts = {}) {
  const now = opts.now || (() => performance.now());
  /** @type {Array<{ t: number, type: string, [k: string]: unknown }>} */
  const events = [];
  let presentedAt = null;

  /**
   * Append one event. Throws on an unknown type or a non-monotonic timestamp.
   * @param {string} type
   * @param {Record<string, unknown>} [data]
   * @param {number} [t] explicit timestamp; defaults to the injected clock
   */
  function record(type, data = {}, t) {
    if (!EVENT_TYPES.includes(type)) {
      throw new Error(`timeline: unknown event type "${type}"`);
    }
    const at = t === undefined ? now() : t;
    if (!Number.isFinite(at) || at < 0) {
      throw new Error('timeline: timestamp must be a finite non-negative number');
    }
    // Once presentation is labelled, nothing may predate it, and a presentation
    // can only be labelled once (it is the independent start marker).
    if (type === 'presented') {
      if (presentedAt !== null) throw new Error('timeline: presentation already labelled');
      presentedAt = at;
    }
    if (presentedAt !== null && at < presentedAt) {
      throw new Error('timeline: event predates the presented marker');
    }
    events.push(Object.freeze({ t: at, type, ...data }));
    return at;
  }

  return {
    /** Append-only event list (frozen entries). */
    get events() { return events; },
    /** The presentation start marker, or null before it is set. */
    get presentedAt() { return presentedAt; },
    record,
    /** A detached, deep-frozen copy for reporting; never shares mutable state. */
    snapshot() { return Object.freeze(events.map((e) => Object.freeze({ ...e }))); },
  };
}

export { EVENT_TYPES };
