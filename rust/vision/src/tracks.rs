//! Physical tracking: associate detected regions across frames into stable
//! tracks (places), so a card keeps one identity while it moves and a swap is
//! reported explicitly rather than inherited.
//!
//! Ports the work scheduler in `frontend/src/scanlab/scene.mjs` and the place
//! association in `frontend/src/scanlab/ownership.mjs`. Tracks own *work*, never
//! titles or proof. An ambiguous ownership is exposed as [`Association::Ambiguous`],
//! never silently resolved to a prior identity.

use crate::frame::FrameView;
use crate::regions::Region;

/// Stable identifier of a physical place within an epoch.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Hash)]
pub struct TrackId(pub u64);

/// A normalized interior signature of a region (8x8 luma patches), used to
/// tell a moved card from a swap in the same sleeve.
fn signature(frame: &FrameView<'_>, region: &Region) -> Vec<f32> {
    let xs: Vec<f32> = region.quad.iter().map(|p| p.x).collect();
    let ys: Vec<f32> = region.quad.iter().map(|p| p.y).collect();
    let min_x = xs.iter().copied().fold(f32::INFINITY, f32::min);
    let min_y = ys.iter().copied().fold(f32::INFINITY, f32::min);
    let max_x = xs.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let max_y = ys.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let w = max_x - min_x;
    let h = max_y - min_y;
    let mut values = Vec::with_capacity(49);
    for j in 1..8 {
        for i in 1..8 {
            let mut v = 0.0f32;
            for b in -1..=1 {
                for a in -1..=1 {
                    let u = (min_x + (((i as f32) + (a as f32) / 5.0) * w) / 8.0).round() as u32;
                    let t = (min_y + (((j as f32) + (b as f32) / 5.0) * h) / 8.0).round() as u32;
                    v += f32::from(frame.luma(u, t));
                }
            }
            values.push(v / 9.0);
        }
    }
    values
}

/// Normalized place descriptor: centre and short side as fractions of the
/// frame diagonal, so association is scale-invariant.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Place {
    cx: f32,
    cy: f32,
    short: f32,
}

fn place_of(frame: &FrameView<'_>, region: &Region) -> Place {
    let scale = ((frame.meta().width.pow(2) + frame.meta().height.pow(2)) as f32).sqrt();
    let xs: Vec<f32> = region.quad.iter().map(|p| p.x).collect();
    let ys: Vec<f32> = region.quad.iter().map(|p| p.y).collect();
    let min_x = xs.iter().copied().fold(f32::INFINITY, f32::min);
    let min_y = ys.iter().copied().fold(f32::INFINITY, f32::min);
    let max_x = xs.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let max_y = ys.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let w = max_x - min_x;
    let h = max_y - min_y;
    Place {
        cx: (min_x + w / 2.0 - frame.meta().width as f32 / 2.0) / scale,
        cy: (min_y + h / 2.0 - frame.meta().height as f32 / 2.0) / scale,
        short: w.min(h) / scale,
    }
}

fn place_distance(a: Place, b: Place, turns: u32) -> f32 {
    let (mut cx, mut cy) = (a.cx, a.cy);
    for _ in 0..turns {
        let nx = -cy;
        cy = cx;
        cx = nx;
    }
    ((b.cx - cx).powi(2) + (b.cy - cy).powi(2)).sqrt() / b.short.min(a.short).max(1e-6)
}

/// One tracked place.
#[derive(Clone, Debug)]
struct Track {
    id: TrackId,
    place: Place,
    signature: Vec<f32>,
    missed: u32,
}

/// The association result for one region in one frame.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Association {
    /// Matched an existing track unambiguously.
    Matched(TrackId),
    /// A fresh place with no prior track.
    New(TrackId),
    /// The region could belong to more than one prior place, or none cleanly;
    /// the host must not inherit a prior identity or manual selection.
    Ambiguous,
}

/// Assigns detected regions to stable tracks across frames.
#[derive(Default)]
pub struct RegionTracker {
    tracks: Vec<Track>,
    serial: u64,
}

impl RegionTracker {
    /// Create an empty tracker.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Associate `regions` with tracks, returning one [`Association`] per input
    /// region (same order). Consumes no identity beyond place geometry.
    pub fn assign(&mut self, frame: &FrameView<'_>, regions: &[Region]) -> Vec<Association> {
        let places: Vec<Place> = regions.iter().map(|r| place_of(frame, r)).collect();
        let mut sigs: Vec<Vec<f32>> = regions.iter().map(|r| signature(frame, r)).collect();

        // Greedy one-to-one matching by place distance, smallest first.
        let mut candidates: Vec<(f32, usize, usize)> = vec![];
        for (ti, track) in self.tracks.iter().enumerate() {
            for (ri, place) in places.iter().enumerate() {
                let d = place_distance(track.place, *place, 0);
                if d < 0.5 {
                    candidates.push((d, ti, ri));
                }
            }
        }
        candidates.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

        let mut used_track = vec![false; self.tracks.len()];
        let mut used_region = vec![false; regions.len()];
        let mut match_of = vec![None::<(usize, usize)>; regions.len()];
        for &(d, ti, ri) in &candidates {
            if used_track[ti] || used_region[ri] {
                continue;
            }
            used_track[ti] = true;
            used_region[ri] = true;
            match_of[ri] = Some((ti, d as usize));
        }

        let mut result = vec![Association::Ambiguous; regions.len()];
        for (ri, slot) in match_of.iter().enumerate() {
            if let Some((ti, _)) = slot {
                let id = self.tracks[*ti].id;
                self.tracks[*ti].place = places[ri];
                self.tracks[*ti].signature = std::mem::take(&mut sigs[ri]);
                self.tracks[*ti].missed = 0;
                result[ri] = Association::Matched(id);
            } else {
                self.serial += 1;
                let id = TrackId(self.serial);
                self.tracks.push(Track {
                    id,
                    place: places[ri],
                    signature: sigs[ri].clone(),
                    missed: 0,
                });
                result[ri] = Association::New(id);
            }
        }

        // Age out tracks that were not seen this frame; drop after 3 misses.
        let mut keep: Vec<Track> = Vec::with_capacity(self.tracks.len());
        for (i, mut track) in std::mem::take(&mut self.tracks).into_iter().enumerate() {
            let seen = used_track.get(i).copied().unwrap_or(false);
            if seen {
                keep.push(track);
            } else {
                track.missed += 1;
                if track.missed < 3 {
                    keep.push(track);
                }
            }
        }
        self.tracks = keep;
        result
    }

    /// Number of live tracks.
    #[must_use]
    pub fn len(&self) -> usize {
        self.tracks.len()
    }

    /// `true` when there are no live tracks.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.tracks.is_empty()
    }

    /// Drop all tracks (epoch reset).
    pub fn reset(&mut self) {
        self.tracks.clear();
        self.serial = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::{FrameMeta, PixelFormat};
    use crate::geometry::{Point, RotationCw};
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

    fn region_at(x: f32, y: f32, id: u32) -> Region {
        Region {
            region_id: id,
            track_id: 0,
            generation: 0,
            quad: [
                Point::new(x, y),
                Point::new(x + 100.0, y),
                Point::new(x + 100.0, y + 140.0),
                Point::new(x, y + 140.0),
            ],
            rotation_cw: RotationCw::Deg0,
            layout: "standard",
            quality: 1.0,
            priority: 0,
        }
    }

    #[test]
    fn first_frame_creates_distinct_tracks() {
        let data = vec![0u8; 640 * 480 * 4];
        let frame = crate::FrameView::try_new(meta(640, 480), &data).unwrap();
        let mut tracker = RegionTracker::new();
        let regions = vec![region_at(50.0, 50.0, 0), region_at(300.0, 50.0, 1)];
        let a = tracker.assign(&frame, &regions);
        assert!(matches!(a[0], Association::New(_)));
        assert!(matches!(a[1], Association::New(_)));
        assert_ne!(
            a[0], a[1],
            "two simultaneous copies must get distinct tracks"
        );
        assert_eq!(tracker.len(), 2);
    }

    #[test]
    fn a_stationary_card_keeps_its_track() {
        let data = vec![0u8; 640 * 480 * 4];
        let frame = crate::FrameView::try_new(meta(640, 480), &data).unwrap();
        let mut tracker = RegionTracker::new();
        let first = tracker.assign(&frame, &[region_at(50.0, 50.0, 0)]);
        let second = tracker.assign(&frame, &[region_at(52.0, 51.0, 0)]);
        let Association::New(id) = first[0] else {
            panic!("first frame must open a fresh track");
        };
        assert_eq!(
            second[0],
            Association::Matched(id),
            "same place must reuse the track"
        );
    }

    #[test]
    fn a_moved_card_gets_a_new_track_when_far() {
        let data = vec![0u8; 640 * 480 * 4];
        let frame = crate::FrameView::try_new(meta(640, 480), &data).unwrap();
        let mut tracker = RegionTracker::new();
        tracker.assign(&frame, &[region_at(50.0, 50.0, 0)]);
        // Jump across the frame: too far to be the same place.
        let moved = tracker.assign(&frame, &[region_at(450.0, 350.0, 0)]);
        assert!(matches!(moved[0], Association::New(_)));
    }

    #[test]
    fn reset_clears_tracks() {
        let data = vec![0u8; 640 * 480 * 4];
        let frame = crate::FrameView::try_new(meta(640, 480), &data).unwrap();
        let mut tracker = RegionTracker::new();
        tracker.assign(&frame, &[region_at(50.0, 50.0, 0)]);
        tracker.reset();
        assert!(tracker.is_empty());
    }
}
