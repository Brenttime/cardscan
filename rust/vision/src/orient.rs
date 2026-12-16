//! Region orientation: decide which way up a detected card reads, using only
//! the imprint transition geometry (no OCR, no identity).
//!
//! Ports `imprint` and `orient` from `frontend/src/scanlab/regionRead.mjs`.
//! The donor tests exactly two hypotheses — the region quad as found and its
//! 180-degree reversal — because the detector hands it a portrait-ordered
//! quad (a landscape detection is already quarter-turned by `select`, with a
//! `rotated` flag). The port keeps that two-hypothesis structure and adds the
//! one behaviour the corrective pass requires: when the evidence is absent
//! (neither hypothesis fires) or exactly tied, the result is reported
//! [`Orientation::ambiguous`] instead of silently falling back to the input
//! order. An ambiguous orientation never inherits a guess and never feeds a
//! prior identity downstream.
//!
//! Deviation from the donor, documented on purpose: the donor breaks a
//! top/bottom tie toward the input order (`turn = top > bottom`); this port
//! reports that tie as ambiguity, because a plausible wrong orientation is a
//! wrong printing downstream.

use crate::frame::FrameView;
use crate::geometry::{card_to_frame, Homography, Point, Quad, RotationCw, CARD_H, CARD_W};

/// The outcome of orienting one region.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Orientation {
    /// The clockwise rotation that makes the region upright, including the
    /// quarter turn `select` already applied. `Deg0` when the decision is
    /// ambiguous (see [`Orientation::ambiguous`]).
    pub rotation: RotationCw,
    /// The region quad in the chosen reading order: the donor's `a` (input
    /// cycle) or `reverse(a)`. Source-plane corners; the card-space
    /// correspondence is `rotation` plus the corner cycle.
    pub quad: Quad,
    /// Strength of the winning imprint transition, or `0` when the decision
    /// is ambiguous.
    pub confidence: f32,
    /// `true` when the evidence does not single out one turn: neither
    /// hypothesis showed a usable footer transition, or both were supported
    /// equally. The host must not inherit a prior identity or a manual
    /// selection in this case.
    pub ambiguous: bool,
}

/// A candidate imprint bar found by [`imprint`]. The donor also carries the
/// winning card-space row (its `paperQuad` refinement needs it); this port
/// stops at the score because the refinement is not ported.
#[derive(Clone, Copy, Debug)]
struct Imprint {
    /// Accumulated transition strength.
    score: f64,
}

/// Score the light-to-dark imprint transition for `quad` in `frame`.
///
/// Samples card-space columns `50..450` step `20` and rows `610..721` step
/// `2` (the footer band): a hit needs light above (`> 130` at `y - 5`), dark
/// below (`< 125` at `y + 5`), a `> 52` step, light artwork higher up
/// (`> 105` at `y - 65`) and a dark band below (`< 130` at `y + 21`), all on
/// the green channel. A row counts when at least 13 columns hit; the best
/// row wins. Mirrors `regionRead.mjs::imprint`.
fn imprint(frame: &FrameView<'_>, homography: &Homography) -> Option<Imprint> {
    let mut best: Option<Imprint> = None;
    let mut y = 610.0f64;
    while y < 721.0 {
        let mut sum = 0.0f64;
        let mut n = 0i32;
        let mut x = 50.0f64;
        while x <= 450.0 {
            // Out-of-frame samples are `NaN` in the donor (every comparison
            // false); `None` here is the same outcome.
            let Some(a) = column_green(frame, homography, x, y - 5.0) else {
                x += 20.0;
                continue;
            };
            let Some(b) = column_green(frame, homography, x, y + 5.0) else {
                x += 20.0;
                continue;
            };
            let Some(above) = column_green(frame, homography, x, y - 65.0) else {
                x += 20.0;
                continue;
            };
            let Some(below) = column_green(frame, homography, x, y + 21.0) else {
                x += 20.0;
                continue;
            };
            if a > 130.0 && b < 125.0 && a - b > 52.0 && above > 105.0 && below < 130.0 {
                sum += a - b;
                n += 1;
            }
            x += 20.0;
        }
        if n >= 13 && best.is_none_or(|cur| sum > cur.score) {
            best = Some(Imprint { score: sum });
        }
        y += 2.0;
    }
    best
}

/// Green-channel value of one card-space `(x, y)` mapped through
/// `homography`, or `None` if it lands outside the frame. The JS control
/// samples the green channel (`data[4 * (v * width + u) + 1]`) for its
/// transition probe, so the port must as well — channel choice here changes
/// every score.
fn column_green(frame: &FrameView<'_>, h: &Homography, x: f64, y: f64) -> Option<f64> {
    let (px, py) = h.project(x, y);
    let xi = px.floor() as i64;
    let yi = py.floor() as i64;
    if xi < 0
        || yi < 0
        || xi >= i64::from(frame.meta().width)
        || yi >= i64::from(frame.meta().height)
    {
        return None;
    }
    let meta = frame.meta();
    let offset = yi as usize * meta.stride_bytes + xi as usize * meta.bytes_per_pixel() + 1;
    Some(f64::from(frame.data()[offset]))
}

/// Decide the upright orientation of `quad` within `frame`.
///
/// `rotated` is the detector's quarter-turn flag (a landscape detection is
/// already quarter-turned by `select`). The donor's two hypotheses — the
/// input cycle and its reversal — are scored with the imprint probe; the
/// stronger one decides the turn, exactly as `turn = top > bottom` in
/// `regionRead.mjs::orient`.
///
/// Ambiguity is reported, never resolved: when neither hypothesis fires, or
/// both fire with exactly equal scores, the result is [`Orientation::ambiguous`]
/// with the input cycle preserved and zero confidence.
///
/// # Panics
///
/// Never: every projection is bounds-checked.
#[must_use]
pub fn detect(frame: &FrameView<'_>, quad: &[Point; 4], rotated: bool) -> Orientation {
    let a: Quad = *quad;
    // `reverse` in the donor: a half turn of the corner array.
    let b: Quad = [a[2], a[3], a[0], a[1]];
    let bottom = imprint(frame, &card_to_frame(&a));
    let top = imprint(frame, &card_to_frame(&b));
    let bottom_score = bottom.map_or(0.0, |i| i.score);
    let top_score = top.map_or(0.0, |i| i.score);

    // The exact float comparison is the point: the donor breaks a tie toward
    // the input order, and this port must detect precisely that tie to report
    // it as ambiguity instead of silently choosing.
    #[allow(clippy::float_cmp)]
    let ambiguous = (bottom.is_none() && top.is_none())
        || (bottom.is_some() && top.is_some() && bottom_score == top_score);
    if ambiguous {
        return Orientation {
            rotation: RotationCw::Deg0,
            quad: a,
            confidence: 0.0,
            ambiguous: true,
        };
    }

    let turn = top_score > bottom_score;
    let degrees = u16::from(rotated) * 90 + u16::from(turn) * 180;
    Orientation {
        rotation: RotationCw::from_degrees(degrees).unwrap_or(RotationCw::Deg0),
        quad: if turn { b } else { a },
        confidence: bottom_score.max(top_score) as f32,
        ambiguous: false,
    }
}

/// Convenience: the four card-space corner fractions of the imprint probe.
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

    /// Light frame with a dark horizontal band starting at `footer_from`
    /// (fraction of the height), like a card footer over light artwork.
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

    const QUAD: [Point; 4] = [
        Point::new(100.0, 50.0),
        Point::new(500.0, 50.0),
        Point::new(500.0, 750.0),
        Point::new(100.0, 750.0),
    ];

    #[test]
    fn detects_upright_from_a_bottom_footer() {
        let data = footer_frame(600, 800, 0.85);
        let frame = crate::FrameView::try_new(meta(600, 800), &data).unwrap();
        let o = detect(&frame, &QUAD, false);
        assert!(!o.ambiguous, "a clear bottom footer is not ambiguous");
        assert_eq!(o.rotation, RotationCw::Deg0);
        assert!(o.confidence > 0.0, "footer transition should be found");
    }

    #[test]
    fn detects_upside_down_from_a_top_footer() {
        // A dark band at the *top* of the frame means the card is upside down.
        let mut data = footer_frame(600, 800, 0.0);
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
        let o = detect(&frame, &QUAD, false);
        assert_eq!(o.rotation, RotationCw::Deg180);
        assert!(!o.ambiguous);
    }

    #[test]
    fn blank_frame_reports_ambiguous_not_a_guess() {
        let data = vec![128u8; 600 * 800 * 4];
        let frame = crate::FrameView::try_new(meta(600, 800), &data).unwrap();
        let o = detect(&frame, &QUAD, false);
        assert!(o.ambiguous);
        assert_eq!(o.confidence, 0.0);
        assert_eq!(o.rotation, RotationCw::Deg0);
        assert_eq!(o.quad, QUAD, "the input cycle must be preserved");
    }

    #[test]
    fn footer_at_both_ends_is_ambiguous() {
        // Dark bands at top AND bottom: the two hypotheses are supported
        // equally (uniform values make the scores exactly equal), so no turn
        // may be asserted. The donor would silently keep the input order;
        // the port reports the tie.
        let mut data = vec![235u8; 600 * 800 * 4];
        for y in 0..800u32 {
            let dark = !(120..=680).contains(&y);
            for x in 0..600u32 {
                let o = (y as usize * 600 + x as usize) * 4;
                let v = if dark { 20 } else { 235 };
                data[o] = v;
                data[o + 1] = v;
                data[o + 2] = v;
            }
        }
        let frame = crate::FrameView::try_new(meta(600, 800), &data).unwrap();
        let o = detect(&frame, &QUAD, false);
        assert!(
            o.ambiguous,
            "two equally supported turns must stay unresolved"
        );
        assert_eq!(o.confidence, 0.0);
    }

    #[test]
    fn detects_a_sideways_card_from_a_side_footer() {
        // A card rotated 90 degrees counter-clockwise: the footer band runs
        // up the RIGHT side of the frame. `select` hands the detector's
        // quarter-turned corner array plus `rotated = true`; the winning
        // hypothesis must add the quarter turn, not claim Deg0.
        let w = 800u32;
        let h = 600u32;
        let mut data = vec![235u8; (w as usize) * (h as usize) * 4];
        for y in 0..h {
            for x in 0..w {
                let o = (y as usize * w as usize + x as usize) * 4;
                let v = if x >= w - 100 { 20 } else { 235 };
                data[o] = v;
                data[o + 1] = v;
                data[o + 2] = v;
            }
        }
        let frame = crate::FrameView::try_new(meta(w, h), &data).unwrap();
        // The landscape quad as `select` would emit it: quarter-turned array.
        let quad = [
            Point::new(60.0, 540.0),
            Point::new(60.0, 100.0),
            Point::new(740.0, 100.0),
            Point::new(740.0, 540.0),
        ];
        let o = detect(&frame, &quad, true);
        assert!(!o.ambiguous, "a side footer singles out one turn");
        assert_eq!(
            o.rotation,
            RotationCw::Deg90,
            "footer on the right means 90 CW"
        );
        assert_eq!(o.quad, quad, "no turn: the input cycle is kept");
    }

    #[test]
    fn a_quarter_turned_upright_card_adds_180() {
        // Bottom footer + rotated flag: 90 (select) + 180 would only appear
        // with a top footer; with a bottom footer the turn is false and the
        // rotation is the quarter turn alone.
        let data = footer_frame(600, 800, 0.85);
        let frame = crate::FrameView::try_new(meta(600, 800), &data).unwrap();
        let o = detect(&frame, &QUAD, true);
        assert!(!o.ambiguous);
        assert_eq!(o.rotation, RotationCw::Deg90);
    }
}
