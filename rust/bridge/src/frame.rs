//! Frame metadata validation (plan §3, Host -> Vision `locate`).
//!
//! The host hands the vision engine one RGBA8 frame. Before any pixel is
//! indexed the engine validates dimensions, row stride, pixel-format length and
//! mode with checked arithmetic, confirming the last accessible byte (including
//! row padding) exists. A truncated, zero-sized or malformed frame is rejected
//! as `invalid_input` here, never by an out-of-bounds panic later.

use serde::{Deserialize, Serialize};

use crate::outcome::{EngineError, OutcomeCode};

/// Capture mode. Auto and Single differ in scheduling, never in truth standard.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Scan the whole scene, scheduling every visible region.
    Auto,
    /// Read a single focused card.
    Single,
}

/// Validated-on-use metadata for one RGBA8 frame. The pixel buffer itself moves
/// by transfer or a scoped view and is not part of this struct.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct FrameMeta {
    /// Frame width in pixels.
    pub width: u32,
    /// Frame height in pixels.
    pub height: u32,
    /// Bytes per row of the pixel buffer, including any row padding.
    pub stride_bytes: u32,
    /// Total length of the pixel buffer in bytes.
    pub byte_length: u64,
    /// Capture mode.
    pub mode: Mode,
}

impl FrameMeta {
    /// Validate this metadata, returning `invalid_input` on any layout problem.
    ///
    /// Checks, in order: positive dimensions, a stride that can hold one RGBA8
    /// row, and a buffer long enough to reach the last pixel of the last row
    /// (including row padding). All arithmetic is checked, so an oversized
    /// frame cannot overflow into a false pass.
    ///
    /// # Errors
    ///
    /// Returns `invalid_input` when dimensions are zero, the stride cannot
    /// hold one RGBA8 row, or the buffer is too short to reach the last pixel.
    pub fn validate(&self) -> Result<(), EngineError> {
        if self.width == 0 || self.height == 0 {
            return Err(EngineError::new(OutcomeCode::InvalidInput));
        }
        // One RGBA8 row needs at least width * 4 bytes; the stride may pad.
        let min_row = u64::from(self.width)
            .checked_mul(4)
            .ok_or(EngineError::new(OutcomeCode::InvalidInput))?;
        if u64::from(self.stride_bytes) < min_row {
            return Err(EngineError::new(OutcomeCode::InvalidInput));
        }
        // The last accessible byte is the final pixel of the final row, which
        // sits at (height - 1) full strides plus one full row of pixels.
        let full_strides = u64::from(self.height - 1).checked_mul(u64::from(self.stride_bytes));
        let last_pixel = full_strides.and_then(|s| s.checked_add(min_row));
        match last_pixel {
            Some(needed) if self.byte_length >= needed => Ok(()),
            _ => Err(EngineError::new(OutcomeCode::InvalidInput)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(width: u32, height: u32, stride: u32, bytes: u64) -> FrameMeta {
        FrameMeta {
            width,
            height,
            stride_bytes: stride,
            byte_length: bytes,
            mode: Mode::Auto,
        }
    }

    #[test]
    fn accepts_a_tightly_packed_frame() {
        // 640x480 RGBA8, no padding: stride 2560, buffer 2560*480.
        assert!(meta(640, 480, 2560, 2560 * 480).validate().is_ok());
    }

    #[test]
    fn accepts_a_padded_stride() {
        // A stride larger than width*4 is legal (row padding).
        assert!(meta(640, 480, 4096, 4096 * 480).validate().is_ok());
    }

    #[test]
    fn rejects_a_stride_narrower_than_one_row() {
        // The bad-stride fixture: stride 2000 < 640*4 = 2560.
        assert_eq!(
            meta(640, 480, 2000, 2000 * 480).validate(),
            Err(EngineError::new(OutcomeCode::InvalidInput))
        );
    }

    #[test]
    fn rejects_a_truncated_buffer() {
        // Enough stride for the layout but the buffer stops one row short.
        assert_eq!(
            meta(640, 480, 2560, 2560 * 479).validate(),
            Err(EngineError::new(OutcomeCode::InvalidInput))
        );
    }

    #[test]
    fn rejects_zero_dimensions() {
        assert!(meta(0, 480, 0, 0).validate().is_err());
        assert!(meta(640, 0, 0, 0).validate().is_err());
    }

    #[test]
    fn rejects_an_oversized_frame_without_overflowing() {
        // width * 4 overflows u64 only for absurd widths; the checked multiply
        // must report invalid_input rather than wrap.
        let huge = FrameMeta {
            width: u32::MAX,
            height: u32::MAX,
            stride_bytes: u32::MAX,
            byte_length: u64::MAX,
            mode: Mode::Auto,
        };
        // height-1 * stride overflows, so this is rejected, not wrapped.
        assert!(huge.validate().is_err());
    }

    #[test]
    fn mode_serialises_as_lowercase() {
        assert_eq!(
            serde_json::to_string(&Mode::Auto).expect("serialize"),
            "\"auto\""
        );
        assert_eq!(
            serde_json::to_string(&Mode::Single).expect("serialize"),
            "\"single\""
        );
    }
}
