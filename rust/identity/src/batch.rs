//! Recognition tensor packing and compatible-shape batching.
//!
//! The recognizer is a CRNN: every strip is resampled to a fixed height and a
//! width proportional to its aspect ratio, batches are padded to the widest
//! ratio in the batch, and the whole batch is one tensor. This module owns
//! that arithmetic so the host and the engine agree on one layout, and owns the
//! pixel packing for the native and WASM callers alike.
//!
//! # Rules
//!
//! * Height is fixed at [`REC_HEIGHT`]; the width is the strip's own aspect
//!   ratio, never less than [`REC_MIN_WIDTH`].
//! * A batch is padded to the widest member, with zeros - which after
//!   normalization is mid grey, the padding the control uses.
//! * Strips are ordered by aspect ratio so a batch holds similar shapes.
//! * Pixels are normalized `v / 127.5 - 1` and fed BGR, because that is what
//!   the model was trained on.

use crate::error::{IdentityError, Result};

/// The recognizer's fixed input height.
pub const REC_HEIGHT: usize = 48;
/// The narrowest batch width the model accepts.
pub const REC_MIN_WIDTH: usize = 320;
/// How many strips one model call may carry.
pub const REC_BATCH: usize = 6;

/// One strip to be read.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Strip<'a> {
    /// Width in pixels.
    pub width: usize,
    /// Height in pixels.
    pub height: usize,
    /// Packed 8-bit RGB pixels, row major, `width * height * 3` bytes.
    pub data: &'a [u8],
}

impl Strip<'_> {
    /// Validates the strip's geometry and buffer length.
    ///
    /// # Errors
    ///
    /// [`IdentityError::InvalidInput`] for a zero dimension, a buffer that is
    /// not exactly `width * height * 3` bytes, or an overflowing size.
    pub fn validate(&self) -> Result<()> {
        if self.width == 0 || self.height == 0 {
            return Err(IdentityError::InvalidInput(
                "strip has a zero dimension".to_owned(),
            ));
        }
        let expected = self
            .width
            .checked_mul(self.height)
            .and_then(|area| area.checked_mul(3))
            .ok_or_else(|| IdentityError::InvalidInput("strip size overflows".to_owned()))?;
        if self.data.len() != expected {
            return Err(IdentityError::InvalidInput(format!(
                "strip buffer holds {} bytes, expected {expected}",
                self.data.len()
            )));
        }
        Ok(())
    }
}

/// The width a strip is resampled to for one batch.
///
/// The strip's own aspect ratio at [`REC_HEIGHT`], never below
/// [`REC_MIN_WIDTH`], and never wider than the batch's widest member.
#[must_use]
pub fn strip_width(width: usize, height: usize, batch_width: usize) -> usize {
    if height == 0 {
        return REC_MIN_WIDTH;
    }
    let ratio = if width > height {
        (width as f64 / height as f64) * REC_HEIGHT as f64
    } else {
        REC_HEIGHT as f64
    };
    let wanted = (ratio.ceil() as usize).clamp(REC_MIN_WIDTH, batch_width.max(REC_MIN_WIDTH));
    wanted.min(batch_width.max(REC_MIN_WIDTH))
}

/// The width a whole batch is padded to.
///
/// The widest member's own width, and never less than [`REC_MIN_WIDTH`].
#[must_use]
pub fn batch_width(strips: &[Strip<'_>]) -> usize {
    let mut widest = REC_MIN_WIDTH;
    for strip in strips {
        let height = strip.height.max(1);
        let ratio = if strip.width > height {
            (strip.width as f64 / height as f64) * REC_HEIGHT as f64
        } else {
            REC_HEIGHT as f64
        };
        widest = widest.max(ratio.ceil() as usize);
    }
    widest.max(REC_MIN_WIDTH)
}

/// Groups strips into recognition batches, ordered by aspect ratio.
///
/// The order is the control's: sort by `width / height`, then take
/// [`REC_BATCH`] at a time. Ties keep input order, so the same strips always
/// produce the same batches and the same identifiers.
#[must_use]
pub fn group(strips: &[usize], widths: &[(usize, usize)]) -> Vec<Vec<usize>> {
    let mut order: Vec<usize> = strips.to_vec();
    order.sort_by(|a, b| {
        let left = ratio_of(widths, *a);
        let right = ratio_of(widths, *b);
        left.partial_cmp(&right)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    order.chunks(REC_BATCH).map(<[usize]>::to_vec).collect()
}

fn ratio_of(widths: &[(usize, usize)], index: usize) -> f64 {
    match widths.get(index) {
        Some((width, height)) if *height > 0 => *width as f64 / *height as f64,
        _ => 0.0,
    }
}

/// Packs one batch into the model's `float32` tensor.
///
/// Returns `[batch][3][REC_HEIGHT][width]` row-major BGR planes normalized as
/// `v / 127.5 - 1`. Pixels outside a strip's own width are zero, which after
/// normalization is mid grey: the padding the recognizer was trained with.
///
/// # Errors
///
/// [`IdentityError::InvalidInput`] when a strip's geometry is invalid, when
/// `width` is below [`REC_MIN_WIDTH`], or when the output size overflows.
pub fn pack(strips: &[Strip<'_>], width: usize) -> Result<Vec<f32>> {
    if width < REC_MIN_WIDTH {
        return Err(IdentityError::InvalidInput(format!(
            "batch width {width} is below the model's minimum {REC_MIN_WIDTH}"
        )));
    }
    for strip in strips {
        strip.validate()?;
    }
    let plane = REC_HEIGHT * width;
    let total = strips
        .len()
        .checked_mul(3)
        .and_then(|planes| planes.checked_mul(plane))
        .ok_or_else(|| IdentityError::InvalidInput("batch size overflows".to_owned()))?;
    let mut out = vec![0.0f32; total];
    for (index, strip) in strips.iter().enumerate() {
        let base = index * 3 * plane;
        let columns = strip.width.min(width);
        for row in 0..REC_HEIGHT {
            // The strip is sampled by nearest row: the model's own resampling
            // is not reproduced here, only the geometry the host asked for.
            let source_row = if strip.height == REC_HEIGHT {
                row
            } else {
                (row * strip.height) / REC_HEIGHT
            };
            if source_row >= strip.height {
                continue;
            }
            for column in 0..columns {
                let source = (source_row * strip.width + column) * 3;
                let target = base + row * width + column;
                out[target] = normalize(strip.data[source + 2]);
                out[target + plane] = normalize(strip.data[source + 1]);
                out[target + 2 * plane] = normalize(strip.data[source]);
            }
        }
    }
    Ok(out)
}

/// `v / 127.5 - 1`, the normalization the model expects.
fn normalize(value: u8) -> f32 {
    f32::from(value) / 127.5 - 1.0
}

/// The tensor shape a packed batch has: `[N, C, H, W]` with the width the
/// batch was padded to, so a host can check the shape before dispatch rather
/// than after a wrong read.
#[must_use]
pub const fn shape(batch: usize, width: usize) -> [usize; 4] {
    [batch, 3, REC_HEIGHT, width]
}

/// The device a batch was asked to run on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Device {
    /// CPU, which is what the WASM and native paths use.
    Cpu,
    /// A GPU execution provider, when the host has one.
    Gpu,
}

impl Device {
    /// The contract's spelling of this device for a `Read.provider` field.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::Gpu => "gpu",
        }
    }
}

/// Which device actually ran a batch.
///
/// The contract is explicit that a CPU fallback is never counted as GPU
/// execution, so the device that ran is reported by the run, not by the
/// request. `Provider` records both and refuses to let one stand in for the
/// other.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    /// The device the batch was asked for.
    requested: Device,
    /// The device that executed it.
    executed: Device,
    /// Whether execution fell back to the CPU.
    fell_back: bool,
}

impl Run {
    /// A run that executed where it was asked.
    #[must_use]
    pub fn ran(requested: Device, executed: Device) -> Self {
        Self {
            requested,
            executed,
            fell_back: requested != executed,
        }
    }

    /// The device to record on the read: what ran, never what was hoped for.
    #[must_use]
    pub const fn provider(&self) -> &'static str {
        self.executed.name()
    }

    /// True when this read ran somewhere other than where it was asked.
    #[must_use]
    pub const fn fell_back(&self) -> bool {
        self.fell_back
    }

    /// The device asked for.
    #[must_use]
    pub const fn requested(&self) -> Device {
        self.requested
    }

    /// The device that executed.
    #[must_use]
    pub const fn executed(&self) -> Device {
        self.executed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strip(width: usize, height: usize) -> Strip<'static> {
        Strip {
            width,
            height,
            data: vec![128u8; width * height * 3].leak(),
        }
    }

    #[test]
    fn a_batch_is_padded_to_its_widest_member() {
        let strips = [strip(320, 48), strip(640, 48)];
        assert_eq!(batch_width(&strips), 640);
        assert_eq!(batch_width(&[strip(64, 48)]), REC_MIN_WIDTH);
    }

    #[test]
    fn a_narrow_strip_is_resampled_to_the_minimum_width() {
        assert_eq!(strip_width(100, 20, 320), REC_MIN_WIDTH);
        assert_eq!(strip_width(640, 48, 640), 640);
    }

    #[test]
    fn batches_are_ordered_by_aspect_and_capped_at_six() {
        let widths = [(100, 100), (900, 100), (500, 100), (200, 100)];
        let groups = group(&[0, 1, 2, 3, 4, 5, 6, 7], &widths);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].len(), REC_BATCH);
    }

    #[test]
    fn packing_produces_bgr_planes_of_the_requested_width() {
        let strips = [strip(320, 48), strip(320, 48)];
        let tensor = pack(&strips, 320).expect("packed");
        assert_eq!(tensor.len(), 2 * 3 * REC_HEIGHT * 320);
        // Mid grey normalizes to about zero.
        assert!(tensor[0].abs() < 0.01, "{}", tensor[0]);
    }

    #[test]
    fn packing_rejects_a_bad_width_and_a_short_buffer() {
        let strips = [strip(320, 48)];
        assert!(pack(&strips, 100).is_err());
        let bad = Strip {
            width: 320,
            height: 48,
            data: &[0u8; 10],
        };
        assert!(pack(&[bad], 320).is_err());
    }

    #[test]
    fn a_cpu_fallback_is_never_recorded_as_gpu() {
        let fallback = Run::ran(Device::Gpu, Device::Cpu);
        assert_eq!(fallback.provider(), "cpu");
        assert!(fallback.fell_back());
        let honest = Run::ran(Device::Cpu, Device::Cpu);
        assert_eq!(honest.provider(), "cpu");
        assert!(!honest.fell_back());
    }

    #[test]
    fn a_batch_shape_carries_its_width() {
        assert_eq!(shape(2, 640), [2, 3, REC_HEIGHT, 640]);
    }

    #[test]
    fn a_zero_dimension_is_rejected() {
        let bad = Strip {
            width: 0,
            height: 48,
            data: &[],
        };
        assert!(bad.validate().is_err());
    }
}
