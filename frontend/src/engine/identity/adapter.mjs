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
  // A sleeved stack: the rail covers the top of the card, so the footer bands
  // sit lower than a card face's. These are the bands `layout.rs` requests for
  // `Stack`; a stack is proved from its own visible footer, never from the
  // title alone.
  stack: {
    title: [
      { left: 0.02, right: 0.76, top: 0.035, bottom: 0.091 },
      { left: 0.2, right: 0.72, top: 0.04, bottom: 0.097 }
    ],
    footer: [
      { left: 0.016, right: 0.172, top: 0.958, bottom: 0.984 },
      { left: 0.016, right: 0.172, top: 0.961, bottom: 0.987 },
      { left: 0.044, right: 0.192, top: 0.968, bottom: 0.994 },
      { left: 0.048, right: 0.192, top: 0.97, bottom: 0.993 }
    ]
  },
  // An inset sits inside a fitted border, so its footer line is inset too and
  // the collector number is to the right of the set code rather than under it.
  inset: {
    title: [
      { left: 0.038, right: 0.76, top: 0.036, bottom: 0.092 },
      { left: 0.005, right: 0.81, top: 0.028, bottom: 0.098 }
    ],
    footer: [
      { left: 0.02, right: 0.24, top: 0.93, bottom: 0.956 },
      { left: 0.02, right: 0.24, top: 0.933, bottom: 0.959 },
      { left: 0.24, right: 0.52, top: 0.93, bottom: 0.956 },
      { left: 0.24, right: 0.52, top: 0.933, bottom: 0.959 }
    ]
  }
};

/**
 * Where each layout's footer physically is.
 *
 * `card` is the card's own printed footer, so a band that reads it is
 * evidence about the card. `rail` and `inset` are the parts of a footer left
 * visible around a sleeve rail or a fitted border; the engine only accepts
 * them once the sampler confirms the band was actually in view.
 */
export const FOOTER_SOURCES = {
  standard: "card",
  paper: "card",
  stack: "rail",
  inset: "inset"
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
 * The strip kind of one footer band, in a layout's own footer order.
 *
 * A card face (`paper` / `standard`) samples its collector number in the first
 * two bands and its set code in the last two - the control reads `0004` from the
 * first pair and `SLCEN` from the second - so band 0 and 1 are `collector` and
 * bands 2 and 3 are `set`. A rail or an inset keeps the column order its own
 * bands name. This mirrors `layout.rs` `Layout::footer_role` so the host and the
 * engine agree on what each band is evidence for.
 */
export function footer_role(layout, index) {
  if (layout === "paper" || layout === "standard") {
    return index < 2 ? "collector" : "set";
  }
  return index < 2 ? "set" : "collector";
}

/**
 * Requests the strips a set of regions needs, as v1 `StripRequest`s.
 *
 * `regions` is `[{ id, trackId, layout, generation, quality }]`. Every region
 * asks for the six bands the engine's proof reads - two titles, two set codes,
 * two collector numbers - in that layout's own geometry, including the rail
 * and inset layouts whose footer is not the card's own. No layout is
 * title-only: a rail or an inset is proved from the part of its footer that is
 * in view, or not proved at all.
 *
 * `rect` is `{ x, y, w, h }` in normalized upright coordinates, which is the
 * band above written the way `contracts/v1/engine.d.ts` spells it. Every band
 * is `required`: a band that cannot be sampled in bounds vetoes the attempt
 * rather than silently thinning the evidence.
 *
 * @returns Outcome of `{ requests }` where each request carries the full
 *   `RequestKey` and the band it wants.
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
    const identity_key = request_key(region, key);
    if (!identity_key.ok) return identity_key;
    const bands = BANDS[region.layout];
    const ask = (band, strip_id, kind) => {
      if (
        !is_finite(band.left) ||
        !is_finite(band.right) ||
        !is_finite(band.top) ||
        !is_finite(band.bottom) ||
        band.left < 0 ||
        band.right > 1 ||
        band.top < 0 ||
        band.bottom > 1 ||
        band.left >= band.right ||
        band.top >= band.bottom
      ) {
        // A required band out of bounds vetoes the attempt (engine.d.ts).
        return bad("invalid_input", `${key}.${strip_id}.band`);
      }
      requests.push({
        stripId: strip_id,
        key: identity_key.value,
        rect: {
          x: band.left,
          y: band.top,
          w: band.right - band.left,
          h: band.bottom - band.top
        },
        treatment: FOOTER_SOURCES[region.layout] === "card" ? "rectified" : "enhanced",
        outWidth: REC_MIN_WIDTH,
        outHeight: REC_HEIGHT,
        required: true,
        kind,
        band
      });
      return ok(true);
    };
    for (const [index, band] of bands.title.entries()) {
      const made = ask(band, `${region.id}:title:${index}`, "title");
      if (!made.ok) return made;
    }
    for (const [index, band] of bands.footer.entries()) {
      const made = ask(band, `${region.id}:footer:${index}`, footer_role(region.layout, index));
      if (!made.ok) return made;
    }
  }
  return ok({ requests });
}

/**
 * Builds the v1 request key of one region, refusing an incomplete one.
 *
 * The engine will not mix evidence across regions, frames, generations or
 * attempts, so a request that cannot carry the whole key is rejected here
 * rather than discovered later inside a proof.
 *
 * @returns Outcome of the key.
 */
export function request_key(region, at = "region") {
  if (!region) return bad("invalid_input", at);
  for (const field of ["epoch", "frameId", "trackId", "generation", "attemptId"]) {
    const value = region[field];
    if (typeof value !== "string" && typeof value !== "number") {
      return bad("invalid_input", `${at}.${field}`);
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      return bad("invalid_input", `${at}.${field}`);
    }
  }
  return ok({
    epoch: region.epoch,
    frameId: region.frameId,
    regionId: region.id,
    trackId: region.trackId,
    generation: region.generation,
    attemptId: region.attemptId
  });
}

/** The six fields of the v1 request key; a partial key is not a key. */
export const REQUEST_KEY_FIELDS = [
  "epoch",
  "frameId",
  "regionId",
  "trackId",
  "generation",
  "attemptId"
];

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
    if (!read.key || typeof read.key !== "object") {
      return bad("invalid_input", `${key}.key`);
    }
    if (!STRIP_KINDS.includes(read.kind)) {
      return bad("unsupported", `${key}.kind`);
    }
    if (!is_finite(read.confidence) || read.confidence < 0 || read.confidence > 1) {
      return bad("invalid_input", `${key}.confidence`);
    }
    decisions.push(index.decide(read));
  }
  // A read must carry the whole key, and no band may be read twice under one
  // key: a strip that arrived on a later pass over the same pixels is not a
  // second reading, and two reads of one band are one piece of evidence.
  const seen = new Map();
  for (const [position, read] of reads.entries()) {
    const missing = REQUEST_KEY_FIELDS.filter((field) => read.key[field] === undefined);
    if (missing.length > 0) {
      return bad("invalid_input", `reads[${position}].key.${missing[0]}`);
    }
    const id = JSON.stringify([read.key, read.id]);
    if (seen.has(id)) return bad("invalid_input", `reads[${position}].id`);
    seen.set(id, read);
  }
  return ok({ decisions });
}
