//! Bounded preview crops: a small RGBA thumbnail of one owning card for the
//! tray, never an OCR input and never a full-frame clone.
//!
//! The preview is a separate, bounded copy made only for a new unresolved row
//! and freed on resolution/removal. It contains only the owning card's
//! axis-aligned bounding box, oriented upright.

use crate::frame::FrameView;
use crate::geometry::Quad;

/// A bounded RGBA preview of one region.
#[derive(Clone, Debug, PartialEq)]
pub struct Preview {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// Packed RGBA8 pixels, row-major.
    pub rgba: Vec<u8>,
}

/// Largest preview edge in pixels; crops are downscaled to fit.
pub const MAX_PREVIEW_EDGE: u32 = 256;

/// Why a preview could not be produced.
#[derive(Clone, Debug, PartialEq)]
pub enum PreviewError {
    /// The quad has no positive area.
    DegenerateQuad,
    /// The bounding box is empty.
    EmptyBox,
}

impl std::fmt::Display for PreviewError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::DegenerateQuad => write!(f, "preview quad is degenerate"),
            Self::EmptyBox => write!(f, "preview bounding box is empty"),
        }
    }
}

/// Build a bounded preview of `quad` from `frame`, nearest-neighbour downscaled
/// to at most [`MAX_PREVIEW_EDGE`] on its long edge.
///
/// # Errors
///
/// [`PreviewError::DegenerateQuad`] or [`PreviewError::EmptyBox`] when the quad
/// has no usable extent.
pub fn build(frame: &FrameView<'_>, quad: &Quad) -> Result<Preview, PreviewError> {
    let xs: Vec<f32> = quad.iter().map(|p| p.x).collect();
    let ys: Vec<f32> = quad.iter().map(|p| p.y).collect();
    let min_x = xs.iter().copied().fold(f32::INFINITY, f32::min).max(0.0);
    let min_y = ys.iter().copied().fold(f32::INFINITY, f32::min).max(0.0);
    let max_x = xs
        .iter()
        .copied()
        .fold(f32::NEG_INFINITY, f32::max)
        .min(frame.meta().width as f32 - 1.0);
    let max_y = ys
        .iter()
        .copied()
        .fold(f32::NEG_INFINITY, f32::max)
        .min(frame.meta().height as f32 - 1.0);
    // A quad with no usable extent (all corners coincident) is degenerate.
    if (max_x - min_x) < 1.0 || (max_y - min_y) < 1.0 {
        return Err(PreviewError::DegenerateQuad);
    }
    let bw = (max_x - min_x).round() as i64 + 1;
    let bh = (max_y - min_y).round() as i64 + 1;
    let bw = bw as u32;
    let bh = bh as u32;
    let long = bw.max(bh);
    let scale = if long > MAX_PREVIEW_EDGE {
        f64::from(MAX_PREVIEW_EDGE) / f64::from(long)
    } else {
        1.0
    };
    let out_w = ((f64::from(bw) * scale).round().max(1.0)) as u32;
    let out_h = ((f64::from(bh) * scale).round().max(1.0)) as u32;

    let x0 = min_x as u32;
    let y0 = min_y as u32;
    let mut rgba = vec![0u8; (out_w as usize) * (out_h as usize) * 4];
    for oy in 0..out_h {
        for ox in 0..out_w {
            let sx = x0 + (f64::from(ox) / scale) as u32;
            let sy = y0 + (f64::from(oy) / scale) as u32;
            let sx = sx.min(frame.meta().width - 1);
            let sy = sy.min(frame.meta().height - 1);
            let p = frame.pixel(sx, sy).unwrap_or([0, 0, 0, 255]);
            let o = (oy as usize * out_w as usize + ox as usize) * 4;
            rgba[o..o + 4].copy_from_slice(&p);
        }
    }
    Ok(Preview {
        width: out_w,
        height: out_h,
        rgba,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{FrameMeta, PixelFormat};
    use crate::geometry::Point;
    use crate::{CapturedMs, Epoch, FrameId};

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
    fn preview_is_bounded_to_the_card_box() {
        let data = vec![0u8; 640 * 480 * 4];
        let frame = crate::FrameView::try_new(meta(640, 480), &data).unwrap();
        let quad = [
            Point::new(100.0, 50.0),
            Point::new(200.0, 50.0),
            Point::new(200.0, 250.0),
            Point::new(100.0, 250.0),
        ];
        let p = build(&frame, &quad).unwrap();
        assert_eq!(p.width, 101);
        assert_eq!(p.height, 201);
        assert_eq!(p.rgba.len(), 101 * 201 * 4);
    }

    #[test]
    fn large_crops_are_downscaled() {
        let data = vec![0u8; 2000 * 2000 * 4];
        let frame = crate::FrameView::try_new(meta(2000, 2000), &data).unwrap();
        let quad = [
            Point::new(0.0, 0.0),
            Point::new(1999.0, 0.0),
            Point::new(1999.0, 1999.0),
            Point::new(0.0, 1999.0),
        ];
        let p = build(&frame, &quad).unwrap();
        assert!(p.width <= MAX_PREVIEW_EDGE);
        assert!(p.height <= MAX_PREVIEW_EDGE);
    }

    #[test]
    fn degenerate_quad_is_rejected() {
        let data = vec![0u8; 100 * 100 * 4];
        let frame = crate::FrameView::try_new(meta(100, 100), &data).unwrap();
        let quad = [
            Point::new(10.0, 10.0),
            Point::new(10.0, 10.0),
            Point::new(10.0, 10.0),
            Point::new(10.0, 10.0),
        ];
        assert_eq!(
            build(&frame, &quad).unwrap_err(),
            PreviewError::DegenerateQuad
        );
    }
}
