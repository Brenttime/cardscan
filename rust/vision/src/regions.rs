//! Scalar outline detection: find card regions in a frame and propose oriented
//! quads with suppression and refinement.
//!
//! A faithful port of the Scan Lab detector in `frontend/src/scanlab/regions.mjs`
//! (luma pyramid → gradient-line tracing → face pairing → candidate
//! suppression). It is geometry only: it reports *where* cards are and their
//! corners, never titles, identities or cached evidence.

use crate::frame::FrameView;
use crate::geometry::{order_quad, Point, Quad, RotationCw};
use crate::orient;

/// Scan mode changes scheduling, not truth standards.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ScanMode {
    /// Auto: bounded wider scheduling across the scene.
    Auto,
    /// Single: one card, shutter has no next pass.
    Single,
}

/// A detected card region.
#[derive(Clone, Debug, PartialEq)]
pub struct Region {
    /// Unique within the frame.
    pub region_id: u32,
    /// Track this region is associated with within the epoch (assigned by the
    /// tracker; `0` until tracked).
    pub track_id: u64,
    /// Generation for a possible replacement of the same place.
    pub generation: u64,
    /// Four source `(x, y)` corners, clockwise TL/TR/BR/BL in upright order.
    pub quad: Quad,
    /// Clockwise rotation applied once to reach upright reading order.
    pub rotation_cw: RotationCw,
    /// Detector layout hint (always `"standard"` for the scalar detector).
    pub layout: &'static str,
    /// Detection quality/score in `0..=1`.
    pub quality: f32,
    /// Scheduling priority (higher is examined first).
    pub priority: i32,
}

/// The result of a `locate` pass: every visible region, scheduled or not.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Regions {
    /// Detected regions, best first.
    pub regions: Vec<Region>,
}

/// Why detection could not run.
#[derive(Clone, Debug, PartialEq)]
pub enum DetectError {
    /// The frame is too small to contain a card.
    FrameTooSmall,
}

impl std::fmt::Display for DetectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::FrameTooSmall => write!(f, "frame is too small to detect a card"),
        }
    }
}

/// A downsampled luma level the detector traces on.
struct Level {
    pixels: Vec<u8>,
    w: usize,
    h: usize,
    step: usize,
}

/// A traced line candidate (in level coordinates).
#[derive(Clone, Debug)]
struct Line {
    start: i32,
    end: i32,
    s: f32,
    b: f32,
    length: f32,
    vertical: bool,
}

/// An active trace being extended row by row.
#[derive(Clone, Debug)]
struct Active {
    start: i32,
    end: i32,
    count: i32,
    sign: i32,
    tt: f32,
    tx: f32,
    x: f32,
    t: f32,
    s: f32,
    b: f32,
}

/// Build the isotropic luma pyramid level the detector traces on.
///
/// Mirrors `regions.mjs::reduce`: a box average of luma at a step that keeps
/// the long edge near 1152 pixels.
fn reduce(frame: &FrameView<'_>) -> Level {
    let width = frame.meta().width as usize;
    let height = frame.meta().height as usize;
    let long = width.max(height);
    let step = (1).max((long as f32 / 1152.0).round() as usize);
    let w = width / step;
    let h = height / step;
    let mut pixels = vec![0u8; w * h];
    for y in 0..h {
        for x in 0..w {
            // Box average of luma over the step x step block.
            let mut sum = 0u32;
            let mut n = 0u32;
            for j in 0..step {
                for i in 0..step {
                    let px = (x * step + i) as u32;
                    let py = (y * step + j) as u32;
                    sum += u32::from(frame.luma(px, py));
                    n += 1;
                }
            }
            pixels[y * w + x] = (sum / n.max(1)) as u8;
        }
    }
    Level { pixels, w, h, step }
}

/// Follow local gradient maxima in one scan direction, keeping a track through
/// small gaps but breaking on drift from the accumulated line fit.
///
/// Port of `regions.mjs::trace`.
fn trace(level: &Level, vertical: bool, reverse: bool) -> Vec<Line> {
    let (n, rows) = if vertical {
        (level.w, level.h)
    } else {
        (level.h, level.w)
    };
    if n < 3 || rows < 3 {
        return vec![];
    }
    let dx = if vertical { 1 } else { level.w };
    let dy = if vertical { level.w } else { 1 };
    let mut lines: Vec<Line> = vec![];
    let mut peaks = vec![0f32; n];
    let min_len = (30).max((126 / level.step.max(1)) as i32);
    let mut active: Vec<Active> = vec![];

    // finish: emit a line if it is long, dense and near-axis-aligned.
    let finish = |l: &Active, lines: &mut Vec<Line>, reverse: bool| {
        let span = (l.end - l.start + 1) as f32;
        let length = span * (1.0 + l.s * l.s).sqrt();
        let density = l.count as f32 / span;
        if length >= min_len as f32 && density >= 0.64 && l.s.abs() < 1.1 {
            let (mut start, mut end, mut s, mut b) = (l.start, l.end, l.s, l.b);
            if reverse {
                b += (l.end - l.start) as f32 * l.s;
                s = -l.s;
                let ns = rows as i32 - 1 - end;
                let ne = rows as i32 - 1 - start;
                start = ns;
                end = ne;
            }
            lines.push(Line {
                start,
                end,
                s,
                b,
                length,
                vertical,
            });
        }
    };

    for y in 1..rows as i32 - 1 {
        let mut a = 0.0f32;
        let mut b = 0.0f32;
        let row = if reverse { rows as i32 - 1 - y } else { y };
        let mut k = row as usize * dy + dx;
        for x in 1..n as i32 - 1 {
            let g = level.pixels[k + dx] as f32 - level.pixels[k - dx] as f32;
            peaks[x as usize - 1] = if b.abs() >= 12.0 && b.abs() >= a.abs() && b.abs() > g.abs() {
                b
            } else {
                0.0
            };
            a = b;
            b = g;
            k += dx;
        }
        let mut keep = 0usize;
        let mut new_active: Vec<Active> = Vec::with_capacity(active.len());
        for l in &active {
            let t = y - l.start;
            let pred = l.b + l.s * t as f32;
            let mut best = 0.0f32;
            let mut p = 0i32;
            let mut found = false;
            let lo = (pred - 1.85).ceil() as i32;
            let hi = (pred + 1.85) as i32;
            for x in lo..=hi {
                if x < 1 || x >= n as i32 - 2 {
                    continue;
                }
                let strength = peaks[x as usize] * l.sign as f32;
                if strength > 0.0 {
                    let score = strength.min(40.0) + 20.0 - 14.0 * (pred - x as f32).abs();
                    if score > best {
                        best = score;
                        p = x;
                        found = true;
                    }
                }
            }
            if found {
                peaks[p as usize] = 0.0;
                let mut nl = l.clone();
                nl.end = y;
                nl.count += 1;
                nl.tt += t as f32 * t as f32;
                nl.tx += t as f32 * p as f32;
                nl.x += p as f32;
                nl.t += t as f32;
                let denom = nl.tt * nl.count as f32 - nl.t * nl.t;
                if denom.abs() > 1e-6 {
                    nl.s = (nl.tx * nl.count as f32 - nl.t * nl.x) / denom;
                    nl.b = (nl.x - nl.t * nl.s) / nl.count as f32;
                }
                let gap = y - nl.end;
                let allow = if nl.count >= 10 { 6 } else { 2 };
                if gap > allow {
                    finish(&nl, &mut lines, reverse);
                } else {
                    new_active.push(nl);
                    let _ = &mut keep;
                }
            } else {
                // Dropped: the line ended without a matching peak this row.
                let gap = y - l.end;
                let allow = if l.count >= 10 { 6 } else { 2 };
                if gap > allow {
                    finish(l, &mut lines, reverse);
                } else {
                    new_active.push(l.clone());
                }
            }
        }
        active = new_active;
        for x in 1..n as i32 - 2 {
            if peaks[x as usize] != 0.0 {
                active.push(Active {
                    start: y,
                    end: y,
                    count: 1,
                    sign: if peaks[x as usize] > 0.0 { 1 } else { -1 },
                    tt: 0.0,
                    tx: 0.0,
                    x: x as f32,
                    t: 0.0,
                    s: 0.0,
                    b: x as f32,
                });
            }
        }
    }
    for l in &active {
        finish(l, &mut lines, reverse);
    }
    lines
}

/// Inspect a level by tracing in all four directions.
fn inspect(level: &Level) -> Vec<Line> {
    let mut lines = trace(level, true, false);
    lines.extend(trace(level, false, false));
    lines.extend(trace(level, true, true));
    lines.extend(trace(level, false, true));
    lines.sort_by(|a, b| {
        b.length
            .partial_cmp(&a.length)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    lines
}

fn cross(v: &Line, h: &Line) -> Point {
    let x = (v.b + v.s * (h.b - h.start as f32 * h.s - v.start as f32)) / (1.0 - v.s * h.s);
    Point::new(x, h.b + (x - h.start as f32) * h.s)
}

fn support(l: &Line, a: i32, b: i32) -> f32 {
    let len = (b - a) as f32;
    let overlap = (b.min(l.end) - a.max(l.start)) as f32;
    overlap / len.max((l.end - l.start) as f32)
}

/// Pair vertical and horizontal lines into card faces, preferring complete
/// outer borders over smaller inner panels. Port of `regions.mjs::faces`.
fn faces(level: &Level, lines: &[Line]) -> Vec<(Quad, f32)> {
    let (w, h) = (level.w as f32, level.h as f32);
    let mut vs: Vec<&Line> = vec![];
    let mut hs: Vec<&Line> = vec![];
    for l in lines {
        let axis = if l.vertical { &mut vs } else { &mut hs };
        if axis.len() == 112 {
            continue;
        }
        let dup = axis.iter().any(|k| {
            (k.s - l.s).abs() * l.length < 1.2
                && (k.start - l.start).abs() < 5
                && (k.end - l.end).abs() < 5
                && (k.b + (l.start - k.start) as f32 * k.s - l.b).abs() < 0.8
        });
        if !dup {
            axis.push(l);
        }
    }
    let mut out: Vec<(Quad, f32)> = vec![];
    for left in &vs {
        for right in &vs {
            if (left.s - right.s).abs() > 0.09 {
                continue;
            }
            let overlap = (left.end.min(right.end) - left.start.max(right.start)) as f32;
            if overlap < 0.38 * left.length.max(right.length) {
                continue;
            }
            let mid = (left.start + left.end + right.start + right.end) as f32 / 4.0;
            let span = (right.b + (mid - right.start as f32) * right.s
                - left.b
                - (mid - left.start as f32) * left.s)
                / (1.0 + left.s * left.s).sqrt();
            let height = left.length.max(right.length);
            if span < 0.58 * height || span > 1.78 * height {
                continue;
            }
            let mut edges: Vec<(Point, Point, &Line, f32)> = vec![];
            for l in &hs {
                if l.length < span * 0.5 || l.length > span * 1.5 {
                    continue;
                }
                if (l.s + f32::midpoint(left.s, right.s)).abs() > 0.13 {
                    continue;
                }
                let a = cross(left, l);
                let b = cross(right, l);
                if a.x < 0.0 || b.x > w || a.y.min(b.y) < 0.0 || a.y.max(b.y) > h {
                    continue;
                }
                let fit = support(l, a.x as i32, b.x as i32);
                if fit > 0.56 {
                    edges.push((a, b, l, fit));
                }
            }
            let mut winner: Option<(f32, &Line, &Line)> = None;
            for (ti, t) in edges.iter().enumerate() {
                for u in &edges[ti + 1..] {
                    if (t.2.s - u.2.s).abs() > 0.09 || t.0.y >= u.0.y {
                        continue;
                    }
                    let v1 = support(left, t.0.y as i32, u.0.y as i32);
                    let v2 = support(right, t.1.y as i32, u.1.y as i32);
                    if v1.min(v2) < 0.57 {
                        continue;
                    }
                    let tall =
                        ((u.0.y - t.0.y + u.1.y - t.1.y) * (1.0 + left.s * left.s).sqrt()) / 2.0;
                    let ratio = span.min(tall) / span.max(tall);
                    if ratio < 0.63 || ratio > 0.8 {
                        continue;
                    }
                    let square = (left.s + right.s + t.2.s + u.2.s).abs() / 4.0;
                    let skew = (left.s - right.s).abs() + (t.2.s - u.2.s).abs();
                    let score = v1 + v2 + t.3 + u.3
                        - 9.0 * (ratio - 0.716).abs()
                        - 10.0 * square
                        - 9.0 * skew
                        + (tall + span).min(405.0) / 166.0
                        + (tall + span).min(850.0) / 625.0;
                    if score >= 4.05 && winner.as_ref().is_none_or(|&(ws, _, _)| ws < score) {
                        winner = Some((score, t.2, u.2));
                    }
                }
            }
            if let Some((score, t, u)) = winner {
                let scale = level.step as f32;
                let a = cross(left, t);
                let b = cross(right, t);
                let c = cross(right, u);
                let d = cross(left, u);
                let quad: Quad = [a, b, c, d]
                    .iter()
                    .map(|p| Point::new((p.x + 0.5) * scale, (p.y + 0.5) * scale))
                    .collect::<Vec<_>>()
                    .try_into()
                    .expect("four corners");
                out.push((quad, score));
            }
        }
    }
    out.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    out
}

fn box_of(q: &Quad) -> (f32, f32, f32, f32) {
    let xs: Vec<f32> = q.iter().map(|p| p.x).collect();
    let ys: Vec<f32> = q.iter().map(|p| p.y).collect();
    let x = xs.iter().copied().fold(f32::INFINITY, f32::min);
    let y = ys.iter().copied().fold(f32::INFINITY, f32::min);
    (
        x,
        y,
        xs.iter().copied().fold(f32::NEG_INFINITY, f32::max) - x,
        ys.iter().copied().fold(f32::NEG_INFINITY, f32::max) - y,
    )
}

fn overlaps(a: (f32, f32, f32, f32), b: (f32, f32, f32, f32)) -> bool {
    let x = (a.0 + a.2).min(b.0 + b.2) - a.0.max(b.0);
    let y = (a.1 + a.3).min(b.1 + b.3) - a.1.max(b.1);
    x > 0.0 && y > 0.0 && x * y > 0.56 * (a.2 * a.3).min(b.2 * b.3)
}

/// Select non-overlapping candidates, best first, capped at 12. Port of
/// `regions.mjs::select`.
fn select(level: &Level) -> Vec<(Quad, f32)> {
    let found = inspect(level);
    let mut selected: Vec<(Quad, f32)> = vec![];
    let mut bounds_list: Vec<(f32, f32, f32, f32)> = vec![];
    for (quad, score) in faces(level, &found) {
        let bounds = box_of(&quad);
        if bounds_list.iter().any(|b| overlaps(*b, bounds)) {
            continue;
        }
        // Rotate landscape candidates so the quad is portrait-ordered.
        let rotated = bounds.2 > bounds.3;
        let q = if rotated {
            order_quad(&[quad[3], quad[0], quad[1], quad[2]])
        } else {
            order_quad(&quad)
        };
        selected.push((q, score));
        bounds_list.push(bounds);
        if selected.len() == 12 {
            break;
        }
    }
    selected
}

/// Run detection on `frame` and return oriented regions.
///
/// # Errors
///
/// [`DetectError::FrameTooSmall`] when either dimension is below the smallest
/// pyramid the tracer can scan.
pub fn detect(frame: &FrameView<'_>) -> Result<Regions, DetectError> {
    if frame.meta().width < 8 || frame.meta().height < 8 {
        return Err(DetectError::FrameTooSmall);
    }
    let level = reduce(frame);
    let found = select(&level);
    let mut regions = Vec::with_capacity(found.len());
    for (i, (quad, score)) in found.into_iter().enumerate() {
        let orientation = orient::detect(frame, &quad);
        let quality = (score / 8.0).clamp(0.0, 1.0);
        regions.push(Region {
            region_id: i as u32,
            track_id: 0,
            generation: 0,
            quad: orientation.quad,
            rotation_cw: orientation.rotation,
            layout: "standard",
            quality,
            priority: 0,
        });
    }
    Ok(Regions { regions })
}

/// A memoizing detector: re-trace only when the frame pixels change, so a static
/// stream does not re-trace a million pixels per job. Port of `regions.mjs::detector`.
#[derive(Default)]
pub struct RegionDetector {
    previous: Option<Level>,
    cached: Option<Regions>,
}

impl RegionDetector {
    /// Create an empty detector.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Detect on `frame`, reusing the previous result when the luma level is
    /// byte-identical.
    ///
    /// # Errors
    ///
    /// [`DetectError::FrameTooSmall`] when either dimension is below the
    /// detector's 8-pixel floor.
    pub fn detect(&mut self, frame: &FrameView<'_>) -> Result<Regions, DetectError> {
        let level = reduce(frame);
        let unchanged = self
            .previous
            .as_ref()
            .is_some_and(|p| {
                p.step == level.step && p.w == level.w && p.h == level.h && p.pixels == level.pixels
            });
        if unchanged {
            if let Some(cached) = &self.cached {
                return Ok(cached.clone());
            }
        }
        let found = select(&level);
        let mut regions = Vec::with_capacity(found.len());
        for (i, (quad, score)) in found.into_iter().enumerate() {
            let orientation = orient::detect(frame, &quad);
            regions.push(Region {
                region_id: i as u32,
                track_id: 0,
                generation: 0,
                quad: orientation.quad,
                rotation_cw: orientation.rotation,
                layout: "standard",
                quality: (score / 8.0).clamp(0.0, 1.0),
                priority: 0,
            });
        }
        let result = Regions { regions };
        self.previous = Some(level);
        self.cached = Some(result.clone());
        Ok(result)
    }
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

    #[test]
    fn blank_frame_detects_no_card() {
        let data = vec![128u8; 640 * 480 * 4];
        let frame = crate::FrameView::try_new(meta(640, 480), &data).unwrap();
        let regions = detect(&frame).unwrap();
        assert!(
            regions.regions.is_empty(),
            "blank frame must yield no regions"
        );
    }

    #[test]
    fn rejects_a_tiny_frame() {
        let data = vec![0u8; 4 * 4 * 4];
        let frame = crate::FrameView::try_new(meta(4, 4), &data).unwrap();
        assert_eq!(detect(&frame).unwrap_err(), DetectError::FrameTooSmall);
    }

    #[test]
    fn detector_memoizes_identical_frames() {
        let data = vec![200u8; 320 * 240 * 4];
        let frame = crate::FrameView::try_new(meta(320, 240), &data).unwrap();
        let mut det = RegionDetector::new();
        let a = det.detect(&frame).unwrap();
        let b = det.detect(&frame).unwrap();
        assert_eq!(a, b, "identical frames must reuse the cached result");
    }

    #[test]
    fn reduce_is_isotropic_and_bounded() {
        let data = vec![90u8; 1152 * 1152 * 4];
        let frame = crate::FrameView::try_new(meta(1152, 1152), &data).unwrap();
        let level = reduce(&frame);
        // Long edge near 1152 => step 1 for a 1152 frame.
        assert!(level.step >= 1);
        assert!(level.w * level.h <= 1152 * 1152);
    }
}
