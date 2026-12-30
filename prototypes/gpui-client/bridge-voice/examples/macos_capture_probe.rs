//! Probe for the capture of a Mac (bridge_voice::video::macos).
//!
//! usage: macos_capture_probe list
//!        macos_capture_probe <screen|camera> [seconds] [index]
//!        macos_capture_probe <window|program> PROGRAM [seconds] [pictures a second]
//!        macos_capture_probe exact   (parts as they are sent against the same place of the whole)
//!        macos_capture_probe part [seconds] [pictures a second]
//!
//! Prints figures only. No picture and no title of a window is written: the screen and the camera
//! are private. Ends with 1 when nothing came or every picture was one plain colour.

#[cfg(all(target_os = "macos", feature = "macos-vp8"))]
fn main() {
    use bridge_voice::video::{
        EncoderConfig, VideoSource, Vp8Encoder,
        macos::{
            MacSource, Which, Wish, camera_allowed, icon, list_cameras, list_screens,
            screen_allowed, stills,
        },
    };
    use std::time::{Duration, Instant};

    let args: Vec<String> = std::env::args().skip(1).collect();
    let text = |at: usize| args.get(at).map(String::as_str);
    let number = |at: usize, usual: usize| text(at).and_then(|s| s.parse().ok()).unwrap_or(usual);
    println!(
        "screen allowed: {}, camera: {:?}",
        screen_allowed(),
        camera_allowed()
    );
    let give_up = |why: String| -> ! {
        println!("failed: {why}");
        std::process::exit(1)
    };
    let screens = || list_screens().unwrap_or_else(|why| give_up(why));
    let full = (1080, 3840);
    let began = Instant::now();
    let (source, seconds) = match text(0) {
        Some("list") => {
            for camera in list_cameras() {
                println!("camera {}", camera.name);
            }
            let all = screens();
            for one in &all {
                println!(
                    "{:?} {:?} {} sign {}",
                    one.which,
                    one.size,
                    one.program,
                    icon(one.pid, 32).is_some()
                );
            }
            let small = all.iter().map(|one| Wish::new(one.which, (200, 320), 1));
            let small: Vec<_> = small.collect();
            let at = Instant::now();
            let got = stills(&small).map(|all| all.iter().flatten().count());
            println!(
                "{got:?} small pictures of {} in {:?}",
                small.len(),
                at.elapsed()
            );
            return;
        }
        Some("exact") => {
            let mut all = screens().into_iter();
            let Some(whole) = all.find(|s| matches!(s.which, Which::Display(_))) else {
                give_up("no screen".into())
            };
            let most = (8192, 8192);
            let first = |part: Option<[f64; 4]>| {
                let wish = Wish {
                    part,
                    ..Wish::new(whole.which, most, 30)
                };
                let source = MacSource::screen(&wish);
                let source = source.and_then(|mut s| s.next_frame().ok_or("gone".into()));
                source.unwrap_or_else(|why| give_up(why))
            };
            let (wide, high) = whole.size;
            // Halves, a quarter, a small one at an odd place, 16:9 in the middle, 9:16, a corner.
            let parts = [
                [0, 0, 5000, 10000],
                [5000, 0, 5000, 10000],
                [5000, 5000, 5000, 5000],
                [1234, 2345, 3210, 1111],
                [1000, 1541, 8000, 6920],
                [4000, 1000, 2000, 5467],
                [9000, 9000, 1000, 1000],
            ];
            let mut wrong = 0;
            for part in parts {
                let of = part.map(|n| f64::from(n) / 10_000.);
                let cut = first(Some(of));
                let all = first(None);
                let x = (of[0] * f64::from(wide)).round() as i32;
                let y = (of[1] * f64::from(high)).round() as i32;
                // The share of points that differ when the whole is cut `by` beside that place.
                let differs = |by: (i32, i32)| {
                    let (mut seen, mut other) = (0u32, 0u32);
                    for row in (4..cut.height as i32 - 4).step_by(3) {
                        for column in (4..cut.width as i32 - 4).step_by(3) {
                            let (at_x, at_y) = (x + column + by.0, y + row + by.1);
                            if at_x < 0 || at_y < 0 || at_x >= wide as i32 || at_y >= high as i32 {
                                continue;
                            }
                            let a = cut.y()[(row * cut.width as i32 + column) as usize];
                            let b = all.y()[(at_y * all.width as i32 + at_x) as usize];
                            seen += 1;
                            other += u32::from(a.abs_diff(b) > 6);
                        }
                    }
                    f64::from(other) * 100. / f64::from(seen.max(1))
                };
                let beside = (-2..=2).flat_map(|x| (-2..=2).map(move |y| (x, y)));
                let nearest = beside.filter(|by| *by != (0, 0)).map(differs);
                let (here, nearest) = (differs((0, 0)), nearest.fold(100., f64::min));
                let good = here < 1. && here <= nearest;
                wrong += i32::from(!good);
                println!(
                    "{part:?}: {}x{} at {x},{y}: {here:.3} % differ, one or two pixels beside it \
                     at least {nearest:.3} %: {}",
                    cut.width,
                    cut.height,
                    if good { "exact" } else { "NOT exact" }
                );
            }
            std::process::exit(i32::from(wrong > 0));
        }
        Some("camera") => {
            let cameras = list_cameras();
            let id = cameras.get(number(2, 0)).map(|c| c.id.as_str());
            (MacSource::camera(id, 540, 30), number(1, 5))
        }
        Some("screen") => {
            let mut all = screens().into_iter().map(|s| s.which);
            let one = all.by_ref().filter(|w| matches!(w, Which::Display(_)));
            let Some(which) = one.into_iter().nth(number(2, 0)) else {
                give_up("no such screen".into())
            };
            (MacSource::screen(&Wish::new(which, full, 15)), number(1, 5))
        }
        Some("program") => {
            let of = text(1).unwrap_or_default();
            let Some(one) = screens().into_iter().find(|s| s.program == of) else {
                give_up(format!("no window of {of}"))
            };
            let wish = Wish::new(Which::App(one.pid), full, number(3, 15) as u32);
            (MacSource::screen(&wish), number(2, 5))
        }
        Some("part") => {
            let mut all = screens().into_iter().map(|s| s.which);
            let Some(which) = all.find(|w| matches!(w, Which::Display(_))) else {
                give_up("no screen".into())
            };
            let wish = Wish {
                part: Some([0.25, 0.25, 0.5, 0.5]),
                without_us: true,
                without_notices: true,
                ..Wish::new(which, full, number(2, 15) as u32)
            };
            (MacSource::screen(&wish), number(1, 5))
        }
        Some("window") => {
            let of = text(1).unwrap_or_default();
            let mut all = screens().into_iter();
            let one = all.find(|s| matches!(s.which, Which::Window(_)) && s.program == of);
            let Some(one) = one else {
                give_up(format!("no window of {of}"))
            };
            (
                MacSource::screen(&Wish::new(one.which, full, number(3, 15) as u32)),
                number(2, 5),
            )
        }
        _ => give_up("list, screen, camera or window".into()),
    };
    let mut source = source.unwrap_or_else(|why| give_up(why));
    let (width, height) = source.size();
    println!("{width}x{height}, opened in {:?}", began.elapsed());
    let mut encoder = Vp8Encoder::new(EncoderConfig {
        width,
        height,
        fps: source.fps(),
        bitrate_kbps: 1500,
    })
    .unwrap_or_else(|why| give_up(why.to_string()));

    let began = Instant::now();
    let (mut pictures, mut changed, mut bytes) = (0u32, 0u32, 0usize);
    let (mut spread, mut encoding, mut before) = (0u8, Duration::ZERO, vec![]);
    let mut ended = false;
    while began.elapsed() < Duration::from_secs(seconds as u64) {
        let Some(frame) = source.next_frame() else {
            ended = true;
            break;
        };
        pictures += 1;
        let (low, high) = frame
            .y()
            .iter()
            .fold((255, 0), |(l, h), &y| (y.min(l), y.max(h)));
        spread = spread.max(high - low);
        changed += u32::from(before != frame.y());
        before = frame.y().to_vec();
        let at = Instant::now();
        let out = encoder.encode(&frame, pictures == 1);
        encoding += at.elapsed();
        bytes += out.map_or(0, |all| all.iter().map(|f| f.data.len()).sum());
    }
    let took = began.elapsed().as_secs_f64();
    println!(
        "{pictures} pictures in {took:.1} s = {:.1}/s, {changed} of them new, brightness spread {spread}, \
         encoding {:.1} ms each, {:.0} kbit/s, ended by itself: {ended}",
        f64::from(pictures) / took,
        encoding.as_secs_f64() * 1000. / f64::from(pictures.max(1)),
        bytes as f64 * 8. / 1000. / took,
    );
    let at = Instant::now();
    drop(source);
    println!("closed in {:?}", at.elapsed());
    std::process::exit(i32::from(pictures == 0 || spread < 16));
}

#[cfg(not(all(target_os = "macos", feature = "macos-vp8")))]
fn main() {
    eprintln!("only on macOS with the feature macos-vp8");
    std::process::exit(2);
}
