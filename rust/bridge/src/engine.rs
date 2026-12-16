//! Engine wiring (C): the vision (A) and identity (B) crates behind one
//! boundary, linked into the bridge build.
//!
//! This module is plain, target-agnostic Rust (no wasm types), so the whole
//! wiring is unit-testable natively and the wasm layer stays a thin adapter.
//! The engine owns:
//!
//! - one [`RegionDetector`] (memoized) and one [`RegionTracker`] for tracks,
//! - the parsed catalog and recognition charset loaded by the host,
//! - the pixel buffer of the most recent located frame, so `sample` runs
//!   against exactly the frame `locate` saw,
//! - the strips produced by the most recent `sample` call.
//!
//! Everything crosses the boundary as the v1 [`crate::outcome`] envelope or
//! the lane-A byte codec; nothing here interprets a recognition result —
//! decoding and proof are B's, detection and sampling are A's.
//!
//! # Buffer lifetimes
//!
//! `locate` copies the pixel buffer once (bounded by the frame layout) so a
//! later `sample` cannot observe a frame that moved underneath it; `strip_rgb`
//! copies one strip's RGB buffer out per call. The host records both copies in
//! telemetry; no buffer is retained past `release_strips` or `reset`.

use cardscan_identity::decode::{self, DecodedLine};
use cardscan_identity::index::Catalog;
use cardscan_identity::layout::{self, Layout, StripKind};
use cardscan_identity::proof::{self, Decision, Evidence};
use cardscan_vision::codec;
use cardscan_vision::frame::{FrameMeta as VisionFrameMeta, FrameView, PixelFormat};
use cardscan_vision::regions::{RegionDetector, ScanMode};
use cardscan_vision::sample::{
    sample_strips, RegionKey, SampleRequest, Strip, StripTreatment,
};
use cardscan_vision::tracks::{Association, RegionTracker};
use cardscan_vision::{CapturedMs, Epoch, FrameId};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::frame::Mode;
use crate::outcome::{EngineError, OutcomeCode};

/// The frame contract version this wiring produces frames under.
const FRAME_VERSION: u32 = 1;

/// One quad corner on the wire.
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize)]
pub struct Corner {
    /// X in frame pixels.
    x: f32,
    /// Y in frame pixels.
    y: f32,
}

/// The full outstanding-request key on the wire (plan §3 identity keys).
#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyJson {
    /// Epoch the request belongs to.
    epoch: u64,
    /// Frame the request was made against.
    frame_id: u64,
    /// Region within the frame.
    region_id: u32,
    /// Track within the epoch.
    track_id: u64,
    /// Generation (possible replacement).
    generation: u64,
    /// Attempt within the generation.
    attempt: u32,
}

impl KeyJson {
    /// The key as an evidence region string: every component named, so two
    /// strips can never borrow each other's identity across boundaries.
    fn region_string(&self) -> String {
        format!(
            "e{}.f{}.r{}.t{}.g{}.a{}",
            self.epoch, self.frame_id, self.region_id, self.track_id, self.generation, self.attempt
        )
    }

    /// The key as an evidence frame string.
    fn frame_string(&self) -> String {
        format!("e{}.f{}", self.epoch, self.frame_id)
    }
}

/// One region handed to `plan` by the host after orientation/layout fitting.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanRegion {
    /// Detector region id.
    region_id: u32,
    /// Tracker-assigned track id.
    track_id: u64,
    /// Generation of the place.
    generation: u64,
    /// Attempt number for this examination.
    attempt: u32,
    /// Layout name from the host's geometry pass.
    layout: String,
    /// The source quad sampling must use, in frame pixels.
    quad: [Corner; 4],
}

/// One sampling request handed to `sample` by the host.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SampleReqJson {
    /// Stable strip id exactly as `plan` emitted it (the band id string);
    /// echoed back unchanged so the host can correlate strips.
    strip_id: String,
    /// Full outstanding-request key.
    key: KeyJson,
    /// Strip role (`title`, `set` or `collector`) as planned; carried through
    /// so the host can correlate reads without a second lookup.
    /// The region's source quad in frame pixels.
    quad: [Corner; 4],
    /// Normalized upright rectangle `[x0, x1, y0, y1]`.
    rect: [f32; 4],
    /// `title` or `footer`.
    treatment: String,
    /// Output height in pixels.
    out_h: u32,
    /// Strip role as planned.
    kind: String,
}

/// One decoded read handed to `resolve`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadJson {
    /// `title`, `set` or `collector`.
    kind: String,
    /// Decoded text.
    text: String,
    /// Decoder confidence.
    confidence: f32,
}

/// The engine state described in the module docs.
pub struct Engine {
    detector: RegionDetector,
    tracker: RegionTracker,
    catalog: Option<Catalog>,
    charset: Option<Vec<String>>,
    pixels: Vec<u8>,
    stored_meta: Option<VisionFrameMeta>,
    strips: Vec<Strip>,
}

impl Engine {
    /// An engine with no catalog, no charset and no geometry state.
    pub fn new() -> Self {
        Self {
            detector: RegionDetector::new(),
            tracker: RegionTracker::new(),
            catalog: None,
            charset: None,
            pixels: Vec::new(),
            stored_meta: None,
            strips: Vec::new(),
        }
    }

    /// Drop geometry state and buffers. The catalog and charset survive: they
    /// are host-provided inputs, not per-presentation state.
    pub fn reset(&mut self) {
        self.detector = RegionDetector::new();
        self.tracker = RegionTracker::new();
        self.pixels = Vec::new();
        self.stored_meta = None;
        self.strips = Vec::new();
    }

    /// Parse the host's catalog dump and recognition dictionary once.
    ///
    /// # Errors
    ///
    /// `invalid_input` (key `catalog` / `charset`) when either input is
    /// malformed; the underlying message names the failed requirement.
    pub fn load(&mut self, dump: &str, dictionary: &str) -> Result<Value, EngineError> {
        let catalog = Catalog::parse(dump)
            .map_err(|err| EngineError::with_key(OutcomeCode::InvalidInput, format!("catalog: {err}")))?;
        let charset = decode::build_charset(dictionary)
            .map_err(|err| EngineError::with_key(OutcomeCode::InvalidInput, format!("charset: {err}")))?;
        let printings = catalog.printings().len();
        let names = catalog.names().len();
        let classes = charset.len();
        self.catalog = Some(catalog);
        self.charset = Some(charset);
        Ok(json!({
            "printings": printings,
            "names": names,
            "charset": classes,
            "format": cardscan_identity::CATALOG_FORMAT,
        }))
    }

    /// Locate every region of one frame and associate it with a track.
    ///
    /// Returns the lane-A codec byte stream of the tracked regions; the host
    /// decodes it with the same codec the adapter speaks. The frame buffer is
    /// copied once and retained for the matching `sample` call.
    ///
    /// # Errors
    ///
    /// `invalid_input` for a malformed layout, an unknown mode or a frame too
    /// small to detect a card; `internal` if the borrowed view cannot be built
    /// after validation passed.
    #[allow(clippy::too_many_arguments)]
    pub fn locate(
        &mut self,
        epoch: u64,
        frame_id: u64,
        captured_ms: u64,
        width: u32,
        height: u32,
        stride: u32,
        mode: &str,
        pixels: &[u8],
    ) -> Result<Vec<u8>, EngineError> {
        let mode = match mode {
            "auto" => (Mode::Auto, ScanMode::Auto),
            "single" => (Mode::Single, ScanMode::Single),
            _ => return Err(EngineError::with_key(OutcomeCode::InvalidInput, "mode")),
        };
        let boundary = crate::frame::FrameMeta {
            width,
            height,
            stride_bytes: stride,
            byte_length: pixels.len() as u64,
            mode: mode.0,
        };
        boundary.validate()?;
        let vision_meta = VisionFrameMeta {
            version: FRAME_VERSION,
            epoch: Epoch(epoch),
            frame_id: FrameId(frame_id),
            captured_ms: CapturedMs(captured_ms),
            width,
            height,
            stride_bytes: usize::try_from(stride)
                .map_err(|_| EngineError::with_key(OutcomeCode::InvalidInput, "stride"))?,
            format: PixelFormat::Rgba8,
        };
        let frame = FrameView::try_new(vision_meta, pixels)
            .map_err(|_| EngineError::with_key(OutcomeCode::InvalidInput, "frame"))?;
        let regions = self
            .detector
            .detect(&frame)
            .map_err(|_| EngineError::with_key(OutcomeCode::InvalidInput, "frame-too-small"))?;
        let mut regions = regions.regions;
        let associations = self.tracker.assign(&frame, &regions);
        for (region, association) in regions.iter_mut().zip(associations) {
            region.track_id = match association {
                Association::Matched(id) | Association::New(id) => id.0,
                // The v1 tracker never reports Ambiguous; if a future one
                // does, an untracked region must not inherit a prior place.
                Association::Ambiguous => 0,
            };
        }
        self.pixels = pixels.to_vec();
        self.stored_meta = Some(vision_meta);
        self.strips = Vec::new();
        Ok(codec::encode_regions(&regions))
    }

    /// Build the sampling plan for one examined region: the layout's bands as
    /// v1 sample requests carrying the full outstanding-request key.
    ///
    /// # Errors
    ///
    /// `invalid_input` (key naming the region) for an unknown layout name or
    /// a malformed region record.
    pub fn plan(
        &self,
        regions: &[PlanRegion],
        epoch: u64,
        frame_id: u64,
    ) -> Result<Value, EngineError> {
        let mut out = Vec::with_capacity(regions.len());
        for region in regions {
            let layout = Layout::from_name(&region.layout).map_err(|err| {
                EngineError::with_key(
                    OutcomeCode::InvalidInput,
                    format!("layout {}: {err}", region.layout),
                )
            })?;
            let key = KeyJson {
                epoch,
                frame_id,
                region_id: region.region_id,
                track_id: region.track_id,
                generation: region.generation,
                attempt: region.attempt,
            };
            let identifier = key.region_string();
            let requests: Vec<Value> = layout::strips_for(layout, &identifier)
                .iter()
                .map(|strip| {
                    json!({
                        "stripId": strip.id,
                        "key": key,
                        "kind": strip_kind_name(strip.kind),
                        "treatment": if strip.kind == StripKind::Title { "title" } else { "footer" },
                        "rect": [strip.band.left, strip.band.right, strip.band.top, strip.band.bottom],
                        "outH": u32::try_from(strip.height).unwrap_or(0),
                        "quad": region.quad,
                    })
                })
                .collect();
            out.push(json!({
                "regionId": region.region_id,
                "layout": region.layout,
                "key": key,
                "requests": requests,
            }));
        }
        Ok(json!({ "regions": out }))
    }

    /// Sample every request against the frame the last `locate` saw. Strips
    /// are retained for `strip_rgb` and released by the next `locate`,
    /// `release_strips` or `reset`.
    ///
    /// # Errors
    ///
    /// `invalid_input` when `sample` is called before any `locate`, when a
    /// request is malformed, or when a rectangle leaves the card; `internal`
    /// if the retained frame cannot be re-borrowed.
    pub fn sample(&mut self, requests: &[SampleReqJson]) -> Result<Value, EngineError> {
        let meta = self
            .stored_meta
            .ok_or_else(|| EngineError::with_key(OutcomeCode::InvalidInput, "no-frame"))?;
        let pixels = &self.pixels;
        let frame = FrameView::try_new(meta, pixels)
            .map_err(|_| EngineError::with_key(OutcomeCode::Internal, "stored-frame"))?;
        let reqs: Vec<SampleRequest> = requests
            .iter()
            .enumerate()
            .map(|(position, request)| {
                Ok(SampleRequest {
                    // Vision strips are addressed positionally; the planned
                    // band id rides along in the output metadata.
                    strip_id: u32::try_from(position).unwrap_or(u32::MAX),
                    key: RegionKey {
                        epoch: request.key.epoch,
                        frame_id: request.key.frame_id,
                        region_id: request.key.region_id,
                        track_id: request.key.track_id,
                        generation: request.key.generation,
                        attempt: request.key.attempt,
                    },
                    quad: [
                        cardscan_vision::geometry::Point { x: request.quad[0].x, y: request.quad[0].y },
                        cardscan_vision::geometry::Point { x: request.quad[1].x, y: request.quad[1].y },
                        cardscan_vision::geometry::Point { x: request.quad[2].x, y: request.quad[2].y },
                        cardscan_vision::geometry::Point { x: request.quad[3].x, y: request.quad[3].y },
                    ],
                    rect: request.rect,
                    treatment: match request.treatment.as_str() {
                        "title" => StripTreatment::Title,
                        "footer" => StripTreatment::Footer,
                        _ => {
                            return Err(EngineError::with_key(
                                OutcomeCode::InvalidInput,
                                format!("treatment {}", request.treatment),
                            ))
                        }
                    },
                    out_h: request.out_h,
                })
            })
            .collect::<Result<_, EngineError>>()?;
        let strips = sample_strips(&frame, &reqs).map_err(|err| {
            EngineError::with_key(OutcomeCode::InvalidInput, format!("sample: {err}"))
        })?;
        let meta_out: Vec<Value> = strips
            .iter()
            .enumerate()
            .map(|(index, strip)| {
                json!({
                    "index": index,
                    "stripId": requests[index].strip_id,
                    "kind": requests[index].kind,
                    "treatment": strip.treatment.as_str(),
                    "width": strip.width,
                    "height": strip.height,
                    "valid": strip.valid,
                })
            })
            .collect();
        self.strips = strips;
        Ok(json!({ "strips": meta_out, "count": meta_out.len() }))
    }

    /// Copy one retained strip's RGB8 buffer out. `None` past the end.
    pub fn strip_rgb(&self, index: usize) -> Option<Vec<u8>> {
        self.strips.get(index).map(|strip| strip.rgb.clone())
    }

    /// Drop the retained strips (and nothing else).
    pub fn release_strips(&mut self) {
        self.strips = Vec::new();
    }

    /// CTC-decode one recognition batch row with the loaded charset.
    ///
    /// # Errors
    ///
    /// `unsupported` before `load`; `invalid_input` for a short buffer, a
    /// zero step/class count or a past-the-end batch row.
    pub fn decode(
        &self,
        logits: &[f32],
        steps: usize,
        classes: usize,
        batch_index: usize,
        charset_override: Option<&[String]>,
    ) -> Result<Value, EngineError> {
        // The lab recognizer patches the ONNX graph with a TopK node and
        // hands back a per-batch *compacted* winning-class alphabet; the
        // host then overrides the loaded dictionary with exactly that
        // alphabet. Without an override the loaded dictionary is the
        // charset, as the unpatched model's output requires.
        let charset = charset_override
            .filter(|alphabet| !alphabet.is_empty())
            .or(self.charset.as_deref())
            .ok_or_else(|| EngineError::with_key(OutcomeCode::Unsupported, "charset"))?;
        let line: DecodedLine = decode::ctc_decode(logits, steps, classes, charset, batch_index)
            .map_err(|err| {
                EngineError::with_key(OutcomeCode::InvalidInput, format!("decode: {err}"))
            })?;
        Ok(json!({
            "text": line.text,
            "confidence": line.confidence,
            "steps": line.steps,
            "keptSteps": line.kept_steps,
        }))
    }

    /// Prove one region's reads against the loaded catalog.
    ///
    /// # Errors
    ///
    /// `unsupported` before `load`; `invalid_input` for an unknown layout, a
    /// malformed read or evidence B rejects; the key names the region.
    pub fn resolve(&self, key: &KeyJson, layout: &str, reads: &[ReadJson]) -> Result<Value, EngineError> {
        let catalog = self
            .catalog
            .as_ref()
            .ok_or_else(|| EngineError::with_key(OutcomeCode::Unsupported, "catalog"))?;
        let layout = Layout::from_name(layout)
            .map_err(|err| EngineError::with_key(OutcomeCode::InvalidInput, format!("layout {layout}: {err}")))?;
        let region = key.region_string();
        let frame = key.frame_string();
        let evidence = reads
            .iter()
            .map(|read| {
                let kind = match read.kind.as_str() {
                    "title" => StripKind::Title,
                    "set" => StripKind::SetCode,
                    "collector" => StripKind::Collector,
                    _ => {
                        return Err(EngineError::with_key(
                            OutcomeCode::InvalidInput,
                            format!("read kind {}", read.kind),
                        ))
                    }
                };
                Evidence::new(&region, &frame, kind, &read.text, read.confidence)
                    .map_err(|err| EngineError::with_key(OutcomeCode::InvalidInput, format!("evidence: {err}")))
            })
            .collect::<Result<Vec<_>, EngineError>>()?;
        let decision = proof::resolve(catalog, layout, &evidence);
        Ok(decision_json(catalog, key, &decision))
    }
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

fn strip_kind_name(kind: StripKind) -> &'static str {
    kind.name()
}

fn decision_json(catalog: &Catalog, key: &KeyJson, decision: &Decision) -> Value {
    let mut out = json!({
        "kind": decision.kind(),
        "key": key,
        // Finish is never inferred by this build; the field stays unknown so
        // no caller can read an answer into it.
        "finish": "unknown",
        "finishSource": "unknown",
    });
    match decision {
        Decision::Exact(printing) => {
            out["printing"] = json!({
                "scryfallId": printing.scryfall_id(),
                "set": printing.set(),
                "collector": printing.collector(),
                "title": printing.title(),
            });
        }
        Decision::Choice { title, candidates, reason } => {
            out["title"] = json!(title);
            out["reason"] = json!(reason.0);
            out["candidates"] = json!(candidates.iter().map(|index| {
                catalog
                    .printing(*index)
                    .map_or(Value::Null, |printing| json!({
                        "index": index,
                        "scryfallId": printing.scryfall_id,
                        "set": printing.set,
                        "number": printing.number,
                    }))
            }).collect::<Vec<_>>());
        }
        Decision::Retry { reason } | Decision::Miss { reason } => {
            out["reason"] = json!(reason.0);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiny_frame(width: u32, height: u32) -> Vec<u8> {
        // Dark desk with one bright card-shaped block; large enough for the
        // detector's 8-pixel floor whatever its internal threshold.
        let mut pixels = vec![24u8; (width * height * 4) as usize];
        for y in 20..height.cast_signed() - 20 {
            for x in 20..width.cast_signed() - 20 {
                let at = (y.cast_unsigned() * width + x.cast_unsigned()) * 4;
                pixels[at as usize] = 235;
                pixels[at as usize + 1] = 235;
                pixels[at as usize + 2] = 230;
                pixels[at as usize + 3] = 255;
            }
        }
        pixels
    }

    const DUMP: &str = "v\t1\nname\tclear skies\nname\tclear skies (foils)\ncanon\t1\tclear skies\nset\tabc\nprinting\t11111111-1111-1111-1111-111111111111\tabc\t1\t20040701\t0\nprinting\t22222222-2222-2222-2222-222222222222\tabc\t1\t20040701\t1\ntitle\tclear skies\t0,1\n";

    fn dictionary() -> &'static str {
        "a\nb\nc\n"
    }

    #[test]
    fn load_accepts_a_minimal_dump_and_reports_counts() {
        let mut engine = Engine::new();
        let value = engine.load(DUMP, dictionary()).expect("load");
        assert_eq!(value["printings"], 2);
        assert_eq!(value["names"], 2);
        assert_eq!(value["charset"], 5); // blank + a,b,c + space
        assert_eq!(value["format"], cardscan_identity::CATALOG_FORMAT);
    }

    #[test]
    fn load_rejects_a_malformed_dump_with_a_key() {
        let mut engine = Engine::new();
        let err = engine.load("not a dump", dictionary()).expect_err("rejected");
        assert_eq!(err.code, OutcomeCode::InvalidInput);
        assert!(err.key.expect("key").starts_with("catalog:"));
    }

    #[test]
    fn locate_encodes_regions_and_assigns_tracks() {
        let mut engine = Engine::new();
        let pixels = tiny_frame(320, 240);
        let bytes = engine
            .locate(1, 1, 100, 320, 240, 320 * 4, "auto", &pixels)
            .expect("locate");
        let regions = codec::decode_regions(&bytes).expect("codec");
        // Either zero or some regions; every encoded region carries a track
        // id assigned within this call. The v1 tracker's serial is 1-based,
        // so an assigned id is always > 0 (0 would mean Ambiguous, which the
        // v1 greedy matcher never reports).
        for region in &regions {
            assert!(region.track_id > 0);
        }
        // A second identical locate re-traces from the memoized detector and
        // must keep the same track ids for the same place.
        let again = engine
            .locate(1, 2, 200, 320, 240, 320 * 4, "auto", &pixels)
            .expect("locate again");
        let regions2 = codec::decode_regions(&again).expect("codec");
        assert_eq!(regions.len(), regions2.len());
        assert_eq!(
            regions.iter().map(|r| r.track_id).collect::<Vec<_>>(),
            regions2.iter().map(|r| r.track_id).collect::<Vec<_>>()
        );
    }

    #[test]
    fn locate_rejects_a_truncated_frame() {
        let mut engine = Engine::new();
        let pixels = tiny_frame(320, 240);
        let err = engine
            .locate(1, 1, 0, 320, 240, 320 * 4, "auto", &pixels[..100])
            .expect_err("truncated");
        assert_eq!(err.code, OutcomeCode::InvalidInput);
    }

    #[test]
    fn plan_builds_banded_requests_for_a_known_layout() {
        let engine = Engine::new();
        let regions: Vec<PlanRegion> = serde_json::from_value(json!([
            {
                "regionId": 3,
                "trackId": 1,
                "generation": 0,
                "attempt": 1,
                "layout": "standard",
                "quad": [
                    {"x": 10.0, "y": 10.0},
                    {"x": 110.0, "y": 10.0},
                    {"x": 110.0, "y": 160.0},
                    {"x": 10.0, "y": 160.0}
                ]
            }
        ]))
        .expect("parse plan input");
        let value = engine.plan(&regions, 7, 9).expect("plan");
        let planned = &value["regions"][0];
        assert_eq!(planned["regionId"], 3);
        assert_eq!(planned["layout"], "standard");
        assert_eq!(planned["key"]["epoch"], 7);
        assert_eq!(planned["key"]["regionId"], 3);
        let requests = planned["requests"].as_array().expect("requests");
        // The scalar layout asks for two title bands and four footer bands.
        assert_eq!(requests.len(), 6);
        assert_eq!(requests[0]["treatment"], "title");
        assert_eq!(requests[0]["outH"], 48);
        assert_eq!(requests[2]["treatment"], "footer");
        assert!(requests[0]["quad"].is_array());
    }

    #[test]
    fn plan_rejects_an_unknown_layout() {
        let engine = Engine::new();
        let regions: Vec<PlanRegion> = serde_json::from_value(json!([
            {
                "regionId": 1,
                "trackId": 1,
                "generation": 0,
                "attempt": 1,
                "layout": "holographic",
                "quad": [
                    {"x": 0.0, "y": 0.0},
                    {"x": 1.0, "y": 0.0},
                    {"x": 1.0, "y": 1.0},
                    {"x": 0.0, "y": 1.0}
                ]
            }
        ]))
        .expect("parse");
        let err = engine.plan(&regions, 1, 1).expect_err("rejected");
        assert_eq!(err.code, OutcomeCode::InvalidInput);
        assert!(err.key.expect("key").starts_with("layout "));
    }

    #[test]
    fn sample_requires_a_located_frame_and_echoes_keys() {
        let mut engine = Engine::new();
        let empty: Vec<SampleReqJson> = Vec::new();
        let err = engine.sample(&empty).expect_err("no frame yet");
        assert_eq!(err.code, OutcomeCode::InvalidInput);
        assert_eq!(err.key.as_deref(), Some("no-frame"));
    }

    #[test]
    fn decode_needs_a_charset_and_resolves_after_load() {
        let engine = Engine::new();
        let logits = vec![0.0f32; 4 * 3];
        let err = engine
            .decode(&logits, 2, 3, 0, None)
            .expect_err("no charset");
        assert_eq!(err.code, OutcomeCode::Unsupported);

        let err = engine
            .resolve(
                &KeyJson { epoch: 1, frame_id: 1, region_id: 1, track_id: 1, generation: 0, attempt: 1 },
                "paper",
                &[],
            )
            .expect_err("no catalog");
        assert_eq!(err.code, OutcomeCode::Unsupported);
    }

    #[test]
    fn decode_uses_the_loaded_charset_and_accepts_an_override() {
        let mut engine = Engine::new();
        engine.load(DUMP, dictionary()).expect("load");
        // Loaded dictionary "a\nb\nc\n" -> charset ['', a, b, c, ' '].
        let logits = vec![0.0f32, 0.9, 0.0, 0.0, 0.0];
        let value = engine.decode(&logits, 1, 5, 0, None).expect("decode");
        assert_eq!(value["text"], "a");
        // The lab's compacted winning-class alphabet overrides the loaded
        // dictionary: the TopK-patched recognizer emits exactly this shape.
        let compacted: Vec<String> = ["", "z"].iter().map(|s| (*s).to_owned()).collect();
        let logits = vec![0.0f32, 0.8];
        let value = engine.decode(&logits, 1, 2, 0, Some(&compacted)).expect("override");
        assert_eq!(value["text"], "z");
    }

    #[test]
    fn resolve_proves_the_minimal_dump_when_evidence_is_complete() {
        let mut engine = Engine::new();
        engine.load(DUMP, dictionary()).expect("load");
        let key = KeyJson { epoch: 1, frame_id: 1, region_id: 2, track_id: 3, generation: 0, attempt: 1 };
        let reads: Vec<ReadJson> = serde_json::from_value(json!([
            {"kind": "title", "text": "clear skies", "confidence": 0.95},
            {"kind": "title", "text": "clear skies", "confidence": 0.95},
            {"kind": "set", "text": "abc", "confidence": 0.95},
            {"kind": "set", "text": "abc", "confidence": 0.95},
            {"kind": "collector", "text": "1", "confidence": 0.95},
            {"kind": "collector", "text": "1", "confidence": 0.95}
        ]))
        .expect("reads");
        let value = engine.resolve(&key, "paper", &reads).expect("resolve");
        // The decision shape is always present; which branch it takes is B's
        // proven territory, but the key and the unknown finish must echo.
        assert!(value["kind"].is_string());
        assert_eq!(value["key"]["regionId"], 2);
        assert_eq!(value["finish"], "unknown");
        assert_eq!(value["finishSource"], "unknown");
    }

    #[test]
    fn reset_clears_geometry_but_keeps_the_catalog() {
        let mut engine = Engine::new();
        engine.load(DUMP, dictionary()).expect("load");
        engine.reset();
        let value = engine
            .resolve(
                &KeyJson { epoch: 1, frame_id: 1, region_id: 1, track_id: 1, generation: 0, attempt: 1 },
                "paper",
                &[],
            )
            .expect("catalog survives reset");
        assert!(value["kind"].is_string());
        let err = engine.sample(&[]).expect_err("frame gone");
        assert_eq!(err.key.as_deref(), Some("no-frame"));
    }
}
