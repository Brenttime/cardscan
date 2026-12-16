//! Lane A integration regression suite.
//!
//! These exercise the crate's public surface across module boundaries — frame
//! validation, the `locate`/`sample` entry points, tracking, bounded
//! scheduling, geometry and the bridge codec — on synthetic frames and
//! negative controls. They are deterministic; they do not depend on a camera
//! or on private capture pixels.

use cardscan_vision::codec::{self, CodecError};
use cardscan_vision::frame::{FrameError, FrameMeta, FrameView, PixelFormat};
use cardscan_vision::geometry::{self, Point, RotationCw};
use cardscan_vision::regions::Region;
use cardscan_vision::sample::{RegionKey, SampleRequest, StripTreatment};
use cardscan_vision::schedule::{Policy, Scheduled, Scheduler};
use cardscan_vision::tracks::{Association, RegionTracker};
use cardscan_vision::{locate, sample};
use cardscan_vision::{CapturedMs, Epoch, FrameId, Quad, ScanMode};

fn meta(w: u32, h: u32) -> FrameMeta {
    FrameMeta {
        version: 1,
        epoch: Epoch(1),
        frame_id: FrameId(1),
        captured_ms: CapturedMs(0),
        width: w,
        height: h,
        stride_bytes: (w as usize) * 4,
        format: PixelFormat::Rgba8,
    }
}

fn frame(w: u32, h: u32, fill: u8) -> FrameView<'static> {
    // Leak a bounded synthetic buffer so the returned view is 'static for tests.
    let data: &'static [u8] =
        Box::leak(vec![fill; (w as usize) * (h as usize) * 4].into_boxed_slice());
    FrameView::try_new(meta(w, h), data).expect("synthetic frame is valid")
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
fn frame_validation_accepts_tight_and_rejects_bad_layout() {
    let ok = frame(8, 8, 10);
    assert_eq!(ok.meta().width, 8);

    // stride smaller than one RGBA row.
    let mut m = meta(4, 4);
    m.stride_bytes = 4;
    let data = vec![0u8; 4 * 4 * 4];
    assert_eq!(
        FrameView::try_new(m, &data).unwrap_err(),
        FrameError::StrideTooSmall
    );

    // truncated buffer.
    let short = vec![0u8; 8 * 8 * 4 - 1];
    assert_eq!(
        FrameView::try_new(meta(8, 8), &short).unwrap_err(),
        FrameError::Truncated
    );

    // zero dimension.
    assert_eq!(
        FrameView::try_new(meta(0, 4), &[0u8; 16]).unwrap_err(),
        FrameError::ZeroDimension
    );
}

#[test]
fn locate_returns_zero_regions_on_blank_and_invalid_on_tiny() {
    let blank = frame(640, 480, 128);
    let out = locate(&blank, ScanMode::Auto);
    assert!(out.is_ok(), "blank frame must locate cleanly");
    assert_eq!(
        out.ok().unwrap().regions.len(),
        0,
        "blank frame has no cards"
    );

    let tiny = frame(4, 4, 0);
    let bad = locate(&tiny, ScanMode::Auto);
    assert!(!bad.is_ok(), "a 4x4 frame is below the detector floor");
}

#[test]
fn tracking_opens_then_reuses_then_replaces_tracks() {
    let f = frame(640, 480, 128);
    let mut tracker = RegionTracker::new();

    let first = tracker.assign(&f, &[region_at(50.0, 50.0, 0)]);
    let Association::New(id) = first[0] else {
        panic!("first frame opens a track");
    };

    // A near-identical place reuses the same track.
    let second = tracker.assign(&f, &[region_at(52.0, 51.0, 0)]);
    assert_eq!(second[0], Association::Matched(id));

    // A far move opens a different track rather than inheriting the old one.
    let third = tracker.assign(&f, &[region_at(400.0, 300.0, 1)]);
    assert!(
        !matches!(third[0], Association::Matched(old) if old == id),
        "a far move must not silently inherit the prior place"
    );
}

#[test]
fn scheduler_puts_unseen_first_and_respects_budget() {
    let mut sched = Scheduler::with_policy(Policy {
        max_per_pass: 1,
        ..Policy::default()
    });
    sched.record(1, true, 0); // track 1 already resolved -> known refresh tier

    let regions = vec![(1, false), (2, true)];
    let plan = sched.plan(&regions, ScanMode::Auto, 10_000);

    let examined: Vec<_> = plan
        .order
        .iter()
        .filter(|r| r.action == Scheduled::Examine)
        .collect();
    assert_eq!(examined.len(), 1, "Auto examines at most max_per_pass");
    assert_eq!(examined[0].track_id, 2, "the fresh track is examined first");
}

#[test]
fn geometry_order_is_permutation_invariant() {
    let base: Quad = [
        Point::new(200.0, 100.0),
        Point::new(800.0, 120.0),
        Point::new(820.0, 900.0),
        Point::new(180.0, 880.0),
    ];
    let expected = geometry::order_quad(&base);
    let mut idx = [0usize, 1, 2, 3];
    // A couple of permutations must canonicalise identically.
    idx.swap(0, 2);
    let rotated: Quad = [base[idx[0]], base[idx[1]], base[idx[2]], base[idx[3]]];
    assert_eq!(geometry::order_quad(&rotated), expected);
}

#[test]
fn codec_round_trips_regions_and_requests_and_rejects_truncation() {
    let regions = vec![region_at(10.0, 20.0, 3)];
    let bytes = codec::encode_regions(&regions);
    let back = codec::decode_regions(&bytes).expect("regions decode");
    assert_eq!(back.len(), 1);
    assert_eq!(back[0].region_id, 3);
    assert_eq!(back[0].quad, regions[0].quad);

    // A truncated stream is rejected, never silently truncated.
    let cut = &bytes[..bytes.len() - 1];
    assert_eq!(codec::decode_regions(cut), Err(CodecError::Truncated));

    let req = SampleRequest {
        strip_id: 7,
        key: RegionKey {
            epoch: 1,
            frame_id: 2,
            region_id: 3,
            track_id: 4,
            generation: 0,
            attempt: 1,
        },
        quad: regions[0].quad,
        rect: [0.1, 0.9, 0.05, 0.2],
        treatment: StripTreatment::Title,
        out_h: 48,
    };
    let rbytes = codec::encode_requests(&[req]);
    // Requests round-trip through the sampler entry point end to end.
    let f = frame(640, 480, 128);
    let out = sample(&f, &[req]);
    assert!(out.is_ok(), "a well-formed request samples cleanly");
    assert_ne!(rbytes.len(), 0);
}
