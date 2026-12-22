//! Physical capture probe for the Windows sources (bridge_voice::video::windows).
//!
//! usage: windows_capture_probe <screens|windows>
//!        windows_capture_probe <screen|window|camera> [seconds] [index]
//!
//! Prints statistics only (frame count, size, achieved rate, luma mean/spread, how much consecutive
//! frames differ). No picture is written or logged: the screen and the camera are private.
//! Exit codes: 0 = frames captured and they look like a live picture, 1 = capture failed or the
//! picture is degenerate (all frames identical and uniform, i.e. a black/blank feed).

#[cfg(windows)]
fn main() {
    use bridge_voice::video::VideoSource;
    use bridge_voice::video::windows::{
        CaptureResult, MfCameraSource, WgcSource, list_cameras, list_screens, list_windows,
    };
    use std::time::{Duration, Instant};

    let args: Vec<String> = std::env::args().collect();
    let mode = args.get(1).map(String::as_str).unwrap_or("");
    let secs: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(5);
    let index = args.get(3).map(|arg| {
        arg.parse::<usize>().unwrap_or_else(|_| {
            eprintln!("capture index must be a non-negative integer");
            std::process::exit(2);
        })
    });

    fn require<T>(mode: &str, result: CaptureResult<T>) -> T {
        result.unwrap_or_else(|error| {
            println!("PROBE_RESULT {{\"mode\":{mode:?},\"error\":{error:?}}}");
            std::process::exit(1);
        })
    }

    let mut source: Box<dyn VideoSource> = match mode {
        "screens" => {
            for (index, screen) in require(mode, list_screens()).iter().enumerate() {
                println!(
                    "SCREEN {index} {}x{} primary={}",
                    screen.size.0, screen.size.1, screen.primary
                );
            }
            return;
        }
        "windows" => {
            // A title can include private document details. The probe logs dimensions only.
            for (index, window) in require(mode, list_windows()).iter().enumerate() {
                println!("WINDOW {index} {}x{}", window.size.0, window.size.1);
            }
            return;
        }
        "screen" | "window" => {
            let source = if mode == "window" {
                let selected = require(mode, list_windows())
                    .into_iter()
                    .nth(index.unwrap_or(0));
                require(
                    mode,
                    selected
                        .ok_or_else(|| "window index not found".into())
                        .and_then(|window| WgcSource::window(&window.selection, 15)),
                )
            } else if let Some(index) = index {
                let selected = require(mode, list_screens()).into_iter().nth(index);
                require(
                    mode,
                    selected
                        .ok_or_else(|| "monitor index not found".into())
                        .and_then(|screen| WgcSource::monitor(&screen.selection, 15)),
                )
            } else {
                require(mode, WgcSource::primary_monitor(15))
            };
            println!("BORDER_REQUIRED {:?}", source.is_border_required());
            Box::new(source)
        }
        "camera" => {
            match list_cameras() {
                Ok(list) => {
                    for c in &list {
                        println!("CAMERA {} {:?}", c.index, c.name);
                    }
                }
                Err(e) => println!("CAMERA_LIST_ERROR {e:?}"),
            }
            let source = require(mode, MfCameraSource::open(index.unwrap_or(0), 30));
            println!("CAMERA_MODE {:?}", source.mode());
            Box::new(source)
        }
        _ => {
            eprintln!("use screens, windows, screen, window, or camera");
            std::process::exit(2);
        }
    };

    let (w, h) = source.size();
    let start = Instant::now();
    let mut frames = 0u64;
    let mut sizes_ok = 0u64;
    let mut luma_sum = 0f64;
    let mut luma_sq = 0f64;
    let mut luma_n = 0f64;
    let mut changed = 0u64;
    let mut prev: Option<Vec<u8>> = None;
    let mut first_at = None;
    while start.elapsed() < Duration::from_secs(secs) {
        let Some(f) = source.next_frame() else { break };
        if first_at.is_none() {
            first_at = Some(start.elapsed());
        }
        frames += 1;
        if (f.width, f.height) == (w, h) {
            sizes_ok += 1;
        }
        // Sample every 7th luma byte: enough for statistics, cheap at 1080p.
        let sample: Vec<u8> = f.y().iter().step_by(7).copied().collect();
        for &v in &sample {
            luma_sum += v as f64;
            luma_sq += (v as f64) * (v as f64);
            luma_n += 1.0;
        }
        if let Some(p) = &prev {
            let diff = p
                .iter()
                .zip(&sample)
                .filter(|(a, b)| a.abs_diff(**b) > 2)
                .count();
            if diff * 1000 > sample.len() {
                changed += 1; // more than 0.1% of sampled pixels moved
            }
        }
        prev = Some(sample);
    }
    let elapsed = start.elapsed().as_secs_f64();
    let mean = if luma_n > 0.0 { luma_sum / luma_n } else { 0.0 };
    let sd = if luma_n > 0.0 {
        (luma_sq / luma_n - mean * mean).max(0.0).sqrt()
    } else {
        0.0
    };
    let live = frames > 0 && (sd > 4.0 || changed > 0);
    println!(
        "PROBE_RESULT {{\"mode\":{mode:?},\"width\":{w},\"height\":{h},\"frames\":{frames},\"frames_expected_size\":{sizes_ok},\"seconds\":{elapsed:.2},\"fps\":{:.2},\"first_frame_ms\":{},\"luma_mean\":{mean:.1},\"luma_sd\":{sd:.1},\"frames_changed\":{changed},\"live_picture\":{live}}}",
        frames as f64 / elapsed.max(1e-9),
        first_at.map(|d| d.as_millis()).unwrap_or(0),
    );
    std::process::exit(if live && sizes_ok == frames { 0 } else { 1 });
}

#[cfg(not(windows))]
fn main() {
    eprintln!("windows_capture_probe runs on Windows only");
    std::process::exit(2);
}
