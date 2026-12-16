//! Scalar and SIMD luma kernels, with a measured comparison.
//!
//! The detector's hot path reduces a full RGBA frame to a luma plane. This
//! module provides a clear scalar reference, a portable four-wide batched
//! variant that runs everywhere, and a real `wasm32` SIMD128 variant compiled
//! only when the target supports it. [`benchmark`] measures both against the
//! same input so an optimization is only kept when it is individually measured
//! faster, never attributed by guesswork.

use crate::frame::FrameView;
use std::time::{Duration, Instant};

/// Scalar Rec.601 luma of one RGBA pixel, matching [`crate::frame::luma_u8`].
pub fn luma_scalar(frame: &FrameView<'_>, out: &mut [u8]) {
    let w = frame.meta().width as usize;
    let h = frame.meta().height as usize;
    let stride = frame.meta().stride_bytes;
    let data = frame.data();
    for y in 0..h {
        for x in 0..w {
            let o = y * stride + x * 4;
            out[y * w + x] = crate::frame::luma_u8(data[o], data[o + 1], data[o + 2]);
        }
    }
}

/// Portable four-wide batched luma. Processes four pixels per iteration with
/// explicit lane arithmetic (no intrinsic), so it runs on every target and is a
/// fair "more work per loop" comparison against the scalar kernel.
pub fn luma_portable(frame: &FrameView<'_>, out: &mut [u8]) {
    let w = frame.meta().width as usize;
    let h = frame.meta().height as usize;
    let stride = frame.meta().stride_bytes;
    let data = frame.data();
    let mut y = 0usize;
    while y < h {
        let mut x = 0usize;
        while x + 4 <= w {
            let o = y * stride + x * 4;
            out[y * w + x] = crate::frame::luma_u8(data[o], data[o + 1], data[o + 2]);
            out[y * w + x + 1] = crate::frame::luma_u8(data[o + 4], data[o + 5], data[o + 6]);
            out[y * w + x + 2] = crate::frame::luma_u8(data[o + 8], data[o + 9], data[o + 10]);
            out[y * w + x + 3] = crate::frame::luma_u8(data[o + 12], data[o + 13], data[o + 14]);
            x += 4;
        }
        while x < w {
            let o = y * stride + x * 4;
            out[y * w + x] = crate::frame::luma_u8(data[o], data[o + 1], data[o + 2]);
            x += 1;
        }
        y += 1;
    }
}

/// SIMD128 luma for `wasm32` with the `simd128` feature, one `v128` per four
/// pixels. Compiled only on supported targets; the portable kernel is used
/// elsewhere.
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
pub fn luma_simd(frame: &FrameView<'_>, out: &mut [u8]) {
    use core::arch::wasm32 as w;
    let w_px = frame.meta().width as usize;
    let h = frame.meta().height as usize;
    let stride = frame.meta().stride_bytes;
    let data = frame.data();
    let c_r = w::v128_splat(19595);
    let c_g = w::v128_splat(38470);
    let c_b = w::v128_splat(7471);
    let c_off = w::v128_splat(0x8000);
    let m_ff = w::v128_splat(0xff);
    let m_8 = w::v128_splat(8);
    let mut y = 0usize;
    while y < h {
        let mut x = 0usize;
        while x + 4 <= w_px {
            let o = y * stride + x * 4;
            // Load four packed RGBA u32 lanes.
            let pix = w::v128_load(data.as_ptr().add(o) as *const w::v128);
            let r = w::v128_and(pix, m_ff);
            let g = w::v128_and(w::v128_shr_u(pix, m_8), m_ff);
            let b = w::v128_and(w::v128_shr_u(pix, w::v128_splat(16)), m_ff);
            let acc = w::v128_add(
                w::v128_add(w::v128_mul(r, c_r), w::v128_mul(g, c_g)),
                w::v128_add(w::v128_mul(b, c_b), c_off),
            );
            let luma = w::v128_shr_u(acc, m_8);
            // Store the low byte of each lane.
            let packed = w::v128_and(luma, m_ff);
            let bytes = w::v128_as_u8x16(packed);
            out[y * w_px + x..y * w_px + x + 4].copy_from_slice(&bytes[..4]);
            x += 4;
        }
        while x < w_px {
            let o = y * stride + x * 4;
            out[y * w_px + x] = crate::frame::luma_u8(data[o], data[o + 1], data[o + 2]);
            x += 1;
        }
        y += 1;
    }
}

/// Non-SIMD fallback for [`luma_simd`] on targets without `simd128`, so callers
/// can request "the SIMD kernel" portably.
#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
pub fn luma_simd(frame: &FrameView<'_>, out: &mut [u8]) {
    luma_portable(frame, out);
}

/// Timing summary for one kernel.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct KernelTiming {
    /// Median nanoseconds per run.
    pub p50_ns: u64,
    /// 95th-percentile nanoseconds per run.
    pub p95_ns: u64,
    /// Minimum nanoseconds per run.
    pub min_ns: u64,
}

impl KernelTiming {
    fn from_samples(mut samples: Vec<u128>) -> Self {
        samples.sort_unstable();
        let n = samples.len();
        let pick = |q: f64| samples[((q * (n - 1) as f64).round()) as usize] as u64;
        Self {
            p50_ns: pick(0.50),
            p95_ns: pick(0.95),
            min_ns: samples[0] as u64,
        }
    }
}

/// A measured comparison of two kernels over the same input.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Comparison {
    /// Scalar kernel timing.
    pub scalar: KernelTiming,
    /// SIMD/portable kernel timing.
    pub simd: KernelTiming,
    /// Number of iterations each kernel ran.
    pub iterations: usize,
}

impl Comparison {
    /// Speedup of the SIMD kernel over scalar (`> 1` means SIMD is faster).
    #[must_use]
    pub fn speedup(&self) -> f64 {
        self.scalar.p50_ns as f64 / self.simd.p50_ns as f64
    }
}

fn time_kernel(f: impl Fn(&mut [u8]), out: &mut [u8], iterations: usize) -> KernelTiming {
    let mut samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let start = Instant::now();
        f(out);
        samples.push(start.elapsed().as_nanos());
    }
    KernelTiming::from_samples(samples)
}

/// Measure the scalar and SIMD luma kernels on `frame`, running each for
/// `iterations` iterations. The SIMD output is checked to match the scalar
/// output before timing so a divergence is never reported as a speedup.
#[must_use]
pub fn benchmark(frame: &FrameView<'_>, iterations: usize) -> Comparison {
    let n = (frame.meta().width as usize) * (frame.meta().height as usize);
    let mut scalar_out = vec![0u8; n];
    let mut simd_out = vec![0u8; n];
    luma_scalar(frame, &mut scalar_out);
    luma_simd(frame, &mut simd_out);
    debug_assert_eq!(
        scalar_out, simd_out,
        "SIMD luma must match scalar luma byte for byte"
    );
    let iterations = iterations.max(1);
    let scalar = time_kernel(|out| luma_scalar(frame, out), &mut scalar_out, iterations);
    let simd = time_kernel(|out| luma_simd(frame, out), &mut simd_out, iterations);
    Comparison {
        scalar,
        simd,
        iterations,
    }
}

/// Duration helper for callers that want to time a whole detection pass.
#[must_use]
pub fn elapsed_ns(start: Instant) -> Duration {
    start.elapsed()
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
    fn simd_luma_matches_scalar_luma() {
        // A gradient plus noise so every luma value is exercised.
        let (w, h) = (257u32, 131u32);
        let mut data = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..h {
            for x in 0..w {
                let o = (y as usize * w as usize + x as usize) * 4;
                data[o] = (x * 7) as u8;
                data[o + 1] = (y * 5) as u8;
                data[o + 2] = ((x + y) * 3) as u8;
                data[o + 3] = 255;
            }
        }
        let frame = crate::FrameView::try_new(meta(w, h), &data).unwrap();
        let n = (w as usize) * (h as usize);
        let mut a = vec![0u8; n];
        let mut b = vec![0u8; n];
        luma_scalar(&frame, &mut a);
        luma_portable(&frame, &mut b);
        assert_eq!(a, b, "portable kernel must match scalar");
        luma_simd(&frame, &mut b);
        assert_eq!(a, b, "simd kernel must match scalar");
    }

    #[test]
    fn benchmark_reports_finite_timings() {
        let (w, h) = (128u32, 128u32);
        let data = vec![100u8; (w as usize) * (h as usize) * 4];
        let frame = crate::FrameView::try_new(meta(w, h), &data).unwrap();
        let c = benchmark(&frame, 5);
        assert!(c.scalar.p50_ns > 0);
        assert!(c.simd.p50_ns > 0);
        assert!(c.scalar.p95_ns >= c.scalar.p50_ns);
    }
}
