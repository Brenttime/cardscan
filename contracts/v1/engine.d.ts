// Cardscan interface v1 — the frozen callable boundary between the host
// (platform lane, C), the vision engine (A) and the identity engine (B).
//
// This file is the single source of truth for the JS <-> WASM engine surface.
// It is normative: the JSON Schemas in contracts/v1/*.schema.json describe the
// same wire shapes, and the fixtures in contracts/v1/fixtures/ are the shared
// serialized examples all three lanes consume. Any change to a required field
// is a version bump (v2) with a dual-reader transition owned by C; do not edit
// v1 in place to unblock a lane.
//
// Coordinate and time conventions (from the three-agent plan §3):
//   * Origin is top-left. Pixels are in native orientation and unmirrored.
//   * Clocks are monotonic and live in the host domain (performance.now()).
//   * Rotation is clockwise degrees, one of {0, 90, 180, 270}, and is purely
//     descriptive once corners are already in upright reading order.
//   * Buffers move by transfer or a scoped view, never JSON/base64. There is no
//     assumption of a free JS<->WASM or GPU copy.
//
// Every callable returns Outcome<T>: either { ok: true, value } or
// { ok: false, code, key? }. Providers throw; the boundary catches and maps to
// a code. Cancellation and invalid input never retry in place.

/** Bumped whenever the required shape of any message changes. */
export const CONTRACT_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Scalar identifiers. These are distinct concepts that must never be confused;
// the Rust side models each as a distinct newtype. In TypeScript they are
// numeric aliases kept separate for readability only.
// ---------------------------------------------------------------------------

/** Monotonic epoch, host domain. Advanced on reset BEFORE cancellation. */
export type Epoch = number;
/** Identifies one captured frame within an epoch. */
export type FrameId = number;
/** Unique within a single frame. */
export type RegionId = number;
/** Stable across frames within an epoch; survives region replacement. */
export type TrackId = number;
/** Increments when a track's region may have been replaced. */
export type Generation = number;
/** One bounded attempt to read a region; A schedules a fresh one later frame. */
export type AttemptId = number;
/** Unique within a frame's strip set. */
export type StripId = number;

/** Clockwise rotation in degrees, descriptive only after corner ordering. */
export type RotationCW = 0 | 90 | 180 | 270;
/** Capture mode. Auto and Single differ in scheduling, never in truth standard. */
export type Mode = 'auto' | 'single';

/** Why a call failed. Typed, never a thrown value crossing the boundary. */
export type OutcomeCode =
  | 'invalid_input'
  | 'unsupported'
  | 'cancelled'
  | 'device_lost'
  | 'deadline'
  | 'internal';

/** A (x, y) point in source-frame pixel coordinates. */
export interface Point {
  x: number;
  y: number;
}

/** Result envelope for every synchronous and asynchronous engine call. */
export type Outcome<T> =
  | { ok: true; value: T }
  | { ok: false; code: OutcomeCode; key?: string };

// ---------------------------------------------------------------------------
// Host -> Vision: locate(frame, mode)
// ---------------------------------------------------------------------------

/**
 * One camera frame handed to the vision engine. `rgba8` is a Uint8Array (or
 * typed view) of RGBA8 pixels laid out row-major with the given byte stride;
 * the last accessible byte, including row padding, must exist. The host owns
 * exactly one active frame and at most one newer pending frame.
 */
export interface Frame {
  version: 1;
  epoch: Epoch;
  frameId: FrameId;
  /** Monotonic capture time in the host domain (performance.now()). */
  capturedMs: number;
  width: number;
  height: number;
  /** Bytes per row of the pixel buffer, including any row padding. */
  strideBytes: number;
  /** RGBA8 pixels, native orientation, unmirrored, top-left origin. */
  rgba8: Uint8Array;
  mode: Mode;
}

// ---------------------------------------------------------------------------
// Vision -> Host: regions
// ---------------------------------------------------------------------------

/**
 * One detected physical card region. Corners are source-frame pixel
 * coordinates in clockwise order TL, TR, BR, BL once the region is put into
 * upright reading order. No title, identity or cached evidence appears here.
 */
export interface Region {
  /** Unique within the frame. */
  regionId: RegionId;
  /** Stable within the epoch for a physical card. */
  trackId: TrackId;
  /** Increments when this region may have replaced a prior one. */
  generation: Generation;
  /** Exactly four corners: clockwise TL, TR, BR, BL in upright reading order. */
  corners: [Point, Point, Point, Point];
  /** Clockwise rotation applied once to reach upright reading order. */
  rotationCW: RotationCW;
  /** Layout family the identity engine should plan strips for. */
  layout: string;
  /** Detection quality in [0, 1]; higher is more trustworthy. */
  quality: number;
  /** Scheduler priority; higher is examined first. */
  priority: number;
}

/** A frame's detection result. Includes unscheduled visible regions. */
export interface Regions {
  epoch: Epoch;
  frameId: FrameId;
  regions: Region[];
}

// ---------------------------------------------------------------------------
// Identity -> Vision: sample(requests) via the bridge
// ---------------------------------------------------------------------------

/**
 * The full outstanding-request key. Identity evidence must carry this whole
 * key: strips from different regions, frames, generations or attempts must
 * never be mixed, and a late reply is only routable when the key matches.
 */
export interface RequestKey {
  epoch: Epoch;
  frameId: FrameId;
  regionId: RegionId;
  trackId: TrackId;
  generation: Generation;
  attemptId: AttemptId;
}

/**
 * A normalized upright strip B wants A to sample. `rect` is in normalized
 * upright coordinates in [0, 1] relative to the rectified card. A required
 * strip whose band is out of bounds vetoes the attempt; it is never silently
 * dropped as contradictory evidence.
 */
export interface StripRequest {
  stripId: StripId;
  key: RequestKey;
  /** Normalized upright rectangle { x, y, w, h } in [0, 1]. */
  rect: { x: number; y: number; w: number; h: number };
  /** Pixel treatment B requires, e.g. 'native' | 'rectified' | 'enhanced'. */
  treatment: string;
  outWidth: number;
  outHeight: number;
  /** True when this band is required for proof; an invalid one vetoes. */
  required: boolean;
}

/** The plan output: the strips B wants sampled for a set of regions. */
export type Requests = StripRequest[];

// ---------------------------------------------------------------------------
// Vision -> Identity: sample results
// ---------------------------------------------------------------------------

/**
 * One packed RGB8 strip A sampled for B. `rgb8` is row-major packed RGB (3
 * bytes per pixel), outWidth * outHeight * 3 bytes. `valid` is false when the
 * band could not be sampled in bounds; `inBounds` reports the mask.
 */
export interface Strip {
  stripId: StripId;
  key: RequestKey;
  width: number;
  height: number;
  rgb8: Uint8Array;
  /** False when a required band is out of bounds; vetoes the attempt. */
  valid: boolean;
  /** Per-strip in-bounds mask result. */
  inBounds: boolean;
}

/** A frame's sampled strips, grouped for B to pack. */
export interface Strips {
  epoch: Epoch;
  frameId: FrameId;
  strips: Strip[];
}

// ---------------------------------------------------------------------------
// Identity: plan / pack / infer / resolve
// ---------------------------------------------------------------------------

/**
 * A group of strips packed into one tensor batch. Only compatible tensor
 * shapes may share a batch; the batch records the shared width and the full
 * NCHW shape so the host can verify parity before dispatch.
 */
export interface Batch {
  /** Ordered strip ids in this batch; position is never an identity source. */
  stripIds: StripId[];
  /** Shared tensor width across the batch. */
  width: number;
  /** Full tensor shape [N, C, H, W]. */
  shape: [number, number, number, number];
  /** Packed float32 tensor input, N * C * H * W elements. */
  input: Float32Array;
}

/** A frame's packed batches, ready for inference. */
export interface Batches {
  epoch: Epoch;
  frameId: FrameId;
  batches: Batch[];
}

/**
 * One decoded strip read. Carries the full region key and the provider that
 * actually ran; a CPU fallback is never counted as GPU execution.
 */
export interface Read {
  stripId: StripId;
  key: RequestKey;
  text: string;
  /** Decoding confidence in [0, 1]. */
  confidence: number;
  /** Pipeline stage that produced this read, e.g. 'title' | 'footer'. */
  stage: string;
  /** The provider that actually executed: 'cpu' | 'gpu' | other. */
  provider: string;
  /** Conflicting alternatives observed for this strip, if any. */
  conflicts?: string[];
  /** Uncertainty estimate in [0, 1], if the provider supplies one. */
  uncertainty?: number;
}

/** A batch's decoded reads. */
export interface Reads {
  epoch: Epoch;
  frameId: FrameId;
  reads: Read[];
}

/** Printing finish. Never inferred from price or glare. */
export type Finish = 'unknown' | 'normal' | 'foil' | 'etched';
/** How the finish was established. A manual pick is never automatic proof. */
export type FinishSource = 'unknown' | 'onlyAvailable' | 'manual' | 'verified';

/**
 * A printing proven by corroborated evidence under the approved proof policy.
 * Fields are populated only by the proof module's checked constructor; a
 * decoded DTO, confidence=1.0, a manual pick or a catalog row cannot create
 * one. printingId is a canonical UUID internally; the UI maps it to mtg-*.
 */
export interface VerifiedPrinting {
  /** Canonical printing UUID (internal). UI boundary maps to mtg-<id>. */
  printingId: string;
  set: string;
  collector: string;
  title: string;
  /** Opaque, validated proof structure tying the fields to evidence. */
  proof: unknown;
}

/** The four decision shapes B's resolve returns per region key. */
export type Decision =
  | {
      kind: 'exact';
      key: RequestKey;
      printing: VerifiedPrinting;
      finish: Finish;
      finishSource: FinishSource;
    }
  | {
      kind: 'choice';
      key: RequestKey;
      title: string;
      candidateIds: string[];
      reason: string;
    }
  | { kind: 'retry'; key: RequestKey; reason: string }
  | { kind: 'miss'; key: RequestKey; reason: string };

// ---------------------------------------------------------------------------
// Engine interfaces
// ---------------------------------------------------------------------------

/**
 * Vision engine (A). Synchronous, no catalog or inference access. `locate`
 * finds physical regions; `sample` rectifies and packs RGB8 strips for B.
 */
export interface VisionEngine {
  locate(frame: Frame, mode: Mode): Outcome<Regions>;
  sample(frame: Frame, requests: Requests): Outcome<Strips>;
}

/**
 * Identity engine (B). `plan`, `pack` and `resolve` are synchronous; `infer`
 * is asynchronous and takes the provider and an abort signal. Position in a
 * batch is never an identity source, and no printing is chosen by title,
 * appearance, popularity, price or catalog order alone.
 */
export interface IdentityEngine {
  plan(regions: Regions): Outcome<Requests>;
  pack(strips: Strips): Outcome<Batches>;
  resolve(reads: Reads, index: CatalogIndex): Outcome<Decision[]>;
  infer(batch: Batch, provider: string, abortSignal?: AbortSignal): Promise<Outcome<Reads>>;
}

/**
 * Read-only printing index handed to resolve. Opaque to the host; B defines
 * the concrete lookup. It must not be a mutable or networked handle.
 */
export interface CatalogIndex {
  /** Index build identifier, for build/staleness checks. */
  buildId: string;
  /** Total number of printings in the index. */
  count: number;
}

// ---------------------------------------------------------------------------
// Host -> tray and metrics
// ---------------------------------------------------------------------------

/**
 * Append-only presentation timeline event. Recognition may not start its own
 * clock; the host labels presentation start from an independent source. All
 * timings are milliseconds relative to the same host monotonic clock.
 */
export interface MetricsEvent {
  epoch: Epoch;
  frameId: FrameId;
  /** When the frame first became visible to the scanner. */
  presentedMs?: number;
  /** When the first title row was painted. */
  firstTitleMs?: number;
  /** When the first exact (proven) row was painted. */
  firstExactMs?: number;
  /** When the first fully hydrated ready row was painted. */
  firstPaintedReadyMs?: number;
  /** When the whole scene finished resolving. */
  sceneCompleteMs?: number;
  /** Per-stage durations, keyed by stage name. */
  stageMs?: Record<string, number>;
  /** Bytes copied across each boundary, keyed by boundary. */
  copyBytes?: Record<string, number>;
  /** Frames dropped as superseded. */
  droppedFrames?: number;
  device?: string;
  buildId?: string;
}

/**
 * The host-facing capability descriptor a bridge advertises so the host can
 * validate ABI compatibility and available assets before dispatching work.
 */
export interface EngineAbi {
  /** Contract version this build implements. Must equal CONTRACT_VERSION. */
  contractVersion: number;
  /** 'vision' | 'identity' | 'bridge'. */
  role: string;
  /** Capabilities this build supports, e.g. ['simd128', 'gpu']. */
  capabilities: string[];
  /** Build identifier for staleness checks. */
  buildId: string;
}
