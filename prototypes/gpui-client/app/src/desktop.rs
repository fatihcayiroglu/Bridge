//! Main-window placement wired to GPUI: the pure persistence logic lives in
//! [`bridge_shell::window_state`]; this module converts between GPUI's display/window types and
//! the shell's logical-pixel [`Rect`] model, and owns the `window-state.json` file in the data
//! directory.
//!
//! All coordinates are logical pixels in the global desktop space, matching GPUI
//! `Bounds<Pixels>`. GPUI does not expose the work area (task bar, dock, menu bar) separately, so
//! the full display bounds are used; [`bridge_shell::window_state::fit`] still keeps the title
//! strip reachable and clamps the size.

use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::i18n::Msg;
use bridge_shell::shortcuts::Platform;
use bridge_shell::tray::{self, CloseAction, MenuId, TrayEvent};
use bridge_shell::window_state::{self, Display, Placement, Rect, WindowState};
use gpui::{App, Bounds, Pixels, Window, WindowBounds, point, px, size};

/// Stable, persistable identifier for a GPUI display: its UUID when the platform provides one,
/// else the per-session numeric id (which the shell can only match within the same run).
pub fn display_id(display: &dyn gpui::PlatformDisplay) -> String {
    display
        .uuid()
        .map(|uuid| uuid.to_string())
        .unwrap_or_else(|_| format!("display-{}", u32::from(display.id())))
}

/// A connected GPUI display in the shell's model.
pub fn shell_display(display: &dyn gpui::PlatformDisplay, primary: bool) -> Display {
    Display {
        id: display_id(display),
        work_area: rect_from_bounds(display.bounds()),
        primary,
    }
}

/// Every connected display, marking the platform's primary one.
pub fn shell_displays(app: &App) -> Vec<Display> {
    let primary = app.primary_display().map(|display| display.id());
    app.displays()
        .iter()
        .map(|display| {
            let is_primary = primary.is_some_and(|id| id == display.id());
            shell_display(display.as_ref(), is_primary)
        })
        .collect()
}

/// How long a placement that could not be written waits.
const ASK_AGAIN: Duration = Duration::from_secs(30);

fn round_i32(value: f32) -> i32 {
    // Saturating cast: absurd display/window coordinates must not wrap.
    value.round().clamp(i32::MIN as f32, i32::MAX as f32) as i32
}

fn round_u32(value: f32) -> u32 {
    value.round().clamp(0.0, u32::MAX as f32) as u32
}

/// GPUI bounds as the persisted rectangle.
pub fn rect_from_bounds(bounds: Bounds<Pixels>) -> Rect {
    Rect::new(
        round_i32(f32::from(bounds.origin.x)),
        round_i32(f32::from(bounds.origin.y)),
        round_u32(f32::from(bounds.size.width)),
        round_u32(f32::from(bounds.size.height)),
    )
}

/// The persisted rectangle as GPUI bounds.
pub fn bounds_from_rect(rect: Rect) -> Bounds<Pixels> {
    Bounds::new(
        point(px(rect.x as f32), px(rect.y as f32)),
        size(px(rect.width as f32), px(rect.height as f32)),
    )
}

/// How to open the window: maximized when the saved placement says so, with the saved bounds as
/// the restore size either way.
pub fn window_bounds_for(placement: &Placement) -> WindowBounds {
    let bounds = bounds_from_rect(placement.bounds);
    if placement.maximized {
        WindowBounds::Maximized(bounds)
    } else {
        WindowBounds::Windowed(bounds)
    }
}

/// Resolve the persisted display identifier to the current platform display.
pub fn display_for(app: &App, placement: &Placement) -> Option<gpui::DisplayId> {
    let target = placement.display.as_deref()?;
    app.displays()
        .iter()
        .find(|display| display_id(display.as_ref()) == target)
        .map(|display| display.id())
}

#[cfg(any(windows, unix))]
fn labels() -> tray::Labels {
    let t = |msg| crate::i18n::t(msg).to_string();
    tray::Labels {
        open: t(Msg::TrayOpen),
        quit: t(Msg::TrayQuit),
        unread_tooltip: t(Msg::TrayUnread),
        ..tray::Labels::english()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    None,
    Restore,
    Quit,
}

fn pending_action(events: impl IntoIterator<Item = TrayEvent>, restore: bool) -> TrayAction {
    let mut action = if restore {
        TrayAction::Restore
    } else {
        TrayAction::None
    };
    for event in events {
        match event {
            TrayEvent::Menu(MenuId::Quit, _) => return TrayAction::Quit,
            TrayEvent::Activate | TrayEvent::Menu(MenuId::Open, _) => action = TrayAction::Restore,
            _ => {}
        }
    }
    action
}

fn hide_if_recoverable(
    platform: Platform,
    available: bool,
    quitting: bool,
    hide: impl FnOnce() -> bool,
) -> bool {
    match tray::close_action(platform, available, quitting, false) {
        CloseAction::Close => false,
        CloseAction::Hide | CloseAction::HideWithNotice => hide(),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
type SniStart = std::sync::mpsc::Receiver<Result<tray::sni::SniBackend, String>>;

#[derive(Debug)]
enum TrayBackend {
    #[cfg(any(windows, target_os = "macos"))]
    Native(tray::native::NativeTray),
    #[cfg(all(unix, not(target_os = "macos")))]
    Starting(SniStart, std::sync::mpsc::Receiver<TrayEvent>),
    #[cfg(all(unix, not(target_os = "macos")))]
    Sni(tray::sni::SniBackend, std::sync::mpsc::Receiver<TrayEvent>),
}

/// Owns the tray for as long as the main window and its network session live.
#[derive(Debug)]
pub struct DesktopTray {
    backend: Option<TrayBackend>,
    unread: u32,
    hidden: bool,
    quitting: bool,
}

impl DesktopTray {
    pub fn start() -> Self {
        Self {
            backend: Self::start_backend(),
            unread: 0,
            hidden: false,
            quitting: false,
        }
    }

    fn start_backend() -> Option<TrayBackend> {
        #[cfg(any(windows, unix))]
        let model = tray::TrayModel::lifecycle(labels(), Platform::current());
        #[cfg(any(windows, unix))]
        let icon = tray::Rgba::bridge_icon();
        #[cfg(any(windows, target_os = "macos"))]
        {
            match tray::native::NativeTray::new(model, icon) {
                Ok(backend) => Some(TrayBackend::Native(backend)),
                Err(error) => {
                    eprintln!("Bridge tray unavailable: {error}");
                    None
                }
            }
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let (send_events, events) = std::sync::mpsc::channel();
            let (send_start, start) = std::sync::mpsc::channel();
            std::thread::Builder::new()
                .name("bridge-tray-start".into())
                .spawn(move || {
                    let backend = tray::sni::SniBackend::spawn(model, icon, send_events)
                        .map_err(|error| error.to_string());
                    let _ = send_start.send(backend);
                })
                .ok()?;
            Some(TrayBackend::Starting(start, events))
        }
        #[cfg(not(any(windows, unix)))]
        None
    }

    fn can_restore_hidden_window(&self) -> bool {
        #[cfg(windows)]
        if let Some(TrayBackend::Native(backend)) = &self.backend {
            return backend.is_available();
        }
        // GPUI does not yet provide reversible tray hiding on its Unix window backends.
        false
    }

    pub fn hide(&mut self, window: &Window) -> bool {
        if hide_if_recoverable(
            Platform::current(),
            self.can_restore_hidden_window(),
            self.quitting,
            || window.hide_to_tray(),
        ) {
            self.hidden = true;
            return true;
        }
        false
    }

    pub fn is_hidden(&self) -> bool {
        self.hidden
    }

    pub fn restore(&mut self, window: &Window) {
        self.hidden = false;
        window.restore_from_tray();
    }

    pub fn shutdown(&mut self) {
        self.quitting = true;
        self.backend = None;
    }

    fn set_unread(&mut self, unread: u32) {
        if self.unread == unread {
            return;
        }
        match self.backend.as_mut() {
            #[cfg(any(windows, target_os = "macos"))]
            Some(TrayBackend::Native(backend)) => {
                if let Err(error) = backend.update(|model| model.unread = unread) {
                    eprintln!("Bridge tray update failed: {error}");
                    self.backend = None;
                }
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            Some(TrayBackend::Sni(backend, _)) => {
                if !backend.update(|model| model.unread = unread) {
                    self.backend = None;
                }
            }
            _ => return,
        }
        self.unread = unread;
    }

    pub fn poll(&mut self, unread: u32, activate: bool) -> TrayAction {
        #[cfg(all(unix, not(target_os = "macos")))]
        if matches!(self.backend, Some(TrayBackend::Starting(..)))
            && let Some(TrayBackend::Starting(start, events)) = self.backend.take()
        {
            use std::sync::mpsc::TryRecvError;
            self.backend = match start.try_recv() {
                Ok(Ok(backend)) => Some(TrayBackend::Sni(backend, events)),
                Ok(Err(error)) => {
                    eprintln!("Bridge tray unavailable: {error}");
                    None
                }
                Err(TryRecvError::Empty) => Some(TrayBackend::Starting(start, events)),
                Err(TryRecvError::Disconnected) => None,
            };
        }
        self.set_unread(unread);
        let events = match self.backend.as_mut() {
            #[cfg(any(windows, target_os = "macos"))]
            Some(TrayBackend::Native(backend)) => backend.poll(),
            #[cfg(all(unix, not(target_os = "macos")))]
            Some(TrayBackend::Sni(_, events)) => events.try_iter().take(32).collect(),
            _ => Vec::new(),
        };
        pending_action(
            events,
            activate || (self.hidden && !self.can_restore_hidden_window()),
        )
    }
}

/// Persisted placement for the main window plus the file that stores it.
#[derive(Debug)]
pub struct Desktop {
    path: Option<PathBuf>,
    state: WindowState,
    /// Last values written by [`Desktop::record_window`], so the periodic save only touches the
    /// disk when the window actually moved, resized or changed state.
    last: Option<(String, Rect, bool)>,
    /// When it could not be written.
    refused: Option<Instant>,
}

impl Desktop {
    /// Load from `data_dir/window-state.json`; no directory means no persistence (headless runs).
    pub fn load(data_dir: Option<&Path>) -> Desktop {
        match data_dir {
            Some(dir) => Desktop::at(dir.join(window_state::FILE_NAME)),
            None => Desktop {
                path: None,
                state: WindowState::default(),
                last: None,
                refused: None,
            },
        }
    }

    /// Load from an explicit file path (tests and custom profiles).
    pub fn at(path: PathBuf) -> Desktop {
        let state = WindowState::load(&path);
        Desktop {
            path: Some(path),
            state,
            last: None,
            refused: None,
        }
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn state(&self) -> &WindowState {
        &self.state
    }

    /// Where to open the window on the currently connected displays.
    pub fn placement(&self, app: &App) -> Placement {
        self.placement_for(&shell_displays(app))
    }

    /// The pure part of [`Desktop::placement`].
    pub fn placement_for(&self, displays: &[Display]) -> Placement {
        self.state.restore(displays)
    }

    /// Record the window's display, normal bounds and maximized flag, then persist.
    pub fn record(
        &mut self,
        display: &str,
        bounds: Option<Rect>,
        maximized: bool,
    ) -> io::Result<()> {
        self.state.record(display, bounds, maximized);
        self.save()
    }

    /// Record the live window state. Returns `Ok(())` without touching the disk when nothing
    /// changed since the previous call.
    pub fn record_window(&mut self, window: &Window, app: &App) -> io::Result<()> {
        let (bounds, maximized, has_normal_bounds) = match window.window_bounds() {
            WindowBounds::Windowed(bounds) => {
                // Cocoa can report a zoomed window as Windowed with its current frame.
                let maximized = window.is_maximized();
                (bounds, maximized, !maximized)
            }
            WindowBounds::Maximized(bounds) | WindowBounds::Fullscreen(bounds) => {
                (bounds, true, window.has_restore_bounds())
            }
        };
        let rect = rect_from_bounds(bounds);
        let display = window
            .display(app)
            .map(|display| display_id(display.as_ref()))
            .or_else(|| self.state.last_display.clone())
            .unwrap_or_else(|| "primary".to_owned());
        let signature = (display.clone(), rect, maximized);
        // A disk that is full is not asked again at every tick.
        let wait = self.refused.is_some_and(|at| at.elapsed() < ASK_AGAIN);
        if wait || self.last.as_ref() == Some(&signature) {
            return Ok(());
        }
        let normal_bounds = has_normal_bounds.then_some(rect);
        let saved = self.record(&display, normal_bounds, maximized);
        self.refused = saved.is_err().then(Instant::now);
        saved?;
        self.last = Some(signature);
        Ok(())
    }

    fn save(&self) -> io::Result<()> {
        match &self.path {
            Some(path) => self.state.save(path),
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_path(name: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(name);
        (dir, path)
    }

    #[test]
    fn tray_open_and_instance_activation_share_restore_and_quit_wins() {
        assert_eq!(pending_action([], true), TrayAction::Restore);
        assert_eq!(
            pending_action([TrayEvent::Activate], false),
            TrayAction::Restore
        );
        assert_eq!(
            pending_action([TrayEvent::Menu(MenuId::Open, None)], false),
            TrayAction::Restore
        );
        assert_eq!(
            pending_action(
                [TrayEvent::Menu(MenuId::Quit, None), TrayEvent::Activate],
                true
            ),
            TrayAction::Quit
        );
    }

    #[test]
    fn close_to_tray_requires_a_reachable_backend_and_a_successful_native_hide() {
        assert!(hide_if_recoverable(Platform::Windows, true, false, || true));
        assert!(!hide_if_recoverable(Platform::Windows, true, false, || {
            false
        }));
        assert!(!hide_if_recoverable(
            Platform::Windows,
            false,
            false,
            || panic!("no tray")
        ));
        assert!(!hide_if_recoverable(
            Platform::Windows,
            true,
            true,
            || panic!("explicit quit")
        ));
        assert!(!hide_if_recoverable(
            Platform::MacOs,
            true,
            false,
            || panic!("normal close")
        ));
        assert!(!hide_if_recoverable(Platform::Linux, true, false, || false));
    }

    #[test]
    fn rect_and_bounds_round_trip_including_negative_coordinates() {
        for rect in [
            Rect::new(0, 0, 1280, 800),
            Rect::new(-2400, -150, 1200, 800),
            Rect::new(1920, 40, 2560, 1400),
        ] {
            assert_eq!(rect_from_bounds(bounds_from_rect(rect)), rect);
        }
    }

    #[test]
    fn fractional_bounds_round_to_logical_pixels() {
        let bounds = Bounds::new(point(px(10.4), px(-20.6)), size(px(900.5), px(600.49)));
        assert_eq!(rect_from_bounds(bounds), Rect::new(10, -21, 901, 600));
    }

    #[test]
    fn maximized_placement_opens_maximized_with_restore_bounds() {
        let placement = Placement {
            display: Some("A".into()),
            bounds: Rect::new(10, 20, 1000, 700),
            maximized: true,
        };
        match window_bounds_for(&placement) {
            WindowBounds::Maximized(bounds) => {
                assert_eq!(rect_from_bounds(bounds), placement.bounds)
            }
            other => panic!("expected maximized window bounds, got {other:?}"),
        }
        let windowed = Placement {
            maximized: false,
            ..placement
        };
        assert!(matches!(
            window_bounds_for(&windowed),
            WindowBounds::Windowed(_)
        ));
    }

    #[test]
    fn desktop_without_a_data_directory_persists_nothing() {
        let mut desktop = Desktop::load(None);
        desktop
            .record("A", Some(Rect::new(1, 2, 1000, 700)), false)
            .unwrap();
        assert_eq!(desktop.path(), None);
        // The in-memory state still updates for the current session.
        assert_eq!(
            desktop.state().displays["A"].bounds,
            Rect::new(1, 2, 1000, 700)
        );
    }

    #[test]
    fn records_save_and_restore_from_the_window_state_file() {
        let (_dir, path) = temp_path(window_state::FILE_NAME);
        let mut desktop = Desktop::at(path.clone());
        assert_eq!(desktop.state(), &WindowState::default());

        desktop
            .record("A", Some(Rect::new(100, 100, 1000, 700)), false)
            .unwrap();
        desktop
            .record("B", Some(Rect::new(2000, 50, 1600, 900)), true)
            .unwrap();

        let displays = vec![
            Display {
                id: "A".into(),
                work_area: Rect::new(0, 0, 1920, 1040),
                primary: true,
            },
            Display {
                id: "B".into(),
                work_area: Rect::new(1920, 0, 2560, 1400),
                primary: false,
            },
        ];
        let mut reloaded = Desktop::at(path);
        assert_eq!(
            reloaded.placement_for(&displays),
            Placement {
                display: Some("B".into()),
                bounds: Rect::new(2000, 50, 1600, 900),
                maximized: true
            }
        );

        // A display that is gone falls back to the remembered one.
        reloaded = Desktop::at(reloaded.path().unwrap().to_path_buf());
        let only_a = vec![Display {
            id: "A".into(),
            work_area: Rect::new(0, 0, 1920, 1040),
            primary: true,
        }];
        assert_eq!(
            reloaded.placement_for(&only_a).bounds,
            Rect::new(100, 100, 1000, 700)
        );
    }

    #[test]
    fn first_run_centres_on_the_primary_display_without_a_file() {
        let (_dir, path) = temp_path(window_state::FILE_NAME);
        let desktop = Desktop::at(path);
        let displays = vec![Display {
            id: "A".into(),
            work_area: Rect::new(0, 0, 1920, 1040),
            primary: true,
        }];
        assert_eq!(
            desktop.placement_for(&displays),
            Placement {
                display: Some("A".into()),
                bounds: Rect::new(320, 120, 1280, 800),
                maximized: false
            }
        );
    }

    #[test]
    fn maximized_update_without_restore_geometry_keeps_last_normal_bounds() {
        let (_dir, path) = temp_path(window_state::FILE_NAME);
        let mut desktop = Desktop::at(path.clone());
        let normal = Rect::new(40, 70, 1100, 720);
        desktop.record("A", Some(normal), false).unwrap();
        desktop.record("A", None, true).unwrap();
        let restored = Desktop::at(path);
        assert_eq!(restored.state().displays["A"].bounds, normal);
        assert!(restored.state().displays["A"].maximized);
    }

    #[test]
    fn corrupt_file_is_ignored_and_replaced_on_the_next_save() {
        let (_dir, path) = temp_path(window_state::FILE_NAME);
        fs::write(&path, b"{\"schema\":1,").unwrap();
        let mut desktop = Desktop::at(path.clone());
        assert_eq!(desktop.state(), &WindowState::default());
        desktop
            .record("A", Some(Rect::new(0, 0, 1000, 700)), false)
            .unwrap();
        assert_eq!(
            WindowState::load(&path).displays["A"].bounds,
            Rect::new(0, 0, 1000, 700)
        );
    }
}
