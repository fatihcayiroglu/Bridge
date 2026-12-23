//! Linux capture through PipeWire: a camera (`Video/Source` node) or a screen share (the node an
//! xdg-desktop-portal ScreenCast session hands out). One PipeWire stream consumer, as proven in
//! `prototypes/gpui-spikes/screencast` (pipewire-rs 0.8).
//!
//! The PipeWire main loop runs on its own thread. Its `process` callback converts each mapped
//! buffer to I420 and publishes it as "the newest picture". [`PipeWireSource::next_frame`] paces
//! at the requested frame rate and returns the newest picture, repeating the last one when the
//! compositor sent nothing new (screencasts only deliver on damage), so the encoder keeps a steady
//! stream and late joiners get pictures.

use std::{
    os::fd::OwnedFd,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

use pipewire as pw;
use pw::spa;

use super::{VideoSource, frame::I420Frame};
use crate::{Result, VoiceError};

/// Where to capture from.
pub enum Target {
    /// A PipeWire node on the default PipeWire instance (a camera, or a lab `Video/Source`).
    Node(u32),
    /// The camera that the session manager gives, through the remote of the camera portal or, without
    /// one, the default PipeWire instance.
    Camera(Option<OwnedFd>),
    /// A portal ScreenCast stream: the remote fd from `OpenPipeWireRemote` and the node id.
    Remote { fd: OwnedFd, node: u32 },
}

#[derive(Default)]
struct Latest {
    frame: Option<I420Frame>,
    frames: u64,
    format: Option<String>,
    ended: bool,
    error: Option<String>,
}

type Shared = Arc<(Mutex<Latest>, Condvar)>;

pub struct PipeWireSource {
    shared: Shared,
    fps: u32,
    size: (u32, u32),
    next: Option<Instant>,
    quit: pw::channel::Sender<()>,
    thread: Option<std::thread::JoinHandle<()>>,
}

fn err(e: impl std::fmt::Display) -> VoiceError {
    VoiceError::Video(format!("pipewire: {e}"))
}

/// What to ask for first. Few cameras give a large picture without compression at 30 per second.
fn preferred(role: &str) -> spa::utils::Rectangle {
    let (width, height) = if role == "Camera" {
        (640, 480)
    } else {
        (1920, 1080)
    };
    spa::utils::Rectangle { width, height }
}

fn format_pod(preferred: spa::utils::Rectangle) -> Vec<u8> {
    use spa::param::format::{FormatProperties, MediaSubtype, MediaType};
    use spa::param::video::VideoFormat;
    use spa::utils::{Fraction, Rectangle};
    let obj = spa::pod::object!(
        spa::utils::SpaTypes::ObjectParamFormat,
        spa::param::ParamType::EnumFormat,
        spa::pod::property!(FormatProperties::MediaType, Id, MediaType::Video),
        spa::pod::property!(FormatProperties::MediaSubtype, Id, MediaSubtype::Raw),
        spa::pod::property!(
            FormatProperties::VideoFormat,
            Choice,
            Enum,
            Id,
            VideoFormat::BGRx,
            VideoFormat::BGRx,
            VideoFormat::BGRA,
            VideoFormat::RGBx,
            VideoFormat::RGBA,
            VideoFormat::I420,
            VideoFormat::YUY2,
            VideoFormat::NV12
        ),
        spa::pod::property!(
            FormatProperties::VideoSize,
            Choice,
            Range,
            Rectangle,
            preferred,
            Rectangle {
                width: 16,
                height: 16
            },
            Rectangle {
                width: 4096,
                height: 4096
            }
        ),
        spa::pod::property!(
            FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            Fraction { num: 30, denom: 1 },
            Fraction { num: 0, denom: 1 },
            Fraction { num: 120, denom: 1 }
        ),
    );
    spa::pod::serialize::PodSerializer::serialize(
        std::io::Cursor::new(Vec::new()),
        &spa::pod::Value::Object(obj),
    )
    .expect("static format pod")
    .0
    .into_inner()
}

#[derive(Clone, Copy, Debug)]
enum Layout {
    Bgrx,
    Rgbx,
    I420,
    Yuy2,
    Nv12,
}

impl PipeWireSource {
    /// Connect to `target` and wait (up to 5 s) for the first picture. `role` is the PipeWire
    /// media role (`Camera` or `Screen`).
    pub fn open(target: Target, fps: u32, role: &str) -> Result<Self> {
        let shared: Shared = Arc::default();
        let (quit, quit_rx) = pw::channel::channel::<()>();
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<Result<()>>(1);
        let role = role.to_string();
        let shared2 = shared.clone();
        let thread = std::thread::Builder::new()
            .name("bridge-pipewire-video".into())
            .spawn(move || {
                if let Err(e) = run_loop(target, &role, shared2.clone(), quit_rx, &ready_tx) {
                    let _ = ready_tx.try_send(Err(err(&e)));
                    let (m, cv) = &*shared2;
                    let mut l = m.lock().unwrap();
                    l.error = Some(e.to_string());
                    l.ended = true;
                    cv.notify_all();
                }
            })
            .map_err(err)?;
        let mut me = Self {
            shared,
            fps: fps.max(1),
            size: (0, 0),
            next: None,
            quit,
            thread: Some(thread),
        };
        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                me.shutdown();
                return Err(e);
            }
            Err(_) => {
                me.shutdown();
                return Err(VoiceError::Timeout("pipewire stream connect".into()));
            }
        }
        let first = {
            let (m, cv) = &*me.shared;
            let (l, _) = cv
                .wait_timeout_while(m.lock().unwrap(), Duration::from_secs(5), |l| {
                    l.frame.is_none() && !l.ended
                })
                .unwrap();
            l.frame
                .as_ref()
                .map(|f| (f.width, f.height))
                .ok_or_else(|| {
                    VoiceError::Video(
                        l.error
                            .clone()
                            .unwrap_or_else(|| "no picture from pipewire within 5 s".into()),
                    )
                })
        };
        match first {
            Ok(size) => me.size = size,
            Err(e) => {
                me.shutdown();
                return Err(e);
            }
        }
        Ok(me)
    }

    /// Negotiated PipeWire format and pictures received so far (evidence).
    pub fn info(&self) -> (Option<String>, u64) {
        let l = self.shared.0.lock().unwrap();
        (l.format.clone(), l.frames)
    }

    fn shutdown(&mut self) {
        let _ = self.quit.send(());
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for PipeWireSource {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl VideoSource for PipeWireSource {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let period = Duration::from_secs_f64(1.0 / self.fps as f64);
        let now = Instant::now();
        let due = *self.next.get_or_insert(now);
        if let Some(wait) = due.checked_duration_since(now) {
            std::thread::sleep(wait);
        }
        self.next = Some(due.max(now) + period);
        let l = self.shared.0.lock().unwrap();
        if l.ended {
            return None;
        }
        l.frame.clone()
    }

    fn fps(&self) -> u32 {
        self.fps
    }

    fn size(&self) -> (u32, u32) {
        self.size
    }
}

fn run_loop(
    target: Target,
    role: &str,
    shared: Shared,
    quit_rx: pw::channel::Receiver<()>,
    ready: &std::sync::mpsc::SyncSender<Result<()>>,
) -> std::result::Result<(), pw::Error> {
    pw::init();
    let mainloop = pw::main_loop::MainLoop::new(None)?;
    let context = pw::context::Context::new(&mainloop)?;
    let (core, node) = match target {
        Target::Node(n) => (context.connect(None)?, Some(n)),
        Target::Camera(None) => (context.connect(None)?, None),
        Target::Camera(Some(fd)) => (context.connect_fd(fd, None)?, None),
        Target::Remote { fd, node } => (context.connect_fd(fd, None)?, Some(node)),
    };
    let _quit = quit_rx.attach(mainloop.loop_(), {
        let ml = mainloop.clone();
        move |_| ml.quit()
    });
    let stream = pw::stream::Stream::new(
        &core,
        "bridge-video-capture",
        pw::properties::properties! {
            *pw::keys::MEDIA_TYPE => "Video",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            *pw::keys::MEDIA_ROLE => role,
        },
    )?;
    let layout = Arc::new(Mutex::new(None::<(Layout, u32, u32)>));
    let (s1, s2, l1, l2) = (
        shared.clone(),
        shared.clone(),
        layout.clone(),
        layout.clone(),
    );
    let _listener = stream
        .add_local_listener_with_user_data(())
        .state_changed(move |_, _, _old, new| {
            let (m, cv) = &*s1;
            let mut l = m.lock().unwrap();
            match new {
                pw::stream::StreamState::Error(e) => {
                    l.error = Some(e);
                    l.ended = true;
                }
                // Before the first picture, Unconnected is part of connecting; after it, the
                // source went away (the user stopped the share, the camera was unplugged).
                pw::stream::StreamState::Unconnected if l.frames > 0 => l.ended = true,
                _ => {}
            }
            cv.notify_all();
        })
        .param_changed(move |_, _, id, param| {
            let Some(param) = param else { return };
            if id != spa::param::ParamType::Format.as_raw() {
                return;
            }
            let mut info = spa::param::video::VideoInfoRaw::new();
            if info.parse(param).is_err() {
                return;
            }
            use spa::param::video::VideoFormat as F;
            let lay = match info.format() {
                F::BGRx | F::BGRA => Layout::Bgrx,
                F::RGBx | F::RGBA => Layout::Rgbx,
                F::I420 => Layout::I420,
                F::YUY2 => Layout::Yuy2,
                F::NV12 => Layout::Nv12,
                _ => return,
            };
            *l1.lock().unwrap() = Some((lay, info.size().width, info.size().height));
            s2.0.lock().unwrap().format = Some(format!(
                "{:?} {}x{} @{}/{}",
                info.format(),
                info.size().width,
                info.size().height,
                info.framerate().num,
                info.framerate().denom
            ));
        })
        .process(move |stream, _| {
            let Some(mut buffer) = stream.dequeue_buffer() else {
                return;
            };
            let Some((lay, w, h)) = *l2.lock().unwrap() else {
                return;
            };
            let now = Instant::now();
            let datas = buffer.datas_mut();
            if datas.is_empty() {
                return;
            }
            let (offset, size, stride) = {
                let c = datas[0].chunk();
                (c.offset() as usize, c.size() as usize, c.stride())
            };
            let Some(bytes) = datas[0].data() else { return };
            let end = (offset + size).min(bytes.len());
            if size == 0 || offset >= end || w < 2 || h < 2 {
                return;
            }
            let src = &bytes[offset..end];
            let frame = match lay {
                Layout::Bgrx | Layout::Rgbx => {
                    let stride = if stride > 0 {
                        stride as usize
                    } else {
                        w as usize * 4
                    };
                    if src.len() < stride * (h as usize - 1) + (w as usize & !1) * 4 {
                        return;
                    }
                    if matches!(lay, Layout::Bgrx) {
                        I420Frame::from_bgrx(w, h, src, stride, now)
                    } else {
                        I420Frame::from_rgbx(w, h, src, stride, now)
                    }
                }
                Layout::Yuy2 => {
                    let stride = if stride > 0 {
                        stride as usize
                    } else {
                        w as usize * 2
                    };
                    let row = (w as usize & !1) * 2;
                    if stride < row || src.len() < stride * (h as usize - 1) + row {
                        return;
                    }
                    I420Frame::from_yuy2(w, h, src, stride, now)
                }
                Layout::Nv12 => {
                    let stride = if stride > 0 {
                        stride as usize
                    } else {
                        w as usize
                    };
                    let (h, rows) = (h as usize, h as usize / 2);
                    if stride < w as usize || src.len() < stride * (h + rows) {
                        return;
                    }
                    I420Frame::from_nv12(w, h as u32, src, stride, now)
                }
                Layout::I420 => {
                    let (w, h) = (w as usize, h as usize);
                    let ys = if stride > 0 { stride as usize } else { w };
                    let cs = ys / 2;
                    let (ylen, clen) = (ys * h, cs * (h / 2));
                    if src.len() < ylen + 2 * clen || w % 2 != 0 || h % 2 != 0 {
                        return;
                    }
                    I420Frame::from_planes(
                        w as u32,
                        h as u32,
                        [
                            (&src[..ylen], ys),
                            (&src[ylen..ylen + clen], cs),
                            (&src[ylen + clen..ylen + 2 * clen], cs),
                        ],
                        now,
                    )
                }
            };
            let (m, cv) = &*shared;
            let mut l = m.lock().unwrap();
            l.frame = Some(frame);
            l.frames += 1;
            cv.notify_all();
        })
        .register()?;
    let pod = format_pod(preferred(role));
    let mut params = [spa::pod::Pod::from_bytes(&pod).expect("format pod")];
    stream.connect(
        spa::utils::Direction::Input,
        node,
        pw::stream::StreamFlags::AUTOCONNECT | pw::stream::StreamFlags::MAP_BUFFERS,
        &mut params,
    )?;
    let _ = ready.try_send(Ok(()));
    mainloop.run();
    Ok(())
}
