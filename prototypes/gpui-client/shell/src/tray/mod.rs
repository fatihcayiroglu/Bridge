//! System tray: the Electron tray menu, an unread badge, and the close-to-tray policy.
//!
//! Electron (`electron/main.ts` `updateTrayMenu`): click reveals the window; menu = Open Bridge ·
//! Notifications ☑ · Voice Diagnostics · System Status · Check for Updates · Install Update and
//! Restart · Change Server… · [voice overlay ☑ when supported] · [Start with Windows ☑, Windows
//! only] · Quit, with the same separators. Differences, on purpose:
//! * an unread badge (Electron has none): drawn onto the tray icon and in the tooltip;
//! * "Install Update and Restart" is enabled only when a verified update is staged.
//!
//! Backends: StatusNotifierItem over D-Bus on Linux ([`sni`], `ksni`), the Windows notification
//! area and the macOS menu bar (`native`, `tray-icon`). A Linux desktop without an SNI host is
//! not fatal (Electron's `initializeTray` also tolerates that); the app then keeps the window
//! visible instead of hiding to a tray that does not exist ([`close_action`]).

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub mod native;
#[cfg(all(unix, not(target_os = "macos")))]
pub mod sni;

use crate::shortcuts::Platform;

/// Argument the login item passes (Electron `BACKGROUND_ARG`): start in the tray.
pub const BACKGROUND_ARG: &str = "--background";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MenuId {
    Open,
    Notifications,
    VoiceDiagnostics,
    SystemStatus,
    CheckUpdates,
    InstallRestart,
    ChangeServer,
    VoiceOverlay,
    StartAtLogin,
    Quit,
}

impl MenuId {
    pub const ALL: [MenuId; 10] = [
        MenuId::Open,
        MenuId::Notifications,
        MenuId::VoiceDiagnostics,
        MenuId::SystemStatus,
        MenuId::CheckUpdates,
        MenuId::InstallRestart,
        MenuId::ChangeServer,
        MenuId::VoiceOverlay,
        MenuId::StartAtLogin,
        MenuId::Quit,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            MenuId::Open => "open",
            MenuId::Notifications => "notifications",
            MenuId::VoiceDiagnostics => "voice-diagnostics",
            MenuId::SystemStatus => "system-status",
            MenuId::CheckUpdates => "check-updates",
            MenuId::InstallRestart => "install-restart",
            MenuId::ChangeServer => "change-server",
            MenuId::VoiceOverlay => "voice-overlay",
            MenuId::StartAtLogin => "start-at-login",
            MenuId::Quit => "quit",
        }
    }

    pub fn parse(s: &str) -> Option<MenuId> {
        MenuId::ALL.into_iter().find(|id| id.as_str() == s)
    }
}

/// What the user did with the tray; the app applies it (Electron sends the same IPC messages).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayEvent {
    /// Primary click on the icon: reveal the main window.
    Activate,
    /// A menu entry; for check items, the new checked state.
    Menu(MenuId, Option<bool>),
}

/// Localised labels (the app fills these from its i18n catalogue; G4 owns i18n).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Labels {
    pub open: String,
    pub notifications: String,
    pub voice_diagnostics: String,
    pub system_status: String,
    pub check_updates: String,
    pub install_restart: String,
    pub change_server: String,
    pub voice_overlay: String,
    pub start_at_login: String,
    pub quit: String,
    /// Tooltip with unread messages; `{count}` is replaced.
    pub unread_tooltip: String,
}

impl Labels {
    /// The English strings of `electron/nativeLocale.ts`.
    pub fn english() -> Labels {
        Labels {
            open: "Open Bridge".into(),
            notifications: "Notifications".into(),
            voice_diagnostics: "Voice Diagnostics".into(),
            system_status: "System Status".into(),
            check_updates: "Check for Updates".into(),
            install_restart: "Install Update and Restart".into(),
            change_server: "Change Server…".into(),
            voice_overlay: "Show voice roster overlay (experimental)".into(),
            start_at_login: "Start with Windows".into(),
            quit: "Quit".into(),
            unread_tooltip: "Bridge — {count} unread".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Entry {
    Item {
        id: MenuId,
        label: String,
        enabled: bool,
    },
    Check {
        id: MenuId,
        label: String,
        checked: bool,
    },
    Separator,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayModel {
    pub labels: Labels,
    pub platform: Platform,
    pub notifications: bool,
    /// `Some(enabled)` when the voice overlay is supported and a server is configured.
    pub voice_overlay: Option<bool>,
    /// `Some(enabled)` where start-at-login is offered (Windows, as in Electron).
    pub start_at_login: Option<bool>,
    pub update_ready: bool,
    pub unread: u32,
    lifecycle_only: bool,
}

impl TrayModel {
    pub fn new(labels: Labels, platform: Platform) -> TrayModel {
        TrayModel {
            labels,
            platform,
            notifications: true,
            voice_overlay: None,
            start_at_login: None,
            update_ready: false,
            unread: 0,
            lifecycle_only: false,
        }
    }

    /// Menu for an application that currently handles only Open and Quit.
    pub fn lifecycle(labels: Labels, platform: Platform) -> TrayModel {
        TrayModel {
            lifecycle_only: true,
            ..TrayModel::new(labels, platform)
        }
    }

    pub fn entries(&self) -> Vec<Entry> {
        let l = &self.labels;
        let item = |id, label: &String| Entry::Item {
            id,
            label: label.clone(),
            enabled: true,
        };
        if self.lifecycle_only {
            return vec![
                item(MenuId::Open, &l.open),
                Entry::Separator,
                item(MenuId::Quit, &l.quit),
            ];
        }
        let mut out = vec![
            item(MenuId::Open, &l.open),
            Entry::Separator,
            Entry::Check {
                id: MenuId::Notifications,
                label: l.notifications.clone(),
                checked: self.notifications,
            },
            Entry::Separator,
            item(MenuId::VoiceDiagnostics, &l.voice_diagnostics),
            item(MenuId::SystemStatus, &l.system_status),
            Entry::Separator,
            item(MenuId::CheckUpdates, &l.check_updates),
            Entry::Item {
                id: MenuId::InstallRestart,
                label: l.install_restart.clone(),
                enabled: self.update_ready,
            },
            Entry::Separator,
            item(MenuId::ChangeServer, &l.change_server),
        ];
        if let Some(checked) = self.voice_overlay {
            out.push(Entry::Check {
                id: MenuId::VoiceOverlay,
                label: l.voice_overlay.clone(),
                checked,
            });
        }
        if let (Some(checked), Platform::Windows) = (self.start_at_login, self.platform) {
            out.push(Entry::Check {
                id: MenuId::StartAtLogin,
                label: l.start_at_login.clone(),
                checked,
            });
        }
        out.push(Entry::Separator);
        out.push(item(MenuId::Quit, &l.quit));
        out
    }

    /// Apply a check-item toggle to the model (the backend reports the new state).
    pub fn apply(&mut self, event: TrayEvent) {
        if let TrayEvent::Menu(id, Some(checked)) = event {
            match id {
                MenuId::Notifications => self.notifications = checked,
                MenuId::VoiceOverlay if self.voice_overlay.is_some() => {
                    self.voice_overlay = Some(checked)
                }
                MenuId::StartAtLogin if self.start_at_login.is_some() => {
                    self.start_at_login = Some(checked)
                }
                _ => {}
            }
        }
    }

    pub fn tooltip(&self) -> String {
        if self.unread == 0 {
            "Bridge".into()
        } else {
            self.labels
                .unread_tooltip
                .replace("{count}", &badge_label(self.unread))
        }
    }

    pub fn checked(&self, id: MenuId) -> Option<bool> {
        self.entries().into_iter().find_map(|e| match e {
            Entry::Check { id: i, checked, .. } if i == id => Some(checked),
            _ => None,
        })
    }
}

/// `""` for none, the count up to 99, then `"99+"`.
pub fn badge_label(unread: u32) -> String {
    match unread {
        0 => String::new(),
        1..=99 => unread.to_string(),
        _ => "99+".into(),
    }
}

// ─── Close and start behaviour ──────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Really close (quitting, macOS, or no tray to come back from).
    Close,
    /// Hide to the tray.
    Hide,
    /// Hide and show the one-time "keeps running in the background" notice (Windows).
    HideWithNotice,
}

/// Electron's main-window `close` handler.
pub fn close_action(
    platform: Platform,
    tray_available: bool,
    quitting: bool,
    notice_shown: bool,
) -> CloseAction {
    if quitting || !tray_available || platform == Platform::MacOs {
        return CloseAction::Close;
    }
    if platform == Platform::Windows && !notice_shown {
        CloseAction::HideWithNotice
    } else {
        CloseAction::Hide
    }
}

/// Start hidden only when launched with `--background` and a tray exists to reveal it from.
pub fn start_hidden<S: AsRef<str>>(args: &[S], tray_available: bool) -> bool {
    tray_available && args.iter().any(|a| a.as_ref() == BACKGROUND_ARG)
}

// ─── Icon and badge ─────────────────────────────────────────────────────────

/// Straight (non-premultiplied) RGBA8, row-major.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rgba {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

impl Rgba {
    /// The Bridge tray icon (copy of `electron/assets/tray.png`, 32×32).
    pub fn bridge_icon() -> Rgba {
        let decoder = png::Decoder::new(std::io::Cursor::new(
            &include_bytes!("../../assets/tray.png")[..],
        ));
        let mut reader = decoder
            .read_info()
            .expect("embedded tray icon is a valid PNG");
        let mut pixels = vec![0; reader.output_buffer_size().expect("icon size")];
        let info = reader
            .next_frame(&mut pixels)
            .expect("embedded tray icon decodes");
        assert_eq!(
            info.color_type,
            png::ColorType::Rgba,
            "embedded tray icon is RGBA8"
        );
        pixels.truncate(info.buffer_size());
        Rgba {
            width: info.width,
            height: info.height,
            pixels,
        }
    }

    fn put(&mut self, x: i64, y: i64, rgba: [u8; 4]) {
        if x < 0 || y < 0 || x >= i64::from(self.width) || y >= i64::from(self.height) {
            return;
        }
        let i = ((y as usize) * self.width as usize + x as usize) * 4;
        self.pixels[i..i + 4].copy_from_slice(&rgba);
    }

    pub fn pixel(&self, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * self.width + x) * 4) as usize;
        [
            self.pixels[i],
            self.pixels[i + 1],
            self.pixels[i + 2],
            self.pixels[i + 3],
        ]
    }

    /// ARGB32 in network byte order (StatusNotifierItem `IconPixmap`).
    pub fn to_argb_be(&self) -> Vec<u8> {
        self.pixels
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|p| [p[3], p[0], p[1], p[2]])
            .collect()
    }
}

pub const BADGE_RED: [u8; 4] = [0xED, 0x42, 0x45, 0xFF];
const WHITE: [u8; 4] = [0xFF, 0xFF, 0xFF, 0xFF];

/// 3×5 glyphs for the badge text, one row per byte, bit 2 = left column.
fn glyph(c: char) -> [u8; 5] {
    match c {
        '0' => [7, 5, 5, 5, 7],
        '1' => [2, 6, 2, 2, 7],
        '2' => [7, 1, 7, 4, 7],
        '3' => [7, 1, 7, 1, 7],
        '4' => [5, 5, 7, 1, 1],
        '5' => [7, 4, 7, 1, 7],
        '6' => [7, 4, 7, 5, 7],
        '7' => [7, 1, 1, 1, 1],
        '8' => [7, 5, 7, 5, 7],
        '9' => [7, 5, 7, 1, 7],
        '+' => [0, 2, 7, 2, 0],
        _ => [0; 5],
    }
}

/// `icon` with the unread badge (a red pill with the count) in its bottom-right corner.
pub fn with_badge(icon: &Rgba, unread: u32) -> Rgba {
    let label = badge_label(unread);
    let mut out = icon.clone();
    if label.is_empty() {
        return out;
    }
    let scale = i64::from((icon.width.min(icon.height) / 32).max(1));
    let chars = label.chars().count() as i64;
    let text_w = (chars * 4 - 1) * scale;
    let text_h = 5 * scale;
    let pad = scale * 2;
    let h = text_h + 2 * pad;
    let w = (text_w + 2 * pad).max(h);
    let x0 = i64::from(icon.width) - w;
    let y0 = i64::from(icon.height) - h;
    let r = h / 2;
    for y in 0..h {
        for x in 0..w {
            // Pill: rectangle with semicircular ends.
            // Centres of the two caps; they coincide for a round badge (and must not cross
            // when the height is even).
            let cx = x.clamp(r.min(w - r - 1), (w - r - 1).max(r));
            let (dx, dy) = (x - cx, y - r);
            if dx * dx + dy * dy <= r * r {
                out.put(x0 + x, y0 + y, BADGE_RED);
            }
        }
    }
    let tx = x0 + (w - text_w) / 2;
    let ty = y0 + pad;
    for (n, c) in label.chars().enumerate() {
        for (row, bits) in glyph(c).iter().enumerate() {
            for col in 0..3 {
                if bits & (4 >> col) != 0 {
                    for sy in 0..scale {
                        for sx in 0..scale {
                            out.put(
                                tx + (n as i64 * 4 + col) * scale + sx,
                                ty + row as i64 * scale + sy,
                                WHITE,
                            );
                        }
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(platform: Platform) -> TrayModel {
        TrayModel::new(Labels::english(), platform)
    }

    #[test]
    fn lifecycle_menu_only_exposes_working_actions() {
        let mut tray = TrayModel::lifecycle(Labels::english(), Platform::Windows);
        let entries = tray.entries();
        assert!(matches!(
            entries.as_slice(),
            [
                Entry::Item {
                    id: MenuId::Open,
                    enabled: true,
                    ..
                },
                Entry::Separator,
                Entry::Item {
                    id: MenuId::Quit,
                    enabled: true,
                    ..
                },
            ]
        ));
        tray.unread = 100;
        assert_eq!(tray.tooltip(), "Bridge — 99+ unread");
        assert_eq!(tray.entries(), entries);
    }

    fn ids(entries: &[Entry]) -> Vec<Option<MenuId>> {
        entries
            .iter()
            .map(|e| match e {
                Entry::Item { id, .. } | Entry::Check { id, .. } => Some(*id),
                Entry::Separator => None,
            })
            .collect()
    }

    fn count(icon: &Rgba, colour: [u8; 4]) -> usize {
        (0..icon.height)
            .flat_map(|y| (0..icon.width).map(move |x| (x, y)))
            .filter(|&(x, y)| icon.pixel(x, y) == colour)
            .count()
    }

    #[test]
    fn menu_matches_electron_order_and_separators() {
        use MenuId::*;
        let mut m = model(Platform::Windows);
        m.voice_overlay = Some(false);
        m.start_at_login = Some(true);
        assert_eq!(
            ids(&m.entries()),
            vec![
                Some(Open),
                None,
                Some(Notifications),
                None,
                Some(VoiceDiagnostics),
                Some(SystemStatus),
                None,
                Some(CheckUpdates),
                Some(InstallRestart),
                None,
                Some(ChangeServer),
                Some(VoiceOverlay),
                Some(StartAtLogin),
                None,
                Some(Quit),
            ]
        );
        // Optional entries are absent where Electron omits them.
        let mut linux = model(Platform::Linux);
        linux.start_at_login = Some(true);
        assert!(!ids(&linux.entries()).contains(&Some(StartAtLogin)));
        assert!(!ids(&linux.entries()).contains(&Some(VoiceOverlay)));
    }

    #[test]
    fn install_is_enabled_only_with_a_staged_update() {
        let mut m = model(Platform::Linux);
        let install = |m: &TrayModel| {
            m.entries().into_iter().find_map(|e| match e {
                Entry::Item {
                    id: MenuId::InstallRestart,
                    enabled,
                    ..
                } => Some(enabled),
                _ => None,
            })
        };
        assert_eq!(install(&m), Some(false));
        m.update_ready = true;
        assert_eq!(install(&m), Some(true));
    }

    #[test]
    fn check_items_follow_events() {
        let mut m = model(Platform::Windows);
        assert_eq!(m.checked(MenuId::Notifications), Some(true));
        m.apply(TrayEvent::Menu(MenuId::Notifications, Some(false)));
        assert_eq!(m.checked(MenuId::Notifications), Some(false));
        // A toggle for an entry that is not offered changes nothing.
        m.apply(TrayEvent::Menu(MenuId::VoiceOverlay, Some(true)));
        assert_eq!(m.voice_overlay, None);
    }

    #[test]
    fn ids_round_trip() {
        for id in MenuId::ALL {
            assert_eq!(MenuId::parse(id.as_str()), Some(id));
        }
        assert_eq!(MenuId::parse("rm -rf"), None);
    }

    #[test]
    fn tooltip_and_badge_label() {
        let mut m = model(Platform::Linux);
        assert_eq!(m.tooltip(), "Bridge");
        m.unread = 5;
        assert_eq!(m.tooltip(), "Bridge — 5 unread");
        assert_eq!(badge_label(0), "");
        assert_eq!(badge_label(99), "99");
        assert_eq!(badge_label(100), "99+");
    }

    #[test]
    fn close_and_background_start_follow_electron() {
        use CloseAction::*;
        assert_eq!(
            close_action(Platform::Windows, true, false, false),
            HideWithNotice
        );
        assert_eq!(close_action(Platform::Windows, true, false, true), Hide);
        assert_eq!(close_action(Platform::Linux, true, false, false), Hide);
        assert_eq!(close_action(Platform::MacOs, true, false, false), Close);
        assert_eq!(close_action(Platform::Windows, true, true, false), Close);
        assert_eq!(close_action(Platform::Linux, false, false, false), Close);
        assert!(start_hidden(&["bridge", "--background"], true));
        assert!(!start_hidden(&["bridge", "--background"], false));
        assert!(!start_hidden(&["bridge"], true));
    }

    #[test]
    fn embedded_icon_decodes() {
        let icon = Rgba::bridge_icon();
        assert_eq!((icon.width, icon.height), (32, 32));
        assert_eq!(icon.pixels.len(), 32 * 32 * 4);
    }

    #[test]
    fn badge_is_drawn_only_with_unread_messages() {
        let icon = Rgba {
            width: 32,
            height: 32,
            pixels: vec![0; 32 * 32 * 4],
        };
        assert_eq!(with_badge(&icon, 0), icon);
        let one = with_badge(&icon, 1);
        assert_eq!(one.pixel(31 - 4, 31 - 1), BADGE_RED);
        assert_eq!(one.pixel(0, 0), [0, 0, 0, 0]);
        assert_eq!(count(&one, WHITE), 8, "glyph '1' has 8 lit cells");
        let many = with_badge(&icon, 1000);
        assert!(
            count(&many, BADGE_RED) > count(&one, BADGE_RED),
            "wider pill for 99+"
        );
        // Scales with the icon.
        let big = Rgba {
            width: 64,
            height: 64,
            pixels: vec![0; 64 * 64 * 4],
        };
        assert_eq!(
            count(&with_badge(&big, 7), WHITE),
            4 * 7,
            "glyph '7' (7 cells) at scale 2"
        );
    }

    #[test]
    fn argb_conversion() {
        let icon = Rgba {
            width: 1,
            height: 1,
            pixels: vec![1, 2, 3, 4],
        };
        assert_eq!(icon.to_argb_be(), vec![4, 1, 2, 3]);
    }
}
