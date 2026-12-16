//! Typed failures for the identity engine.
//!
//! Recognition outcomes are *not* errors: an unresolved card is a
//! [`crate::proof::Decision`], not a `Result`. This module carries only
//! technical failures: malformed host input, an index this build cannot read,
//! or an internal inconsistency.

use std::fmt;

/// Why an identity call could not produce a value.
///
/// Variants map onto the interface v1 rejection codes at the adapter
/// boundary: [`IdentityError::InvalidInput`] -> `invalid_input`,
/// [`IdentityError::Unsupported`] -> `unsupported`,
/// [`IdentityError::Internal`] -> `internal`. Cancellation and device loss
/// are host concerns and are not modelled here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityError {
    /// The caller supplied data this crate refuses to index or sample.
    /// The message names the violated precondition; it never contains pixels.
    InvalidInput(String),
    /// A well-formed request this build cannot serve, for example a strip
    /// band outside every layout profile, or a feature compiled out.
    Unsupported(String),
    /// The input was accepted but an internal invariant did not hold.
    /// Reaching one is a bug, not a recognition result.
    Internal(String),
}

impl IdentityError {
    /// Stable machine-readable code for the interface v1 rejection envelope.
    #[must_use]
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidInput(_) => "invalid_input",
            Self::Unsupported(_) => "unsupported",
            Self::Internal(_) => "internal",
        }
    }
}

impl fmt::Display for IdentityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput(m) => write!(f, "invalid input: {m}"),
            Self::Unsupported(m) => write!(f, "unsupported: {m}"),
            Self::Internal(m) => write!(f, "internal: {m}"),
        }
    }
}

impl std::error::Error for IdentityError {}

/// Convenience result alias used across the crate.
pub type Result<T> = std::result::Result<T, IdentityError>;
