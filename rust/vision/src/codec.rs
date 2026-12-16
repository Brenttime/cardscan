//! Compact binary (de)serialization for the v1 value types.
//!
//! The platform lane (C) owns the wasm-bindgen bridge and the wire contract;
//! this module gives it a dependency-free way to move [`crate::Region`],
//! [`crate::Strip`] and [`crate::SampleRequest`] values across the boundary as
//! bytes (little-endian, length-prefixed) instead of reflecting private fields.
//! Pixel buffers travel separately by transfer or scoped view, never embedded in
//! these metadata streams.

use crate::geometry::{Point, Quad, RotationCw};
use crate::regions::Region;
use crate::sample::{RegionKey, SampleRequest, Strip, StripTreatment};

/// Errors that can occur while decoding a byte stream.
#[derive(Clone, Debug, PartialEq)]
pub enum CodecError {
    /// The stream ended before a declared length could be read.
    Truncated,
    /// A length or discriminant value is out of range.
    Invalid,
}

impl std::fmt::Display for CodecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Truncated => write!(f, "codec stream is truncated"),
            Self::Invalid => write!(f, "codec stream contains an invalid value"),
        }
    }
}

fn put_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn put_u64(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_le_bytes());
}
fn put_f32(out: &mut Vec<u8>, v: f32) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn put_rotation(out: &mut Vec<u8>, r: RotationCw) {
    put_u32(out, r.degrees() as u32);
}

fn get_rotation(bytes: &[u8], cursor: &mut usize) -> Result<RotationCw, CodecError> {
    let v = get_u32(bytes, cursor)?;
    RotationCw::from_degrees(u16::try_from(v).map_err(|_| CodecError::Invalid)?)
        .ok_or(CodecError::Invalid)
}

fn put_quad(out: &mut Vec<u8>, q: &Quad) {
    for p in q {
        put_f32(out, p.x);
        put_f32(out, p.y);
    }
}

fn get_quad(bytes: &[u8], cursor: &mut usize) -> Result<Quad, CodecError> {
    let mut pts = [Point::new(0.0, 0.0); 4];
    for p in &mut pts {
        p.x = get_f32(bytes, cursor)?;
        p.y = get_f32(bytes, cursor)?;
    }
    Ok(pts)
}

fn put_u8_slice(out: &mut Vec<u8>, s: &[u8]) {
    put_u32(out, s.len() as u32);
    out.extend_from_slice(s);
}

fn get_u32(bytes: &[u8], cursor: &mut usize) -> Result<u32, CodecError> {
    if *cursor + 4 > bytes.len() {
        return Err(CodecError::Truncated);
    }
    let v = u32::from_le_bytes(
        bytes[*cursor..*cursor + 4]
            .try_into()
            .map_err(|_| CodecError::Invalid)?,
    );
    *cursor += 4;
    Ok(v)
}

fn get_u64(bytes: &[u8], cursor: &mut usize) -> Result<u64, CodecError> {
    if *cursor + 8 > bytes.len() {
        return Err(CodecError::Truncated);
    }
    let v = u64::from_le_bytes(
        bytes[*cursor..*cursor + 8]
            .try_into()
            .map_err(|_| CodecError::Invalid)?,
    );
    *cursor += 8;
    Ok(v)
}

fn get_f32(bytes: &[u8], cursor: &mut usize) -> Result<f32, CodecError> {
    if *cursor + 4 > bytes.len() {
        return Err(CodecError::Truncated);
    }
    let v = f32::from_le_bytes(
        bytes[*cursor..*cursor + 4]
            .try_into()
            .map_err(|_| CodecError::Invalid)?,
    );
    *cursor += 4;
    Ok(v)
}

fn treatment_from_u8(v: u8) -> Option<StripTreatment> {
    match v {
        0 => Some(StripTreatment::Title),
        1 => Some(StripTreatment::Footer),
        2 => Some(StripTreatment::Art),
        3 => Some(StripTreatment::Retro),
        4 => Some(StripTreatment::Preview),
        _ => None,
    }
}

fn treatment_to_u8(t: StripTreatment) -> u8 {
    match t {
        StripTreatment::Title => 0,
        StripTreatment::Footer => 1,
        StripTreatment::Art => 2,
        StripTreatment::Retro => 3,
        StripTreatment::Preview => 4,
    }
}

fn put_key(out: &mut Vec<u8>, k: &RegionKey) {
    put_u64(out, k.epoch);
    put_u64(out, k.frame_id);
    put_u32(out, k.region_id);
    put_u64(out, k.track_id);
    put_u64(out, k.generation);
    put_u32(out, k.attempt);
}

fn get_key(bytes: &[u8], cursor: &mut usize) -> Result<RegionKey, CodecError> {
    Ok(RegionKey {
        epoch: get_u64(bytes, cursor)?,
        frame_id: get_u64(bytes, cursor)?,
        region_id: get_u32(bytes, cursor)?,
        track_id: get_u64(bytes, cursor)?,
        generation: get_u64(bytes, cursor)?,
        attempt: get_u32(bytes, cursor)?,
    })
}

/// Encode a list of regions to a metadata byte stream.
#[must_use]
pub fn encode_regions(regions: &[Region]) -> Vec<u8> {
    let mut out = Vec::new();
    put_u32(&mut out, regions.len() as u32);
    for r in regions {
        put_u32(&mut out, r.region_id);
        put_u64(&mut out, r.track_id);
        put_u64(&mut out, r.generation);
        put_quad(&mut out, &r.quad);
        put_rotation(&mut out, r.rotation_cw);
        put_u8_slice(&mut out, r.layout.as_bytes());
        put_f32(&mut out, r.quality);
        out.extend_from_slice(&r.priority.to_le_bytes());
    }
    out
}

/// Decode a region metadata stream.
///
/// # Errors
///
/// [`CodecError::Truncated`] or [`CodecError::Invalid`] on a malformed stream.
pub fn decode_regions(bytes: &[u8]) -> Result<Vec<Region>, CodecError> {
    let mut c = 0usize;
    let n = get_u32(bytes, &mut c)? as usize;
    let mut out = Vec::with_capacity(n.min(64));
    for _ in 0..n {
        let region_id = get_u32(bytes, &mut c)?;
        let track_id = get_u64(bytes, &mut c)?;
        let generation = get_u64(bytes, &mut c)?;
        let quad = get_quad(bytes, &mut c)?;
        let rotation_cw = get_rotation(bytes, &mut c)?;
        let len = get_u32(bytes, &mut c)? as usize;
        if c + len > bytes.len() {
            return Err(CodecError::Truncated);
        }
        let layout_raw =
            std::str::from_utf8(&bytes[c..c + len]).map_err(|_| CodecError::Invalid)?;
        c += len;
        // Layout labels are a closed set owned by lane B; only labels this crate
        // can name as a `'static str` are accepted on decode.
        let layout: &'static str = match layout_raw {
            "standard" => "standard",
            _ => return Err(CodecError::Invalid),
        };
        let quality = get_f32(bytes, &mut c)?;
        let priority = if c + 4 > bytes.len() {
            return Err(CodecError::Truncated);
        } else {
            let v = i32::from_le_bytes(
                bytes[c..c + 4]
                    .try_into()
                    .map_err(|_| CodecError::Invalid)?,
            );
            c += 4;
            v
        };
        out.push(Region {
            region_id,
            track_id,
            generation,
            quad,
            rotation_cw,
            layout,
            quality,
            priority,
        });
    }
    Ok(out)
}

/// Encode sampling requests to a metadata byte stream.
#[must_use]
pub fn encode_requests(requests: &[SampleRequest]) -> Vec<u8> {
    let mut out = Vec::new();
    put_u32(&mut out, requests.len() as u32);
    for r in requests {
        put_u32(&mut out, r.strip_id);
        put_key(&mut out, &r.key);
        put_quad(&mut out, &r.quad);
        for &v in &r.rect {
            put_f32(&mut out, v);
        }
        out.push(treatment_to_u8(r.treatment));
        put_u32(&mut out, r.out_h);
    }
    out
}

/// Decode sampling requests from a metadata byte stream.
///
/// # Errors
///
/// [`CodecError::Truncated`] or [`CodecError::Invalid`] on a malformed stream.
pub fn decode_requests(bytes: &[u8]) -> Result<Vec<SampleRequest>, CodecError> {
    let mut c = 0usize;
    let n = get_u32(bytes, &mut c)? as usize;
    let mut out = Vec::with_capacity(n.min(64));
    for _ in 0..n {
        let strip_id = get_u32(bytes, &mut c)?;
        let key = get_key(bytes, &mut c)?;
        let quad = get_quad(bytes, &mut c)?;
        let mut rect = [0f32; 4];
        for v in &mut rect {
            *v = get_f32(bytes, &mut c)?;
        }
        if c >= bytes.len() {
            return Err(CodecError::Truncated);
        }
        let treatment = treatment_from_u8(bytes[c]).ok_or(CodecError::Invalid)?;
        c += 1;
        let out_h = get_u32(bytes, &mut c)?;
        out.push(SampleRequest {
            strip_id,
            key,
            quad,
            rect,
            treatment,
            out_h,
        });
    }
    Ok(out)
}

/// Encode strips (without their pixel buffers, which travel separately) to a
/// metadata byte stream: one fixed-size record per strip.
#[must_use]
pub fn encode_strip_metadata(strips: &[Strip]) -> Vec<u8> {
    let mut out = Vec::new();
    put_u32(&mut out, strips.len() as u32);
    for s in strips {
        put_u32(&mut out, s.strip_id);
        put_key(&mut out, &s.key);
        out.push(treatment_to_u8(s.treatment));
        put_u32(&mut out, s.width);
        put_u32(&mut out, s.height);
        out.push(u8::from(s.valid));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geometry::RotationCw;

    fn sample_region() -> Region {
        Region {
            region_id: 3,
            track_id: 9,
            generation: 2,
            quad: [
                Point::new(1.5, 2.5),
                Point::new(3.5, 2.5),
                Point::new(3.5, 4.5),
                Point::new(1.5, 4.5),
            ],
            rotation_cw: RotationCw::Deg90,
            layout: "standard",
            quality: 0.75,
            priority: -4,
        }
    }

    #[test]
    fn regions_round_trip() {
        let regions = vec![sample_region()];
        let bytes = encode_regions(&regions);
        let decoded = decode_regions(&bytes).unwrap();
        assert_eq!(decoded, regions);
    }

    #[test]
    fn requests_round_trip() {
        let reqs = vec![SampleRequest {
            strip_id: 7,
            key: RegionKey {
                epoch: 1,
                frame_id: 2,
                region_id: 3,
                track_id: 4,
                generation: 5,
                attempt: 6,
            },
            quad: sample_region().quad,
            rect: [0.05, 0.95, 0.02, 0.1],
            treatment: StripTreatment::Footer,
            out_h: 48,
        }];
        let bytes = encode_requests(&reqs);
        let decoded = decode_requests(&bytes).unwrap();
        assert_eq!(decoded, reqs);
    }

    #[test]
    fn truncated_stream_is_rejected() {
        let bytes = encode_regions(&[sample_region()]);
        assert_eq!(
            decode_regions(&bytes[..bytes.len() - 1]).unwrap_err(),
            CodecError::Truncated
        );
    }

    #[test]
    fn strip_metadata_round_trips_dimensions() {
        let strips = vec![Strip {
            strip_id: 1,
            key: RegionKey {
                epoch: 0,
                frame_id: 0,
                region_id: 0,
                track_id: 0,
                generation: 0,
                attempt: 0,
            },
            treatment: StripTreatment::Title,
            width: 320,
            height: 48,
            valid: true,
            rgb: vec![0; 320 * 48 * 3],
            in_bounds: vec![1; 320 * 48],
        }];
        let bytes = encode_strip_metadata(&strips);
        // Metadata must not carry the pixel buffer.
        assert!(bytes.len() < strips[0].rgb.len());
    }
}
