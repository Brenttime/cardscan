//! The wasm-bindgen export surface (plan §3 callable boundary, JS side).
//!
//! These are the functions the host's `bridge.mjs` calls into the WASM module.
//! The ABI handshake and frame validation run today; the engine dispatch
//! (`locate`, `sample`, `plan`, `pack`, `resolve`) returns `unsupported` until
//! the vision (A) and identity (B) crates are linked at integration, so a host
//! that selects the Rust path before those land cleanly falls back to the
//! validated JS baseline instead of guessing.

use wasm_bindgen::prelude::*;

use crate::abi::EngineAbi;
use crate::frame::{FrameMeta, Mode};
use crate::outcome::{boundary_json, EngineError, OutcomeCode};

/// JavaScript numbers are f64, so integers above 2^53 - 1 are not exactly
/// representable anyway; byte lengths are bounded here rather than casting
/// `u64::MAX` to f64 (which would lose precision).
const MAX_EXACT_F64: f64 = 9_007_199_254_740_991.0;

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

/// Engine dispatch placeholder. The vision and identity engines are separate
/// crates linked at integration; until then every engine call is `unsupported`
/// so the host keeps the JS baseline. `op` names the operation for the log.
#[wasm_bindgen]
#[must_use]
pub fn engine_call(op: &str) -> String {
    let _ = op; // recorded by the host; the placeholder always declines.
    let declined: Result<(), EngineError> = Err(EngineError::new(OutcomeCode::Unsupported));
    boundary_json(&declined)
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
