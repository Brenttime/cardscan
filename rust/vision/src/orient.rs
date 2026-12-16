//! Region orientation: decide which clockwise quarter turn makes a detected
//! card upright, using only luma geometry (no OCR, no identity).
//!
//! Ports the `imprint` transition probe from `frontend/src/scanlab/regionRead.mjs`
//! and the upright/upside-down decision from its `orient`. A physical MTG card
//! has a dark imprint band above a light title frame at its *bottom*; the
//! orientation that shows that light-to-dark transition is the upright one.

use crate::frame::FrameView;
use crate::geometry::{
    card_to_frame, order_quad, Homography, Point, Quad, RotationCw, CARD_H, CARD_W,
};

/// The outcome of orienting one region.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Orientation {
    /// The clockwise rotation that makes the region upright.
    pub rotation: RotationCw,
    /// The region quad reordered for that rotation (portrait, upright).
    pub quad: Quad,
    /// Strength of the imprint transition that justified the decision, or `0`
    /// when neither end showed a usable footer transition.
    pub confidence: f32,
}

/// A candidate imprint bar found by [`imprint`].
#[derive(Clone, Copy, Debug, PartialEq)]
struct Imprint {
    /// Accumulated transition strength.
    score: f32,
    /// Card-space row of the transition.
    y: f32,
}

/// Score the light-to-dark imprint transition for `quad` in `frame`.
///
/// Samples card-space columns `50..450` and rows `610..721` (the footer band),
/// counting columns where luma drops from `> 130` to `< 125` with a `> 52`
/// step and light artwork above. Mirrors `regionRead.mjs::imprint`.
fn imprint(frame: &FrameView<'_>, homography: &Homography, quad: &Quad) -> Option<Imprint> {
    let mut best: Option<Imprint> = None;
    let mut y = 610.0f32;
    while y < 721.0 {
        let mut sum = 0.0f32;
        let mut n = 0;
        let mut x = 50.0f32;
        while x <= 450.0 {
            let a = column_luma(frame, homography, x, y - 5.0);
            let b = column_luma(frame, homography, x, y + 5.0);
            let above = column_luma(frame, homography, x, y - 65.0);
            let below = column_luma(frame, homography, x, y + 21.0);
            if let (Some(a), Some(b), Some(above), Some(below)) = (a, b, above, below) {
                if a > 130.0 && b < 125.0 && a - b > 52.0 && above > 105.0 && below < 130.0 {
                    sum += a - b;
                    n += 1;
                }
            }
            x += 20.0;
        }
        if n >= 13 {
            match best {
                Some(cur) if cur.score >= sum => {}
                _ => best = Some(Imprint { score: sum, y }),
            }
        }
        y += 2.0;
    }
    let _ = quad;
    best
}

/// Luma of one card-space `(x, y)` mapped through `homography`, or `None` if it
/// lands outside the frame.
fn column_luma(frame: &FrameView<'_>, h: &Homography, x: f32, y: f32) -> Option<f32> {
    let (px, py) = h.project(f64::from(x), f64::from(y));
    let xi = px.floor() as i64;
    let yi = py.floor() as i64;
    if xi < 0
        || yi < 0
        || xi >= i64::from(frame.meta().width)
        || yi >= i64::from(frame.meta().height)
    {
        return None;
    }
    Some(f32::from(frame.luma(xi as u32, yi as u32)))
}

/// Rotate a portrait-ordered quad by `rotation` clockwise about its bounding
/// box, returning the reordered corners. Used to test each candidate turn.
#[cfg(test)]
fn rotate_quad(quad: &Quad, rotation: RotationCw) -> Quad {
    let xs: Vec<f32> = quad.iter().map(|p| p.x).collect();
    let ys: Vec<f32> = quad.iter().map(|p| p.y).collect();
    let (min_x, max_x) = (
        xs.iter().copied().fold(f32::INFINITY, f32::min),
        xs.iter().copied().fold(f32::NEG_INFINITY, f32::max),
    );
    let (min_y, max_y) = (
        ys.iter().copied().fold(f32::INFINITY, f32::min),
        ys.iter().copied().fold(f32::NEG_INFINITY, f32::max),
    );
    // Rotate about the bounding-box centre so every turn is a proper rigid
    // rotation (a half turn is therefore an involution, and 90°+270° = identity).
    let cx = f32::midpoint(min_x, max_x);
    let cy = f32::midpoint(min_y, max_y);
    let map = |p: Point| -> Point {
        match rotation {
            RotationCw::Deg0 => p,
            RotationCw::Deg90 => Point::new(cx + (p.y - cy), cy - (p.x - cx)),
            RotationCw::Deg180 => Point::new(2.0 * cx - p.x, 2.0 * cy - p.y),
            RotationCw::Deg270 => Point::new(cx - (p.y - cy), cy + (p.x - cx)),
        }
    };
    std::array::from_fn(|i| map(quad[i]))
}

/// Decide the upright orientation of `quad` within `frame`.
///
/// Tests the canonical portrait ordering against its 180° reversal (the only
/// two states a portrait-ordered detector quad can be in) and, failing a clear
/// footer transition at either end, reports [`RotationCw::Deg0`] with zero
/// confidence rather than guessing.
#[must_use]
pub fn detect(frame: &FrameView<'_>, quad: &[Point; 4]) -> Orientation {
    let upright = order_quad(quad);
    let upright_h = card_to_frame(&upright);
    let forward = imprint(frame, &upright_h, &upright);

    // The reversed quad (rotated 180) is the upside-down hypothesis.
    let reversed: Quad = [upright[2], upright[3], upright[0], upright[1]];
    let reversed_h = card_to_frame(&reversed);
    let backward = imprint(frame, &reversed_h, &reversed);

    let fwd = forward.map_or(0.0, |i| i.score);
    let bwd = backward.map_or(0.0, |i| i.score);
    if fwd == 0.0 && bwd == 0.0 {
        return Orientation {
            rotation: RotationCw::Deg0,
            quad: upright,
            confidence: 0.0,
        };
    }
    if bwd > fwd {
        Orientation {
            rotation: RotationCw::Deg180,
            quad: reversed,
            confidence: bwd,
        }
    } else {
        Orientation {
            rotation: RotationCw::Deg0,
            quad: upright,
            confidence: fwd,
        }
    }
}

/// Convenience: the four card-space corner fractions used by the imprint probe.
#[must_use]
pub fn imprint_band() -> [f32; 4] {
    [
        (50.0 / CARD_W) as f32,
        (450.0 / CARD_W) as f32,
        (610.0 / CARD_H) as f32,
        (721.0 / CARD_H) as f32,
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{FrameMeta, PixelFormat};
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

    /// Build a frame whose bottom band is dark (a footer) over light artwork.
    fn footer_frame(w: u32, h: u32, footer_from: f32) -> Vec<u8> {
        let mut data = vec![0u8; (w as usize) * (h as usize) * 4];
        let start = (h as f32 * footer_from) as u32;
        for y in 0..h {
            for x in 0..w {
                let o = (y as usize * w as usize + x as usize) * 4;
                let v = if y >= start { 20 } else { 235 };
                data[o] = v;
                data[o + 1] = v;
                data[o + 2] = v;
                data[o + 3] = 255;
            }
        }
        data
    }

    #[test]
    fn detects_upright_from_a_bottom_footer() {
        let data = footer_frame(600, 800, 0.85);
        let frame = crate::FrameView::try_new(meta(600, 800), &data).unwrap();
        let quad = [
            Point::new(100.0, 50.0),
            Point::new(500.0, 50.0),
            Point::new(500.0, 750.0),
            Point::new(100.0, 750.0),
        ];
        let o = detect(&frame, &quad);
        assert_eq!(o.rotation, RotationCw::Deg0);
        assert!(o.confidence > 0.0, "footer transition should be found");
    }

    #[test]
    fn detects_upside_down_from_a_top_footer() {
        // Footer band at the *top* means the card is upside down.
        let data = footer_frame(600, 800, 0.0);
        // Make only the top 15% dark.
        let mut data = data;
        for y in 0..800u32 {
            for x in 0..600u32 {
                let o = (y as usize * 600 + x as usize) * 4;
                let v = if y < 120 { 20 } else { 235 };
                data[o] = v;
                data[o + 1] = v;
                data[o + 2] = v;
            }
        }
        let frame = crate::FrameView::try_new(meta(600, 800), &data).unwrap();
        let quad = [
            Point::new(100.0, 50.0),
            Point::new(500.0, 50.0),
            Point::new(500.0, 750.0),
            Point::new(100.0, 750.0),
        ];
        let o = detect(&frame, &quad);
        assert_eq!(o.rotation, RotationCw::Deg180);
    }

    #[test]
    fn blank_frame_reports_zero_confidence_not_a_guess() {
        let data = vec![128u8; 600 * 800 * 4];
        let frame = crate::FrameView::try_new(meta(600, 800), &data).unwrap();
        let quad = [
            Point::new(100.0, 50.0),
            Point::new(500.0, 50.0),
            Point::new(500.0, 750.0),
            Point::new(100.0, 750.0),
        ];
        let o = detect(&frame, &quad);
        assert_eq!(o.confidence, 0.0);
        assert_eq!(o.rotation, RotationCw::Deg0);
    }

    #[test]
    fn rotate_quad_identity_and_half_turn() {
        // A portrait card quad in card space (within CARD_W x CARD_H).
        let quad = [
            Point::new(50.0, 50.0),
            Point::new(450.0, 50.0),
            Point::new(450.0, 650.0),
            Point::new(50.0, 650.0),
        ];
        let id = rotate_quad(&quad, RotationCw::Deg0);
        for (a, b) in quad.iter().zip(id.iter()) {
            assert!((a.x - b.x).abs() < 1e-3 && (a.y - b.y).abs() < 1e-3);
        }
        // A half turn is an involution: applying it twice returns the corners.
        let half = rotate_quad(&quad, RotationCw::Deg180);
        let back = rotate_quad(&half, RotationCw::Deg180);
        for (a, b) in quad.iter().zip(back.iter()) {
            assert!((a.x - b.x).abs() < 1.0 && (a.y - b.y).abs() < 1.0);
        }
    }
}
