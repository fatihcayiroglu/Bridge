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
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    return mac::discover();
    #[cfg(not(any(
        target_os = "linux",
        target_os = "windows",
        all(target_os = "macos", feature = "macos-vp8")
    )))]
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
    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    return mac::open(target, cancelled);
    #[cfg(not(any(
        target_os = "linux",
        target_os = "windows",
        all(target_os = "macos", feature = "macos-vp8")
    )))]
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
#[cfg(all(target_os = "macos", feature = "macos-vp8"))]
mod mac {
    use std::time::Duration;

    use bridge_voice::video::{
        VideoSource,
        macos::{self, Allowed, GONE, MacSource, Screen, Which},
    };

    use super::{CaptureChoice, CaptureChoices, CaptureTarget};
    use crate::i18n::{Msg, t, tf};

    /// The server takes screens at no more than 15 pictures a second.
    const SCREEN: ((u32, u32), u32) = ((1920, 1080), 15);
    const CAMERA: (u32, u32) = (540, 30);

    pub(super) fn discover() -> CaptureChoices {
        let cameras = macos::list_cameras().into_iter();
        let mut choices: Vec<_> = cameras
            .map(|camera| CaptureChoice {
                name: camera.name,
                target: CaptureTarget::MacCamera(camera.id),
            })
            .collect();
        // Whoever only wants the camera is not asked about the screen.
        if !macos::screen_allowed() {
            choices.push(CaptureChoice {
                name: t(Msg::ScreenPick).into(),
                target: CaptureTarget::MacAskScreen,
            });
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

    /// Screens by number, windows by their title and program.
    pub(super) fn named(screens: Vec<Screen>) -> Vec<CaptureChoice> {
        let mut number = 0;
        let screens = screens.into_iter().map(|screen| {
            let name = match screen.which {
                Which::Display(_) => {
                    number += 1;
                    tf(Msg::ScreenNumber, &[("n", &number.to_string())])
                }
                // Many programs say their own name in the title.
                Which::Window(_) if screen.title.contains(&screen.program) => screen.title,
                Which::Window(_) => format!("{} · {}", screen.program, screen.title),
            };
            CaptureChoice {
                name: format!("{name} ({}×{})", screen.size.0, screen.size.1),
                target: CaptureTarget::MacScreen(screen.which),
            }
        });
        screens.collect()
    }

    fn said(why: String) -> String {
        match why.as_str() {
            GONE => t(Msg::CaptureGone).into(),
            _ => tf(Msg::CaptureFailed, &[("why", &why)]),
        }
    }

    pub(super) fn open(
        target: CaptureTarget,
        cancelled: impl Fn() -> bool,
    ) -> Result<Box<dyn VideoSource>, String> {
        let source = match target {
            CaptureTarget::MacAskScreen => {
                macos::ask_screen();
                return Err(t(Msg::ScreenNotAllowed).into());
            }
            CaptureTarget::MacScreen(which) => {
                if !macos::screen_allowed() {
                    return Err(t(Msg::ScreenNotAllowed).into());
                }
                MacSource::screen(which, SCREEN.0, SCREEN.1)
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
                let id = match &target {
                    CaptureTarget::MacCamera(id) => Some(id.as_str()),
                    _ => None,
                };
                MacSource::camera(id, CAMERA.0, CAMERA.1)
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
        use super::*;

        #[test]
        fn screens_have_numbers_and_windows_the_name_of_their_program() {
            let one = |which, title: &str, program: &str| Screen {
                which,
                title: title.into(),
                program: program.into(),
                size: (800, 600),
            };
            let list = named(vec![
                one(Which::Display(7), "", ""),
                one(Which::Display(9), "", ""),
                one(Which::Window(3), "Plan", "Notes"),
                one(Which::Window(4), "Alone", ""),
                one(Which::Window(5), "Paint – sky", "Paint"),
            ]);
            let names: Vec<_> = list.iter().map(|c| c.name.as_str()).collect();
            let screen = |n: &str| tf(Msg::ScreenNumber, &[("n", n)]) + " (800×600)";
            assert_eq!(
                names,
                [
                    screen("1").as_str(),
                    screen("2").as_str(),
                    "Notes · Plan (800×600)",
                    "Alone (800×600)",
                    "Paint – sky (800×600)",
                ]
            );
            assert_eq!(list[1].target, CaptureTarget::MacScreen(Which::Display(9)));
        }

        #[test]
        fn nothing_is_opened_for_a_window_that_is_not_there() {
            let gone = CaptureTarget::MacScreen(Which::Window(u32::MAX));
            let why = open(gone, || false).err().expect("no such window");
            // Where the system does not let this program look, it says that instead.
            assert!(
                [t(Msg::CaptureGone), t(Msg::ScreenNotAllowed)].contains(&why.as_str()),
                "{why}"
            );
        }
    }
}
