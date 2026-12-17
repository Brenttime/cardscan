//! Measurement harness for R5 optics work: run the scalar detector on a PPM
//! frame and print every region quad. Diagnostic only; not wired into the app.
//!
//! usage: cargo run -p cardscan-vision --example `detect_frame` -- frame.ppm

use cardscan_vision::frame::{FrameMeta, FrameView, PixelFormat};
use cardscan_vision::{CapturedMs, Epoch, FrameId};

fn main() {
    let path = std::env::args()
        .nth(1)
        .expect("usage: detect_frame frame.ppm");
    let raw = std::fs::read(&path).expect("read frame");
    // P6 binary ppm: "P6\n<w> <h>\n255\n"
    let mut parts = raw.splitn(4, |b| *b == b'\n');
    let magic = String::from_utf8_lossy(parts.next().unwrap()).into_owned();
    assert_eq!(magic, "P6");
    let dims: Vec<&str> = std::str::from_utf8(parts.next().unwrap())
        .unwrap()
        .split(' ')
        .filter(|s| !s.is_empty())
        .collect();
    let w: u32 = dims[0].parse().unwrap();
    let h: u32 = dims[1].parse().unwrap();
    let max: u32 = std::str::from_utf8(parts.next().unwrap())
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_eq!(max, 255);
    let rgb = parts.next().unwrap();
    let mut data = vec![0u8; (w as usize) * (h as usize) * 4];
    for i in 0..(w as usize * h as usize) {
        data[4 * i] = rgb[3 * i];
        data[4 * i + 1] = rgb[3 * i + 1];
        data[4 * i + 2] = rgb[3 * i + 2];
        data[4 * i + 3] = 255;
    }
    let meta = FrameMeta {
        version: 1,
        epoch: Epoch(1),
        frame_id: FrameId(1),
        captured_ms: CapturedMs(0),
        width: w,
        height: h,
        stride_bytes: w as usize * 4,
        format: PixelFormat::Rgba8,
    };
    let frame = FrameView::try_new(meta, &data).expect("frame");
    let regions = cardscan_vision::regions::detect(&frame).expect("detect");
    for r in &regions.regions {
        let q: Vec<[f32; 2]> = r.quad.iter().map(|p| [p.x, p.y]).collect();
        println!(
            "region {} rot {:?} quality {:.3} quad {:?}",
            r.region_id, r.rotation_cw, r.quality, q
        );
    }
    println!("count {}", regions.regions.len());
}
