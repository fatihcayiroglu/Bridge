//! How long this computer needs to encode and decode pictures of each size.
//!
//! usage: codec_probe [pictures] [only sizes with this height] [screen]
//!
//! The pictures are drawn: a moving gradient over everything, which is hard work for an encoder. With
//! `screen` they are the real screen, cut out and moved as when somebody scrolls. Nothing of it is
//! kept or written, only figures. It says what the codecs can do here, not how a network behaves.
//!
//! Processor time is that of this program with all its threads; what the system does for it in
//! another program is not in it. Quality is the PSNR of the brightness: more is better.

#[cfg(all(target_os = "macos", feature = "macos-vp8"))]
fn main() {
    use bridge_voice::video::{
        EncodedFrame, EncoderConfig, I420Frame, PatternSource, Vp8Decoder, Vp8Encoder, read_marker,
        videotoolbox::{Decoder, Encoder, Format},
    };
    use std::time::{Duration, Instant};

    /// Processor time of this program so far, in milliseconds.
    fn worked() -> f64 {
        // SAFETY: the plain system call, with a place for its answer.
        let used = unsafe {
            let mut used = std::mem::zeroed::<libc::rusage>();
            libc::getrusage(libc::RUSAGE_SELF, &mut used);
            used
        };
        let of = |t: libc::timeval| t.tv_sec as f64 * 1000. + f64::from(t.tv_usec) / 1000.;
        of(used.ru_utime) + of(used.ru_stime)
    }

    /// How much two pictures differ, as the PSNR of the brightness.
    fn psnr(a: &I420Frame, b: &I420Frame) -> f64 {
        let both = a.y().iter().zip(b.y());
        let square = |(a, b): (&u8, &u8)| (f64::from(*a) - f64::from(*b)).powi(2);
        let mean = both.map(square).sum::<f64>() / a.y().len() as f64;
        10. * (255. * 255. / mean.max(1e-3)).log10()
    }

    /// The real screen, as if it was scrolled by a few lines between two pictures.
    fn scrolled(width: u32, height: u32) -> Option<Vec<I420Frame>> {
        use bridge_voice::video::{
            VideoSource,
            macos::{MacSource, Which, Wish, list_screens},
        };
        let screens = list_screens().ok()?;
        let all = screens.iter().map(|s| s.which);
        let which = all.into_iter().find(|w| matches!(w, Which::Display(_)))?;
        let whole = MacSource::screen(&Wish::new(which, (8192, 8192), 30)).ok()?;
        let whole = { whole }.next_frame()?;
        let (wide, high) = (whole.width as usize, whole.height as usize);
        let cut = |n: usize| {
            let mut out = I420Frame::blank(width, height);
            let line = |row: usize| (row + n * 6) % high;
            let columns = width as usize;
            for (row, to) in out.y_mut().chunks_mut(columns).enumerate() {
                for (column, to) in to.iter_mut().enumerate() {
                    *to = whole.y()[line(row) * wide + column % wide];
                }
            }
            out
        };
        Some((0..16).map(cut).collect())
    }

    let screen = std::env::args().any(|a| a == "screen");
    let mut args = std::env::args()
        .skip(1)
        .filter_map(|a| a.parse::<u32>().ok());
    let count = args.next().unwrap_or(60);
    let only = args.next();
    let sizes = [
        (1280, 720, 3_000),
        (1920, 1080, 6_000),
        (2560, 1440, 10_000),
        (3840, 2160, 20_000),
        (7680, 4320, 60_000),
    ];
    println!(
        "size       codec  chip  encode ms (worst)  decode ms (worst)  processor ms  Mbit/s at 30  \
         PSNR (worst)  seen  at most a second"
    );
    for (width, height, kbps) in sizes {
        if only.is_some_and(|only| only != height) {
            continue;
        }
        let config = EncoderConfig {
            width,
            height,
            fps: 30,
            bitrate_kbps: kbps,
        };
        let source = PatternSource::new(width, height, 30);
        // Few of them, again and again: at 8K each takes 50 MB.
        let drawn = || (0..4).map(|n| source.render(n)).collect();
        let pictures: Vec<I420Frame> = match screen {
            true => match scrolled(width, height) {
                Some(all) => all,
                None => return println!("the screen cannot be seen"),
            },
            false => drawn(),
        };
        for codec in ["VP8", "H.264", "HEVC"] {
            type Encode = Box<dyn FnMut(&I420Frame) -> Option<EncodedFrame>>;
            type Decode = Box<dyn FnMut(&[u8]) -> Option<I420Frame>>;
            let (mut encode, mut decode, chip): (Encode, Decode, bool) = if codec == "VP8" {
                let (Ok(mut e), Ok(mut d)) = (Vp8Encoder::new(config), Vp8Decoder::new()) else {
                    println!("{width}x{height}  {codec}: not possible");
                    continue;
                };
                (
                    Box::new(move |p| e.encode(p, false).ok()?.pop()),
                    Box::new(move |c| d.decode(c, Instant::now()).ok()?.pop()),
                    false,
                )
            } else {
                let format = if codec == "HEVC" {
                    Format::Hevc
                } else {
                    Format::H264
                };
                let Ok(mut e) = Encoder::new(format, config, false) else {
                    println!("{width}x{height}  {codec}: not possible");
                    continue;
                };
                let chip = e.hardware();
                let mut d = Decoder::new(format);
                (
                    Box::new(move |p| e.encode(p, false).ok()?),
                    Box::new(move |c| d.decode(c, Instant::now()).ok()?),
                    chip,
                )
            };
            let (mut coding, mut decoding) = ([Duration::ZERO; 2], [Duration::ZERO; 2]);
            let (mut bytes, mut seen, mut made) = (0, 0, 0u32);
            let (mut busy, mut good, mut worst) = (0., 0., f64::MAX);
            let began = Instant::now();
            for n in 0..count {
                let picture = &pictures[n as usize % pictures.len()];
                let (at, before) = (Instant::now(), worked());
                let coded = encode(picture);
                let took = at.elapsed();
                busy += worked() - before;
                coding = [coding[0] + took, coding[1].max(took)];
                let Some(coded) = coded else { continue };
                made += 1;
                bytes += coded.data.len();
                let at = Instant::now();
                let out = decode(&coded.data);
                let took = at.elapsed();
                decoding = [decoding[0] + took, decoding[1].max(took)];
                let like = out.as_ref().map_or(0., |out| psnr(picture, out));
                (good, worst) = (good + like, f64::min(worst, like));
                let right = match screen {
                    true => out.is_some(),
                    false => out.and_then(|p| read_marker(&p)) == Some(n % 4),
                };
                seen += u32::from(right);
                // Slow is slow; nobody has to wait for minutes to know it.
                if began.elapsed() > Duration::from_secs(20) {
                    break;
                }
            }
            // As it is sent: the chip has several on their way.
            let most = {
                use bridge_voice::video::coder::{Told, Written};
                let (tell, told) = std::sync::mpsc::channel();
                let out: Told = Box::new(move |one: Written| {
                    let _ = tell.send(one.frame.data.len());
                });
                let config = EncoderConfig { fps: 240, ..config };
                let lasts = Duration::from_millis(4);
                let began = Instant::now();
                if codec == "VP8" {
                    f64::from(made) / coding[0].as_secs_f64()
                } else {
                    let format = if codec == "HEVC" {
                        Format::Hevc
                    } else {
                        Format::H264
                    };
                    let mut chip = Encoder::new(format, config, false).unwrap();
                    chip.flow(out);
                    for n in 0..count {
                        let picture = &pictures[n as usize % pictures.len()];
                        if chip.send(picture, false, lasts).is_err() {
                            break;
                        }
                    }
                    drop(chip);
                    told.try_iter().count() as f64 / began.elapsed().as_secs_f64()
                }
            };
            let each = |all: [Duration; 2]| {
                let mean = all[0].as_secs_f64() * 1000. / f64::from(made.max(1));
                format!("{mean:7.1} ({:5.1})", all[1].as_secs_f64() * 1000.)
            };
            let rate = bytes as f64 * 8. * 30. / f64::from(made.max(1)) / 1e6;
            println!(
                "{width}x{height}  {codec:5}  {}  {}  {}  {:6.1}  {rate:6.1}  {:5.1} ({worst:4.1})  {seen}/{made}  {most:5.0}",
                if chip { "yes" } else { "no " },
                each(coding),
                each(decoding),
                busy / f64::from(made.max(1)),
                good / f64::from(made.max(1)),
            );
        }
    }
}

#[cfg(not(all(target_os = "macos", feature = "macos-vp8")))]
fn main() {
    println!("only on macOS with the feature macos-vp8");
}
