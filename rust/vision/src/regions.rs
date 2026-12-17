//! Scalar outline detection: find card regions in a frame and propose oriented
//! quads with suppression and refinement.
//!
//! A faithful port of the Scan Lab detector in `frontend/src/scanlab/regions.mjs`
//! (luma pyramid → gradient-line tracing → face pairing → candidate
//! suppression). It is geometry only: it reports *where* cards are and their
//! corners, never titles, identities or cached evidence.
//!
//! Numeric fidelity is part of the port: the JS control computes in float64
//! throughout (pyramid sums, line fits, face scores) and truncates only when
//! storing a pyramid pixel, so this port keeps `f64` for every accumulated
//! value and mirrors each rounding, ceiling and comparison exactly. Any
//! deviation changes which threshold a candidate crosses, which is a
//! behavioral change, not noise.

use crate::frame::FrameView;
use crate::geometry::{Point, Quad, RotationCw};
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
    /// Four source `(x, y)` corners, clockwise in the reading order chosen
    /// by [`crate::orient`] (card-space TL first when unambiguous).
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
    s: f64,
    b: f64,
    length: f64,
    vertical: bool,
}

/// An active trace being extended row by row. Mirrors the JS object fields;
/// every fitted value is `f64` because the JS control accumulates in float64.
#[derive(Clone, Debug)]
struct Active {
    start: i32,
    end: i32,
    count: i32,
    sign: i32,
    tt: f64,
    tx: f64,
    x: f64,
    t: f64,
    s: f64,
    b: f64,
}

/// Build the isotropic luma pyramid level the detector traces on.
///
/// Mirrors `regions.mjs::reduce` exactly: the luma weight is `(R + 2G + B)`
/// (not Rec. 601), the block sum is accumulated exactly, the divisor is
/// `4 * step * step`, and the stored pyramid pixel truncates the quotient —
/// exactly the JS `Uint8Array` assignment semantics.
fn reduce(frame: &FrameView<'_>) -> Level {
    let long = frame.meta().width.max(frame.meta().height);
    reduce_at(frame, (1).max((long as f64 / 1152.0).round() as usize))
}

/// `reduce` on a caller-chosen pyramid step. The JS control fixes the step at
/// `round(max(w, h) / 1152)`; the detector may also trace a coarser level as a
/// second scale, so the step is a parameter and the arithmetic is unchanged.
fn reduce_at(frame: &FrameView<'_>, step: usize) -> Level {
    let width = frame.meta().width as usize;
    let height = frame.meta().height as usize;
    let w = width / step;
    let h = height / step;
    let mut pixels = vec![0u8; w * h];
    let stride = frame.meta().stride_bytes;
    for y in 0..h {
        for x in 0..w {
            // `sum += data[p] + 2 * data[p + 1] + data[p + 2]` over the block.
            // The JS sum is a float64 accumulator over exact integers, so a
            // u64 accumulator is bit-identical here.
            let mut sum = 0u64;
            for j in 0..step {
                let row = y * step + j;
                let base = row * stride + x * step * 4;
                for i in 0..step {
                    let o = base + i * 4;
                    sum += u64::from(frame.data()[o])
                        + 2 * u64::from(frame.data()[o + 1])
                        + u64::from(frame.data()[o + 2]);
                }
            }
            // `pixels[y * w + x] = sum / (4 * step * step)` — float64 division
            // then truncation (ToUint8), matching the JS store.
            let value = sum as f64 / (4.0 * (step as f64) * (step as f64));
            pixels[y * w + x] = value as u32 as u8;
        }
    }
    Level { pixels, w, h, step }
}

/// Local-contrast normalized copy of a pyramid level, for a second detection
/// pass under adverse lighting.
///
/// R5 optics (run 194031): one hard light over the playmat leaves a glare
/// patch and deep shadow in the same frame. Where paper meets glare the luma
/// difference collapses to a few units, so the fixed gradient peak in `trace`
/// sees no edge and the card is never traced; a card in shadow has the same
/// problem at the other end of the range. Subtracting a box-blurred local
/// background and re-centring the residual restores edge contrast without
/// moving geometry: same grid, same step, only pixel values change, so the
/// ported trace/faces/select pipeline runs unchanged on the result.
///
/// The gain is constant and the window is a fixed fraction of the level: this
/// is a lighting adaptation, not a scene measurement, and it stays inside the
/// u8 range the tracer already assumes.
fn normalize(level: &Level) -> Level {
    /// Re-centring value for the residual.
    const MID: f64 = 128.0;
    /// Residual gain: a 30-luma local difference becomes a ~120-luma step,
    /// comfortably above the tracer's peak threshold without clipping the
    /// printed content the first pass already handles.
    const GAIN: f64 = 4.0;
    let (w, h) = (level.w, level.h);
    let r = (w.min(h) / 48).clamp(2, 32);
    // Preserve the original two prefix sums, including the order of f64
    // operations. Only the two vertical prefixes bracketing a window are
    // needed; keep enough rows that the earlier one cannot be overwritten.
    let rows = 2 * r + 2;
    let mut ring = vec![0f64; rows * w];
    let mut pre = vec![0u32; w + 1];
    let mut pixels = vec![0u8; w * h];
    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            pre[x + 1] = pre[x] + u32::from(level.pixels[row + x]);
        }
        let prev = y % rows * w;
        let next = (y + 1) % rows * w;
        for x in 0..w {
            let lo = x.saturating_sub(r);
            let hi = (x + r).min(w - 1);
            let mean = f64::from(pre[hi + 1] - pre[lo]) / (hi - lo + 1) as f64;
            ring[next + x] = ring[prev + x] + mean;
        }
        if y < r && y + 1 < h {
            continue;
        }
        // Flush the shortened windows at the lower edge with the last prefix.
        let end = if y + 1 == h { h } else { y + 1 - r };
        for out in y.saturating_sub(r)..end {
            let lo = out.saturating_sub(r);
            let base = lo % rows * w;
            for x in 0..w {
                let bg = (ring[next + x] - ring[base + x]) / (y + 1 - lo) as f64;
                let i = out * w + x;
                let v = MID + (f64::from(level.pixels[i]) - bg) * GAIN;
                pixels[i] = v.clamp(0.0, 255.0) as u32 as u8;
            }
        }
    }
    Level {
        pixels,
        w,
        h,
        step: level.step,
    }
}

/// Follow local gradient maxima in one scan direction, keeping a track through
/// small gaps but breaking on drift from the accumulated line fit.
///
/// Port of `regions.mjs::trace`. Gradient maxima are stored as the JS
/// `Int16Array` (integer luma differences); line fits use `f64`.
fn trace(level: &Level, vertical: bool, reverse: bool) -> Vec<Line> {
    let (n, rows) = if vertical {
        (level.w, level.h)
    } else {
        (level.h, level.w)
    };
    let dx = if vertical { 1 } else { level.w };
    let dy = if vertical { level.w } else { 1 };
    let pixels = &level.pixels;
    let mut lines: Vec<Line> = vec![];
    // `new Int16Array(n)` — integer gradient peaks, rewritten per row.
    let mut peaks = vec![0i32; n];
    // `Math.max(30, Math.round(126 / step))`, in float64 like the JS
    // (`Math.round` rounds halves away from zero, as `f64::round` does).
    let min_len = (30).max((126.0 / level.step as f64).round() as i32);
    let mut active: Vec<Active> = vec![];

    // `finish`: emit a line if it is long, dense and near-axis-aligned.
    let finish = |l: &Active, lines: &mut Vec<Line>| {
        let span = (l.end - l.start + 1) as f64;
        let length = span * (1.0 + l.s * l.s).sqrt();
        let density = l.count as f64 / span;
        if length >= min_len as f64 && density >= 0.64 && l.s.abs() < 1.1 {
            let (mut start, mut end, mut s, mut b) = (l.start, l.end, l.s, l.b);
            if reverse {
                b += (l.end - l.start) as f64 * l.s;
                s = -l.s;
                // Simultaneous swap, like the JS destructuring assignment.
                let (ns, ne) = (rows as i32 - 1 - end, rows as i32 - 1 - start);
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
        let mut a = 0i32;
        let mut b = 0i32;
        let row = if reverse { rows as i32 - 1 - y } else { y };
        let mut k = (row as usize) * dy + dx;
        for x in 1..n as i32 - 1 {
            let g = pixels[k + dx] as i32 - pixels[k - dx] as i32;
            peaks[x as usize - 1] = if b.abs() >= 12 && b.abs() >= a.abs() && b.abs() > g.abs() {
                b
            } else {
                0
            };
            a = b;
            b = g;
            k += dx;
        }
        let mut new_active: Vec<Active> = Vec::with_capacity(active.len() + 16);
        for l in &active {
            let t = (y - l.start) as f64;
            let pred = l.b + l.s * t;
            // `for (let x = Math.ceil(pred - 1.85); x <= pred + 1.85; x++)`.
            let lo = (pred - 1.85).ceil() as i32;
            let mut best = 0.0f64;
            let mut p = 0i32;
            let mut x = lo;
            while (x as f64) <= pred + 1.85 {
                if x >= 1 && x < n as i32 - 2 {
                    let strength = (peaks[x as usize] * l.sign) as f64;
                    if strength > 0.0 {
                        let score = strength.min(40.0) + 20.0 - 14.0 * (pred - x as f64).abs();
                        if score > best {
                            best = score;
                            p = x;
                        }
                    }
                }
                x += 1;
            }
            let mut nl = l.clone();
            if best > 0.0 {
                peaks[p as usize] = 0;
                nl.end = y;
                nl.count += 1;
                nl.tt += t * t;
                nl.tx += t * p as f64;
                nl.x += p as f64;
                nl.t += t;
                // No denominator guard: the JS divides unconditionally and an
                // infinite/NaN slope simply fails the `|s| < 1.1` gate later.
                nl.s = (nl.tx * nl.count as f64 - nl.t * nl.x)
                    / (nl.tt * nl.count as f64 - nl.t * nl.t);
                nl.b = (nl.x - nl.t * nl.s) / nl.count as f64;
            }
            let gap = (y - nl.end) as i64;
            let allow = i64::from(if nl.count >= 10 { 6 } else { 2 });
            if gap > allow {
                finish(&nl, &mut lines);
            } else {
                new_active.push(nl);
            }
        }
        active = new_active;
        for x in 1..n as i32 - 2 {
            if peaks[x as usize] != 0 {
                active.push(Active {
                    start: y,
                    end: y,
                    count: 1,
                    sign: if peaks[x as usize] > 0 { 1 } else { -1 },
                    tt: 0.0,
                    tx: 0.0,
                    x: x as f64,
                    t: 0.0,
                    s: 0.0,
                    b: x as f64,
                });
            }
        }
    }
    for l in &active {
        finish(l, &mut lines);
    }
    lines
}

/// Inspect a level by tracing in all four directions. Port of
/// `regions.mjs::inspect`: the sort is stable, matching V8's stable sort and
/// Rust's stable `sort_by`, with trace order
/// vertical-forward, horizontal-forward, vertical-reverse, horizontal-reverse.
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

/// The float64 intersection of a vertical and a horizontal line.
fn cross_f64(v: &Line, h: &Line) -> (f64, f64) {
    let x = (v.b + v.s * (h.b - h.start as f64 * h.s - v.start as f64)) / (1.0 - v.s * h.s);
    (x, h.b + (x - h.start as f64) * h.s)
}

/// Overlap fraction of line `l` over `[a, b]`. Port of `regions.mjs::support`;
/// the JS passes float endpoints (intersection coordinates), so `a`/`b` are
/// `f64` here too.
fn support(l: &Line, a: f64, b: f64) -> f64 {
    let len = b - a;
    let overlap = b.min(l.end as f64) - a.max(l.start as f64);
    overlap / len.max((l.end - l.start) as f64)
}

type QuadF64 = [[f64; 2]; 4];

/// A face edge: the two side-line intersections and the supporting horizontal.
struct Edge {
    a: (f64, f64),
    b: (f64, f64),
    l: usize,
    fit: f64,
}

/// Pair vertical and horizontal lines into card faces, preferring complete
/// outer borders over smaller inner panels. Port of `regions.mjs::faces`.
fn faces(level: &Level, lines: &[Line]) -> Vec<(QuadF64, f64)> {
    let w = level.w as f64;
    let h = level.h as f64;
    let mut vs: Vec<usize> = vec![];
    let mut hs: Vec<usize> = vec![];
    for (li, l) in lines.iter().enumerate() {
        let axis = if l.vertical { &mut vs } else { &mut hs };
        if axis.len() == 112 {
            continue;
        }
        let dup = axis.iter().any(|&k| {
            let other = &lines[k];
            (other.s - l.s).abs() * l.length < 1.2
                && (other.start - l.start).abs() < 5
                && (other.end - l.end).abs() < 5
                && (other.b + (l.start - other.start) as f64 * other.s - l.b).abs() < 0.8
        });
        if !dup {
            axis.push(li);
        }
    }
    let mut out: Vec<(QuadF64, f64)> = vec![];
    for &li in &vs {
        let left = &lines[li];
        for &ri in &vs {
            let right = &lines[ri];
            if (left.s - right.s).abs() > 0.09 {
                continue;
            }
            let overlap = (left.end.min(right.end) - left.start.max(right.start)) as f64;
            if overlap < 0.38 * left.length.max(right.length) {
                continue;
            }
            let mid = (left.start + left.end + right.start + right.end) as f64 / 4.0;
            let span = (right.b + (mid - right.start as f64) * right.s
                - left.b
                - (mid - left.start as f64) * left.s)
                / left.s.hypot(1.0);
            let height = left.length.max(right.length);
            if span < 0.58 * height || span > 1.78 * height {
                continue;
            }
            let mut edges: Vec<Edge> = vec![];
            for &hi in &hs {
                let l = &lines[hi];
                if l.length < span * 0.5 || l.length > span * 1.5 {
                    continue;
                }
                // The donor's exact formula `|l.s + (left.s + right.s) / 2|`;
                // the midpoint is kept verbatim so a float64 match is a match.
                #[allow(clippy::manual_midpoint)]
                if (l.s + (left.s + right.s) / 2.0).abs() > 0.13 {
                    continue;
                }
                let a = cross_f64(left, l);
                let b = cross_f64(right, l);
                if a.0 < 0.0 || b.0 > w || a.1.min(b.1) < 0.0 || a.1.max(b.1) > h {
                    continue;
                }
                let fit = support(l, a.0, b.0);
                if fit > 0.56 {
                    edges.push(Edge { a, b, l: hi, fit });
                }
            }
            // For a given pair of sides, nearby double borders do not need to
            // materialize thousands of near-identical quads. The JS scans all
            // ordered pairs (skipping `t.a.y >= u.a.y`), not just vec order.
            let mut winner: Option<(f64, usize, usize)> = None;
            for t in &edges {
                for u in &edges {
                    let tl = &lines[t.l];
                    let ul = &lines[u.l];
                    if (tl.s - ul.s).abs() > 0.09 || t.a.1 >= u.a.1 {
                        continue;
                    }
                    let v1 = support(left, t.a.1, u.a.1);
                    let v2 = support(right, t.b.1, u.b.1);
                    if v1.min(v2) < 0.57 {
                        continue;
                    }
                    let tall = ((u.a.1 - t.a.1 + u.b.1 - t.b.1) * left.s.hypot(1.0)) / 2.0;
                    let ratio = span.min(tall) / span.max(tall);
                    if ratio < 0.63 || ratio > 0.8 {
                        continue;
                    }
                    let square = (left.s + right.s + tl.s + ul.s).abs() / 4.0;
                    let skew = (left.s - right.s).abs() + (tl.s - ul.s).abs();
                    let score = v1 + v2 + t.fit + u.fit
                        - 9.0 * (ratio - 0.716).abs()
                        - 10.0 * square
                        - 9.0 * skew
                        + (tall + span).min(405.0) / 166.0
                        + (tall + span).min(850.0) / 625.0;
                    let better = match &winner {
                        Some((ws, _, _)) => *ws < score,
                        None => true,
                    };
                    if score >= 4.05 && better {
                        winner = Some((score, t.l, u.l));
                    }
                }
            }
            if let Some((score, ti, ui)) = winner {
                let tl = &lines[ti];
                let ul = &lines[ui];
                let scale = level.step as f64;
                let a = cross_f64(left, tl);
                let b = cross_f64(right, tl);
                let c = cross_f64(right, ul);
                let d = cross_f64(left, ul);
                let to_pt = |(x, y): (f64, f64)| [(x + 0.5) * scale, (y + 0.5) * scale];
                let quad: QuadF64 = [to_pt(a), to_pt(b), to_pt(c), to_pt(d)];
                out.push((quad, score));
            }
        }
    }
    out.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    out
}

fn box_of(q: &QuadF64) -> (f64, f64, f64, f64) {
    let x = q.iter().map(|p| p[0]).fold(f64::INFINITY, f64::min);
    let y = q.iter().map(|p| p[1]).fold(f64::INFINITY, f64::min);
    let w = q.iter().map(|p| p[0]).fold(f64::NEG_INFINITY, f64::max) - x;
    let h = q.iter().map(|p| p[1]).fold(f64::NEG_INFINITY, f64::max) - y;
    (x, y, w, h)
}

fn overlaps(a: (f64, f64, f64, f64), b: (f64, f64, f64, f64)) -> bool {
    let x = (a.0 + a.2).min(b.0 + b.2) - a.0.max(b.0);
    let y = (a.1 + a.3).min(b.1 + b.3) - a.1.max(b.1);
    x > 0.0 && y > 0.0 && x * y > 0.56 * (a.2 * a.3).min(b.2 * b.3)
}

/// One selected candidate in JS detector order: the quad exactly as `faces`
/// produced it (possibly rotated a quarter turn for portrait order), its axis
/// bounds and score.
#[derive(Clone, Copy, Debug)]
pub struct Selected {
    quad: QuadF64,
    bounds: (f64, f64, f64, f64),
    score: f64,
    rotated: bool,
}

/// Select non-overlapping candidates, best first, capped at 12. Port of
/// `regions.mjs::select`: the JS only rotates the corner array (no reorder),
/// so this port keeps the same corner sequence; canonical upright ordering is
/// the orientation step's job, not the detector's.
fn select(level: &Level) -> Vec<Selected> {
    let found = inspect(level);
    let mut selected: Vec<Selected> = vec![];
    for (quad, score) in faces(level, &found) {
        let bounds = box_of(&quad);
        if selected.iter().any(|s| overlaps(s.bounds, bounds)) {
            continue;
        }
        let rotated = bounds.2 > bounds.3;
        let q = if rotated {
            [quad[3], quad[0], quad[1], quad[2]]
        } else {
            quad
        };
        selected.push(Selected {
            quad: q,
            bounds,
            score,
            rotated,
        });
        if selected.len() == 12 {
            break;
        }
    }
    selected
}

/// Append candidates that overlap nothing already selected, best first, to a
/// cap of 12.
fn push_new(selected: &mut Vec<Selected>, cand: Vec<Selected>) {
    for cand in cand {
        if selected.iter().any(|s| overlaps(s.bounds, cand.bounds)) {
            continue;
        }
        selected.push(cand);
        if selected.len() == 12 {
            break;
        }
    }
}

/// Select candidates across lighting and scale passes.
///
/// The raw pass at the control's pyramid step runs first and keeps its exact
/// order and scores, so a well-lit frame selects exactly what the ported
/// single-pass detector selects. Three later passes only add candidates that
/// overlap nothing the earlier passes already chose:
///
/// * the same level with its local background subtracted (`normalize`), for
///   glare and shadow that flatten card edges to a few luma;
/// * the same level again at the unstepped pyramid, where a dark card rim
///   that the stepped level averages into the mat beside it survives.
///
/// Each later pass is the ported pipeline on a different pixel buffer: no gate
/// changes, no scene measurement, and on frames the first pass already solves
/// the result is bit-identical to the single-pass detector.
fn select_all(frame: &FrameView<'_>) -> Vec<Selected> {
    let level = reduce(frame);
    let mut selected = select(&level);
    let norm = normalize(&level);
    let norm_sel = select(&norm);
    push_new(&mut selected, norm_sel);
    // A third, fine-grained normalised level: on a full-resolution frame the
    // pyramid step averages a card's dark rim into the mat beside it, and the
    // local-contrast background is estimated over a window wider than the
    // card. Tracing the unstepped level restores the rim; the radius divisor
    // in `normalize` is chosen so the background window stays narrower than
    // the smallest card the detector accepts.
    // At step one the normalized level is already the full frame.
    if level.step == 1 || selected.len() >= 12 {
        return selected;
    }
    drop(norm);
    drop(level);
    let fine = reduce_at(frame, 1);
    push_new(&mut selected, select(&normalize(&fine)));
    selected
}

/// Build the oriented [`Region`] list from selected candidates. Shared by the
/// stateless and memoizing entry points.
fn to_regions(frame: &FrameView<'_>, found: Vec<Selected>) -> Regions {
    let mut regions = Vec::with_capacity(found.len());
    for (i, s) in found.into_iter().enumerate() {
        // The contract quad is float32; every decision above was float64,
        // exactly as in the JS control.
        let quad: Quad = [
            Point::new(s.quad[0][0] as f32, s.quad[0][1] as f32),
            Point::new(s.quad[1][0] as f32, s.quad[1][1] as f32),
            Point::new(s.quad[2][0] as f32, s.quad[2][1] as f32),
            Point::new(s.quad[3][0] as f32, s.quad[3][1] as f32),
        ];
        let orientation = orient::detect(frame, &quad, s.rotated);
        regions.push(Region {
            region_id: i as u32,
            track_id: 0,
            generation: 0,
            quad: orientation.quad,
            rotation_cw: orientation.rotation,
            layout: "standard",
            quality: (s.score as f32 / 8.0).clamp(0.0, 1.0),
            priority: 0,
        });
    }
    Regions { regions }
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
    Ok(to_regions(frame, select_all(frame)))
}

/// The selected candidates without orientation, for parity tests and harnesses.
///
/// # Errors
///
/// [`DetectError::FrameTooSmall`] when either dimension is below the
/// detector's 8-pixel floor.
#[cfg(any(test, feature = "parity-dump"))]
pub fn selected_candidates(frame: &FrameView<'_>) -> Result<Vec<Selected>, DetectError> {
    if frame.meta().width < 8 || frame.meta().height < 8 {
        return Err(DetectError::FrameTooSmall);
    }
    Ok(select_all(frame))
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
        let unchanged = self.previous.as_ref().is_some_and(|p| {
            p.step == level.step && p.w == level.w && p.h == level.h && p.pixels == level.pixels
        });
        if unchanged {
            if let Some(cached) = &self.cached {
                return Ok(cached.clone());
            }
        }
        let result = to_regions(frame, select_all(frame));
        self.previous = Some(level);
        self.cached = Some(result.clone());
        Ok(result)
    }
}

/// Test-only intermediate-value dumps for JS parity comparison. Exposed under
/// the `parity-dump` feature so normal and WASM builds stay lean.
#[cfg(feature = "parity-dump")]
pub mod parity {
    use std::fmt::Write as _;

    use super::Line;
    use crate::frame::FrameView;

    /// The full stage trace of the detector on one frame, rendered as JSON
    /// with the same field names the JS parity harness emits.
    pub struct StageDump;

    impl StageDump {
        /// Reduce, trace (all four directions), inspect and select, dumped as
        /// JSON. Pyramid pixels are exact `u8`; float values print with Rust's
        /// shortest round-trip representation so a float64 match is visible.
        ///
        /// # Panics
        ///
        /// Never: every fragment is formatted straight into a `String`, whose
        /// formatter has no failure mode.
        #[must_use]
        pub fn json(frame: &FrameView<'_>) -> String {
            let level = super::reduce(frame);
            let mut out = String::new();
            // Formatting into a `String` is infallible; the discarded result is
            // the formatter's error channel, not a pixel value.
            let _ = write!(
                out,
                "{{\"step\":{},\"w\":{},\"h\":{},\"pixels\":[",
                level.step, level.w, level.h
            );
            for (i, p) in level.pixels.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&p.to_string());
            }
            out.push_str("],\"traces\":{");
            for (name, vertical, reverse) in [
                ("vf", true, false),
                ("hf", false, false),
                ("vr", true, true),
                ("hr", false, true),
            ] {
                let lines = super::trace(&level, vertical, reverse);
                let _ = write!(out, "\"{name}\":[");
                for (i, l) in lines.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&line_json(l));
                }
                out.push_str("],");
            }
            out.push_str("\"inspect_count\":");
            out.push_str(&super::inspect(&level).len().to_string());
            out.push_str("},\"selected\":[");
            match super::selected_candidates(frame) {
                Ok(sel) => {
                    for (i, s) in sel.iter().enumerate() {
                        if i > 0 {
                            out.push(',');
                        }
                        let _ = write!(
                            out,
                            "{{\"score\":{},\"rotated\":{},\"bounds\":{{\"x\":{},\"y\":{},\"w\":{},\"h\":{}}},\"quad\":[",
                            s.score,
                            s.rotated,
                            s.bounds.0,
                            s.bounds.1,
                            s.bounds.2,
                            s.bounds.3,
                        );
                        for (j, p) in s.quad.iter().enumerate() {
                            if j > 0 {
                                out.push(',');
                            }
                            let _ = write!(out, "{{\"x\":{},\"y\":{}}}", p[0], p[1]);
                        }
                        out.push_str("]}");
                    }
                }
                Err(e) => {
                    let _ = write!(out, "\"error\":\"{e}\"");
                }
            }
            out.push_str("]}");
            out
        }
    }

    fn line_json(l: &Line) -> String {
        format!(
            "{{\"start\":{},\"end\":{},\"s\":{},\"b\":{},\"length\":{},\"vertical\":{}}}",
            l.start, l.end, l.s, l.b, l.length, l.vertical
        )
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
    fn streamed_background_agrees_with_two_full_prefix_planes() {
        fn original(level: &Level) -> Vec<u8> {
            const MID: f64 = 128.0;
            const GAIN: f64 = 4.0;
            let (w, h) = (level.w, level.h);
            let r = (w.min(h) / 48).clamp(2, 32);
            // Separable box blur over a clamped-edge prefix sum, each window mean in
            // f64: the horizontal pass into `hs`, the vertical pass into `bg`.
            let mut hs = vec![0f64; w * h];
            for y in 0..h {
                let row = y * w;
                let mut pre = vec![0f64; w + 1];
                for x in 0..w {
                    pre[x + 1] = pre[x] + f64::from(level.pixels[row + x]);
                }
                for x in 0..w {
                    let lo = x.saturating_sub(r);
                    let hi = (x + r).min(w - 1);
                    hs[row + x] = (pre[hi + 1] - pre[lo]) / (hi - lo + 1) as f64;
                }
            }
            let mut bg = vec![0f64; w * h];
            for x in 0..w {
                let mut pre = vec![0f64; h + 1];
                for y in 0..h {
                    pre[y + 1] = pre[y] + hs[y * w + x];
                }
                for y in 0..h {
                    let lo = y.saturating_sub(r);
                    let hi = (y + r).min(h - 1);
                    bg[y * w + x] = (pre[hi + 1] - pre[lo]) / (hi - lo + 1) as f64;
                }
            }
            let mut pixels = vec![0u8; w * h];
            for (i, px) in level.pixels.iter().enumerate() {
                let v = MID + (f64::from(*px) - bg[i]) * GAIN;
                pixels[i] = v.clamp(0.0, 255.0) as u32 as u8;
            }
            pixels
        }
        for (w, h) in [(1,1), (4,2), (27,31), (319,221), (721,1281), (1537,1551)] {
            let level = Level { w,h,step:1,pixels:(0..w*h).map(|i| ((i*19 ^ i/31) % 256) as u8).collect() };
            assert_eq!(normalize(&level).pixels, original(&level));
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

    #[test]
    fn reduce_uses_the_js_luma_weight() {
        // R=255, G=0, B=0: JS luma weight (R + 2G + B)/4 = 63.75 -> 63, while
        // Rec. 601 would give 76. The port must match the JS control.
        let mut data = vec![0u8; 16 * 4];
        data[0] = 255; // R of pixel (0,0)
        data[1] = 0;
        data[2] = 0;
        let frame = crate::FrameView::try_new(meta(4, 4), &data).unwrap();
        let level = reduce(&frame);
        assert_eq!(level.pixels[0], 63);
    }

    #[test]
    fn a_filled_dark_card_on_light_bg_is_found() {
        // 300x420 dark card on a light background inside a 640x480 frame.
        let (w, h) = (640u32, 480u32);
        let mut data = vec![230u8; (w as usize) * (h as usize) * 4];
        for y in 40..460u32 {
            for x in 170..470u32 {
                let o = (y * w + x) as usize * 4;
                data[o] = 30;
                data[o + 1] = 30;
                data[o + 2] = 30;
            }
        }
        let frame = crate::FrameView::try_new(meta(w, h), &data).unwrap();
        let regions = detect(&frame).unwrap();
        assert_eq!(regions.regions.len(), 1, "one card must be found");
        let r = &regions.regions[0];
        for p in &r.quad {
            assert!(p.x >= 160.0 && p.x <= 480.0, "x {} in range", p.x);
            assert!(p.y >= 30.0 && p.y <= 470.0, "y {} in range", p.y);
        }
    }

    #[test]
    fn adverse_lighting_a_glared_card_is_found() {
        // Run 194031: one hard light over the playmat washes the mat beside a
        // card to within a few luma units of the paper (235 against 240), so
        // every border step is below the tracer's peak gate and the raw pass
        // sees no card at all. The local-contrast pass restores the step
        // without moving geometry.
        let (w, h) = (640u32, 480u32);
        let mut data = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..h {
            for x in 0..w {
                let o = (y * w + x) as usize * 4;
                let card = (40..440).contains(&y) && (170..470).contains(&x);
                let luma = if card { 235 } else { 240 };
                for c in 0..3 {
                    data[o + c] = luma as u8;
                }
            }
        }
        let frame = crate::FrameView::try_new(meta(w, h), &data).unwrap();
        let regions = detect(&frame).unwrap();
        assert_eq!(
            regions.regions.len(),
            1,
            "the washed-out card must be found"
        );
        let r = &regions.regions[0];
        for p in &r.quad {
            assert!(p.x >= 160.0 && p.x <= 480.0, "x {} in range", p.x);
            assert!(p.y >= 30.0 && p.y <= 470.0, "y {} in range", p.y);
        }
    }
}