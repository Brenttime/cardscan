//! The wasm-bindgen export surface (plan §3 callable boundary, JS side).
//!
//! These are the functions the host's `bridge.mjs` calls into the WASM
//! module. The ABI handshake and frame validation gate every engine call; the
//! engine wiring (vision A + identity B, linked into this build) is reached
//! through the role-specific exports below. Every engine call answers with the
//! v1 boundary envelope: `{"ok":true,"value":...}` or
//! `{"ok":false,"code":...,"key":...}`. There is no placeholder dispatch: a
//! capability this build does not have answers `unsupported` through the same
//! envelope, never a fabricated value.
//!
//! Pixels travel as transferable buffers (`&[u8]` / `Uint8Array`), never as
//! JSON or base64. Strings on the wire carry only metadata: frame numbers,
//! layout names, catalog text and decoded reads.

use std::cell::{Ref, RefCell, RefMut};

use wasm_bindgen::prelude::*;

use crate::abi::EngineAbi;
use crate::engine::{Engine, KeyJson, PlanRegion, ReadJson, SampleReqJson};
use crate::frame::{FrameMeta, Mode};
use crate::outcome::{boundary_json, EngineError, OutcomeCode};

/// JavaScript numbers are f64, so integers above 2^53 - 1 are not exactly
/// representable anyway; byte lengths are bounded here rather than casting
/// `u64::MAX` to f64 (which would lose precision).
const MAX_EXACT_F64: f64 = 9_007_199_254_740_991.0;

thread_local! {
    /// The engine instance behind this boundary. One worker, one engine: the
    /// host serialises engine calls, so the interior mutability is a single
    /// borrow at a time and a nested call is a host bug, answered `internal`.
    static ENGINE: RefCell<Engine> = RefCell::new(Engine::new());
}

/// The contract version this build implements. The host compares this to the
/// version it was compiled against before dispatching any work.
#[wasm_bindgen]
#[must_use]
pub fn contract_version() -> u32 {
    crate::abi::CONTRACT_VERSION
}

/// The full ABI descriptor as JSON, for capability detection and staleness
/// checks. See `EngineAbi`.
///
/// # Panics
///
/// Never in practice: the ABI descriptor is a fixed struct of plain fields, so
/// serialisation cannot fail. The `expect` documents that invariant.
#[wasm_bindgen]
#[must_use]
pub fn abi_json() -> String {
    serde_json::to_string(&EngineAbi::this_build()).expect("ABI always serialises")
}

/// Validate frame layout metadata before any pixel is indexed. Returns the
/// boundary envelope: `{ "ok": true, "value": null }` when the layout is
/// sound, or `{ "ok": false, "code": "invalid_input" }` otherwise.
///
/// `byte_length` arrives as an f64 because JavaScript numbers are doubles; it
/// must be a finite, non-negative whole number within u64 range.
#[wasm_bindgen]
#[must_use]
pub fn check_frame_meta(
    width: u32,
    height: u32,
    stride_bytes: u32,
    byte_length: f64,
    mode: &str,
) -> String {
    let result = validate_frame_meta(width, height, stride_bytes, byte_length, mode);
    boundary_json(&result)
}

/// Locate every region of one frame with the vision engine (A).
///
/// `pixels` is the RGBA8 frame (transferable, never base64). `epoch`,
/// `frame_id` and `captured_ms` arrive as f64 and must be exact whole numbers.
/// `mode` is `auto` or `single`.
///
/// On success the return value is the lane-A codec byte stream of the tracked
/// regions (a `Uint8Array`); on failure it is the boundary envelope JSON
/// string, exactly as every other engine call answers.
///
/// The argument list is the frozen host boundary: pixels plus the frame stamp
/// and layout the contract names, so it cannot be regrouped into a struct
/// without changing what `bridge.mjs` passes.
#[expect(
    clippy::too_many_arguments,
    reason = "the v1 export signature is frozen for the host's JS call site"
)]
#[wasm_bindgen]
#[must_use]
pub fn vision_locate(
    pixels: &[u8],
    epoch: f64,
    frame_id: f64,
    captured_ms: f64,
    width: u32,
    height: u32,
    stride_bytes: u32,
    mode: &str,
) -> JsValue {
    let (Some(epoch), Some(frame_id), Some(captured_ms)) = (
        exact_u64(epoch),
        exact_u64(frame_id),
        exact_u64(captured_ms),
    ) else {
        let err = EngineError::with_key(OutcomeCode::InvalidInput, "frame-ids");
        return envelope_json(&Err::<Vec<u8>, _>(err));
    };
    let outcome = ENGINE.with(|engine| {
        borrow_engine_mut(engine).and_then(|mut engine| {
            engine.locate(
                epoch,
                frame_id,
                captured_ms,
                width,
                height,
                stride_bytes,
                mode,
                pixels,
            )
        })
    });
    match outcome {
        Ok(bytes) => js_sys::Uint8Array::from(&bytes[..]).into(),
        Err(err) => envelope_json::<Vec<u8>>(&Err(err)),
    }
}

/// Sample every request against the frame the last `vision_locate` saw.
/// `requests_json` is the array of v1 sample requests; strips are retained for
/// `strip_rgb` until released.
#[wasm_bindgen]
#[must_use]
pub fn vision_sample(requests_json: &str) -> String {
    let outcome = parse_requests(requests_json).and_then(|requests| {
        ENGINE.with(|engine| {
            borrow_engine_mut(engine).and_then(|mut engine| engine.sample(&requests))
        })
    });
    boundary_json(&outcome)
}

/// Copy one retained strip's RGB8 buffer out (`Uint8Array`), or `null` when
/// the index is past the end of the retained strips.
#[wasm_bindgen]
#[must_use]
pub fn strip_rgb(index: u32) -> Option<Vec<u8>> {
    ENGINE.with(|engine| match engine.try_borrow() {
        Ok(engine) => engine.strip_rgb(usize::try_from(index).ok()?),
        Err(_) => None,
    })
}

/// Drop the strips retained by the last `vision_sample`. The frame buffer and
/// geometry state survive; `engine_reset` clears everything.
#[wasm_bindgen]
#[must_use]
pub fn release_strips() -> String {
    let outcome = ENGINE.with(|engine| {
        borrow_engine_mut(engine).map(|mut engine| {
            engine.release_strips();
        })
    });
    boundary_json(&outcome)
}

/// Parse the host's catalog dump and recognition dictionary once and retain
/// them for `identity_decode` / `identity_resolve`.
#[wasm_bindgen]
#[must_use]
pub fn identity_load(dump: &str, dictionary: &str) -> String {
    let outcome = ENGINE.with(|engine| {
        borrow_engine_mut(engine).and_then(|mut engine| engine.load(dump, dictionary))
    });
    boundary_json(&outcome)
}

/// Build the sampling plan for the examined regions. `regions_json` is the
/// array of v1 plan regions (identity + geometry), `epoch`/`frame_id` bind the
/// plan to the outstanding request keys.
#[wasm_bindgen]
#[must_use]
pub fn identity_plan(regions_json: &str, epoch: f64, frame_id: f64) -> String {
    let (Some(epoch), Some(frame_id)) = (exact_u64(epoch), exact_u64(frame_id)) else {
        let err = EngineError::with_key(OutcomeCode::InvalidInput, "frame-ids");
        return boundary_json(&Err::<serde_json::Value, _>(err));
    };
    let outcome = serde_json::from_str::<Vec<PlanRegion>>(regions_json)
        .map_err(|err| {
            EngineError::with_key(OutcomeCode::InvalidInput, format!("plan input: {err}"))
        })
        .and_then(|regions| {
            ENGINE.with(|engine| {
                let engine = borrow_engine(engine)?;
                engine.plan(&regions, epoch, frame_id)
            })
        });
    boundary_json(&outcome)
}

/// CTC-decode one recognition batch row with the loaded charset. `logits` is
/// the raw model output row for the whole batch as f32 (transferable);
/// `steps` and `classes` are the model's output dimensions and `batch_index`
/// selects this strip's row.
///
/// `charset_json` is the one optional argument: wasm-bindgen implements
/// `OptionFromWasmAbi` only for an owned `String`, so it cannot be borrowed
/// even though the body only reads it.
#[expect(
    clippy::needless_pass_by_value,
    reason = "wasm-bindgen takes an optional export argument only as an owned String"
)]
#[wasm_bindgen]
#[must_use]
pub fn identity_decode(
    logits: &[f32],
    steps: u32,
    classes: u32,
    batch_index: u32,
    charset_json: Option<String>,
) -> String {
    let outcome = (|| -> Result<serde_json::Value, EngineError> {
        let steps = usize::try_from(steps)
            .map_err(|_| EngineError::with_key(OutcomeCode::InvalidInput, "steps"))?;
        let classes = usize::try_from(classes)
            .map_err(|_| EngineError::with_key(OutcomeCode::InvalidInput, "classes"))?;
        let batch_index = usize::try_from(batch_index)
            .map_err(|_| EngineError::with_key(OutcomeCode::InvalidInput, "batchIndex"))?;
        // The lab recognizer hands back a per-batch compacted winning-class
        // alphabet; the host passes it here so the decoder validates against
        // exactly the alphabet the model emitted. Null falls back to the
        // dictionary loaded with `identity_load`.
        let charset: Option<Vec<String>> = match charset_json.as_deref() {
            Some(json) => Some(serde_json::from_str(json).map_err(|err| {
                EngineError::with_key(OutcomeCode::InvalidInput, format!("charset: {err}"))
            })?),
            None => None,
        };
        ENGINE.with(|engine| {
            let engine = borrow_engine(engine)?;
            engine.decode(logits, steps, classes, batch_index, charset.as_deref())
        })
    })();
    boundary_json(&outcome)
}

/// Prove one region's decoded reads against the loaded catalog. `key_json` is
/// the full outstanding-request key, `layout` the geometry lane's layout name,
/// `reads_json` the array of decoded reads. The decision always echoes the key
/// and never infers a finish.
#[wasm_bindgen]
#[must_use]
pub fn identity_resolve(key_json: &str, layout: &str, reads_json: &str) -> String {
    let outcome = (|| -> Result<serde_json::Value, EngineError> {
        let key: KeyJson = serde_json::from_str(key_json).map_err(|err| {
            EngineError::with_key(OutcomeCode::InvalidInput, format!("key: {err}"))
        })?;
        let reads: Vec<ReadJson> = serde_json::from_str(reads_json).map_err(|err| {
            EngineError::with_key(OutcomeCode::InvalidInput, format!("reads: {err}"))
        })?;
        ENGINE.with(|engine| {
            let engine = borrow_engine(engine)?;
            engine.resolve(&key, layout, &reads)
        })
    })();
    boundary_json(&outcome)
}

/// Clear all geometry state, buffers and retained strips. The catalog and
/// charset survive: they are host inputs, not per-presentation state.
#[wasm_bindgen]
#[must_use]
pub fn engine_reset() -> String {
    let outcome = ENGINE.with(|engine| {
        borrow_engine_mut(engine).map(|mut engine| {
            engine.reset();
        })
    });
    boundary_json(&outcome)
}

/// Borrow the engine for a read-only call, mapping a nested borrow (a host
/// bug: the host serialises engine calls) to `internal`.
fn borrow_engine(engine: &RefCell<Engine>) -> Result<Ref<'_, Engine>, EngineError> {
    engine
        .try_borrow()
        .map_err(|_| EngineError::with_key(OutcomeCode::Internal, "reentrant"))
}

/// Borrow the engine for a call that mutates it, with the same mapping: a
/// nested borrow means the host called into the boundary re-entrantly, which
/// is answered `internal` rather than panicked on.
fn borrow_engine_mut(engine: &RefCell<Engine>) -> Result<RefMut<'_, Engine>, EngineError> {
    engine
        .try_borrow_mut()
        .map_err(|_| EngineError::with_key(OutcomeCode::Internal, "reentrant"))
}

/// Parse a JSON array of sample requests, naming the failure in the key.
fn parse_requests(requests_json: &str) -> Result<Vec<SampleReqJson>, EngineError> {
    serde_json::from_str(requests_json).map_err(|err| {
        EngineError::with_key(OutcomeCode::InvalidInput, format!("sample input: {err}"))
    })
}

/// A finite, non-negative whole f64 within exact u64 range.
fn exact_u64(value: f64) -> Option<u64> {
    if value.is_finite() && value >= 0.0 && value.fract() == 0.0 && value <= MAX_EXACT_F64 {
        // Safe: `value` was just proved a whole number in u64 range.
        #[expect(
            clippy::cast_possible_truncation,
            reason = "value validated as a finite non-negative whole number in u64 range above"
        )]
        #[expect(
            clippy::cast_sign_loss,
            reason = "value validated as non-negative above"
        )]
        return Some(value as u64);
    }
    None
}

/// Serialise a declined engine call as the boundary envelope JSON string.
fn envelope_json<T: serde::Serialize>(result: &Result<T, EngineError>) -> JsValue {
    JsValue::from_str(&boundary_json(result))
}

/// Parse and validate the raw arguments into a `FrameMeta`, returning
/// `invalid_input` for an unknown mode or a malformed byte length. Kept free of
/// wasm types so the concrete `Result<(), EngineError>` return type pins the
/// boundary envelope's `Ok` type at every call site.
fn validate_frame_meta(
    width: u32,
    height: u32,
    stride_bytes: u32,
    byte_length: f64,
    mode: &str,
) -> Result<(), EngineError> {
    let parsed_mode = match mode {
        "auto" => Mode::Auto,
        "single" => Mode::Single,
        _ => return Err(EngineError::new(OutcomeCode::InvalidInput)),
    };
    let whole = byte_length.is_finite() && byte_length >= 0.0 && byte_length.fract() == 0.0;
    if !whole || byte_length > MAX_EXACT_F64 {
        return Err(EngineError::new(OutcomeCode::InvalidInput));
    }
    // Safe: `whole` proved a finite non-negative whole number within u64 range.
    #[expect(
        clippy::cast_sign_loss,
        clippy::cast_possible_truncation,
        reason = "byte_length validated as a finite non-negative whole number in u64 range above"
    )]
    let bytes = byte_length as u64;
    let meta = FrameMeta {
        width,
        height,
        stride_bytes,
        byte_length: bytes,
        mode: parsed_mode,
    };
    meta.validate()
}
