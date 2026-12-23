//! The colours of the client, by what they are for, in every theme.
//!
//! The themes are those of the web client. Like there the choice belongs to this computer and not to
//! the account, and until one is made the system decides between dark and light.
//!
//! Text on a coloured ground is mostly [`TEXT`]: the grounds are dark in the dark themes and pale in
//! the light one. Pairs that are read together have the contrast WCAG AA asks for (see the tests).

use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, AtomicU8, Ordering},
};

use bridge_text_field::FieldColors;
use gpui::{App, Rgba, Window, WindowAppearance};
use serde_json::{Value, json};

use crate::i18n::{self, Msg};
use crate::state::AppState;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Theme {
    Dark,
    Light,
    Amoled,
    Aurora,
    Midnight,
}

impl Theme {
    /// The name in the file, which is the one of the web client.
    pub const ALL: [(Theme, &'static str, Msg); 5] = [
        (Theme::Dark, "dark", Msg::ThemeDark),
        (Theme::Light, "light", Msg::ThemeLight),
        (Theme::Amoled, "amoled", Msg::ThemeAmoled),
        (Theme::Aurora, "aurora", Msg::ThemeAurora),
        (Theme::Midnight, "midnight", Msg::ThemeMidnight),
    ];
}

/// One colour in each theme, in the order of [`Theme::ALL`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Paint([u32; 5]);

/// Most coloured things look the same in all dark themes.
const fn both(dark: u32, light: u32) -> Paint {
    Paint([dark, light, dark, dark, dark])
}

// Grounds.
pub const GROUND: Paint = Paint([0x313338, 0xffffff, 0x000000, 0x0f2420, 0x10142a]);
pub const PANEL: Paint = Paint([0x2b2d31, 0xf3f5fb, 0x0d1018, 0x0a1a16, 0x0c0f20]);
pub const ASIDE: Paint = Paint([0x232428, 0xe9ecf6, 0x070910, 0x07110f, 0x060814]);
pub const FIELD: Paint = Paint([0x1e1f22, 0xffffff, 0x080a10, 0x07110f, 0x060814]);
pub const RAISED: Paint = Paint([0x383a3f, 0xe4e9f6, 0x121520, 0x152e28, 0x161a32]);
pub const HERE: Paint = Paint([0x3a3c43, 0xe4e8f5, 0x181c2a, 0x1c3a33, 0x1d2240]);
pub const BUTTON: Paint = Paint([0x404249, 0xd6daf0, 0x1e2338, 0x234740, 0x252b50]);
pub const HINT: Paint = Paint([0x111214, 0xffffff, 0x181c2a, 0x07110f, 0x060814]);

// Lines around and between things.
pub const LINE: Paint = Paint([0x1f2023, 0xd6daf0, 0x1e2338, 0x07110f, 0x060814]);
pub const EDGE: Paint = Paint([0x404249, 0xb9bfdc, 0x2c334e, 0x2d5550, 0x343b6b]);

// Words.
pub const TEXT: Paint = Paint([0xdbdee1, 0x1a1d2e, 0xf0f2ff, 0xd8f5ef, 0xe0e4ff]);
/// Names and headings; also the frame around what has the keyboard.
pub const STRONG: Paint = Paint([0xf2f3f5, 0x0b0d17, 0xffffff, 0xf0fffb, 0xf4f6ff]);
pub const MUTED: Paint = Paint([0xadb3bb, 0x565d80, 0x8f97ae, 0x7fbcae, 0x959cc6]);
pub const WARN: Paint = both(0xf0b232, 0x7a4d00);
pub const BAD: Paint = both(0xff9297, 0xb3202f);
pub const GOOD: Paint = both(0x4ade80, 0x126448);

// Coloured grounds that carry [`TEXT`].
pub const CHOSEN: Paint = both(0x4752c4, 0xc3cafb);
pub const MARKED: Paint = both(0x3c4270, 0xd5daf9);
pub const GO: Paint = both(0x1d6b39, 0xb5e3c4);
pub const STOP: Paint = both(0xab2c30, 0xf5bcbf);
pub const DANGER: Paint = both(0x8b0000, 0xf5bcbf);
pub const GOOD_BACK: Paint = both(0x1a3c1a, 0xdcf5e4);
pub const BAD_BACK: Paint = both(0x3c1a1a, 0xfde5e7);
pub const WARN_BACK: Paint = both(0x3a2f1a, 0xfdf0d2);

// Coloured things that are seen, not read.
pub const CHOSEN_EDGE: Paint = both(0x7983f5, 0x4752c4);
pub const LIVE: Paint = both(0x23a55a, 0x1b8347);
pub const FAINT: Paint = both(0x6d6f78, 0x8a91ad);

// Grounds with words of their own colour.
pub const BADGE: Paint = both(0xc93237, 0xc93237);
pub const ON_BADGE: Paint = both(0xffffff, 0xffffff);
pub const NOTICE: Paint = both(0xf0b232, 0xf0b232);
pub const ON_NOTICE: Paint = both(0x1f2023, 0x1f2023);
pub const MENTION: Paint = both(0xc9cdfb, 0x2f3a9e);
pub const FOR_ME: Paint = both(0x4d3d17, 0xfbe3ad);

/// What was chosen; one more than the last theme while the system decides.
static CHOICE: AtomicU8 = AtomicU8::new(BY_SYSTEM);
const BY_SYSTEM: u8 = Theme::ALL.len() as u8;
static SYSTEM_IS_LIGHT: AtomicBool = AtomicBool::new(false);

/// The theme that is drawn.
pub fn current() -> Theme {
    let chosen = Theme::ALL.get(usize::from(CHOICE.load(Ordering::Relaxed)));
    match chosen {
        Some((theme, ..)) => *theme,
        None if SYSTEM_IS_LIGHT.load(Ordering::Relaxed) => Theme::Light,
        None => Theme::Dark,
    }
}

/// What the person chose; `None` leaves it to the system.
pub fn choice() -> Option<Theme> {
    let chosen = Theme::ALL.get(usize::from(CHOICE.load(Ordering::Relaxed)))?;
    Some(chosen.0)
}

fn choose(theme: Option<Theme>) {
    CHOICE.store(theme.map_or(BY_SYSTEM, |t| t as u8), Ordering::Relaxed);
}

impl Paint {
    pub fn hex(self) -> u32 {
        self.in_theme(current())
    }

    fn in_theme(self, theme: Theme) -> u32 {
        self.0[theme as usize]
    }
}

pub fn rgb(paint: Paint) -> Rgba {
    gpui::rgb(paint.hex())
}

/// Draw everything again in the theme of now.
pub fn apply(cx: &mut App) {
    cx.set_global(FieldColors {
        ground: rgb(RAISED).into(),
        text: rgb(TEXT).into(),
        placeholder: rgb(MUTED).into(),
    });
    cx.refresh_windows();
}

/// What the system says about the surroundings of `window`.
pub fn look_at(window: &Window, cx: &mut App) {
    let light = matches!(
        window.appearance(),
        WindowAppearance::Light | WindowAppearance::VibrantLight
    );
    SYSTEM_IS_LIGHT.store(light, Ordering::Relaxed);
    apply(cx);
}

/// Black or white, whichever can be read on a colour somebody chose.
pub fn on(color: u32) -> Rgba {
    gpui::rgb(if luminance(color) > 0.179 {
        0
    } else {
        0xffffff
    })
}

/// The relative luminance of WCAG.
fn luminance(hex: u32) -> f64 {
    let part = |shift: u32| {
        let c = f64::from((hex >> shift) & 0xff) / 255.0;
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * part(16) + 0.7152 * part(8) + 0.0722 * part(0)
}

/// Lets a little of what is behind it through.
pub fn veil(paint: Paint) -> Rgba {
    Rgba {
        a: 0.8,
        ..rgb(paint)
    }
}

impl AppState {
    /// Take the theme `file` names, and keep later choices in it.
    pub fn keep_theme_in(&mut self, file: PathBuf) {
        let kept = std::fs::read(&file).ok();
        let kept: Option<Value> = kept.and_then(|text| serde_json::from_slice(&text).ok());
        let name = kept.as_ref().and_then(|k| k["theme"].as_str());
        choose(Theme::ALL.iter().find(|t| Some(t.1) == name).map(|t| t.0));
        self.theme_file = Some(file);
    }

    pub fn choose_theme(&mut self, theme: Option<Theme>) {
        choose(theme);
        let Some(file) = &self.theme_file else {
            return;
        };
        let name = theme.map(|t| Theme::ALL[t as usize].1);
        let kept = json!({ "theme": name }).to_string();
        if let Err(why) = bridge_shell::fsutil::write_atomic(file, kept.as_bytes()) {
            eprintln!("the theme could not be kept: {why}");
            self.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn contrast(a: u32, b: u32) -> f64 {
        let (a, b) = (luminance(a) + 0.05, luminance(b) + 0.05);
        a.max(b) / a.min(b)
    }

    /// Every pair that is too close in some theme.
    fn too_close(least: f64, pairs: &[(&str, Paint, &str, Paint)]) -> Vec<String> {
        let mut found = vec![];
        for (theme, name, _) in Theme::ALL {
            for (front, a, back, b) in pairs {
                let c = contrast(a.in_theme(theme), b.in_theme(theme));
                if c < least {
                    found.push(format!("{name}: {front} on {back} {c:.2}"));
                }
            }
        }
        found
    }

    #[test]
    fn every_theme_can_be_read() {
        let plain = [
            ("ground", GROUND),
            ("panel", PANEL),
            ("aside", ASIDE),
            ("field", FIELD),
            ("raised", RAISED),
            ("here", HERE),
            ("button", BUTTON),
            ("hint", HINT),
        ];
        let mut pairs = vec![
            ("on badge", ON_BADGE, "badge", BADGE),
            ("on notice", ON_NOTICE, "notice", NOTICE),
            ("mention", MENTION, "marked", MARKED),
            ("warn", WARN, "for me", FOR_ME),
            ("good", GOOD, "good back", GOOD_BACK),
            ("bad", BAD, "bad back", BAD_BACK),
        ];
        for (name, back) in plain {
            for (front, paint) in [
                ("text", TEXT),
                ("strong", STRONG),
                ("muted", MUTED),
                ("warn", WARN),
                ("bad", BAD),
                ("good", GOOD),
            ] {
                pairs.push((front, paint, name, back));
            }
        }
        for (name, back) in [
            ("chosen", CHOSEN),
            ("marked", MARKED),
            ("go", GO),
            ("stop", STOP),
            ("danger", DANGER),
            ("good back", GOOD_BACK),
            ("bad back", BAD_BACK),
            ("warn back", WARN_BACK),
        ] {
            pairs.push(("text", TEXT, name, back));
        }
        assert_eq!(too_close(4.5, &pairs), [""; 0]);
    }

    #[test]
    fn letters_can_be_read_on_any_colour() {
        for color in (0..0x1000000).step_by(0x1357) {
            let letters = if on(color).r > 0.5 { 0xffffff } else { 0 };
            assert!(contrast(letters, color) >= 4.5, "{color:06x}");
        }
    }

    #[test]
    fn what_has_the_keyboard_or_is_chosen_can_be_seen() {
        let mut pairs = vec![("live", LIVE, "field", FIELD)];
        for (name, back) in [("ground", GROUND), ("panel", PANEL), ("aside", ASIDE)] {
            pairs.push(("strong", STRONG, name, back));
            pairs.push(("chosen edge", CHOSEN_EDGE, name, back));
        }
        assert_eq!(too_close(3.0, &pairs), [""; 0]);
    }

    /// The only test that changes the choice, which the whole process shares.
    #[test]
    fn the_choice_is_kept_and_the_system_decides_without_one() {
        let dir = std::env::temp_dir().join(format!("bridge-theme-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("theme.json");
        let mut s = AppState::default();
        s.keep_theme_in(file.clone());
        let system_is_light = |light| SYSTEM_IS_LIGHT.store(light, Ordering::Relaxed);
        system_is_light(false);
        assert_eq!((choice(), current()), (None, Theme::Dark));
        system_is_light(true);
        assert_eq!(current(), Theme::Light);
        s.choose_theme(Some(Theme::Midnight));
        assert_eq!(current(), Theme::Midnight);

        choose(None);
        let mut later = AppState::default();
        later.keep_theme_in(file.clone());
        assert_eq!(choice(), Some(Theme::Midnight));
        later.choose_theme(None);
        later.keep_theme_in(file.clone());
        assert_eq!(choice(), None);

        std::fs::write(&file, "{ \"theme\": \"sunset\" }").unwrap();
        later.keep_theme_in(file);
        assert_eq!(choice(), None);
        system_is_light(false);
    }
}
