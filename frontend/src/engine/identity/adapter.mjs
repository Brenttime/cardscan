/**
 * Engine adapter, interface v1.
 *
 * The Rust crate `rust/identity` is the authority for the policy. This module
 * is the host-side surface C's bridge and worker talk to: it turns the v1
 * calls into the shapes the engine takes and turns engine results back into
 * v1 outcomes. It owns no recognition policy of its own.
 *
 * Named exports: `plan`, `pack`, `infer`, `resolve`.
 *
 * Every call returns an `Outcome`: `{ ok: true, value }` or
 * `{ ok: false, code, key }` with `code` in
 * `invalid_input | unsupported | cancelled | device_lost | deadline |
 * internal`. Recognition results are never errors: a card that cannot be
 * proved comes back as a `miss` decision, not a rejection.
 */

/** Layouts the engine may be handed. */
export const LAYOUTS = ["standard", "paper", "stack", "inset"];

/** Strip kinds the engine asks for. */
export const STRIP_KINDS = ["title", "set", "collector"];

/** The upright bands each layout samples, as fractions of the card. */
const BANDS = {
  standard: {
    title: [
      { left: 0.038, right: 0.76, top: 0.036, bottom: 0.092 },
      { left: 0.005, right: 0.81, top: 0.028, bottom: 0.098 }
    ],
    footer: [
      { left: 0.016, right: 0.172, top: 0.928, bottom: 0.958 },
      { left: 0.016, right: 0.172, top: 0.931, bottom: 0.961 },
      { left: 0.044, right: 0.192, top: 0.944, bottom: 0.972 },
      { left: 0.048, right: 0.192, top: 0.947, bottom: 0.971 }
    ]
  },
  paper: {
    title: [
      { left: 0.038, right: 0.76, top: 0.036, bottom: 0.092 },
      { left: 0.2, right: 0.72, top: 0.04, bottom: 0.097 }
    ],
    footer: [
      { left: 0.016, right: 0.172, top: 0.923, bottom: 0.953 },
      { left: 0.016, right: 0.172, top: 0.926, bottom: 0.956 },
      { left: 0.016, right: 0.2, top: 0.95, bottom: 0.98 },
      { left: 0.016, right: 0.185, top: 0.948, bottom: 0.978 }
    ]
  },
  stack: {
    title: [
      { left: 0.02, right: 0.76, top: 0.035, bottom: 0.091 },
      { left: 0.2, right: 0.72, top: 0.04, bottom: 0.097 }
    ],
    footer: []
  },
  inset: {
    title: [
      { left: 0.038, right: 0.76, top: 0.036, bottom: 0.092 },
      { left: 0.005, right: 0.81, top: 0.028, bottom: 0.098 }
    ],
    footer: []
  }
};

/** The recognizer's fixed strip height. */
export const REC_HEIGHT = 48;
/** The narrowest batch width the model accepts. */
export const REC_MIN_WIDTH = 320;
/** How many strips one model call may carry. */
export const REC_BATCH = 6;

const ok = (value) => ({ ok: true, value });
const bad = (code, key) => ({ ok: false, code, key });

const is_finite = (value) => typeof value === "number" && Number.isFinite(value);

/**
 * Requests the strips a set of regions needs.
 *
 * `regions` is `[{ id, layout, quad }]` where `quad` is four finite
 * `[x, y]` corners in upright order. A layout with no printable footer asks
 * for title strips only, so a rail or an inset is never resolved by a footer
 * it does not have.
 *
 * @returns Outcome of `{ requests: [{ id, region, kind, band, height }] }`.
 */
export function plan(regions) {
  if (!Array.isArray(regions)) return bad("invalid_input", "regions");
  const requests = [];
  for (const [position, region] of regions.entries()) {
    const key = `regions[${position}]`;
    if (!region || typeof region.id !== "string" || region.id.length === 0) {
      return bad("invalid_input", `${key}.id`);
    }
    if (!LAYOUTS.includes(region.layout)) {
      return bad("unsupported", `${key}.layout`);
    }
    const bands = BANDS[region.layout];
    bands.title.forEach((band, index) => {
      requests.push({
        id: `${region.id}:title:${index}`,
        region: region.id,
        kind: "title",
        band,
        height: REC_HEIGHT
      });
    });
    bands.footer.forEach((band, index) => {
      requests.push({
        id: `${region.id}:footer:${index}`,
        region: region.id,
        kind: index < 2 ? "set" : "collector",
        band,
        height: REC_HEIGHT
      });
    });
  }
  return ok({ requests });
}

/**
 * Groups strips into recognition batches ordered by aspect ratio.
 *
 * `strips` is `[{ id, width, height }]`. Ties keep input order, so the same
 * strips always produce the same batches and the same identifiers.
 *
 * @returns Outcome of `{ batches: [{ id, width, strips: [id] }] }`.
 */
export function pack(strips) {
  if (!Array.isArray(strips)) return bad("invalid_input", "strips");
  for (const [position, strip] of strips.entries()) {
    if (!strip || typeof strip.id !== "string" || strip.id.length === 0) {
      return bad("invalid_input", `strips[${position}].id`);
    }
    if (!is_finite(strip.width) || !is_finite(strip.height)) {
      return bad("invalid_input", `strips[${position}].size`);
    }
  }
  const ordered = strips
    .map((strip, position) => ({ strip, position }))
    .sort((left, right) => {
      const a = left.strip.width / Math.max(1, left.strip.height);
      const b = right.strip.width / Math.max(1, right.strip.height);
      return a - b || left.position - right.position;
    });
  const batches = [];
  for (let start = 0; start < ordered.length; start += REC_BATCH) {
    const group = ordered.slice(start, start + REC_BATCH);
    let width = REC_MIN_WIDTH;
    for (const entry of group) {
      const ratio = Math.ceil(
        (entry.strip.width / Math.max(1, entry.strip.height)) * REC_HEIGHT
      );
      width = Math.max(width, ratio);
    }
    batches.push({
      id: `batch:${batches.length}`,
      width,
      strips: group.map((entry) => entry.strip.id)
    });
  }
  return ok({ batches });
}

/**
 * Reads one batch through the injected recognizer.
 *
 * `provider` is `{ read(tensor, shape) -> Promise<[{ text, confidence }]>,
 * name }`. The adapter never picks a provider and never claims a device.
 *
 * @returns Outcome of `{ reads: [{ id, text, confidence }] }`.
 */
export async function infer(batch, provider, abort_signal) {
  if (!batch || !Array.isArray(batch.strips)) {
    return bad("invalid_input", "batch");
  }
  if (!provider || typeof provider.read !== "function") {
    return bad("unsupported", "provider");
  }
  if (abort_signal?.aborted) return bad("cancelled", "infer");
  try {
    const rows = await provider.read(batch.tensor, [
      batch.strips.length,
      3,
      REC_HEIGHT,
      batch.width
    ]);
    if (!Array.isArray(rows) || rows.length !== batch.strips.length) {
      return bad("internal", "provider.length");
    }
    const reads = rows.map((row, index) => {
      if (typeof row?.text !== "string" || !is_finite(row.confidence)) {
        return { id: batch.strips[index], text: "", confidence: 0 };
      }
      return {
        id: batch.strips[index],
        text: row.text,
        confidence: Math.min(1, Math.max(0, row.confidence))
      };
    });
    return ok({ reads });
  } catch (error) {
    if (abort_signal?.aborted) return bad("cancelled", "infer");
    return bad("internal", `infer:${error?.name ?? "error"}`);
  }
}

/**
 * Turns reads into v1 decisions.
 *
 * `reads` is `[{ id, region, frame, kind, text, confidence }]` and `index` is
 * the loaded catalog handle. The proof policy itself lives in the engine; this
 * call is the boundary that carries reads and decisions across it, and it
 * rejects a read that does not name the region, frame and band it came from
 * rather than silently mixing strips.
 *
 * @returns Outcome of `{ decisions: [Decision] }`.
 */
export function resolve(reads, index) {
  if (!Array.isArray(reads)) return bad("invalid_input", "reads");
  if (!index || typeof index.decide !== "function") {
    return bad("unsupported", "index");
  }
  const decisions = [];
  for (const [position, read] of reads.entries()) {
    const key = `reads[${position}]`;
    if (!read || typeof read.id !== "string" || typeof read.text !== "string") {
      return bad("invalid_input", key);
    }
    if (typeof read.region !== "string" || typeof read.frame !== "string") {
      return bad("invalid_input", `${key}.origin`);
    }
    if (!STRIP_KINDS.includes(read.kind)) {
      return bad("unsupported", `${key}.kind`);
    }
    if (!is_finite(read.confidence) || read.confidence < 0 || read.confidence > 1) {
      return bad("invalid_input", `${key}.confidence`);
    }
    decisions.push(index.decide(read));
  }
  return ok({ decisions });
}
