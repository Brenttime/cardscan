//! Test-only parity harness: dump every intermediate stage of the Rust
//! detector (pyramid, per-direction traces, inspected lines, selected
//! candidates) as JSON so it can be compared field-for-field against the
//! JavaScript control on identical pixels. Never a production artifact.

use cardscan_vision::frame::FrameView;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 5 {
        eprintln!("usage: parity-dump <rgba> <width> <height> <stride>");
        return ExitCode::from(2);
    }
    let path = &args[1];
    let parse = |s: &str| -> Result<u32, String> {
        s.parse::<u32>()
            .map_err(|e| format!("invalid integer {s:?}: {e}"))
    };
    let (width, height, stride) = match (parse(&args[2]), parse(&args[3]), parse(&args[4])) {
        (Ok(w), Ok(h), Ok(s)) => (w, h, s),
        (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let data = match std::fs::read(path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("cannot read {path}: {e}");
            return ExitCode::from(2);
        }
    };
    let meta = cardscan_vision::FrameMeta {
        version: 1,
        epoch: cardscan_vision::Epoch(1),
        frame_id: cardscan_vision::FrameId(1),
        captured_ms: cardscan_vision::CapturedMs(0),
        width,
        height,
        stride_bytes: stride as usize,
        format: cardscan_vision::frame::PixelFormat::Rgba8,
    };
    let frame = match FrameView::try_new(meta, &data) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("rejected frame: {e}");
            return ExitCode::from(2);
        }
    };
    println!("{}", cardscan_vision::regions::parity::StageDump::json(&frame));
    ExitCode::SUCCESS
}
