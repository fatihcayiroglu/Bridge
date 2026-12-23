//! Capture choices are refreshed from the OS and opened only after an explicit
//! share action. The selected target is revalidated by the capture backend.

use bridge_voice::video::{VideoKind, VideoSource};

#[derive(Clone, Debug, PartialEq, Eq)]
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
            Self::AnyCamera => VideoKind::Camera,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptureChoice {
    pub target: CaptureTarget,
    pub name: String,
}

#[derive(Clone, Debug, Default)]
pub struct CaptureChoices {
    pub choices: Vec<CaptureChoice>,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CaptureAction {
    Start(CaptureTarget),
    Stop(VideoKind),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CaptureStatus {
    pub camera: bool,
    pub screen: bool,
}

impl CaptureStatus {
    pub(crate) fn active(self, kind: VideoKind) -> bool {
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
            Ok(cameras) => result
                .choices
                .extend(cameras.into_iter().map(|camera| CaptureChoice {
                    name: camera.name,
                    target: CaptureTarget::Camera(camera.selection),
                })),
            Err(error) => result.errors.push(error),
        }
        match list_screens() {
            Ok(screens) => result
                .choices
                .extend(screens.into_iter().map(|screen| CaptureChoice {
                    name: format!(
                        "{} ({}×{}){}",
                        screen.name,
                        screen.size.0,
                        screen.size.1,
                        if screen.primary { " · birincil" } else { "" }
                    ),
                    target: CaptureTarget::Monitor(screen.selection),
                })),
            Err(error) => result.errors.push(error),
        }
        match list_windows() {
            Ok(windows) => result
                .choices
                .extend(windows.into_iter().map(|window| CaptureChoice {
                    name: format!("{} ({}×{})", window.title, window.size.0, window.size.1),
                    target: CaptureTarget::Window(window.selection),
                })),
            Err(error) => result.errors.push(error),
        }
        result
    }
    #[cfg(target_os = "linux")]
    {
        use crate::i18n::{Msg, t};
        // The desktop asks which one, and whether.
        let camera = bridge_voice::video::portal::camera_present().then_some(CaptureChoice {
            target: CaptureTarget::AnyCamera,
            name: t(Msg::SystemCamera).into(),
        });
        let screen = CaptureChoice {
            target: CaptureTarget::DesktopPortal,
            name: t(Msg::ScreenPick).into(),
        };
        CaptureChoices {
            choices: camera.into_iter().chain([screen]).collect(),
            errors: vec![],
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    CaptureChoices::default()
}

pub(crate) fn open(
    target: CaptureTarget,
    cancelled: impl Fn() -> bool,
) -> Result<Box<dyn VideoSource>, String> {
    if cancelled() {
        return Err("capture cancelled".into());
    }
    #[cfg(target_os = "windows")]
    {
        use bridge_voice::video::windows::{MfCameraSource, WgcSource, list_cameras};
        match target {
            CaptureTarget::AnyCamera => {
                let first = list_cameras()?.into_iter().next();
                let first = first.ok_or(crate::i18n::t(crate::i18n::Msg::NoCamera))?;
                Ok(Box::new(MfCameraSource::open_selected(
                    &first.selection,
                    30,
                )?))
            }
            CaptureTarget::Camera(id) => Ok(Box::new(MfCameraSource::open_selected(&id, 30)?)),
            CaptureTarget::Monitor(id) => Ok(Box::new(WgcSource::monitor(&id, 15)?)),
            CaptureTarget::Window(id) => Ok(Box::new(WgcSource::window(&id, 15)?)),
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
                let camera = camera_until(&cancelled).map_err(|error| error.to_string())?;
                let source = PipeWireSource::open(camera, 30, "Camera");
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
                    PipeWireSource::open(node, 15, "Screen").map_err(|error| error.to_string())?;
                Ok(Box::new(PortalSource { source, portal }))
            }
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    match target {
        CaptureTarget::AnyCamera => Err(crate::i18n::t(crate::i18n::Msg::NoCamera).into()),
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
