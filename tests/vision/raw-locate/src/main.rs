//! Test-only native harness: exercise the real lane-A `locate`, orientation
//! and `sample` entry points over a raw RGBA frame dumped from a saved JPEG,
//! and print machine-readable results. It never prints pixel buffers, only
//! geometry, strip metadata and in-bounds fractions.

use std::env;
use std::fs;
use std::process::ExitCode;

use cardscan_vision::frame::FrameView;
use cardscan_vision::geometry::Point;
use cardscan_vision::sample::RegionKey;
use cardscan_vision::{
    locate, sample, CapturedMs, Epoch, FrameId, FrameMeta, Outcome, PixelFormat, RotationCw,
    ScanMode, StripTreatment,
};

fn main() -> ExitCode {
    let args: Vec<String> = env::args().collect();
    if args.len() < 5 {
        eprintln!("usage: raw-locate <rgba> <width> <height> <stride>");
        return ExitCode::from(2);
    }
    let width: u32 = args[2].parse().expect("width");
    let height: u32 = args[3].parse().expect("height");
    let stride: usize = args[4].parse().expect("stride");

    let data = match fs::read(&args[1]) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("cannot read {}: {e}", &args[1]);
            return ExitCode::from(2);
        }
    };
    let meta = FrameMeta {
        version: 1,
        epoch: Epoch(1),
        frame_id: FrameId(1),
        captured_ms: CapturedMs(0),
        width,
        height,
        stride_bytes: stride,
        format: PixelFormat::Rgba8,
    };
    let frame = match FrameView::try_new(meta, &data) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("frame rejected: {e}");
            return ExitCode::from(2);
        }
    };

    let mut out = String::new();
    let regions = match locate(&frame, ScanMode::Auto) {
        Outcome::Ok { value } => value,
        Outcome::Err { code, key } => {
            out.push_str(&format!(
                "{{\"locate\":\"err\",\"code\":\"{}\",\"key\":\"{}\"}}",
                code.as_str(),
                key
            ));
            println!("{out}");
            return ExitCode::from(1);
        }
    };

    out.push_str(&format!(
        "{{\"width\":{},\"height\":{},\"region_count\":{},\"regions\":[",
        width,
        height,
        regions.regions.len()
    ));
    let mut requests: Vec<cardscan_vision::SampleRequest> = Vec::new();
    for (ri, r) in regions.regions.iter().enumerate() {
        if ri > 0 {
            out.push(',');
        }
        let orient = cardscan_vision::orient::detect(&frame, &r.quad, false);
        out.push_str(&format!(
            "{{\"region_id\":{},\"track_id\":{},\"generation\":{},\"rotation_cw\":{},\"layout\":\"{}\",\"quality\":{:.4},\"priority\":{},\"orient_rotation_cw\":{},\"orient_confidence\":{:.4},\"quad\":[{}]}}",
            r.region_id,
            r.track_id,
            r.generation,
            deg(r.rotation_cw),
            r.layout,
            r.quality,
            r.priority,
            deg(orient.rotation),
            orient.confidence,
            pts(&r.quad)
        ));
        let key = RegionKey {
            epoch: 1,
            frame_id: 1,
            region_id: r.region_id,
            track_id: r.track_id,
            generation: r.generation,
            attempt: 0,
        };
        // Normalized card-space bands [x0, x1, y0, y1] in [0, 1].
        requests.push(cardscan_vision::SampleRequest {
            strip_id: (ri as u32) * 3,
            key,
            quad: r.quad,
            rect: [0.05, 0.95, 0.02, 0.2],
            treatment: StripTreatment::Title,
            out_h: 0,
        });
        requests.push(cardscan_vision::SampleRequest {
            strip_id: (ri as u32) * 3 + 1,
            key,
            quad: r.quad,
            rect: [0.05, 0.95, 0.8, 0.98],
            treatment: StripTreatment::Footer,
            out_h: 0,
        });
        requests.push(cardscan_vision::SampleRequest {
            strip_id: (ri as u32) * 3 + 2,
            key,
            quad: r.quad,
            rect: [0.1, 0.9, 0.25, 0.75],
            treatment: StripTreatment::Art,
            out_h: 0,
        });
    }
    out.push(']');

    match sample(&frame, &requests) {
        Outcome::Ok { value } => {
            out.push_str(",\"sample\":\"ok\",\"strips\":[");
            for (i, s) in value.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                let inside = s.in_bounds.iter().filter(|&&b| b != 0).count();
                let total = (s.width as usize) * (s.height as usize).max(1);
                out.push_str(&format!(
                    "{{\"strip_id\":{},\"treatment\":\"{}\",\"width\":{},\"height\":{},\"valid\":{},\"in_bounds_frac\":{:.4}}}",
                    s.strip_id,
                    s.treatment.as_str(),
                    s.width,
                    s.height,
                    s.valid,
                    inside as f64 / total as f64
                ));
            }
            out.push(']');
        }
        Outcome::Err { code, key } => {
            out.push_str(&format!(
                ",\"sample\":\"err\",\"code\":\"{}\",\"key\":\"{}\"",
                code.as_str(),
                key
            ));
            out.push('}');
            println!("{out}");
            return ExitCode::SUCCESS;
        }
    }
    out.push('}');
    println!("{out}");
    ExitCode::SUCCESS
}

fn deg(r: RotationCw) -> u32 {
    match r {
        RotationCw::Deg0 => 0,
        RotationCw::Deg90 => 90,
        RotationCw::Deg180 => 180,
        RotationCw::Deg270 => 270,
    }
}

fn pts(q: &[Point; 4]) -> String {
    q.iter()
        .map(|p| format!("{{\"x\":{:.2},\"y\":{:.2}}}", p.x, p.y))
        .collect::<Vec<_>>()
        .join(",")
}
