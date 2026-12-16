//! Portable vision core for Cardscan (lane A).
//!
//! Responsibility: geometry, perspective rectification, outline detection,
//! oriented strip sampling, bounded preview crops, physical tracking and
//! bounded scheduling over a validated camera frame. It performs **no** OCR,
//! identity resolution, catalog access, pricing or proof decisions — those
//! belong to the identity lane (B) and the platform lane (C).
//!
//! The crate is synchronous, allocation-bounded where it matters, safe Rust
//! (`#![forbid(unsafe_code)]` via the `unsafe_code` lint) and dependency-free,
//! so the same source builds for the host and `wasm32-unknown-unknown`.
//!
//! # Interface v1 shape
//!
//! The two entry points mirror the frozen callable boundary:
//!
//! * [`locate`](fn@locate) — `locate(frame, mode) -> Outcome<Regions>`
//! * [`sample`](fn@sample) — `sample(frame, requests) -> Outcome<Strips>`
//!
//! Every call returns an [`Outcome`]: either `{ ok: true, value }` or
//! `{ ok: false, code, key }` where `code` is one of the [`EngineErrorCode`]
//! variants (`invalid_input`, `unsupported`, `cancelled`, `device_lost`,
//! `deadline`, `internal`). Vision never retries in place; it reports a typed
//! outcome and lets the host schedule a fresh read on a later frame.
//!
//! Coordinates are top-left origin, pixels in native orientation, unmirrored.
//! Rotation is clockwise degrees in `{0, 90, 180, 270}` and is descriptive
//! only after corner ordering.

#![forbid(unsafe_code)]

pub mod codec;
pub mod frame;
pub mod geometry;
pub mod orient;
pub mod preview;
pub mod regions;
pub mod sample;
pub mod schedule;
pub mod simd;
pub mod tracks;

use frame::FrameView;

pub use frame::{FrameMeta, PixelFormat};
pub use geometry::{Quad, RotationCw};
pub use orient::Orientation;
pub use preview::Preview;
pub use regions::{Region, RegionDetector, ScanMode};
pub use sample::{SampleRequest, Strip, StripTreatment};
pub use schedule::{SchedulePlan, Scheduler};
pub use tracks::{RegionTracker, TrackId};

/// Monotonic identifier of a camera frame, allocated by the host.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash)]
pub struct FrameId(pub u64);

/// Monotonic epoch; advanced by the host on reset before cancellation.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash)]
pub struct Epoch(pub u64);

/// Capture timestamp in the host's monotonic clock domain (milliseconds).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash)]
pub struct CapturedMs(pub u64);

/// Outcome success/failure envelope shared by every callable boundary.
///
/// On failure the `key` is the opaque item the failure is attributed to (a
/// frame, region or strip identifier rendered by the host); it is never raw
/// pixel data.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome<T> {
    /// Success with the produced value.
    Ok {
        /// The produced value.
        value: T,
    },
    /// Typed failure with a stable machine code and an opaque key.
    Err {
        /// Stable failure code.
        code: EngineErrorCode,
        /// Opaque key identifying the failing item (never pixels).
        key: String,
    },
}

impl<T> Outcome<T> {
    /// `true` when the outcome carries a value.
    #[must_use]
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok { .. })
    }

    /// Borrow the success value, if any.
    #[must_use]
    pub fn ok(self) -> Option<T> {
        match self {
            Self::Ok { value } => Some(value),
            Self::Err { .. } => None,
        }
    }

    /// Map the success value, preserving the failure envelope.
    #[must_use]
    pub fn map<U>(self, f: impl FnOnce(T) -> U) -> Outcome<U> {
        match self {
            Self::Ok { value } => Outcome::Ok { value: f(value) },
            Self::Err { code, key } => Outcome::Err { code, key },
        }
    }
}

/// Stable machine-readable failure codes from interface v1.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EngineErrorCode {
    /// Input failed validation (dimensions, stride, bounds, nonfinite).
    InvalidInput,
    /// The requested operation is not supported on this build/target.
    Unsupported,
    /// The caller cancelled the work.
    Cancelled,
    /// The capture device was lost.
    DeviceLost,
    /// A deadline elapsed before the work could complete.
    Deadline,
    /// An unexpected internal failure.
    Internal,
}

impl EngineErrorCode {
    /// The v1 wire string for this code.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InvalidInput => "invalid_input",
            Self::Unsupported => "unsupported",
            Self::Cancelled => "cancelled",
            Self::DeviceLost => "device_lost",
            Self::Deadline => "deadline",
            Self::Internal => "internal",
        }
    }
}

/// A library failure with an associated v1 code.
#[derive(Clone, Debug, PartialEq)]
pub struct EngineError {
    /// Stable code.
    pub code: EngineErrorCode,
    /// Human-readable detail for logs (never contains pixels).
    pub message: String,
}

impl EngineError {
    /// Create a library error carrying a stable [`EngineErrorCode`].
    #[must_use]
    pub fn new(code: EngineErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl From<frame::FrameError> for EngineError {
    fn from(e: frame::FrameError) -> Self {
        EngineError::new(EngineErrorCode::InvalidInput, e.to_string())
    }
}

/// Locate every visible, legible card region in `frame` under `mode`.
///
/// # Errors
///
/// [`EngineErrorCode::InvalidInput`] when the frame metadata is inconsistent
/// (bad dimensions, stride, format or pixel length);
/// [`EngineErrorCode::Internal`] otherwise (the detector is total on a valid
/// frame, so this is reserved for future fallible stages).
pub fn locate(frame: &FrameView<'_>, mode: ScanMode) -> Outcome<regions::Regions> {
    let _ = mode;
    match regions::detect(frame) {
        Ok(value) => Outcome::Ok { value },
        Err(_) => Outcome::Err {
            code: EngineErrorCode::InvalidInput,
            key: format!("frame:{}x{}", frame.meta.width, frame.meta.height),
        },
    }
}

/// Sample oriented RGB8 strips for `requests` from `frame`.
///
/// # Errors
///
/// [`EngineErrorCode::InvalidInput`] for a bad frame or a request whose
/// rectangle/output dimensions are malformed; [`EngineErrorCode::Internal`] on
/// a sampling failure that a valid frame should not reach.
pub fn sample(frame: &FrameView<'_>, requests: &[SampleRequest]) -> Outcome<Vec<Strip>> {
    match sample::sample_strips(frame, requests) {
        Ok(value) => Outcome::Ok { value },
        Err(_) => Outcome::Err {
            code: EngineErrorCode::InvalidInput,
            key: format!("frame:{}x{}", frame.meta.width, frame.meta.height),
        },
    }
}
