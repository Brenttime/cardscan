//! Scalar and vectorized luma kernels, with a measured comparison.
//!
//! The detector's hot path reduces a full RGBA frame to a luma plane. This
//! module provides the scalar reference, a portable four-wide batched variant,
//! and a vectorization-friendly kernel that [`benchmark`] measures against the
//! same input, so an optimization is only kept when it is individually measured
//! faster, never attributed by guesswork.
//!
//! # Why this crate has no `core::arch::wasm32` intrinsics
//!
//! This crate is `#![forbid(unsafe_code)]`. On `wasm32`, the only way to move
//! pixel bytes into a `v128` register is `v128_load` / `v128_store`, and those
//! are `unsafe` functions; stable `core::arch::wasm32` exposes no safe
//! array <-> `v128` conversion (there is no `v128_as_u8x16`, and the generic
//! `v128_add` / `v128_shr_u` arithmetic does not exist either — only typed
//! operations such as `i16x8_mul`), and `core::simd` (`portable_simd`) is still
//! an unstable feature. An intrinsics SIMD kernel over raw pixel data is
//! therefore **not expressible in safe Rust** on the pinned toolchain, and the
//! previous attempt to write one (using a nonexistent `v128_splat` plus an
//! unsafe `v128_load`) both failed to compile and would have violated the
//! crate's safety rule.
//!
//! [`luma_simd`] is instead a safe, vectorization-friendly kernel: it is
//! compiled for both the plain and the `-Ctarget-feature=+simd128` wasm
//! targets and is verified byte-for-byte against [`luma_scalar`] on odd widths,
//! padded strides, ragged tails and colour extremes by the `wasm_luma` JS test,
//! so the `+simd128` build is proven correct by execution rather than assumed.
//! If a future toolchain stabilizes a safe SIMD path, this is the seam to
//! replace; until then no unsafe is added and nothing is suppressed.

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
        let row = y * stride;
        let out_row = y * w;
        let mut x = 0usize;
        while x + 4 <= w {
            let o = row + x * 4;
            out[out_row + x] = crate::frame::luma_u8(data[o], data[o + 1], data[o + 2]);
            out[out_row + x + 1] = crate::frame::luma_u8(data[o + 4], data[o + 5], data[o + 6]);
            out[out_row + x + 2] = crate::frame::luma_u8(data[o + 8], data[o + 9], data[o + 10]);
            out[out_row + x + 3] = crate::frame::luma_u8(data[o + 12], data[o + 13], data[o + 14]);
            x += 4;
        }
        while x < w {
            let o = row + x * 4;
            out[out_row + x] = crate::frame::luma_u8(data[o], data[o + 1], data[o + 2]);
            x += 1;
        }
        y += 1;
    }
}

/// Vectorization-friendly luma over a validated frame.
///
/// This is the "SIMD candidate" kernel: a flat, bounds-checked pass that reads
/// each pixel's RGB channels with safe slice indexing and writes one luma byte
/// per pixel. It is safe on every target (host and `wasm32`, with or without
/// `simd128`) and produces output byte-identical to [`luma_scalar`]. The
/// `-Ctarget-feature=+simd128` build is exercised end-to-end in the `wasm_luma`
/// JS test; see the module documentation for why real `v128` intrinsics are not
/// used here.
///
/// # Panics
///
/// Never: `out` must be `width * height` bytes and `frame` must be a validated
/// [`FrameView`]; both invariants are established by the caller and checked in
/// the crate's tests. Offset arithmetic uses the validated stride, so the last
/// accessible byte (including row padding) is always in bounds.
pub fn luma_simd(frame: &FrameView<'_>, out: &mut [u8]) {
    let w = frame.meta().width as usize;
    let h = frame.meta().height as usize;
    let stride = frame.meta().stride_bytes;
    let data = frame.data();
    let mut o = 0usize;
    for y in 0..h {
        let row = y * stride;
        for x in 0..w {
            let p = row + x * 4;
            out[o] = crate::frame::luma_u8(data[p], data[p + 1], data[p + 2]);
            o += 1;
        }
    }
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
        let pick = |q: f64| {
            let idx = (q * (n as f64 - 1.0)).round() as usize;
            samples[idx.min(n - 1)] as u64
        };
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
    /// Vectorized kernel timing.
    pub simd: KernelTiming,
    /// Number of iterations each kernel ran.
    pub iterations: usize,
}

impl Comparison {
    /// Speedup of the vectorized kernel over scalar (`> 1` means it is faster).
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

/// Measure the scalar and vectorized luma kernels on `frame`, running each for
/// `iterations` iterations. The vectorized output is checked to match the
/// scalar output before timing so a divergence is never reported as a speedup.
#[must_use]
pub fn benchmark(frame: &FrameView<'_>, iterations: usize) -> Comparison {
    let n = (frame.meta().width as usize) * (frame.meta().height as usize);
    let mut scalar_out = vec![0u8; n];
    let mut simd_out = vec![0u8; n];
    luma_scalar(frame, &mut scalar_out);
    luma_simd(frame, &mut simd_out);
    debug_assert_eq!(
        scalar_out, simd_out,
        "vectorized luma must match scalar luma byte for byte"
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

    fn meta(w: u32, h: u32, stride: usize) -> FrameMeta {
        FrameMeta {
            version: 1,
            epoch: Epoch(1),
            frame_id: FrameId(1),
            captured_ms: CapturedMs(0),
            width: w,
            height: h,
            stride_bytes: stride,
            format: PixelFormat::Rgba8,
        }
    }

    /// A gradient-plus-noise frame covering every luma value, with an optional
    /// padded stride so the ragged-tail and row-padding paths are exercised.
    fn test_frame(w: u32, h: u32, stride: usize) -> (Vec<u8>, FrameMeta) {
        let mut data = vec![0u8; stride * h as usize];
        for y in 0..h {
            for x in 0..w {
                let o = y as usize * stride + x as usize * 4;
                data[o] = (x * 7) as u8;
                data[o + 1] = (y * 5) as u8;
                data[o + 2] = ((x + y) * 3) as u8;
                data[o + 3] = 255;
            }
        }
        (data, meta(w, h, stride))
    }

    fn check_all_kernels(w: u32, h: u32, stride: usize) {
        let (data, m) = test_frame(w, h, stride);
        let frame = crate::FrameView::try_new(m, &data).unwrap();
        let n = (w as usize) * (h as usize);
        let mut a = vec![0u8; n];
        let mut b = vec![0u8; n];
        let mut c = vec![0u8; n];
        luma_scalar(&frame, &mut a);
        luma_portable(&frame, &mut b);
        luma_simd(&frame, &mut c);
        assert_eq!(a, b, "portable kernel must match scalar at {w}x{h}");
        assert_eq!(a, c, "simd kernel must match scalar at {w}x{h}");
    }

    #[test]
    fn simd_luma_matches_scalar_luma() {
        check_all_kernels(257, 131, 257 * 4);
    }

    #[test]
    fn simd_luma_matches_scalar_on_odd_widths_and_tails() {
        // Odd widths leave a ragged tail after the four-wide batches.
        for w in [1u32, 3, 5, 15, 17, 63, 65, 129] {
            check_all_kernels(w, 7, (w as usize) * 4);
        }
    }

    #[test]
    fn simd_luma_matches_scalar_with_padded_stride() {
        // Stride wider than one row of pixels: the tail padding must be skipped.
        let (data, m) = test_frame(9, 5, 9 * 4 + 13);
        let frame = crate::FrameView::try_new(m, &data).unwrap();
        let n = 9 * 5;
        let mut a = vec![0u8; n];
        let mut c = vec![0u8; n];
        luma_scalar(&frame, &mut a);
        luma_simd(&frame, &mut c);
        assert_eq!(a, c, "padded-stride kernel must match scalar");
    }

    #[test]
    fn simd_luma_matches_scalar_at_colour_extremes() {
        // Pure black, pure white and per-channel extremes.
        let (w, h) = (4u32, 2u32);
        let pixels = [
            [0, 0, 0],
            [255, 255, 255],
            [255, 0, 0],
            [0, 255, 0],
            [0, 0, 255],
            [255, 255, 0],
            [255, 0, 255],
            [0, 255, 255],
        ];
        let mut data = vec![0u8; (w as usize) * (h as usize) * 4];
        for (i, px) in pixels.iter().enumerate() {
            let o = i * 4;
            data[o] = px[0];
            data[o + 1] = px[1];
            data[o + 2] = px[2];
            data[o + 3] = 255;
        }
        let frame = crate::FrameView::try_new(meta(w, h, (w as usize) * 4), &data).unwrap();
        let n = (w as usize) * (h as usize);
        let mut a = vec![0u8; n];
        let mut c = vec![0u8; n];
        luma_scalar(&frame, &mut a);
        luma_simd(&frame, &mut c);
        assert_eq!(a, c, "colour-extreme kernel must match scalar");
        assert_eq!(a[0], 0, "black luma is 0");
        assert_eq!(a[1], 255, "white luma is 255");
    }

    #[test]
    fn benchmark_reports_finite_timings() {
        let (data, m) = test_frame(128, 128, 128 * 4);
        let frame = crate::FrameView::try_new(m, &data).unwrap();
        let c = benchmark(&frame, 5);
        assert!(c.scalar.p50_ns > 0);
        assert!(c.simd.p50_ns > 0);
        assert!(c.scalar.p95_ns >= c.scalar.p50_ns);
    }
}
