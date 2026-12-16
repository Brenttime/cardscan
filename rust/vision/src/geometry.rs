//! Pure geometry: corner ordering, perspective homographies, warps and
//! rectification.
//!
//! Ports the browser detector's primitives from `shared/imgproc.mjs` and
//! `shared/clientScan/imaging.mjs` so the same numbers are produced natively
//! and in WASM. Everything here is deterministic floating-point math over
//! borrowed slices; no allocation beyond the returned buffers.

/// A 2D point in frame pixels (top-left origin, unmirrored).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Point {
    /// X coordinate in pixels.
    pub x: f32,
    /// Y coordinate in pixels.
    pub y: f32,
}

impl Point {
    /// Construct from a coordinate pair.
    #[must_use]
    pub const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }
}

/// A quadrilateral in clockwise `TL, TR, BR, BL` order.
pub type Quad = [Point; 4];

/// Clockwise rotation, in degrees, that orients a region for upright reading.
/// Descriptive only after corner ordering; one of `{0, 90, 180, 270}`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RotationCw {
    /// No rotation.
    Deg0,
    /// Quarter turn clockwise.
    Deg90,
    /// Half turn.
    Deg180,
    /// Three-quarter turn clockwise.
    Deg270,
}

impl RotationCw {
    /// Degrees for this rotation.
    #[must_use]
    pub const fn degrees(self) -> u16 {
        match self {
            Self::Deg0 => 0,
            Self::Deg90 => 90,
            Self::Deg180 => 180,
            Self::Deg270 => 270,
        }
    }

    /// The rotation matching `degrees`, or `None` if it is not a quarter turn.
    #[must_use]
    pub const fn from_degrees(degrees: u16) -> Option<Self> {
        match degrees {
            0 => Some(Self::Deg0),
            90 => Some(Self::Deg90),
            180 => Some(Self::Deg180),
            270 => Some(Self::Deg270),
            _ => None,
        }
    }
}

fn dist(a: Point, b: Point) -> f32 {
    ((a.x - b.x).powi(2) + (a.y - b.y).powi(2)).sqrt()
}

/// Edge length `|a - b|`.
#[must_use]
pub fn edge(a: Point, b: Point) -> f32 {
    dist(a, b)
}

/// Order four points into `[TL, TR, BR, BL]` perimeter-clockwise order, then
/// rotate a landscape quad a quarter turn so the short edge is on top.
///
/// This is a faithful port of `orderQuad` + `portraitQuad`: a polar-angle sort
/// about the centroid gives a stable perimeter order, the top-left is the
/// sorted point with the smallest `x + y`, and the traversal direction is
/// chosen so the next point is the one that continues clockwise. A final
/// width/height check enforces portrait orientation.
///
/// The result is invariant to the input permutation of the four corners.
#[must_use]
pub fn order_quad(pts: &[Point; 4]) -> Quad {
    let cx = pts.iter().map(|p| f64::from(p.x)).sum::<f64>() / 4.0;
    let cy = pts.iter().map(|p| f64::from(p.y)).sum::<f64>() / 4.0;

    // Polar-angle sort about the centroid (stable for distinct corners).
    let mut sorted = *pts;
    sorted.sort_by(|a, b| {
        let aa = (f64::from(a.y) - cy).atan2(f64::from(a.x) - cx);
        let bb = (f64::from(b.y) - cy).atan2(f64::from(b.x) - cx);
        aa.partial_cmp(&bb).unwrap_or(std::cmp::Ordering::Equal)
    });

    // Top-left = smallest x + y among the sorted points.
    let mut tl_idx = 0usize;
    let mut min_score = f64::INFINITY;
    for (i, p) in sorted.iter().enumerate() {
        let score = f64::from(p.x) + f64::from(p.y);
        if score < min_score {
            min_score = score;
            tl_idx = i;
        }
    }

    let tl = sorted[tl_idx];
    let next = sorted[(tl_idx + 1) % 4];
    let prev = sorted[(tl_idx + 3) % 4];
    let clockwise = if next.x - tl.x > prev.x - tl.x || prev.y - tl.y > next.y - tl.y {
        [
            sorted[tl_idx],
            sorted[(tl_idx + 1) % 4],
            sorted[(tl_idx + 2) % 4],
            sorted[(tl_idx + 3) % 4],
        ]
    } else {
        [
            sorted[tl_idx],
            sorted[(tl_idx + 3) % 4],
            sorted[(tl_idx + 2) % 4],
            sorted[(tl_idx + 1) % 4],
        ]
    };

    // Portrait enforcement: rotate a landscape quad a quarter turn.
    let w = dist(clockwise[0], clockwise[1]).max(dist(clockwise[3], clockwise[2]));
    let h = dist(clockwise[1], clockwise[2]).max(dist(clockwise[0], clockwise[3]));
    if w > h {
        [clockwise[3], clockwise[0], clockwise[1], clockwise[2]]
    } else {
        clockwise
    }
}

/// An 8-coefficient homography `[a, b, c, d, e, f, g, h]` mapping a source
/// plane to a destination plane projectively (the `h22` term is fixed to 1).
///
/// Obtained from [`get_perspective_transform`]; applied with
/// [`Homography::project`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Homography(pub [f64; 8]);

impl Homography {
    /// Map a source point to destination pixels.
    ///
    /// # Panics
    ///
    /// Never; a degenerate denominator yields a large finite value that callers
    /// clamp or reject by bounds.
    #[must_use]
    pub fn project(&self, x: f64, y: f64) -> (f64, f64) {
        let m = self.0;
        let den = m[6] * x + m[7] * y + 1.0;
        (
            (m[0] * x + m[1] * y + m[2]) / den,
            (m[3] * x + m[4] * y + m[5]) / den,
        )
    }
}

/// Solve the 8-unknown homography that maps `src` corners to `dst` corners,
/// matching `getPerspectiveTransform` (Gaussian elimination with partial
/// pivoting).
///
/// # Errors
///
/// [`super::EngineErrorCode::Internal`] is not produced here; a fully
/// degenerate (collinear) quad yields a near-singular solve, which callers
/// detect by bounding the resulting corners. This function always returns a
/// homography.
#[must_use]
pub fn get_perspective_transform(src: &[Point; 4], dst: &[Point; 4]) -> Homography {
    let mut a = [[0f64; 8]; 8];
    let mut b = [0f64; 8];
    for i in 0..4 {
        let (sx, sy) = (f64::from(src[i].x), f64::from(src[i].y));
        let (dx, dy) = (f64::from(dst[i].x), f64::from(dst[i].y));
        a[2 * i] = [sx, sy, 1.0, 0.0, 0.0, 0.0, -sx * dx, -sy * dx];
        b[2 * i] = dx;
        a[2 * i + 1] = [0.0, 0.0, 0.0, sx, sy, 1.0, -sx * dy, -sy * dy];
        b[2 * i + 1] = dy;
    }
    for col in 0..8 {
        let mut piv = col;
        for r in col + 1..8 {
            if a[r][col].abs() > a[piv][col].abs() {
                piv = r;
            }
        }
        a.swap(col, piv);
        b.swap(col, piv);
        let d = if a[col][col] == 0.0 {
            1e-12
        } else {
            a[col][col]
        };
        for r in 0..8 {
            if r == col {
                continue;
            }
            let f = a[r][col] / d;
            // Fixed 8x8 elimination: the index addresses two rows of `a`, so an
            // iterator would be less legible than the indexed form.
            #[allow(clippy::needless_range_loop)]
            for c in col..8 {
                a[r][c] -= f * a[col][c];
            }
            b[r] -= f * b[col];
        }
    }
    let mut out = [0f64; 8];
    for i in 0..8 {
        let denom = if a[i][i] == 0.0 { 1e-12 } else { a[i][i] };
        out[i] = b[i] / denom;
    }
    Homography(out)
}

/// Card width in card-space units (matches the reference `CARD_W`).
pub const CARD_W: f64 = 500.0;
/// Card height in card-space units (matches the reference `CARD_H`).
pub const CARD_H: f64 = 700.0;

/// Homography from card space (`CARD_W x CARD_H`, origin top-left) to frame
/// pixels for a portrait-ordered quad, matching `cardToFrame`.
#[must_use]
pub fn card_to_frame(quad: &Quad) -> Homography {
    let src = [
        Point::new(0.0, 0.0),
        Point::new(CARD_W as f32, 0.0),
        Point::new(CARD_W as f32, CARD_H as f32),
        Point::new(0.0, CARD_H as f32),
    ];
    get_perspective_transform(&src, quad)
}

/// The clockwise quarter-turn (if any) that maps an unordered detected quad to
/// upright reading order, derived by comparing the detected corner order to the
/// canonical [`order_quad`] result. Returns `Deg0` when the input is already
/// canonical.
#[must_use]
pub fn rotation_to_upright(quad: &[Point; 4]) -> RotationCw {
    let canonical = order_quad(quad);
    // A quarter-turn family maps the canonical TL to one of the four input
    // positions; identify which by matching the canonical TL point.
    let tl = canonical[0];
    let same = |p: Point| (p.x - tl.x).abs() < 0.5 && (p.y - tl.y).abs() < 0.5;
    for (i, p) in quad.iter().enumerate() {
        if same(*p) {
            return match i {
                0 => RotationCw::Deg0,
                1 => RotationCw::Deg270,
                2 => RotationCw::Deg180,
                _ => RotationCw::Deg90,
            };
        }
    }
    RotationCw::Deg0
}

#[cfg(test)]
mod tests {
    use super::*;

    // A canonical portrait card in a 1000x1000 frame: TL(200,100) TR(800,120)
    // BR(820,900) BL(180,880).
    fn canonical() -> [Point; 4] {
        [
            Point::new(200.0, 100.0),
            Point::new(800.0, 120.0),
            Point::new(820.0, 900.0),
            Point::new(180.0, 880.0),
        ]
    }

    /// Brute force all permutations of four indices.
    fn perms(a: &mut [usize], k: usize) -> Vec<[usize; 4]> {
        if k == a.len() {
            return vec![[a[0], a[1], a[2], a[3]]];
        }
        let mut out = vec![];
        for i in k..a.len() {
            a.swap(k, i);
            out.extend(perms(a, k + 1));
            a.swap(k, i);
        }
        out
    }

    #[test]
    fn order_is_invariant_to_input_permutation() {
        let base = canonical();
        let expected = order_quad(&base);
        // Every one of the 24 permutations must canonicalise identically.
        let mut idx = [0usize, 1, 2, 3];
        let mut count = 0;
        for p in perms(&mut idx, 0) {
            count += 1;
            let rotated: [Point; 4] = [base[p[0]], base[p[1]], base[p[2]], base[p[3]]];
            assert_eq!(order_quad(&rotated), expected, "perm {p:?}");
        }
        assert_eq!(count, 24);
    }

    #[test]
    fn landscape_input_is_rotated_to_portrait() {
        // Same card laid landscape (wider than tall).
        let landscape = [
            Point::new(100.0, 300.0),
            Point::new(900.0, 300.0),
            Point::new(900.0, 700.0),
            Point::new(100.0, 700.0),
        ];
        let q = order_quad(&landscape);
        // After portrait enforcement the top edge must be the short edge.
        let top = dist(q[0], q[1]);
        let side = dist(q[1], q[2]);
        assert!(top < side, "top {top} should be shorter than side {side}");
    }

    #[test]
    fn perspective_maps_card_corners_to_quad() {
        let quad = canonical();
        let h = card_to_frame(&quad);
        // Card-space corners map back to the quad corners.
        let corners = [
            (0.0, 0.0, quad[0]),
            (CARD_W, 0.0, quad[1]),
            (CARD_W, CARD_H, quad[2]),
            (0.0, CARD_H, quad[3]),
        ];
        for (cx, cy, want) in corners {
            let (px, py) = h.project(cx, cy);
            assert!(
                (px - f64::from(want.x)).abs() < 1e-3,
                "x {px} vs {}",
                want.x
            );
            assert!(
                (py - f64::from(want.y)).abs() < 1e-3,
                "y {py} vs {}",
                want.y
            );
        }
    }

    #[test]
    fn rotation_degrees_roundtrip() {
        for d in [0u16, 90, 180, 270] {
            let r = RotationCw::from_degrees(d).expect("quarter turn");
            assert_eq!(r.degrees(), d);
        }
        assert!(RotationCw::from_degrees(45).is_none());
    }
}
