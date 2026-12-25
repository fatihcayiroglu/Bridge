//! The colours of the client, by what they are for, in every theme.
//!
//! The first five themes are those of the web client. A [`Look`](crate::appearance::Look) says which
//! theme is worn, with which accent, and which colours the person mixed for themselves; what comes
//! out is a palette with one colour for every [`Paint`]. Until a theme is chosen the system decides
//! between dark and light.
//!
//! Text on a coloured ground is mostly [`TEXT`]: the grounds are dark in the dark themes and pale in
//! the light one. Pairs that are read together have the contrast WCAG AA asks for (see the tests),
//! and colours of one's own that would make them unreadable are not worn (see [`mix`]).

use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
};

use bridge_text_field::FieldColors;
use gpui::{App, Rgba, Window, WindowAppearance};

use crate::i18n::Msg;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Theme {
    Dark,
    Light,
    Amoled,
    Aurora,
    Midnight,
    Contrast,
    Minimal,
    Glass,
    Classic,
}

const THEMES: usize = 9;

impl Theme {
    /// The name in the file, which is the one of the web client where it has the theme too.
    pub const ALL: [(Theme, &'static str, Msg); THEMES] = [
        (Theme::Dark, "dark", Msg::ThemeDark),
        (Theme::Light, "light", Msg::ThemeLight),
        (Theme::Amoled, "amoled", Msg::ThemeAmoled),
        (Theme::Aurora, "aurora", Msg::ThemeAurora),
        (Theme::Midnight, "midnight", Msg::ThemeMidnight),
        (Theme::Contrast, "contrast", Msg::ThemeContrast),
        (Theme::Minimal, "minimal", Msg::ThemeMinimal),
        (Theme::Glass, "glass", Msg::ThemeGlass),
        (Theme::Classic, "classic", Msg::ThemeClassic),
    ];

    pub fn named(name: &str) -> Option<Theme> {
        Theme::ALL.iter().find(|t| t.1 == name).map(|t| t.0)
    }

    pub fn name(self) -> &'static str {
        Theme::ALL[self as usize].1
    }
}

/// The colour of what is chosen, linked or the first thing to press.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Accent {
    Harbor,
    Teal,
    Violet,
    Rose,
    Amber,
}

impl Accent {
    pub const ALL: [(Accent, &'static str, Msg); 5] = [
        (Accent::Harbor, "harbor", Msg::AccentBlue),
        (Accent::Teal, "teal", Msg::AccentTeal),
        (Accent::Violet, "violet", Msg::AccentViolet),
        (Accent::Rose, "rose", Msg::AccentRose),
        (Accent::Amber, "amber", Msg::AccentAmber),
    ];
}

/// What of the accent a paint is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum Part {
    Chosen,
    Marked,
    Edge,
    Word,
}

/// Each part of each accent: in the dark themes, and in the light one.
const ACCENTS: [[(u32, u32); 4]; 5] = [
    [
        (0x1d5aa6, 0xc2dcfa),
        (0x233a5e, 0xd6e6fb),
        (0x5aa9f7, 0x1c69c4),
        (0xb9d8fc, 0x14509c),
    ],
    [
        (0x0b625a, 0xb5e8e0),
        (0x17403f, 0xcdeeea),
        (0x2fc4b2, 0x0b7d70),
        (0xa5ebe2, 0x0a5a52),
    ],
    [
        (0x5843b0, 0xd6cdfb),
        (0x38306a, 0xe3ddfc),
        (0x9b87f5, 0x6246c8),
        (0xd3c9fd, 0x4a33a0),
    ],
    [
        (0x982a56, 0xf9c8da),
        (0x56263c, 0xfbdbe6),
        (0xf472a5, 0xb8326a),
        (0xfbc4d9, 0x8a1f4b),
    ],
    [
        (0x7d4407, 0xfad9a5),
        (0x4a3413, 0xfce8c8),
        (0xf5a623, 0x9a5604),
        (0xfbd79a, 0x7a4200),
    ],
];

impl Accent {
    /// As it is seen in the theme of now.
    pub fn shown(self) -> u32 {
        Tint::Named(self).part(Part::Edge, current() == Theme::Light)
    }
}

/// The accent of a look.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tint {
    Named(Accent),
    /// Any colour; its parts get the brightness of the named ones, so they can be read as well.
    Own(u32),
}

impl Default for Tint {
    fn default() -> Self {
        Tint::Named(Accent::Harbor)
    }
}

impl Tint {
    fn part(self, part: Part, light: bool) -> u32 {
        let of = |accent: Accent| {
            let (dark, pale) = ACCENTS[accent as usize][part as usize];
            if light { pale } else { dark }
        };
        match self {
            Tint::Named(accent) => of(accent),
            Tint::Own(color) => {
                let (hue, vivid, _) = to_hsl(color);
                as_bright_as(hue, vivid, of(Accent::Harbor))
            }
        }
    }
}

/// A colour for one purpose.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Paint(u8);

#[derive(Debug, Clone, Copy)]
enum Source {
    /// One in each theme, in the order of [`Theme::ALL`].
    Each([u32; THEMES]),
    Accent(Part),
    /// That of another paint, unless it gets its own.
    Same(Paint),
}

const fn each(colors: [u32; THEMES]) -> Source {
    Source::Each(colors)
}

/// Most coloured things look the same in all dark themes.
const fn both(dark: u32, light: u32) -> Source {
    each([dark, light, dark, dark, dark, dark, dark, dark, dark])
}

macro_rules! paints {
    ($($(#[$about:meta])* $name:ident $key:literal = $source:expr;)*) => {
        #[allow(clippy::upper_case_acronyms, non_camel_case_types)]
        #[repr(u8)]
        enum Place { $($name,)* }

        $($(#[$about])* pub const $name: Paint = Paint(Place::$name as u8);)*

        /// The name in the file and where the colour comes from.
        const PAINTS: &[(&str, Source)] = &[$(($key, $source),)*];
    };
}

paints! {
    // Grounds.
    GROUND "ground" = each([0x1a1d2a, 0xffffff, 0x000000, 0x0f2420, 0x10142a, 0x000000, 0x18191b, 0x15203a, 0x36393f]);
    PANEL "panel" = each([0x141722, 0xf3f5fa, 0x0d1018, 0x0a1a16, 0x0c0f20, 0x000000, 0x18191b, 0x101a30, 0x2b2d31]);
    ASIDE "aside" = each([0x0e1018, 0xe6eaf3, 0x070910, 0x07110f, 0x060814, 0x000000, 0x18191b, 0x0b1326, 0x1e1f22]);
    FIELD "field" = each([0x0f121b, 0xffffff, 0x080a10, 0x07110f, 0x060814, 0x000000, 0x111213, 0x0b1326, 0x1e1f22]);
    RAISED "raised" = each([0x242838, 0xeef1f8, 0x121520, 0x152e28, 0x161a32, 0x0d0d0d, 0x222326, 0x1d2b4c, 0x313338]);
    HERE "here" = each([0x222636, 0xf1f4fa, 0x181c2a, 0x1c3a33, 0x1d2240, 0x1a1a1a, 0x232427, 0x1b2947, 0x2e3035]);
    BUTTON "button" = each([0x2e334a, 0xdfe4f0, 0x1e2338, 0x234740, 0x252b50, 0x262626, 0x2f3034, 0x283a63, 0x404249]);
    HINT "hint" = each([0x0b0d14, 0xffffff, 0x181c2a, 0x07110f, 0x060814, 0x000000, 0x111213, 0x0b1326, 0x111214]);
    /// Behind the messages.
    CHAT "chat" = Source::Same(GROUND);
    /// The bar above them.
    HEAD "head" = Source::Same(GROUND);
    /// Where one writes.
    COMPOSER "composer" = Source::Same(RAISED);
    /// Menus and dialogs.
    MENU "menu" = Source::Same(PANEL);
    BUBBLE "bubble" = Source::Same(RAISED);
    OWN_BUBBLE "ownBubble" = Source::Same(MARKED);

    // Lines around and between things.
    LINE "line" = each([0x262b3c, 0xdde2ee, 0x1e2338, 0x07110f, 0x060814, 0x8a8a8a, 0x232427, 0x283a63, 0x26272b]);
    EDGE "edge" = each([0x3b4160, 0xb4bcd2, 0x2c334e, 0x2d5550, 0x343b6b, 0xb8b8b8, 0x3b3c41, 0x41598f, 0x4e5058]);

    // Words.
    TEXT "text" = each([0xdde2ee, 0x1a1d2e, 0xf0f2ff, 0xd8f5ef, 0xe0e4ff, 0xffffff, 0xe3e3e5, 0xe2e9f8, 0xdbdee1]);
    /// Names and headings; also the frame around what has the keyboard.
    STRONG "strong" = each([0xf5f7fd, 0x0b0d17, 0xffffff, 0xf0fffb, 0xf4f6ff, 0xffffff, 0xffffff, 0xf7faff, 0xffffff]);
    MUTED "muted" = each([0xa2aac0, 0x565d80, 0x8f97ae, 0x7fbcae, 0x959cc6, 0xd6d6d6, 0xa5a6ab, 0xa9b7d6, 0xb5bac1]);
    /// Pictures on buttons.
    SIGN "sign" = Source::Same(MUTED);
    WARN "warn" = both(0xf0b232, 0x7a4d00);
    BAD "bad" = each([0xff9297, 0xb3202f, 0xff9297, 0xff9297, 0xff9297, 0xffb3b6, 0xff9297, 0xff9297, 0xffa5a9]);
    GOOD "good" = both(0x4ade80, 0x126448);

    // Coloured grounds that carry `TEXT`.
    CHOSEN "chosen" = Source::Accent(Part::Chosen);
    MARKED "marked" = Source::Accent(Part::Marked);
    GO "go" = both(0x1d6b39, 0xb5e3c4);
    STOP "stop" = both(0xab2c30, 0xf5bcbf);
    DANGER "danger" = both(0x8b0000, 0xf5bcbf);
    GOOD_BACK "goodBack" = both(0x1a3c1a, 0xdcf5e4);
    BAD_BACK "badBack" = both(0x3c1a1a, 0xfde5e7);
    WARN_BACK "warnBack" = both(0x3a2f1a, 0xfdf0d2);

    // Coloured things that are seen, not read.
    CHOSEN_EDGE "chosenEdge" = Source::Accent(Part::Edge);
    LIVE "live" = both(0x23a55a, 0x1b8347);
    FAINT "faint" = both(0x6d6f78, 0x8a91ad);

    // Grounds with words of their own colour.
    BADGE "badge" = both(0xc93237, 0xc93237);
    ON_BADGE "onBadge" = both(0xffffff, 0xffffff);
    NOTICE "notice" = both(0xf0b232, 0xf0b232);
    ON_NOTICE "onNotice" = both(0x1f2023, 0x1f2023);
    MENTION "mention" = Source::Accent(Part::Word);
    FOR_ME "forMe" = both(0x4d3d17, 0xfbe3ad);
}

/// The colours a person may mix. What warns, asks or stops is not among them.
pub const OWN: [(Paint, Msg); 21] = [
    (GROUND, Msg::PaintGround),
    (ASIDE, Msg::PaintRail),
    (PANEL, Msg::PaintSidebar),
    (CHAT, Msg::PaintChat),
    (HEAD, Msg::PaintHeader),
    (COMPOSER, Msg::PaintComposer),
    (FIELD, Msg::PaintField),
    (MENU, Msg::PaintMenu),
    (BUTTON, Msg::PaintButton),
    (HERE, Msg::PaintHover),
    (LINE, Msg::PaintLine),
    (EDGE, Msg::PaintEdge),
    (TEXT, Msg::PaintText),
    (STRONG, Msg::PaintStrong),
    (MUTED, Msg::PaintMuted),
    (SIGN, Msg::PaintIcons),
    (MENTION, Msg::PaintMention),
    (BADGE, Msg::PaintBadge),
    (LIVE, Msg::PaintOnline),
    (BUBBLE, Msg::PaintBubble),
    (OWN_BUBBLE, Msg::PaintOwnBubble),
];

/// Colours of one's own, by paint.
pub type Mixed = BTreeMap<Paint, u32>;

const N: usize = PAINTS.len();

/// A colour for every paint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Palette([u32; N]);

/// Words, or a sign that has to be seen, and what they stand on.
type Pair = (Paint, Paint);

/// Everything that is read together.
fn read_together() -> Vec<Pair> {
    let mut pairs = vec![
        (ON_BADGE, BADGE),
        (ON_NOTICE, NOTICE),
        (MENTION, MARKED),
        (WARN, FOR_ME),
        (GOOD, GOOD_BACK),
        (BAD, BAD_BACK),
    ];
    for back in [
        GROUND, PANEL, ASIDE, FIELD, RAISED, HERE, BUTTON, HINT, CHAT, HEAD, COMPOSER, MENU, BUBBLE,
    ] {
        pairs.extend([TEXT, STRONG, MUTED, WARN, BAD, GOOD].map(|front| (front, back)));
    }
    let coloured = [
        CHOSEN, MARKED, GO, STOP, DANGER, GOOD_BACK, BAD_BACK, WARN_BACK, OWN_BUBBLE,
    ];
    pairs.extend(coloured.map(|back| (TEXT, back)));
    pairs
}

/// Everything that only has to be seen.
#[cfg(test)]
fn seen_together() -> Vec<Pair> {
    let mut pairs = vec![(LIVE, FIELD)];
    for back in [GROUND, PANEL, ASIDE, CHAT, HEAD] {
        pairs.extend([(STRONG, back), (CHOSEN_EDGE, back)]);
    }
    pairs
}

impl Palette {
    fn plain(theme: Theme, tint: Tint, mixed: &Mixed) -> Palette {
        let color = |mut paint: Paint| {
            loop {
                if let Some(own) = mixed.get(&paint) {
                    return *own;
                }
                match PAINTS[usize::from(paint.0)].1 {
                    Source::Each(colors) => return colors[theme as usize],
                    Source::Accent(part) => return tint.part(part, theme == Theme::Light),
                    Source::Same(other) => paint = other,
                }
            }
        };
        Palette(std::array::from_fn(|i| color(Paint(i as u8))))
    }

    pub fn get(&self, paint: Paint) -> u32 {
        self.0[usize::from(paint.0)]
    }

    fn contrast(&self, (front, back): Pair) -> f64 {
        contrast(self.get(front), self.get(back))
    }

    /// Pairs that are harder to read than WCAG AA allows, worst first.
    pub fn hard_to_read(&self) -> Vec<(Paint, Paint, f64)> {
        let mut found: Vec<_> = (read_together().into_iter())
            .map(|pair| (pair.0, pair.1, self.contrast(pair)))
            .filter(|(.., c)| *c < 4.5)
            .collect();
        found.sort_by(|a, b| a.2.total_cmp(&b.2));
        found
    }
}

/// The palette of a theme with colours of one's own in it. Those that would make words disappear are
/// left out, and named: a warning can always be read, whatever somebody mixes or imports.
pub fn mix(theme: Theme, tint: Tint, mixed: &Mixed) -> (Palette, Vec<Paint>) {
    let mut mixed = mixed.clone();
    let mut refused = vec![];
    loop {
        let palette = Palette::plain(theme, tint, &mixed);
        let lost = |pair: &Pair| palette.contrast(*pair) < 3.0;
        // Where the colour of a paint was mixed, if it was.
        let origin = |mut paint: Paint| {
            loop {
                if mixed.contains_key(&paint) {
                    return Some(paint);
                }
                let Source::Same(other) = PAINTS[usize::from(paint.0)].1 else {
                    return None;
                };
                paint = other;
            }
        };
        let lost = read_together().into_iter().find(lost);
        let culprit = lost.and_then(|(front, back)| origin(front).or_else(|| origin(back)));
        let Some(culprit) = culprit else {
            return (palette, refused);
        };
        mixed.remove(&culprit);
        refused.push(culprit);
    }
}

/// A whole set of colours from one: as bright as those of `theme`, in the hue of `seed`.
pub fn compose(theme: Theme, seed: u32) -> Mixed {
    let (hue, vivid, _) = to_hsl(seed);
    let plain = Palette::plain(theme, Tint::default(), &Mixed::new());
    let tinted = |paint: Paint, share: f32| {
        let color = as_bright_as(hue, vivid * share, plain.get(paint));
        (paint, color)
    };
    let grounds = [
        GROUND, ASIDE, PANEL, FIELD, COMPOSER, HERE, BUTTON, LINE, EDGE,
    ];
    let mut mixed: Mixed = grounds.map(|paint| tinted(paint, 0.42)).into();
    mixed.extend([TEXT, MUTED].map(|paint| tinted(paint, 0.2)));
    mixed
}

struct Worn {
    palette: Palette,
    theme: Option<Theme>,
    tint: Tint,
    mixed: Mixed,
}

// The window is drawn by one thread; every test has its own.
thread_local! {
    static SYSTEM_IS_LIGHT: Cell<bool> = const { Cell::new(false) };
    static WORN: RefCell<Worn> = RefCell::new(Worn {
        palette: Palette::plain(Theme::Dark, Tint::default(), &Mixed::new()),
        theme: None,
        tint: Tint::default(),
        mixed: Mixed::new(),
    });
}

/// The theme that is drawn when `chosen` is what the person wants.
pub fn of(chosen: Option<Theme>) -> Theme {
    chosen.unwrap_or(if SYSTEM_IS_LIGHT.get() {
        Theme::Light
    } else {
        Theme::Dark
    })
}

/// The theme that is drawn.
pub fn current() -> Theme {
    of(WORN.with_borrow(|w| w.theme))
}

/// Whether everything has to be as plain as it can be.
pub fn high_contrast() -> bool {
    current() == Theme::Contrast
}

/// Draw with these from now on.
pub fn wear(theme: Option<Theme>, tint: Tint, mixed: &Mixed) {
    let (palette, _) = mix(of(theme), tint, mixed);
    WORN.set(Worn {
        palette,
        theme,
        tint,
        mixed: mixed.clone(),
    });
}

/// The colour of `accent` as it is drawn in the theme of now, for whoever chooses one.
pub fn sample(accent: Accent) -> Rgba {
    gpui::rgb(accent.shown())
}

impl Paint {
    /// By its name in the file.
    pub fn named(name: &str) -> Option<Paint> {
        let at = PAINTS.iter().position(|(key, _)| *key == name)?;
        Some(Paint(at as u8))
    }

    pub fn name(self) -> &'static str {
        PAINTS[usize::from(self.0)].0
    }

    pub fn hex(self) -> u32 {
        WORN.with_borrow(|w| w.palette.get(self))
    }

    /// In a theme that is not worn, with the accent that is.
    pub(crate) fn in_theme(self, theme: Theme) -> u32 {
        let tint = WORN.with_borrow(|w| w.tint);
        Palette::plain(theme, tint, &Mixed::new()).get(self)
    }
}

pub fn rgb(paint: Paint) -> Rgba {
    gpui::rgb(paint.hex())
}

/// Draw everything again in the colours of now.
pub fn apply(cx: &mut App) {
    cx.set_global(FieldColors {
        ground: rgb(FIELD).into(),
        edge: rgb(EDGE).into(),
        focus: rgb(CHOSEN_EDGE).into(),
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
    system_is_light(light);
    apply(cx);
}

pub fn system_is_light(light: bool) {
    SYSTEM_IS_LIGHT.set(light);
    let (theme, tint, mixed) = WORN.with_borrow(|w| (w.theme, w.tint, w.mixed.clone()));
    wear(theme, tint, &mixed);
}

/// What the system said last.
pub fn is_system_light() -> bool {
    SYSTEM_IS_LIGHT.get()
}

/// Black or white, whichever can be read on a colour somebody chose.
pub fn on(color: u32) -> Rgba {
    gpui::rgb(if luminance(color) > 0.179 {
        0
    } else {
        0xffffff
    })
}

/// How well two colours can be told apart, as WCAG counts it: 1 to 21.
pub fn contrast(a: u32, b: u32) -> f64 {
    let (a, b) = (luminance(a) + 0.05, luminance(b) + 0.05);
    a.max(b) / a.min(b)
}

/// The relative luminance of WCAG.
pub fn luminance(hex: u32) -> f64 {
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

/// Hue in degrees, saturation and lightness from 0 to 1.
pub fn to_hsl(hex: u32) -> (f32, f32, f32) {
    let part = |shift: u32| ((hex >> shift) & 0xff) as f32 / 255.;
    let (r, g, b) = (part(16), part(8), part(0));
    let (most, least) = (r.max(g).max(b), r.min(g).min(b));
    let (l, range) = ((most + least) / 2., most - least);
    if range == 0. {
        return (0., 0., l);
    }
    let s = range / (1. - (2. * l - 1.).abs());
    let h = if most == r {
        (g - b) / range
    } else if most == g {
        (b - r) / range + 2.
    } else {
        (r - g) / range + 4.
    };
    ((h * 60.).rem_euclid(360.), s.min(1.), l)
}

pub fn from_hsl(h: f32, s: f32, l: f32) -> u32 {
    let (h, s, l) = (h.rem_euclid(360.), s.clamp(0., 1.), l.clamp(0., 1.));
    let part = |n: f32| {
        let k = (n + h / 30.) % 12.;
        let c = l - s * l.min(1. - l) * (k - 3.).min(9. - k).clamp(-1., 1.);
        (c * 255.).round() as u32
    };
    part(0.) << 16 | part(8.) << 8 | part(4.)
}

/// A colour of this hue that is as bright to the eye as `like`, so that it reads as well.
fn as_bright_as(hue: f32, vivid: f32, like: u32) -> u32 {
    let wanted = luminance(like);
    let (mut low, mut high) = (0f32, 1f32);
    for _ in 0..18 {
        let middle = (low + high) / 2.;
        if luminance(from_hsl(hue, vivid, middle)) < wanted {
            low = middle;
        } else {
            high = middle;
        }
    }
    from_hsl(hue, vivid, (low + high) / 2.)
}

/// `#rrggbb` or `#rgb`, with or without the sign.
pub fn parse_hex(text: &str) -> Option<u32> {
    let digits = text.trim();
    let digits = digits.strip_prefix('#').unwrap_or(digits);
    if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let value = u32::from_str_radix(digits, 16).ok()?;
    match digits.len() {
        6 => Some(value),
        3 => Some([8, 4, 0].into_iter().fold(0, |all, shift| {
            let part = (value >> shift) & 0xf;
            all << 8 | part << 4 | part
        })),
        _ => None,
    }
}

pub fn write_hex(color: u32) -> String {
    format!("#{color:06x}")
}

/// `front` over `back`, with `alpha` of it to be seen.
pub fn blend(front: u32, back: u32, alpha: f32) -> u32 {
    [16, 8, 0].into_iter().fold(0, |all, shift| {
        let part = |c: u32| ((c >> shift) & 0xff) as f32;
        let mixed = part(front) * alpha + part(back) * (1. - alpha);
        all << 8 | mixed.round() as u32
    })
}

/// How much there is left to see of what cannot be pressed.
pub const OFF: f64 = 0.72;

/// Lets a little of what is behind it through.
pub fn veil(paint: Paint) -> Rgba {
    Rgba {
        a: 0.8,
        ..rgb(paint)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every pair that is too close in some theme.
    fn too_close(least: f64, pairs: &[Pair]) -> Vec<String> {
        let mut found = vec![];
        for (theme, name, _) in Theme::ALL {
            for (accent, accented, _) in Accent::ALL {
                let palette = Palette::plain(theme, Tint::Named(accent), &Mixed::new());
                for (front, back) in pairs {
                    let c = palette.contrast((*front, *back));
                    if c < least {
                        let (front, back) = (front.name(), back.name());
                        found.push(format!("{name} {accented}: {front} on {back} {c:.2}"));
                    }
                }
            }
        }
        found.sort();
        found.dedup();
        found
    }

    /// Colours that look random and are the same every time.
    fn colors(seed: u32) -> impl Iterator<Item = u32> {
        let mut state = seed;
        std::iter::repeat_with(move || {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            state >> 8
        })
    }

    #[test]
    fn every_theme_can_be_read() {
        assert_eq!(too_close(4.5, &read_together()), [""; 0]);
    }

    #[test]
    fn what_is_chosen_and_what_cannot_be_is_seen_in_every_theme() {
        for (theme, name, _) in Theme::ALL {
            let palette = Palette::plain(theme, Tint::default(), &Mixed::new());
            for back in [RAISED, BUTTON, CHOSEN] {
                // The little pictures of places, drawn in the colour of letters.
                assert!(palette.contrast((TEXT, back)) >= 4.5, "{name} {back:?}");
            }
            let edge = palette.contrast((CHOSEN_EDGE, RAISED));
            assert!(edge >= 3., "{name}: {edge:.2}");
            // Letters of a button that cannot be pressed.
            let mix = |front: u32, back: u32, at: u32| {
                let of = |n: u32| f64::from(n >> at & 255);
                ((of(front) * OFF + of(back) * (1. - OFF)).round() as u32) << at
            };
            let pale =
                |front, back| mix(front, back, 0) | mix(front, back, 8) | mix(front, back, 16);
            let ground = palette.get(RAISED);
            let button = pale(palette.get(BUTTON), ground);
            let c = contrast(pale(palette.get(TEXT), ground), button);
            assert!(c >= 4.5, "{name}: {c:.2}");
        }
    }

    #[test]
    fn the_theme_for_weak_eyes_has_much_more_contrast() {
        let palette = Palette::plain(Theme::Contrast, Tint::default(), &Mixed::new());
        for back in [GROUND, PANEL, ASIDE, FIELD, RAISED, HERE, BUTTON] {
            for front in [TEXT, STRONG, MUTED, WARN, BAD, GOOD] {
                assert!(palette.contrast((front, back)) >= 7., "{front:?} {back:?}");
            }
            assert!(palette.contrast((EDGE, back)) >= 3., "{back:?}");
        }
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
        assert_eq!(too_close(3.0, &seen_together()), [""; 0]);
    }

    #[test]
    fn whatever_is_mixed_nothing_disappears() {
        let all: Vec<Paint> = (0..N).map(|i| Paint(i as u8)).collect();
        let mut some = colors(7);
        for round in 0..400 {
            let theme = Theme::ALL[round % THEMES].0;
            let mixed: Mixed = (all.iter().filter(|p| round % 3 == 0 || p.0 % 3 == 1))
                .map(|p| (*p, some.next().unwrap()))
                .collect();
            let (palette, refused) = mix(theme, Tint::Own(some.next().unwrap()), &mixed);
            for pair in read_together() {
                assert!(palette.contrast(pair) >= 3., "{pair:?} in {theme:?}");
            }
            for paint in &refused {
                assert!(mixed.contains_key(paint));
            }
        }
        // What can be read is worn as it was mixed.
        let mixed = Mixed::from([(CHAT, 0x101820), (TEXT, 0xeeeeee)]);
        let (palette, refused) = mix(Theme::Dark, Tint::default(), &mixed);
        assert_eq!((palette.get(CHAT), palette.get(TEXT)), (0x101820, 0xeeeeee));
        assert_eq!(refused, []);
        // White words cannot stand on white, and what follows the ground goes back with it.
        let mixed = Mixed::from([(GROUND, 0xffffff)]);
        let (palette, refused) = mix(Theme::Dark, Tint::default(), &mixed);
        assert_eq!(refused, [GROUND]);
        assert_eq!(palette.get(CHAT), palette.get(GROUND));
    }

    #[test]
    fn a_palette_made_of_one_colour_can_be_read_as_well_as_the_theme() {
        for seed in colors(11).take(60) {
            for (theme, ..) in Theme::ALL {
                let palette = Palette::plain(theme, Tint::Own(seed), &compose(theme, seed));
                for pair in read_together() {
                    let c = palette.contrast(pair);
                    assert!(c >= 4.3, "{seed:06x} {theme:?} {pair:?} {c:.2}");
                }
            }
        }
    }

    #[test]
    fn colours_survive_the_way_to_hsl_and_back_and_to_text() {
        for color in (0..0x1000000).step_by(0x2f1b) {
            let (h, s, l) = to_hsl(color);
            let back = from_hsl(h, s, l);
            for shift in [16, 8, 0] {
                let part = |c: u32| ((c >> shift) & 0xff) as i32;
                assert!(
                    (part(color) - part(back)).abs() <= 1,
                    "{color:06x} {back:06x}"
                );
            }
            assert_eq!(parse_hex(&write_hex(color)), Some(color));
        }
        assert_eq!(parse_hex(" 1af "), Some(0x11aaff));
        for bad in ["", "#", "#12345", "red", "+12345", "#1234567", "#12 456"] {
            assert_eq!(parse_hex(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_system_decides_while_nothing_is_chosen() {
        system_is_light(false);
        wear(None, Tint::default(), &Mixed::new());
        assert_eq!((current(), GROUND.hex()), (Theme::Dark, 0x1a1d2a));
        system_is_light(true);
        assert_eq!((current(), GROUND.hex()), (Theme::Light, 0xffffff));
        wear(
            Some(Theme::Midnight),
            Tint::Named(Accent::Rose),
            &Mixed::new(),
        );
        assert_eq!((current(), GROUND.hex()), (Theme::Midnight, 0x10142a));
        assert_eq!(CHOSEN_EDGE.hex(), 0xf472a5);
    }

    #[test]
    fn every_paint_has_a_name_of_its_own() {
        for (i, (name, _)) in PAINTS.iter().enumerate() {
            assert_eq!(Paint::named(name), Some(Paint(i as u8)), "{name}");
        }
        for (i, (paint, _)) in OWN.iter().enumerate() {
            assert!(!OWN[..i].iter().any(|(p, _)| p == paint));
        }
    }
}
