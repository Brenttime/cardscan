//! Oriented strip sampling: pull a normalized upright rectangle out of a frame
//! through a card homography into a packed RGB8 strip, preserving native source
//! resolution and reporting an in-bounds mask.
//!
//! Ports `sampleStrip` / `scaleAt` / `autocontrast` from
//! `shared/clientScan/imaging.mjs`. The identity lane (B) decides *which*
//! rectangles matter per layout; this module only maps and samples them. A
//! strip whose requested band falls outside the source frame is reported with
//! `valid = false` and a partial in-bounds mask — it is never silently clamped
//! into a valid observation.

use crate::frame::FrameView;
use crate::geometry::{card_to_frame, Quad, CARD_H, CARD_W};

/// Recognition strip height in pixels (matches `REC_H`).
pub const REC_H: u32 = 48;

/// Server padding fractions applied when growing a tight detector quad to the
/// size the strip fractions were tuned on (matches `SERVER_PAD`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ServerPad {
    /// Left fraction.
    pub left: f32,
    /// Right fraction.
    pub right: f32,
    /// Top fraction.
    pub top: f32,
    /// Bottom fraction.
    pub bottom: f32,
}

impl Default for ServerPad {
    fn default() -> Self {
        Self {
            left: 0.061,
            right: 0.057,
            top: 0.036,
            bottom: 0.079,
        }
    }
}

/// The role a strip plays for the identity lane. Carried through verbatim; A
/// never interprets it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StripTreatment {
    /// Title band.
    Title,
    /// Set/collector footer band.
    Footer,
    /// Artwork region (focus/sharpening only).
    Art,
    /// Retro/footer-number band.
    Retro,
    /// Bounded preview crop (never an OCR input).
    Preview,
}

impl StripTreatment {
    /// The v1 wire label.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Title => "title",
            Self::Footer => "footer",
            Self::Art => "art",
            Self::Retro => "retro",
            Self::Preview => "preview",
        }
    }
}

/// The full outstanding-request key a strip must carry back, so B can reject
/// mixed evidence. Mirrors the v1 `regionId/trackId/generation/attempt` key.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RegionKey {
    /// Epoch the request belongs to.
    pub epoch: u64,
    /// Frame the request was made against.
    pub frame_id: u64,
    /// Region within the frame.
    pub region_id: u32,
    /// Track within the epoch.
    pub track_id: u64,
    /// Generation (possible replacement).
    pub generation: u64,
    /// Attempt within the generation.
    pub attempt: u32,
}

/// One sampling request from the identity lane.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SampleRequest {
    /// Stable strip id echoed back on the produced [`Strip`].
    pub strip_id: u32,
    /// Full region key echoed back unchanged.
    pub key: RegionKey,
    /// The region's portrait-ordered source quad in frame pixels.
    pub quad: Quad,
    /// Normalized upright rectangle `[x0, x1, y0, y1]` as fractions of the card.
    pub rect: [f32; 4],
    /// Role of the strip.
    pub treatment: StripTreatment,
    /// Output height in pixels (defaults to [`REC_H`] when `0`).
    pub out_h: u32,
}

/// A sampled RGB8 strip with its validity and in-bounds mask.
#[derive(Clone, Debug, PartialEq)]
pub struct Strip {
    /// Echoed strip id.
    pub strip_id: u32,
    /// Echoed full region key.
    pub key: RegionKey,
    /// Role of the strip.
    pub treatment: StripTreatment,
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// `true` when every sampled pixel landed inside the source frame.
    pub valid: bool,
    /// Packed RGB8 pixels, row-major, `width * height * 3` bytes.
    pub rgb: Vec<u8>,
    /// Per-pixel in-bounds mask, `width * height` bytes (`1` inside, `0`
    /// outside). Only meaningful when `valid` is `false`.
    pub in_bounds: Vec<u8>,
}

/// Why sampling a request failed.
#[derive(Clone, Debug, PartialEq)]
pub enum SampleError {
    /// The rectangle is malformed (x0 >= x1, y0 >= y1, or non-finite).
    BadRect,
    /// The output dimensions are zero or overflow.
    BadDimensions,
    /// The quad has fewer than four finite corners.
    BadQuad,
}

impl std::fmt::Display for SampleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadRect => write!(f, "sample rectangle is malformed"),
            Self::BadDimensions => write!(f, "sample output dimensions are invalid"),
            Self::BadQuad => write!(f, "sample quad is not finite"),
        }
    }
}

/// Sample every request against `frame`, preserving request order.
///
/// # Errors
///
/// The first [`SampleError`] encountered; a malformed request fails the whole
/// batch rather than dropping it, so the caller cannot mistake a partial strip
/// set for a complete one.
pub fn sample_strips(
    frame: &FrameView<'_>,
    requests: &[SampleRequest],
) -> Result<Vec<Strip>, SampleError> {
    let mut out = Vec::with_capacity(requests.len());
    for req in requests {
        out.push(sample_one(frame, req)?);
    }
    Ok(out)
}

fn sample_one(frame: &FrameView<'_>, req: &SampleRequest) -> Result<Strip, SampleError> {
    let [x0, x1, y0, y1] = req.rect;
    let finite = [x0, x1, y0, y1].iter().all(|v| v.is_finite());
    if !finite || x0 >= x1 || y0 >= y1 {
        return Err(SampleError::BadRect);
    }
    if req
        .quad
        .iter()
        .any(|p| !p.x.is_finite() || !p.y.is_finite())
    {
        return Err(SampleError::BadQuad);
    }
    let out_h = if req.out_h == 0 { REC_H } else { req.out_h };

    let w = frame.meta().width;
    let h = frame.meta().height;
    let homography = card_to_frame(&req.quad);

    let cx0 = f64::from(x0) * CARD_W;
    let cx1 = f64::from(x1) * CARD_W;
    let cy0 = f64::from(y0) * CARD_H;
    let cy1 = f64::from(y1).min(0.99) * CARD_H;
    let span_w = cx1 - cx0;
    let span_h = cy1 - cy0;
    if span_w <= 0.0 || span_h <= 0.0 {
        return Err(SampleError::BadDimensions);
    }
    let out_w = (((span_w * (out_h as f64)) / span_h).round() as i64).max(16) as u32;
    if out_w == 0 || out_h == 0 {
        return Err(SampleError::BadDimensions);
    }
    let sx = span_w / (out_w as f64);
    let sy = span_h / (out_h as f64);

    let mut rgb = vec![0u8; (out_w as usize) * (out_h as usize) * 3];
    let mut in_bounds = vec![0u8; (out_w as usize) * (out_h as usize)];
    // Supersampling factor: how much finer the frame is than the output.
    let density = scale_at(
        &homography,
        f64::midpoint(cx0, cx1),
        f64::midpoint(cy0, cy1),
    ) * sx.max(sy);
    let ss = (density.round() as i32).clamp(1, 4);
    let ss = usize::try_from(ss).unwrap_or(1);
    let mut all_inside = true;

    for oy in 0..out_h {
        for ox in 0..out_w {
            let mut acc = [0f64; 3];
            for j in 0..ss {
                let cy = cy0 + ((oy as f64) + ((j as f64) + 0.5) / (ss as f64)) * sy;
                for i in 0..ss {
                    let cx = cx0 + ((ox as f64) + ((i as f64) + 0.5) / (ss as f64)) * sx;
                    let (mut px, mut py) = homography.project(cx, cy);
                    px -= 0.5;
                    py -= 0.5;
                    let inside =
                        px >= 0.0 && py >= 0.0 && px <= ((w - 1) as f64) && py <= ((h - 1) as f64);
                    if !inside {
                        all_inside = false;
                    }
                    px = px.clamp(0.0, (w - 1) as f64);
                    py = py.clamp(0.0, (h - 1) as f64);
                    let xi = px as i64;
                    let yi = py as i64;
                    let x1i = (xi + 1).min(i64::from(w - 1)) as u32;
                    let y1i = (yi + 1).min(i64::from(h - 1)) as u32;
                    let fx = (px - xi as f64) as f32;
                    let fy = (py - yi as f64) as f32;
                    let p00 = frame.pixel(xi as u32, yi as u32).unwrap_or([0, 0, 0, 0]);
                    let p10 = frame.pixel(x1i, yi as u32).unwrap_or([0, 0, 0, 0]);
                    let p01 = frame.pixel(xi as u32, y1i).unwrap_or([0, 0, 0, 0]);
                    let p11 = frame.pixel(x1i, y1i).unwrap_or([0, 0, 0, 0]);
                    for c in 0..3 {
                        let a = f64::from(p00[c]) * (1.0 - f64::from(fx))
                            + f64::from(p10[c]) * f64::from(fx);
                        let b = f64::from(p01[c]) * (1.0 - f64::from(fx))
                            + f64::from(p11[c]) * f64::from(fx);
                        acc[c] += a * (1.0 - f64::from(fy)) + b * f64::from(fy);
                    }
                }
            }
            let n = (ss * ss) as f64;
            let o = ((oy as usize) * (out_w as usize) + (ox as usize)) * 3;
            for c in 0..3 {
                rgb[o + c] = (acc[c] / n + 0.5).clamp(0.0, 255.0) as u8;
            }
        }
    }
    // Per-pixel in-bounds mask computed independently of the accumulator.
    recompute_in_bounds(frame, &homography, req, out_w, out_h, ss, &mut in_bounds);

    autocontrast(&mut rgb);
    Ok(Strip {
        strip_id: req.strip_id,
        key: req.key,
        treatment: req.treatment,
        width: out_w,
        height: out_h,
        valid: all_inside,
        rgb,
        in_bounds,
    })
}

fn recompute_in_bounds(
    frame: &FrameView<'_>,
    homography: &crate::geometry::Homography,
    req: &SampleRequest,
    out_w: u32,
    out_h: u32,
    ss: usize,
    mask: &mut [u8],
) {
    let [x0, x1, y0, y1] = req.rect;
    let w = frame.meta().width;
    let h = frame.meta().height;
    let cx0 = f64::from(x0) * CARD_W;
    let cx1 = f64::from(x1) * CARD_W;
    let cy0 = f64::from(y0) * CARD_H;
    let cy1 = f64::from(y1).min(0.99) * CARD_H;
    let sx = (cx1 - cx0) / (out_w as f64);
    let sy = (cy1 - cy0) / (out_h as f64);
    for oy in 0..out_h {
        for ox in 0..out_w {
            let mut inside = true;
            for j in 0..ss {
                let cy = cy0 + ((oy as f64) + ((j as f64) + 0.5) / (ss as f64)) * sy;
                for i in 0..ss {
                    let cx = cx0 + ((ox as f64) + ((i as f64) + 0.5) / (ss as f64)) * sx;
                    let (px, py) = homography.project(cx, cy);
                    if px < 0.0 || py < 0.0 || px > ((w - 1) as f64) || py > ((h - 1) as f64) {
                        inside = false;
                        break;
                    }
                }
                if !inside {
                    break;
                }
            }
            mask[(oy as usize) * (out_w as usize) + (ox as usize)] = u8::from(inside);
        }
    }
}

/// Source pixels covered by one card-space unit near `(x, y)`.
fn scale_at(h: &crate::geometry::Homography, x: f64, y: f64) -> f64 {
    let (ax, ay) = h.project(x, y);
    let (bx, by) = h.project(x + 1.0, y);
    let (cx, cy) = h.project(x, y + 1.0);
    let dx = ((bx - ax).powi(2) + (by - ay).powi(2)).sqrt();
    let dy = ((cx - ax).powi(2) + (cy - ay).powi(2)).sqrt();
    dx.max(dy)
}

/// PIL `ImageOps.autocontrast(cutoff=0)` on RGB: stretch each channel so its
/// darkest value is 0 and brightest 255.
fn autocontrast(rgb: &mut [u8]) {
    for c in 0..3 {
        let (mut lo, mut hi) = (255u8, 0u8);
        for i in (c..rgb.len()).step_by(3) {
            let v = rgb[i];
            if v < lo {
                lo = v;
            }
            if v > hi {
                hi = v;
            }
        }
        if hi <= lo {
            continue;
        }
        let scale = 255.0 / f64::from(hi - lo);
        for i in (c..rgb.len()).step_by(3) {
            let v = (f64::from(rgb[i]) - f64::from(lo)) * scale;
            rgb[i] = v.round().clamp(0.0, 255.0) as u8;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{FrameMeta, PixelFormat};
    use crate::geometry::{order_quad, Point};
    use crate::{CapturedMs, Epoch, FrameId};

    fn frame_of(w: u32, h: u32, fill: u8) -> Vec<u8> {
        vec![fill; (w as usize) * (h as usize) * 4]
    }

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

    fn key() -> RegionKey {
        RegionKey {
            epoch: 1,
            frame_id: 1,
            region_id: 0,
            track_id: 0,
            generation: 0,
            attempt: 0,
        }
    }

    #[test]
    fn samples_an_in_bounds_title_strip() {
        let quad = order_quad(&[
            Point::new(100.0, 50.0),
            Point::new(500.0, 50.0),
            Point::new(500.0, 750.0),
            Point::new(100.0, 750.0),
        ]);
        let data = frame_of(600, 800, 128);
        let frame = crate::FrameView::try_new(meta(600, 800), &data).unwrap();
        let req = SampleRequest {
            strip_id: 7,
            key: key(),
            quad,
            rect: [0.05, 0.95, 0.02, 0.10],
            treatment: StripTreatment::Title,
            out_h: 0,
        };
        let strips = sample_strips(&frame, &[req]).unwrap();
        assert_eq!(strips.len(), 1);
        let s = &strips[0];
        assert_eq!(s.strip_id, 7);
        assert_eq!(s.height, REC_H);
        assert_eq!(s.rgb.len(), (s.width as usize) * (s.height as usize) * 3);
        assert!(s.valid, "fully inside frame should be valid");
        assert!(s.in_bounds.iter().all(|&b| b == 1));
        assert_eq!(s.key, key());
    }

    #[test]
    fn reports_invalid_when_band_leaves_frame() {
        // A quad whose bottom extends past the frame; a footer band falls outside.
        let quad = order_quad(&[
            Point::new(50.0, 400.0),
            Point::new(450.0, 400.0),
            Point::new(450.0, 1100.0),
            Point::new(50.0, 1100.0),
        ]);
        let data = frame_of(500, 800, 200);
        let frame = crate::FrameView::try_new(meta(500, 800), &data).unwrap();
        let req = SampleRequest {
            strip_id: 1,
            key: key(),
            quad,
            rect: [0.0, 1.0, 0.90, 0.99],
            treatment: StripTreatment::Footer,
            out_h: 0,
        };
        let s = &sample_strips(&frame, &[req]).unwrap()[0];
        assert!(!s.valid, "footer band outside frame must be invalid");
        assert!(s.in_bounds.contains(&0));
    }

    #[test]
    fn rejects_malformed_rect() {
        let quad = order_quad(&[
            Point::new(0.0, 0.0),
            Point::new(100.0, 0.0),
            Point::new(100.0, 100.0),
            Point::new(0.0, 100.0),
        ]);
        let data = frame_of(200, 200, 0);
        let frame = crate::FrameView::try_new(meta(200, 200), &data).unwrap();
        let mut req = SampleRequest {
            strip_id: 1,
            key: key(),
            quad,
            rect: [0.5, 0.2, 0.0, 0.1],
            treatment: StripTreatment::Title,
            out_h: 0,
        };
        assert_eq!(
            sample_strips(&frame, &[req]).unwrap_err(),
            SampleError::BadRect
        );
        req.rect = [f32::NAN, 0.5, 0.0, 0.1];
        assert_eq!(
            sample_strips(&frame, &[req]).unwrap_err(),
            SampleError::BadRect
        );
    }

    #[test]
    fn autocontrast_stretches_a_flat_gradient() {
        let mut rgb = vec![0u8; 3 * 4];
        // One channel spanning 0..255 across four pixels.
        for (i, &v) in [0u8, 85, 170, 255].iter().enumerate() {
            rgb[i * 3] = v;
        }
        autocontrast(&mut rgb);
        assert_eq!(rgb[0], 0);
        assert_eq!(rgb[9], 255);
    }
}
