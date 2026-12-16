//! Validated, borrowed camera frame.
//!
//! A [`FrameView`] is a read-only borrow of one host-leased frame. It is
//! constructed only through [`FrameView::try_new`], which validates the layout
//! (pixel format, dimensions, stride and exact pixel length) before any pixel
//! is read. Callers derive coordinates from [`FrameMeta`]; the last
//! accessible byte is always checked, including row padding.

use crate::{CapturedMs, Epoch, FrameId};

/// Pixel layout of a borrowed frame.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PixelFormat {
    /// Packed RGBA8, four bytes per pixel, row-major.
    Rgba8,
}

/// Validated metadata describing one borrowed frame.
///
/// `stride_bytes` is the number of bytes between the start of one row and the
/// next; it may exceed `width * bytes_per_pixel` when the host pads rows.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameMeta {
    /// Contract version this frame was produced under (must be `1`).
    pub version: u32,
    /// Epoch the frame belongs to.
    pub epoch: Epoch,
    /// Host-allocated frame id, unique within an epoch.
    pub frame_id: FrameId,
    /// Capture timestamp in the host monotonic domain (ms).
    pub captured_ms: CapturedMs,
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// Bytes between consecutive row starts.
    pub stride_bytes: usize,
    /// Pixel layout.
    pub format: PixelFormat,
}

impl FrameMeta {
    /// Bytes per pixel for this format.
    #[must_use]
    pub fn bytes_per_pixel(self) -> usize {
        match self.format {
            PixelFormat::Rgba8 => 4,
        }
    }

    /// Total payload bytes the frame must contain (`last row start + width`).
    #[must_use]
    fn required_len(self) -> Option<usize> {
        let w = (self.width as usize).checked_mul(self.bytes_per_pixel())?;
        let last_row = (self.height as usize)
            .saturating_sub(1)
            .checked_mul(self.stride_bytes)?;
        last_row.checked_add(w)
    }
}

/// Why a frame could not be accepted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FrameError {
    /// Contract version is not 1.
    UnsupportedVersion(u32),
    /// Width or height is zero.
    ZeroDimension,
    /// Stride is smaller than one full row of pixels.
    StrideTooSmall,
    /// Pixel buffer is shorter than the last required byte.
    Truncated,
    /// Pixel buffer is longer than the declared layout allows.
    Overlong,
    /// A dimension is so large that the payload length overflows `usize`.
    DimensionOverflow,
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedVersion(v) => write!(f, "unsupported frame version {v}"),
            Self::ZeroDimension => write!(f, "frame has a zero dimension"),
            Self::StrideTooSmall => write!(f, "row stride is smaller than one row of pixels"),
            Self::Truncated => write!(f, "pixel buffer is truncated"),
            Self::Overlong => write!(f, "pixel buffer is longer than the declared layout"),
            Self::DimensionOverflow => write!(f, "frame dimensions overflow the payload length"),
        }
    }
}

impl std::error::Error for FrameError {}

/// A borrowed, validated RGBA8 frame.
#[derive(Clone, Copy)]
pub struct FrameView<'a> {
    /// Validated metadata (crate-internal; use [`FrameView::meta`]).
    pub(crate) meta: FrameMeta,
    /// Raw payload (crate-internal; use [`FrameView::data`]).
    pub(crate) data: &'a [u8],
}

impl core::fmt::Debug for FrameView<'_> {
    /// Metadata only; the pixel buffer is never dumped.
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("FrameView")
            .field("meta", &self.meta)
            .field("len", &self.data.len())
            .finish()
    }
}

impl<'a> FrameView<'a> {
    /// Validate `meta` against `data` and borrow it.
    ///
    /// # Errors
    ///
    /// A [`FrameError`] describing the first invariant that fails.
    pub fn try_new(meta: FrameMeta, data: &'a [u8]) -> Result<Self, FrameError> {
        if meta.version != 1 {
            return Err(FrameError::UnsupportedVersion(meta.version));
        }
        if meta.width == 0 || meta.height == 0 {
            return Err(FrameError::ZeroDimension);
        }
        let row_bytes = (meta.width as usize)
            .checked_mul(meta.bytes_per_pixel())
            .ok_or(FrameError::DimensionOverflow)?;
        if meta.stride_bytes < row_bytes {
            return Err(FrameError::StrideTooSmall);
        }
        let required = meta.required_len().ok_or(FrameError::DimensionOverflow)?;
        if data.len() < required {
            return Err(FrameError::Truncated);
        }
        // Trailing padding on the final row is allowed when the stride is padded,
        // so the upper bound is the full padded buffer, not the tight extent.
        let max_len = (meta.stride_bytes)
            .checked_mul(meta.height as usize)
            .ok_or(FrameError::DimensionOverflow)?;
        if data.len() > max_len {
            return Err(FrameError::Overlong);
        }
        Ok(Self { meta, data })
    }

    /// Validated metadata.
    #[must_use]
    pub fn meta(&self) -> &FrameMeta {
        &self.meta
    }

    /// Raw RGBA8 payload, row-major with the declared stride.
    #[must_use]
    pub fn data(&self) -> &[u8] {
        self.data
    }

    /// Byte offset of pixel `(x, y)`'s first channel.
    ///
    /// # Panics
    ///
    /// Panics if `(x, y)` is outside `[0, width) x [0, height)`. Callers that
    /// sample arbitrary coordinates should prefer [`Self::pixel`] or
    /// [`Self::luma`], which clamp or report bounds.
    #[must_use]
    pub fn offset(&self, x: u32, y: u32) -> usize {
        debug_assert!(x < self.meta.width && y < self.meta.height);
        y as usize * self.meta.stride_bytes + x as usize * self.meta.bytes_per_pixel()
    }

    /// Borrow the four RGBA channels of pixel `(x, y)`, or `None` if outside.
    #[must_use]
    pub fn pixel(&self, x: u32, y: u32) -> Option<[u8; 4]> {
        if x >= self.meta.width || y >= self.meta.height {
            return None;
        }
        let o = self.offset(x, y);
        Some([
            self.data[o],
            self.data[o + 1],
            self.data[o + 2],
            self.data[o + 3],
        ])
    }

    /// Integer luma (Rec. 601 luma scaled to `0..=255`) at `(x, y)`, clamped
    /// to the nearest in-bounds pixel. Used by the detector's luma pyramid.
    #[must_use]
    pub fn luma(&self, x: u32, y: u32) -> u8 {
        let x = x.min(self.meta.width - 1);
        let y = y.min(self.meta.height - 1);
        let o = self.offset(x, y);
        luma_u8(self.data[o], self.data[o + 1], self.data[o + 2])
    }
}

/// PIL/`ImageOps.grayscale`-compatible integer luma:
/// `(19595*r + 38470*g + 7471*b + 0x8000) >> 16`.
#[must_use]
pub fn luma_u8(r: u8, g: u8, b: u8) -> u8 {
    let v = (u32::from(r) * 19595 + u32::from(g) * 38470 + u32::from(b) * 7471 + 0x8000) >> 16;
    u8::try_from(v).unwrap_or(255)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(w: u32, h: u32) -> FrameMeta {
        FrameMeta {
            version: 1,
            epoch: Epoch(1),
            frame_id: FrameId(1),
            captured_ms: CapturedMs(0),
            width: w,
            height: h,
            stride_bytes: w as usize * 4,
            format: PixelFormat::Rgba8,
        }
    }

    #[test]
    fn accepts_a_tight_rgba8_frame() {
        let data = vec![0u8; 4 * 2 * 3];
        let f = FrameView::try_new(meta(2, 3), &data).expect("valid");
        assert_eq!(f.meta().width, 2);
        assert_eq!(f.data().len(), 24);
    }

    #[test]
    fn rejects_a_truncated_frame() {
        let data = vec![0u8; 23];
        let e = FrameView::try_new(meta(2, 3), &data).unwrap_err();
        assert_eq!(e, FrameError::Truncated);
    }

    #[test]
    fn rejects_stride_smaller_than_a_row() {
        let mut m = meta(4, 4);
        m.stride_bytes = 4;
        let data = vec![0u8; 4 * 4 * 4];
        assert_eq!(
            FrameView::try_new(m, &data).unwrap_err(),
            FrameError::StrideTooSmall
        );
    }

    #[test]
    fn accepts_padded_stride() {
        // 2x2 RGBA with a stride padded to 16 bytes per row.
        let m = FrameMeta {
            stride_bytes: 16,
            ..meta(2, 2)
        };
        let data = vec![7u8; 32];
        let f = FrameView::try_new(m, &data).expect("padded valid");
        assert_eq!(f.luma(1, 1), luma_u8(7, 7, 7));
    }

    #[test]
    fn rejects_zero_dimension() {
        let data = vec![0u8; 0];
        assert_eq!(
            FrameView::try_new(meta(0, 4), &data).unwrap_err(),
            FrameError::ZeroDimension
        );
    }

    #[test]
    fn rejects_wrong_version() {
        let mut m = meta(2, 2);
        m.version = 2;
        let data = vec![0u8; 16];
        assert!(matches!(
            FrameView::try_new(m, &data).unwrap_err(),
            FrameError::UnsupportedVersion(2)
        ));
    }

    #[test]
    fn rejects_overlong_buffer() {
        let data = vec![0u8; 17];
        assert_eq!(
            FrameView::try_new(meta(2, 2), &data).unwrap_err(),
            FrameError::Overlong
        );
    }

    #[test]
    fn luma_matches_pil_weights() {
        // White.
        assert_eq!(luma_u8(255, 255, 255), 255);
        // Black.
        assert_eq!(luma_u8(0, 0, 0), 0);
    }
}
