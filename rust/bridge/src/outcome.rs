//! The `Outcome` envelope every engine call returns (plan §3, callable
//! boundary).
//!
//! A call yields either a value or one of six typed failure codes. Providers
//! may throw; the boundary catches and maps to a code. Cancellation and invalid
//! input never retry in place. Library code uses `Result<T, EngineError>`; the
//! wasm layer serialises it to the `{ ok, value }` / `{ ok, code, key }` JSON
//! shape that `contracts/v1/engine.d.ts` describes.

use serde::{Deserialize, Serialize};

/// Why a call failed. Never a thrown value crossing the boundary.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutcomeCode {
    /// The input failed validation (bad dimensions, stride, bounds, shape).
    InvalidInput,
    /// The requested capability or asset is not available in this build.
    Unsupported,
    /// The caller cancelled before the work committed.
    Cancelled,
    /// The input device was lost mid-call.
    DeviceLost,
    /// A deadline elapsed before the work committed.
    Deadline,
    /// An internal invariant failed; the original cause is preserved in logs.
    Internal,
}

impl OutcomeCode {
    /// The canonical `snake_case` wire string for this code.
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

/// A typed engine failure: a code plus an optional opaque request key that
/// identifies the work that failed, never raw pixels.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct EngineError {
    /// The failure category.
    pub code: OutcomeCode,
    /// An opaque key (e.g. a request key string) when the failure is per-item.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub key: Option<String>,
}

impl EngineError {
    /// Build an error from just a code.
    #[must_use]
    pub const fn new(code: OutcomeCode) -> Self {
        Self { code, key: None }
    }

    /// Build an error carrying an opaque key.
    #[must_use]
    pub fn with_key(code: OutcomeCode, key: impl Into<String>) -> Self {
        Self {
            code,
            key: Some(key.into()),
        }
    }
}

impl From<OutcomeCode> for EngineError {
    fn from(code: OutcomeCode) -> Self {
        Self::new(code)
    }
}

/// Serialise a `Result` into the boundary envelope JSON:
/// `{ "ok": true, "value": ... }` or `{ "ok": false, "code": ..., "key": ... }`.
///
/// # Panics
/// Never; serialisation of the contract types cannot fail.
#[must_use]
pub fn boundary_json<T: Serialize>(result: &Result<T, EngineError>) -> String {
    match result {
        Ok(value) => {
            #[derive(Serialize)]
            struct Ok<'a, T> {
                ok: bool,
                value: &'a T,
            }
            serde_json::to_string(&Ok { ok: true, value }).expect("contract types always serialise")
        }
        Err(err) => {
            #[derive(Serialize)]
            struct Err<'a> {
                ok: bool,
                code: &'a OutcomeCode,
                #[serde(skip_serializing_if = "Option::is_none")]
                key: &'a Option<String>,
            }
            serde_json::to_string(&Err {
                ok: false,
                code: &err.code,
                key: &err.key,
            })
            .expect("contract types always serialise")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_code_has_a_stable_wire_string() {
        assert_eq!(OutcomeCode::InvalidInput.as_str(), "invalid_input");
        assert_eq!(OutcomeCode::Unsupported.as_str(), "unsupported");
        assert_eq!(OutcomeCode::Cancelled.as_str(), "cancelled");
        assert_eq!(OutcomeCode::DeviceLost.as_str(), "device_lost");
        assert_eq!(OutcomeCode::Deadline.as_str(), "deadline");
        assert_eq!(OutcomeCode::Internal.as_str(), "internal");
    }

    #[test]
    fn ok_envelope_carries_the_value() {
        let result: Result<u32, EngineError> = Ok(42);
        assert_eq!(boundary_json(&result), r#"{"ok":true,"value":42}"#);
    }

    #[test]
    fn error_envelope_carries_the_code_and_omits_an_absent_key() {
        let result: Result<u32, EngineError> = Err(EngineError::new(OutcomeCode::Deadline));
        assert_eq!(boundary_json(&result), r#"{"ok":false,"code":"deadline"}"#);
    }

    #[test]
    fn error_envelope_includes_a_key_when_present() {
        let result: Result<u32, EngineError> =
            Err(EngineError::with_key(OutcomeCode::InvalidInput, "frame-7"));
        assert_eq!(
            boundary_json(&result),
            r#"{"ok":false,"code":"invalid_input","key":"frame-7"}"#
        );
    }
}
