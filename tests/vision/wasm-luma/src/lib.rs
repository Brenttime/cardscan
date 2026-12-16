//! Test-only wasm harness that executes the lane-A luma kernels under Node.
//!
//! This crate is **test tooling**, not a production artifact. It links the real
//! `cardscan-vision` rlib and exposes the scalar and vectorized luma kernels
//! through an index-based FFI (`u32` in, `u8` out) so no raw pointers and no
//! `unsafe` are required anywhere. State lives in a thread-local cell, which is
//! sound on the single-threaded wasm host.
//!
//! The JS driver (`run.cjs`) drives a battery of frames — odd widths, padded
//! strides, ragged tails and colour extremes — and compares both kernels
//! against an independent JavaScript luma reference.

use cardscan_vision::frame::{FrameMeta, FrameView, PixelFormat};
use cardscan_vision::simd;
use cardscan_vision::{CapturedMs, Epoch, FrameId};
use std::cell::RefCell;

/// Per-case buffers retained between FFI calls.
struct Case {
    input: Vec<u8>,
    scalar: Vec<u8>,
    vectorized: Vec<u8>,
}

thread_local! {
    static CASE: RefCell<Option<Case>> = const { RefCell::new(None) };
}

/// Deterministic fill patterns mirroring the crate's own unit tests.
fn fill(mode: u32, w: usize, h: usize, stride: usize) -> Vec<u8> {
    let mut data = vec![0u8; stride * h];
    let extremes: [[u8; 3]; 8] = [
        [0, 0, 0],
        [255, 255, 255],
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
        [255, 255, 0],
        [255, 0, 255],
        [0, 255, 255],
    ];
    for y in 0..h {
        for x in 0..w {
            let o = y * stride + x * 4;
            match mode {
                0 => {
                    data[o] = (x * 7) as u8;
                    data[o + 1] = (y * 5) as u8;
                    data[o + 2] = ((x + y) * 3) as u8;
                }
                1 => {
                    let p = extremes[(x + y * 3) % 8];
                    data[o] = p[0];
                    data[o + 1] = p[1];
                    data[o + 2] = p[2];
                }
                _ => {
                    let n = x.wrapping_mul(2654435761) ^ y.wrapping_mul(40503);
                    data[o] = (n & 0xff) as u8;
                    data[o + 1] = ((n >> 8) & 0xff) as u8;
                    data[o + 2] = ((n >> 16) & 0xff) as u8;
                }
            }
            data[o + 3] = 255;
        }
    }
    data
}

/// Build a frame, run both kernels, and retain the buffers. Returns 0 on success.
#[no_mangle]
pub extern "C" fn setup_case(w: u32, h: u32, stride_pad: u32, mode: u32) -> i32 {
    let w = w as usize;
    let h = h as usize;
    if w == 0 || h == 0 {
        return -1;
    }
    let stride = w * 4 + stride_pad as usize;
    let data = fill(mode, w, h, stride);
    let meta = FrameMeta {
        version: 1,
        epoch: Epoch(1),
        frame_id: FrameId(1),
        captured_ms: CapturedMs(0),
        width: w as u32,
        height: h as u32,
        stride_bytes: stride,
        format: PixelFormat::Rgba8,
    };
    let frame = match FrameView::try_new(meta, &data) {
        Ok(f) => f,
        Err(_) => return -2,
    };
    let n = w * h;
    let mut scalar = vec![0u8; n];
    let mut vectorized = vec![0u8; n];
    simd::luma_scalar(&frame, &mut scalar);
    simd::luma_simd(&frame, &mut vectorized);
    CASE.with(|c| {
        *c.borrow_mut() = Some(Case { input: data, scalar, vectorized });
    });
    0
}

#[no_mangle]
pub extern "C" fn input_len() -> u32 {
    CASE.with(|c| c.borrow().as_ref().map_or(0, |k| k.input.len() as u32))
}

#[no_mangle]
pub extern "C" fn output_len() -> u32 {
    CASE.with(|c| c.borrow().as_ref().map_or(0, |k| k.scalar.len() as u32))
}

#[no_mangle]
pub extern "C" fn input_byte(i: u32) -> u8 {
    CASE.with(|c| c.borrow().as_ref().and_then(|k| k.input.get(i as usize).copied()).unwrap_or(0))
}

#[no_mangle]
pub extern "C" fn scalar_byte(i: u32) -> u8 {
    CASE.with(|c| c.borrow().as_ref().and_then(|k| k.scalar.get(i as usize).copied()).unwrap_or(0))
}

#[no_mangle]
pub extern "C" fn vectorized_byte(i: u32) -> u8 {
    CASE.with(|c| c.borrow().as_ref().and_then(|k| k.vectorized.get(i as usize).copied()).unwrap_or(0))
}
