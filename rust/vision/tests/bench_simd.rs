//! Measured luma-kernel comparison (lane A, plan A3).
//!
//! Run with `cargo test --release --test bench_simd -- --nocapture` to print
//! stage timings. The benchmark asserts SIMD/scalar parity before timing, so a
//! speedup is only reported when the kernels agree byte for byte.

use cardscan_vision::frame::{FrameMeta, FrameView, PixelFormat};
use cardscan_vision::simd;
use cardscan_vision::{CapturedMs, Epoch, FrameId};

#[test]
#[ignore = "measured benchmark; run with --release -- --ignored --nocapture"]
fn luma_kernel_comparison() {
    // A 1280x720 gradient-plus-noise frame: the size a phone camera delivers.
    let (w, h) = (1280u32, 720u32);
    let mut data = vec![0u8; (w as usize) * (h as usize) * 4];
    for y in 0..h {
        for x in 0..w {
            let o = (y as usize * w as usize + x as usize) * 4;
            data[o] = ((x * 7) ^ (y * 13)) as u8;
            data[o + 1] = ((x * 3) ^ (y * 5)) as u8;
            data[o + 2] = ((x + y) * 3) as u8;
            data[o + 3] = 255;
        }
    }
    let meta = FrameMeta {
        version: 1,
        epoch: Epoch(1),
        frame_id: FrameId(1),
        captured_ms: CapturedMs(0),
        width: w,
        height: h,
        stride_bytes: (w as usize) * 4,
        format: PixelFormat::Rgba8,
    };
    let frame = FrameView::try_new(meta, &data).expect("bench frame");

    let c = simd::benchmark(&frame, 200);
    let speedup = c.scalar.p50_ns as f64 / c.simd.p50_ns.max(1) as f64;
    let iterations = c.iterations;
    let (s50, s95, smin) = (c.scalar.p50_ns, c.scalar.p95_ns, c.scalar.min_ns);
    let (m50, m95, mmin) = (c.simd.p50_ns, c.simd.p95_ns, c.simd.min_ns);
    println!("luma kernel comparison on {w}x{h} ({iterations} iterations)");
    println!("  scalar : p50={s50}ns p95={s95}ns min={smin}ns");
    println!("  simd128: p50={m50}ns p95={m95}ns min={mmin}ns");
    println!("  speedup (scalar p50 / simd p50) = {speedup:.2}x");
}
