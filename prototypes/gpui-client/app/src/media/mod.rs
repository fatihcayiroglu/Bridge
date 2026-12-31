//! Capture choices are refreshed from the OS and opened only after an explicit
//! share action. The selected target is revalidated by the capture backend.

use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, Ordering};
use std::time::{Duration, Instant};

use bridge_shell::heat::Heat;
use bridge_voice::video::{Codec, I420Frame, VideoKind, VideoSource};

pub(crate) mod previews;
pub(crate) mod relay;
pub(crate) mod size;
pub use size::Size;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum CaptureTarget {
    /// The camera that the system gives first.
    AnyCamera,
    #[cfg(target_os = "windows")]
    Camera(bridge_voice::video::windows::CameraSelection),
    #[cfg(target_os = "windows")]
    Monitor(bridge_voice::video::windows::MonitorSelection),
    #[cfg(target_os = "windows")]
    Window(bridge_voice::video::windows::WindowSelection),
    #[cfg(target_os = "linux")]
    DesktopPortal,
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    MacCamera(String),
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    MacScreen(bridge_voice::video::macos::Which),
    /// The system has to allow it before it says what there is.
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    MacAskScreen,
}

impl CaptureTarget {
    pub(crate) fn kind(&self) -> VideoKind {
        match self {
            #[cfg(target_os = "windows")]
            Self::Camera(_) => VideoKind::Camera,
            #[cfg(target_os = "windows")]
            Self::Monitor(_) | Self::Window(_) => VideoKind::Screen,
            #[cfg(target_os = "linux")]
            Self::DesktopPortal => VideoKind::Screen,
            #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
            Self::MacScreen(_) | Self::MacAskScreen => VideoKind::Screen,
            #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
            Self::MacCamera(_) => VideoKind::Camera,
            Self::AnyCamera => VideoKind::Camera,
        }
    }
}

/// Where a choice stands in the window for choosing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tab {
    Screens,
    Programs,
    Windows,
    Cameras,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptureChoice {
    pub target: CaptureTarget,
    pub name: String,
    /// The program of a window, where it is known: its name and its process.
    pub program: Option<(String, i32)>,
    /// In pixels, where it is known.
    pub size: Option<(u32, u32)>,
    /// How many pictures a second it has at most, where it is known.
    pub fps: Option<u32>,
}

impl CaptureChoice {
    pub fn new(target: CaptureTarget, name: impl Into<String>, size: Option<(u32, u32)>) -> Self {
        Self {
            target,
            name: name.into(),
            program: None,
            size,
            fps: None,
        }
    }

    pub(crate) fn tab(&self) -> Tab {
        match &self.target {
            #[cfg(target_os = "windows")]
            CaptureTarget::Window(_) => Tab::Windows,
            #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
            CaptureTarget::MacScreen(bridge_voice::video::macos::Which::Window(_)) => Tab::Windows,
            #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
            CaptureTarget::MacScreen(bridge_voice::video::macos::Which::App(_)) => Tab::Programs,
            other if other.kind() == VideoKind::Camera => Tab::Cameras,
            _ => Tab::Screens,
        }
    }

    /// Whether a part of it can be shared.
    pub(crate) fn whole_screen(&self) -> bool {
        #[cfg(target_os = "windows")]
        return matches!(self.target, CaptureTarget::Monitor(_));
        #[cfg(not(target_os = "windows"))]
        self.leaves_out()
    }

    /// Whether Bridge and the notes of the system can be left out of it.
    pub(crate) fn leaves_out(&self) -> bool {
        #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
        return matches!(
            self.target,
            CaptureTarget::MacScreen(bridge_voice::video::macos::Which::Display(_))
        );
        #[cfg(not(all(target_os = "macos", feature = "macos-vp8")))]
        false
    }

    pub(crate) fn has(&self) -> size::Has {
        size::Has {
            size: self.size,
            fps: self.fps,
        }
    }
}

/// How something is shared. It is remembered on this computer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct How {
    pub screen: Size,
    pub camera: Size,
    /// Of a whole screen: leave out Bridge itself, and the notes of the system.
    pub without_us: bool,
    pub without_notices: bool,
    /// Whether this person sees their own camera as in a mirror. The others never do.
    pub mirror: bool,
    /// Whether size, rate and bandwidth are set one by one.
    pub advanced: bool,
    /// Which groups of them are shut, one bit each.
    pub shut: u8,
    /// A profile of their own, for screens.
    pub mine: Option<Size>,
}

impl Default for How {
    fn default() -> Self {
        Self {
            screen: Size::new(1080, 15),
            camera: Size::new(540, 30),
            without_us: true,
            without_notices: true,
            mirror: true,
            advanced: false,
            shut: 0,
            mine: None,
        }
    }
}

impl How {
    pub(crate) fn size(&self, kind: VideoKind) -> Size {
        match kind {
            VideoKind::Camera => self.camera,
            VideoKind::Screen => self.screen,
        }
    }

    pub(crate) fn kept(&self) -> serde_json::Value {
        let size = |size: Size| serde_json::json!([size.high, size.fps, size.kbps]);
        serde_json::json!({
            "screen": size(self.screen),
            "camera": size(self.camera),
            "withoutBridge": self.without_us,
            "withoutNotices": self.without_notices,
            "mirror": self.mirror,
            "advanced": self.advanced,
            "shut": self.shut,
            "mine": self.mine.map(size),
        })
    }

    /// What was kept, as far as it makes sense.
    pub(crate) fn from_kept(kept: &serde_json::Value) -> Self {
        let usual = Self::default();
        let size = |key: &str, usual: Size| {
            let one = |at: usize| kept[key][at].as_u64().and_then(|n| u32::try_from(n).ok());
            let own = |(least, most): (u32, u32)| move |n: &u32| (least..=most).contains(n);
            Size {
                high: (one(0).filter(|n| *n == size::NATIVE || own(size::OWN_HIGH)(n)))
                    .unwrap_or(usual.high),
                fps: (one(1).filter(|n| size::RATES.contains(n))).unwrap_or(usual.fps),
                kbps: one(2).filter(own(size::OWN_KBPS)),
            }
        };
        let flag = |key: &str| kept[key].as_bool().unwrap_or(true);
        Self {
            screen: size("screen", usual.screen),
            camera: size("camera", usual.camera),
            without_us: flag("withoutBridge"),
            without_notices: flag("withoutNotices"),
            mirror: flag("mirror"),
            advanced: kept["advanced"] == true,
            shut: kept["shut"].as_u64().unwrap_or(0) as u8,
            mine: kept["mine"].is_array().then(|| size("mine", usual.screen)),
        }
    }
}

/// All of a screen, across or down, as its parts are counted.
pub(crate) const PART: u16 = 10_000;

/// What is shared, and how.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Share {
    pub target: CaptureTarget,
    /// As it was called when it was chosen.
    pub name: String,
    pub how: How,
    /// Only this part of a screen, in ten thousandths: from the left, from the top, how wide, how
    /// high.
    pub part: Option<[u16; 4]>,
    /// More than this the server does not plan for it, where it says so.
    pub most_kbps: Option<u32>,
}

impl From<CaptureTarget> for Share {
    fn from(target: CaptureTarget) -> Self {
        Self {
            target,
            name: String::new(),
            how: How::default(),
            part: None,
            most_kbps: None,
        }
    }
}

/// A source whose pictures are as they were asked for, also where the system does not make them so,
/// and which says how much they may take.
struct Fitted {
    source: Box<dyn VideoSource>,
    size: Size,
    most_kbps: Option<u32>,
    /// What is left of each picture before anything else is done with it.
    part: Option<[u16; 4]>,
    /// When the next picture may be taken, while the computer asks for fewer.
    next: Option<Instant>,
}

/// How much the computer asks of what is sent now: 0 nothing, 1 the system slows it down for heat or the battery
/// is nearly empty, 2 it is critically hot. Read on a thread of its own, so a slow answer never holds a picture.
static STRAIN: AtomicU8 = AtomicU8::new(0);
static STRAIN_READING: AtomicBool = AtomicBool::new(false);
/// Seconds after `STRAIN_SINCE` that it was last read, and how often.
static STRAIN_READ: AtomicU32 = AtomicU32::new(0);
static STRAIN_TURNS: AtomicU32 = AtomicU32::new(0);
/// The battery: whether it alone is in use, and how full it is (255: not known).
static BATTERY: AtomicU8 = AtomicU8::new(255);
static DRAINING: AtomicBool = AtomicBool::new(false);
const STRAIN_EVERY: u32 = 5;
/// The battery is asked of another program on a Mac, so less often.
const BATTERY_EVERY: u32 = 12;
const LOW_BATTERY: u8 = 20;

fn strain_since() -> Instant {
    static SINCE: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    *SINCE.get_or_init(Instant::now)
}

/// What the heat and the battery ask of what is sent (D13-06-13). A warm computer that is not yet slowed down
/// asks nothing: what the person chose stays as long as it can.
fn strain_of(heat: Option<Heat>, charge: Option<u8>, draining: bool) -> u8 {
    match heat {
        Some(Heat::Critical) => 2,
        Some(Heat::Serious) => 1,
        _ if draining && charge.is_some_and(|c| c <= LOW_BATTERY) => 1,
        _ => 0,
    }
}

/// The strain now; it is read again in the background when it is older than a few seconds.
pub(crate) fn strain() -> u8 {
    let now = strain_since().elapsed().as_secs() as u32;
    let read = STRAIN_READ.load(Ordering::Relaxed);
    let first = STRAIN_TURNS.load(Ordering::Relaxed) == 0;
    if (first || now.saturating_sub(read) >= STRAIN_EVERY)
        && !STRAIN_READING.swap(true, Ordering::AcqRel)
    {
        STRAIN_READ.store(now, Ordering::Relaxed);
        let turn = STRAIN_TURNS.fetch_add(1, Ordering::Relaxed);
        let read = std::thread::Builder::new()
            .name("strain".into())
            .spawn(move || {
                if turn.is_multiple_of(BATTERY_EVERY) {
                    BATTERY.store(
                        bridge_shell::battery::charge().unwrap_or(255),
                        Ordering::Relaxed,
                    );
                    let draining = bridge_shell::battery::on_battery().unwrap_or(false);
                    DRAINING.store(draining, Ordering::Relaxed);
                }
                let charge = Some(BATTERY.load(Ordering::Relaxed)).filter(|c| *c != 255);
                let strain = strain_of(
                    bridge_shell::heat::heat(),
                    charge,
                    DRAINING.load(Ordering::Relaxed),
                );
                STRAIN.store(strain, Ordering::Relaxed);
                STRAIN_READING.store(false, Ordering::Release);
            });
        if read.is_err() {
            STRAIN_READING.store(false, Ordering::Release);
        }
    }
    STRAIN.load(Ordering::Relaxed)
}

/// Waits so that no more than `eased` pictures a second are taken from a source that gives `own`. Fewer are taken,
/// not taken and thrown away: what is taken keeps only its newest, so nothing that is sent is old.
fn pace(next: &mut Option<Instant>, own: u32, eased: u32) {
    let eased = eased.max(1);
    if eased >= own.max(1) {
        *next = None;
        return;
    }
    let now = Instant::now();
    let due = *next.get_or_insert(now);
    if let Some(wait) = due.checked_duration_since(now) {
        std::thread::sleep(wait);
    }
    *next = Some(due.max(now) + Duration::from_secs(1) / eased);
}

/// The most pictures a second that may go out under this strain.
fn eased_fps(fps: u32, strain: u8) -> u32 {
    match strain {
        0 => fps,
        1 => fps.min(30),
        _ => fps.min(15),
    }
}

fn eased_kbps(kbps: u32, strain: u8) -> u32 {
    match strain {
        0 => kbps,
        1 => kbps / 4 * 3,
        _ => kbps / 2,
    }
}

impl Fitted {
    fn cut(&self, size: (u32, u32)) -> [u32; 4] {
        let of = |part: u16, all: u32| (u64::from(part) * u64::from(all) / u64::from(PART)) as u32;
        let [x, y, w, h] = self.part.unwrap_or([0, 0, PART, PART]);
        [of(x, size.0), of(y, size.1), of(w, size.0), of(h, size.1)]
    }
}

impl VideoSource for Fitted {
    fn next_frame(&mut self) -> Option<I420Frame> {
        let (own, eased) = (self.source.fps(), self.fps());
        pace(&mut self.next, own, eased);
        let mut frame = self.source.next_frame()?;
        if self.part.is_some() {
            frame = frame.cut(self.cut((frame.width, frame.height)));
        }
        let (wide, high) = self.size.of((frame.width, frame.height));
        Some(frame.smaller(wide, high))
    }
    fn fps(&self) -> u32 {
        eased_fps(self.source.fps(), strain())
    }
    fn size(&self) -> (u32, u32) {
        let [_, _, wide, high] = self.cut(self.source.size());
        self.size.of((wide, high))
    }
    fn bitrate_kbps(&self, codec: Codec) -> Option<u32> {
        let kbps = self.size.kbps(self.size(), self.most_kbps, codec);
        Some(eased_kbps(kbps, strain()))
    }
}

#[derive(Clone, Debug, Default)]
pub struct CaptureChoices {
    pub choices: Vec<CaptureChoice>,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CaptureAction {
    Start(Share),
    Stop(VideoKind),
    /// Lets go of what is captured; the stream stays. `Start` goes on.
    Pause(VideoKind),
}

/// What really leaves this computer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Real {
    pub size: (u32, u32),
    pub fps: u32,
    pub kbps: u32,
    pub codec: Codec,
    /// How long it takes to the server and back, where that is known.
    pub round_trip: Option<std::time::Duration>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Running {
    pub share: Share,
    pub paused: bool,
    /// Once there was time to measure.
    pub real: Option<Real>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CaptureStatus {
    pub camera: bool,
    pub screen: bool,
    /// What is known about them.
    pub running: Vec<Running>,
    /// What the server plans for a camera and for a screen, in kilobits a second.
    pub most_kbps: Option<(u32, u32)>,
    /// What everybody in the room can show and this computer writes best.
    pub codec: Codec,
}

impl CaptureStatus {
    pub(crate) fn running(&self, kind: VideoKind) -> Option<&Running> {
        let mut running = self.running.iter();
        running.find(|r| r.share.target.kind() == kind)
    }

    pub(crate) fn active(&self, kind: VideoKind) -> bool {
        match kind {
            VideoKind::Camera => self.camera,
            VideoKind::Screen => self.screen,
        }
    }
}

pub(crate) fn discover() -> CaptureChoices {
    if !bridge_voice::video::VIDEO_CODEC_BUILT {
        return CaptureChoices::default();
    }
    #[cfg(target_os = "windows")]
    {
        use bridge_voice::video::windows::{list_cameras, list_screens, list_windows};
        let mut result = CaptureChoices::default();
        match list_cameras() {
            Ok(cameras) => result.choices.extend(cameras.into_iter().map(|camera| {
                CaptureChoice::new(CaptureTarget::Camera(camera.selection), camera.name, None)
            })),
            Err(error) => result.errors.push(error),
        }
        match list_screens() {
            Ok(screens) => result.choices.extend(screens.into_iter().map(|screen| {
                let target = CaptureTarget::Monitor(screen.selection);
                CaptureChoice::new(target, screen.name, Some(screen.size))
            })),
            Err(error) => result.errors.push(error),
        }
        match list_windows() {
            Ok(windows) => result.choices.extend(windows.into_iter().map(|window| {
                let target = CaptureTarget::Window(window.selection);
                CaptureChoice::new(target, window.title, Some(window.size))
            })),
            Err(error) => result.errors.push(error),
        }
        result
    }
    #[cfg(target_os = "linux")]
    {
        use crate::i18n::{Msg, t};
        // The desktop asks which one, and whether.
        let camera = bridge_voice::video::portal::camera_present()
            .then(|| CaptureChoice::new(CaptureTarget::AnyCamera, t(Msg::SystemCamera), None));
        let screen = CaptureChoice::new(CaptureTarget::DesktopPortal, t(Msg::ScreenPick), None);
        CaptureChoices {
            choices: camera.into_iter().chain([screen]).collect(),
            errors: vec![],
        }
    }
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    return mac::discover();
    #[cfg(not(any(
        target_os = "linux",
        target_os = "windows",
        all(target_os = "macos", feature = "macos-vp8")
    )))]
    CaptureChoices::default()
}

/// One small picture of each of these, where this system can take them.
fn stills(targets: &[CaptureTarget]) -> Vec<Option<I420Frame>> {
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    return mac::stills(targets);
    #[cfg(not(all(target_os = "macos", feature = "macos-vp8")))]
    vec![None; targets.len()]
}

/// Whether a window says that it is not to be captured, where this system tells.
fn guarded(target: &CaptureTarget) -> bool {
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    if let CaptureTarget::MacScreen(which) = target {
        return bridge_voice::video::macos::guarded(*which);
    }
    let _ = target;
    false
}

/// The sign of a program, where this system gives it.
fn sign(pid: i32) -> Option<std::sync::Arc<gpui::RenderImage>> {
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    return mac::sign(pid);
    #[cfg(not(all(target_os = "macos", feature = "macos-vp8")))]
    {
        let _ = pid;
        None
    }
}

pub(crate) fn open(
    share: Share,
    cancelled: impl Fn() -> bool,
) -> Result<Box<dyn VideoSource>, String> {
    if cancelled() {
        return Err("capture cancelled".into());
    }
    let (size, most_kbps) = (share.how.size(share.target.kind()), share.most_kbps);
    // A Mac gives only this part to begin with.
    let part = share.part.filter(|_| !cfg!(target_os = "macos"));
    let source = open_as_asked(share, cancelled)?;
    Ok(Box::new(Fitted {
        source,
        size,
        most_kbps,
        part,
        next: None,
    }))
}

/// Where Windows does not let this program use the camera, where it is allowed.
#[cfg(target_os = "windows")]
fn camera_said(error: String) -> String {
    if error == bridge_voice::video::CAMERA_NOT_ALLOWED {
        crate::i18n::t(crate::i18n::Msg::CameraNotAllowedWindows).to_string()
    } else {
        error
    }
}

fn open_as_asked(
    share: Share,
    cancelled: impl Fn() -> bool,
) -> Result<Box<dyn VideoSource>, String> {
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    let (fps, target) = (share.how.size(share.target.kind()).fps, share.target);
    #[cfg(target_os = "windows")]
    {
        use bridge_voice::video::windows::{MfCameraSource, WgcSource, list_cameras};
        // Nothing is asked here that somebody could take long to answer.
        let _ = cancelled;
        match target {
            CaptureTarget::AnyCamera => {
                let first = list_cameras()?.into_iter().next();
                let first = first.ok_or(crate::i18n::t(crate::i18n::Msg::NoCamera))?;
                Ok(Box::new(
                    MfCameraSource::open_selected(&first.selection, fps).map_err(camera_said)?,
                ))
            }
            CaptureTarget::Camera(id) => Ok(Box::new(
                MfCameraSource::open_selected(&id, fps).map_err(camera_said)?,
            )),
            CaptureTarget::Monitor(id) => Ok(Box::new(WgcSource::monitor(&id, fps)?)),
            CaptureTarget::Window(id) => Ok(Box::new(WgcSource::window(&id, fps)?)),
        }
    }
    #[cfg(target_os = "linux")]
    {
        use bridge_voice::video::{
            pipewire::PipeWireSource,
            portal::{PortalSession, SourceTypes, camera_until},
        };
        match target {
            CaptureTarget::AnyCamera => {
                let camera = camera_until(&cancelled).map_err(|error| {
                    if error.camera_not_allowed() {
                        crate::i18n::t(crate::i18n::Msg::CameraNotAllowedLinux).to_string()
                    } else {
                        error.to_string()
                    }
                })?;
                let source = PipeWireSource::open(camera, fps, "Camera");
                Ok(Box::new(source.map_err(|error| error.to_string())?))
            }
            CaptureTarget::DesktopPortal => {
                let portal = PortalSession::start_until(SourceTypes::Any, &cancelled)
                    .map_err(|error| error.to_string())?;
                if cancelled() {
                    return Err("capture cancelled".into());
                }
                let node = portal.target().map_err(|error| error.to_string())?;
                let source =
                    PipeWireSource::open(node, fps, "Screen").map_err(|error| error.to_string())?;
                Ok(Box::new(PortalSource { source, portal }))
            }
        }
    }
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    return mac::open(share, cancelled);
    #[cfg(not(any(
        target_os = "linux",
        target_os = "windows",
        all(target_os = "macos", feature = "macos-vp8")
    )))]
    {
        let _ = cancelled;
        match share.target {
            CaptureTarget::AnyCamera => Err(crate::i18n::t(crate::i18n::Msg::NoCamera).into()),
        }
    }
}

#[cfg(target_os = "linux")]
struct PortalSource {
    source: bridge_voice::video::pipewire::PipeWireSource,
    portal: bridge_voice::video::portal::PortalSession,
}

#[cfg(target_os = "linux")]
impl VideoSource for PortalSource {
    fn next_frame(&mut self) -> Option<bridge_voice::video::I420Frame> {
        if self.portal.is_closed() {
            return None;
        }
        let frame = self.source.next_frame()?;
        (!self.portal.is_closed()).then_some(frame)
    }
    fn fps(&self) -> u32 {
        self.source.fps()
    }
    fn size(&self) -> (u32, u32) {
        self.source.size()
    }
}
#[cfg(all(target_os = "macos", feature = "macos-vp8"))]
mod mac {
    use std::time::Duration;

    use bridge_voice::video::{
        I420Frame, VideoSource,
        macos::{self, Allowed, GONE, MacSource, Screen, Which, Wish},
    };

    use super::{CaptureChoice, CaptureChoices, CaptureTarget, PART, Share};
    use crate::i18n::{Msg, t, tf};

    /// Small pictures while somebody chooses, and the signs of programs.
    const SMALL: (u32, u32) = (200, 320);
    const SIGN: u32 = 64;

    pub(super) fn discover() -> CaptureChoices {
        let cameras = macos::list_cameras().into_iter();
        let mut choices: Vec<_> = cameras
            .map(|camera| {
                let target = CaptureTarget::MacCamera(camera.id);
                let mut choice = CaptureChoice::new(target, camera.name, camera.size);
                choice.fps = camera.fps;
                choice
            })
            .collect();
        // Whoever only wants the camera is not asked about the screen.
        if !macos::screen_allowed() {
            choices.push(CaptureChoice::new(
                CaptureTarget::MacAskScreen,
                t(Msg::ScreenPick),
                None,
            ));
            return CaptureChoices {
                choices,
                errors: vec![],
            };
        }
        let (screens, errors) = match macos::list_screens() {
            Ok(screens) => (screens, vec![]),
            Err(why) => (vec![], vec![said(why)]),
        };
        choices.extend(named(screens));
        CaptureChoices { choices, errors }
    }

    /// Screens by number, windows by their title, and every program that has one.
    pub(super) fn named(screens: Vec<Screen>) -> Vec<CaptureChoice> {
        let (mut number, mut programs) = (0, Vec::<CaptureChoice>::new());
        let mut choices = vec![];
        for screen in screens {
            let program = (screen.program, screen.pid);
            let name = match screen.which {
                Which::Display(_) => {
                    number += 1;
                    tf(Msg::ScreenNumber, &[("n", &number.to_string())])
                }
                _ => screen.title,
            };
            let window = !matches!(screen.which, Which::Display(_));
            let target = CaptureTarget::MacScreen(screen.which);
            let mut choice = CaptureChoice::new(target, name, Some(screen.size));
            choice.fps = screen.fps;
            if window {
                let target = CaptureTarget::MacScreen(Which::App(program.1));
                if !programs.iter().any(|p| p.target == target) {
                    let mut whole = CaptureChoice::new(target, program.0.clone(), None);
                    whole.fps = screen.fps;
                    whole.program = Some(program.clone());
                    programs.push(whole);
                }
                choice.program = Some(program);
            }
            choices.push(choice);
        }
        choices.extend(programs);
        choices
    }

    pub(super) fn stills(targets: &[CaptureTarget]) -> Vec<Option<I420Frame>> {
        let wish = |target: &CaptureTarget| match target {
            CaptureTarget::MacScreen(which) => Some(Wish::new(*which, SMALL, 1)),
            _ => None,
        };
        let wishes: Vec<_> = targets.iter().map(wish).collect();
        let some: Vec<_> = wishes.iter().flatten().copied().collect();
        let taken = if some.is_empty() || !macos::screen_allowed() {
            vec![]
        } else {
            macos::stills(&some).unwrap_or_default()
        };
        let mut taken = taken.into_iter();
        let one = |wish: Option<Wish>| wish.and_then(|_| taken.next().flatten());
        wishes.into_iter().map(one).collect()
    }

    pub(super) fn sign(pid: i32) -> Option<std::sync::Arc<gpui::RenderImage>> {
        let sign = image::RgbaImage::from_raw(SIGN, SIGN, macos::icon(pid, SIGN)?)?;
        let sign = gpui::RenderImage::new(vec![image::Frame::new(sign)]);
        Some(std::sync::Arc::new(sign))
    }

    fn said(why: String) -> String {
        match why.as_str() {
            GONE => t(Msg::CaptureGone).into(),
            _ => tf(Msg::CaptureFailed, &[("why", &why)]),
        }
    }

    pub(super) fn open(
        share: Share,
        cancelled: impl Fn() -> bool,
    ) -> Result<Box<dyn VideoSource>, String> {
        let size = share.how.size(share.target.kind());
        let source = match share.target.clone() {
            CaptureTarget::MacAskScreen => {
                macos::ask_screen();
                return Err(t(Msg::ScreenNotAllowed).into());
            }
            CaptureTarget::MacScreen(which) => {
                if !macos::screen_allowed() {
                    return Err(t(Msg::ScreenNotAllowed).into());
                }
                MacSource::screen(&Wish {
                    part: share
                        .part
                        .map(|part| part.map(|n| f64::from(n) / f64::from(PART))),
                    without_us: share.how.without_us,
                    without_notices: share.how.without_notices,
                    ..Wish::new(which, size.most(), size.fps)
                })
            }
            CaptureTarget::AnyCamera | CaptureTarget::MacCamera(_) => {
                if macos::list_cameras().is_empty() {
                    return Err(t(Msg::NoCamera).into());
                }
                if macos::camera_allowed() == Allowed::NotAsked {
                    macos::ask_camera();
                }
                while macos::camera_allowed() == Allowed::NotAsked {
                    if cancelled() {
                        return Err("capture cancelled".into());
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                if macos::camera_allowed() != Allowed::Yes {
                    return Err(t(Msg::CameraNotAllowed).into());
                }
                let id = match &share.target {
                    CaptureTarget::MacCamera(id) => Some(id.as_str()),
                    _ => None,
                };
                MacSource::camera(id, size.most().0, size.fps)
            }
        };
        let source = source.map_err(said)?;
        // Dropping it ends the capture.
        if cancelled() {
            return Err("capture cancelled".into());
        }
        Ok(Box::new(source))
    }

    #[cfg(test)]
    mod tests {
        use super::super::Tab;
        use super::*;

        #[test]
        fn screens_have_numbers_and_every_program_is_there_once() {
            let one = |which, title: &str, program: &str, pid| Screen {
                which,
                title: title.into(),
                program: program.into(),
                pid,
                size: (800, 600),
                fps: Some(60),
            };
            let list = named(vec![
                one(Which::Display(7), "", "", 0),
                one(Which::Display(9), "", "", 0),
                one(Which::Window(3), "Plan", "Notes", 40),
                one(Which::Window(4), "List", "Notes", 40),
                one(Which::Window(5), "Sky", "Paint", 41),
            ]);
            let of = |tab| -> Vec<_> {
                let list = list.iter().filter(|c| c.tab() == tab);
                list.map(|c| c.name.as_str()).collect()
            };
            let screen = |n: &str| tf(Msg::ScreenNumber, &[("n", n)]);
            assert_eq!(of(Tab::Screens), [screen("1"), screen("2")]);
            assert_eq!(of(Tab::Windows), ["Plan", "List", "Sky"]);
            assert_eq!(of(Tab::Programs), ["Notes", "Paint"]);
            assert!(list[1].whole_screen() && !list[2].whole_screen());
            assert_eq!(list[2].program, Some(("Notes".into(), 40)));
        }

        #[test]
        fn nothing_is_opened_for_a_window_that_is_not_there() {
            let gone = CaptureTarget::MacScreen(Which::Window(u32::MAX));
            let why = open(gone.into(), || false).err().expect("no such window");
            // Where the system does not let this program look, it says that instead.
            assert!(
                [t(Msg::CaptureGone), t(Msg::ScreenNotAllowed)].contains(&why.as_str()),
                "{why}"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_is_never_made_larger_and_never_costs_more_than_planned() {
        let size = Size::new;
        assert_eq!(size(1080, 15).of((3420, 2224)), (1660, 1080));
        assert_eq!(size(2160, 15).of((801, 601)), (800, 600));
        assert_eq!(size(1080, 15).kbps((1920, 1080), None, Codec::Vp8), 1492);
        assert_eq!(size(2160, 60).kbps((3840, 2160), None, Codec::Vp8), 2500);
        assert_eq!(size(360, 15).kbps((200, 100), None, Codec::Vp8), 300);
    }

    /// Every point says where it was.
    struct Marked;

    impl VideoSource for Marked {
        fn next_frame(&mut self) -> Option<I420Frame> {
            let mut frame = I420Frame::blank(400, 200);
            for (at, y) in frame.y_mut().iter_mut().enumerate() {
                let (x, row) = (at % 400, at / 400);
                *y = if (200..400).contains(&x) && row < 100 {
                    200
                } else {
                    20
                };
            }
            Some(frame)
        }
        fn fps(&self) -> u32 {
            30
        }
        fn size(&self) -> (u32, u32) {
            (400, 200)
        }
    }

    #[test]
    fn nothing_outside_the_part_is_in_a_picture_also_where_it_is_made_smaller() {
        for high in [size::NATIVE, 50, 34] {
            let mut source = Fitted {
                source: Box::new(Marked),
                size: Size::new(high, 30),
                most_kbps: None,
                part: Some([PART / 2, 0, PART / 2, PART / 2]),
                next: None,
            };
            let frame = source.next_frame().unwrap();
            assert_eq!((frame.width, frame.height), source.size());
            assert!(frame.y().iter().all(|y| *y == 200), "{high}");
        }
    }

    #[test]
    fn heat_and_an_emptying_battery_ease_what_is_sent_and_nothing_else_does() {
        assert_eq!(strain_of(None, None, false), 0);
        assert_eq!(strain_of(Some(Heat::Usual), Some(90), true), 0);
        // Warm, but not yet slowed down: what was chosen stays.
        assert_eq!(strain_of(Some(Heat::Fair), Some(10), false), 0);
        assert_eq!(strain_of(Some(Heat::Serious), None, false), 1);
        assert_eq!(strain_of(Some(Heat::Critical), Some(100), false), 2);
        assert_eq!(strain_of(None, Some(LOW_BATTERY), true), 1);
        assert_eq!(strain_of(None, Some(LOW_BATTERY + 1), true), 0);
        // Plugged in, a low battery is filling.
        assert_eq!(strain_of(None, Some(5), false), 0);
        assert_eq!(
            (eased_fps(60, 0), eased_fps(60, 1), eased_fps(60, 2)),
            (60, 30, 15)
        );
        assert_eq!((eased_fps(10, 1), eased_fps(10, 2)), (10, 10));
        assert_eq!(
            (
                eased_kbps(4000, 0),
                eased_kbps(4000, 1),
                eased_kbps(4000, 2)
            ),
            (4000, 3000, 2000)
        );
    }

    #[test]
    fn under_strain_fewer_pictures_are_taken_and_otherwise_none_is_held_back() {
        let mut next = None;
        let started = Instant::now();
        for _ in 0..4 {
            pace(&mut next, 60, 60);
        }
        assert!(started.elapsed() < Duration::from_millis(20));
        assert_eq!(next, None);
        let started = Instant::now();
        for _ in 0..4 {
            pace(&mut next, 60, 20);
        }
        // Three gaps of a twentieth of a second.
        assert!(
            started.elapsed() >= Duration::from_millis(149),
            "{:?}",
            started.elapsed()
        );
        // When the strain passes, the next picture is taken at once.
        let started = Instant::now();
        pace(&mut next, 60, 60);
        assert!(started.elapsed() < Duration::from_millis(20));
    }

    #[test]
    fn what_is_remembered_makes_sense_or_is_the_usual() {
        let screen = Size {
            kbps: Some(8000),
            ..Size::new(1200, 60)
        };
        let how = How {
            screen,
            without_us: false,
            advanced: true,
            shut: 2,
            mine: Some(Size::new(2160, 120)),
            ..How::default()
        };
        assert_eq!(How::from_kept(&how.kept()), how);
        let odd = serde_json::json!({ "screen": [99999, 7], "camera": "x", "mirror": 3 });
        assert_eq!(How::from_kept(&odd), How::default());
        assert_eq!(How::from_kept(&serde_json::Value::Null), How::default());
    }
}
