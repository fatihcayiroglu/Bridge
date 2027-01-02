//! How the client looks, as data: a theme, colours of one's own, sizes, and where things stand.
//!
//! A [`Look`] has nothing in it but known names with values inside known limits. A file from somebody
//! else is read by the same rules as one's own: what is unknown is left out and named, nothing in it
//! is run, opened or fetched. Whatever a look says, the rail, the settings, warnings, questions and the
//! emergency stop are drawn by the same code in the same places reachable by keyboard.
//!
//! What is tried in the studio is a [`Trial`]: it is drawn at once and written down only when it is
//! applied. The file that was fine at the last start is kept next to the one in use.

use std::{
    cell::{Cell, RefCell},
    fs,
    path::{Path, PathBuf},
    rc::Rc,
};

use serde_json::{Map, Value, json};

use crate::i18n::{self, Msg};
use crate::social::shared_look::Shared;
use crate::state::{AppState, Panel};
use crate::theme::{self, Accent, Mixed, Paint, Theme, Tint};
use crate::ui::modules::{LIKED, Module};

pub const VERSION: u64 = 1;
const FORMAT: &str = "bridge-appearance";
/// A look is a few hundred bytes; with every colour mixed about three thousand.
pub const LARGEST: usize = 64 * 1024;
pub const MOST_PROFILES: usize = 100;
pub const LONGEST_NAME: usize = 60;
const MOST_STEPS: usize = 100;

/// A number that can be turned within limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Dial(u8);

pub struct DialInfo {
    key: &'static str,
    pub least: f32,
    pub usual: f32,
    pub most: f32,
    pub step: f32,
    pub unit: &'static str,
    pub label: Msg,
}

/// One of a few possibilities; the first one is usual.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pick(u8);

pub struct PickInfo {
    key: &'static str,
    pub label: Msg,
    pub options: &'static [(&'static str, Msg)],
}

macro_rules! dials {
    ($($name:ident $key:literal $least:literal $usual:literal $most:literal $step:literal $unit:literal $label:ident;)*) => {
        #[allow(clippy::upper_case_acronyms, non_camel_case_types)]
        enum DialPlace { $($name,)* }
        impl Dial { $(pub const $name: Dial = Dial(DialPlace::$name as u8);)* }
        pub const DIALS: &[DialInfo] = &[$(DialInfo {
            key: $key, least: $least, usual: $usual, most: $most, step: $step, unit: $unit,
            label: Msg::$label,
        },)*];
    };
}

macro_rules! picks {
    ($($name:ident $key:literal $label:ident [$($option:literal $words:ident),*];)*) => {
        #[allow(clippy::upper_case_acronyms, non_camel_case_types)]
        enum PickPlace { $($name,)* }
        impl Pick { $(pub const $name: Pick = Pick(PickPlace::$name as u8);)* }
        pub const PICKS: &[PickInfo] = &[$(PickInfo {
            key: $key, label: Msg::$label, options: &[$(($option, Msg::$words)),*],
        },)*];
    };
}

dials! {
    TEXT "textSize" 80. 100. 160. 5. " %" TextSize;
    LINES "lineHeight" 120. 160. 200. 5. " %" LineHeight;
    WEIGHT "messageWeight" 300. 400. 700. 100. "" MessageWeight;
    TIME "timeSize" 9. 12. 16. 1. " px" TimeSize;
    AVATAR "avatarSize" 20. 36. 56. 2. " px" AvatarSize;
    GAP "messageGap" 0. 10. 28. 1. " px" MessageGap;
    BUBBLE "bubbleCorner" 0. 14. 24. 1. " px" BubbleCorner;
    CORNER "corner" 0. 100. 200. 10. " %" CornerSize;
    BORDER "border" 0. 1. 3. 1. " px" BorderSize;
    SHADOW "shadow" 0. 100. 200. 10. " %" ShadowSize;
    ICON "iconSize" 80. 100. 130. 5. " %" IconSize;
    STROKE "iconStroke" 100. 180. 260. 10. " %" IconStroke;
    SPEED "motionSpeed" 25. 100. 300. 25. " %" MotionSpeed;
    PANELS "panelOpacity" 55. 100. 100. 5. " %" PanelOpacity;
    ANGLE "gradientAngle" 0. 160. 360. 10. "°" GradientAngle;
    PICTURE "pictureOpacity" 5. 35. 60. 5. " %" PictureOpacity;
    BLUR "pictureBlur" 0. 0. 40. 2. " px" PictureBlur;
    VIDEO_ROOM "videoRoom" 20. 42. 70. 2. " %" VideoRoom;
    VIDEO_GAP "videoGap" 0. 8. 24. 2. " px" VideoGap;
    VIDEO_CORNER "videoCorner" 0. 10. 28. 2. " px" VideoCorner;
    RATE "frameRate" 30. 60. 480. 5. "" PaceRate;
}

picks! {
    RAIL "rail" RailPlace ["left" SideLeft, "right" SideRight, "top" SideTop, "bottom" SideBottom];
    FRAME "frame" FrameStyle ["bridge" LayoutBridge, "original" LayoutOriginal];
    SIDEBAR "sidebar" SidebarPlace ["left" SideLeft, "right" SideRight];
    ASIDE "aside" AsidePlace ["right" SideRight, "left" SideLeft, "float" SideFloat];
    OWN_BAR "ownBar" OwnBarPlace ["bottom" SideBottom, "top" SideTop];
    COMPOSER "composer" ComposerPlace ["split" ToolsSplit, "right" SideRight, "left" SideLeft];
    STYLE "messages" MessageStyle ["grouped" StyleGrouped, "bubbles" StyleBubbles, "compact" StyleCompact, "spacious" StyleSpacious, "minimal" StyleMinimal, "cards" StyleCards];
    DIRECT "directMessages" DirectStyle ["same" StyleSame, "grouped" StyleGrouped, "bubbles" StyleBubbles, "compact" StyleCompact, "spacious" StyleSpacious, "minimal" StyleMinimal, "cards" StyleCards];
    GROUPS "groupMessages" GroupStyle ["same" StyleSame, "grouped" StyleGrouped, "bubbles" StyleBubbles, "compact" StyleCompact, "spacious" StyleSpacious, "minimal" StyleMinimal, "cards" StyleCards];
    SHAPE "avatarShape" AvatarShape ["round" ShapeRound, "soft" ShapeSoft, "square" ShapeSquare, "none" ShapeNone];
    TIMES "times" TimePlace ["beside" TimeBeside, "right" SideRight, "hover" OnHover, "none" ShapeNone];
    TOOLS "messageTools" ToolsWhen ["hover" OnHover, "always" AlwaysShown];
    ICONS "icons" IconStyle ["outline" IconOutline, "filled" IconFilled, "geometric" IconGeometric];
    GROUND "background" Background ["solid" BackSolid, "gradient" BackGradient, "picture" BackPicture];
    WATCH "watch" WatchMode ["grid" WatchGrid, "focus" WatchFocus, "theater" WatchTheater, "float" WatchFloat, "compact" WatchCompact];
    VIDEO_NAMES "videoNames" VideoNames ["bottom" SideBottom, "top" SideTop, "hover" OnHover];
    RING "speakerRing" SpeakerRing ["green" ColourGreen, "amber" AccentAmber, "bright" RingBright];
    VIDEO_GROUND "videoGround" VideoGround ["black" GroundBlack, "grey" GroundGrey, "theme" GroundTheme];
    FIT "pictureFit" PictureFit ["cover" FitCover, "whole" FitWhole];
    MOTION "motion" MotionLabel ["usual" MotionUsual, "calm" ReduceMotion];
    PACE "pace" PaceLabel ["auto" PaceAuto, "performance" PacePerformance, "balanced" PaceBalanced, "saver" PaceSaver, "custom" PaceCustom];
    DETAIL "worldDetail" WorldDetail ["auto" PaceAuto, "fine" DetailFine, "plain" DetailPlain];
}

impl Dial {
    pub fn all() -> impl Iterator<Item = Dial> {
        (0..DIALS.len() as u8).map(Dial)
    }

    pub fn info(self) -> &'static DialInfo {
        &DIALS[usize::from(self.0)]
    }

    pub fn key(self) -> &'static str {
        self.info().key
    }

    /// The nearest value that is allowed.
    fn within(self, value: f32) -> f32 {
        let i = self.info();
        if !value.is_finite() {
            return i.usual;
        }
        let steps = ((value - i.least) / i.step).round();
        (i.least + steps * i.step).clamp(i.least, i.most)
    }
}

impl Pick {
    pub fn all() -> impl Iterator<Item = Pick> {
        (0..PICKS.len() as u8).map(Pick)
    }

    pub fn info(self) -> &'static PickInfo {
        &PICKS[usize::from(self.0)]
    }

    pub fn key(self) -> &'static str {
        self.info().key
    }

    fn option(self, name: &str) -> Option<u8> {
        let at = self
            .info()
            .options
            .iter()
            .position(|(key, _)| *key == name)?;
        Some(at as u8)
    }
}

/// What can have a font of its own.
pub const FONTS: [(&str, Msg); 3] = [
    ("interface", Msg::FontInterface),
    ("messages", Msg::FontMessages),
    ("headings", Msg::FontHeadings),
];

/// The panels that may have a button above the conversation. The others stay in the menu next to them.
pub const HEADER: [(&str, Panel); 13] = [
    ("pins", Panel::Pins),
    ("notifications", Panel::Notifications),
    ("search", Panel::Search),
    ("friends", Panel::Friends),
    ("members", Panel::Members),
    ("groups", Panel::Groups),
    ("saved", Panel::Saved),
    ("events", Panel::Events),
    ("pages", Panel::Pages),
    ("polls", Panel::Polls),
    ("later", Panel::Later),
    ("stickers", Panel::Stickers),
    ("sounds", Panel::Sounds),
];

#[derive(Debug, Clone, PartialEq)]
pub struct Look {
    pub name: String,
    pub theme: Option<Theme>,
    pub tint: Tint,
    pub mixed: Mixed,
    dials: [f32; DIALS.len()],
    picks: [u8; PICKS.len()],
    pub fonts: [Option<String>; FONTS.len()],
    pub header: Vec<Panel>,
    /// The parts of Bridge that stand on the rail, in the order the person wants.
    pub modules: Vec<Module>,
    /// The picture behind the window, by the name it was stored under.
    pub picture: Option<String>,
    /// The package of the marketplace it came from. Only this computer says so, never a file.
    pub package: Option<String>,
}

impl Default for Look {
    fn default() -> Self {
        Look {
            name: "Bridge".into(),
            theme: None,
            tint: Tint::default(),
            mixed: Mixed::new(),
            dials: std::array::from_fn(|i| DIALS[i].usual),
            picks: [0; PICKS.len()],
            fonts: [const { None }; FONTS.len()],
            header: vec![
                Panel::Members,
                Panel::Pins,
                Panel::Search,
                Panel::Notifications,
            ],
            modules: vec![],
            picture: None,
            package: None,
        }
    }
}

/// Why a file is not a look.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    TooLarge,
    /// Not JSON, or something else.
    NotOne,
    /// Made by a later Bridge, in a way this one does not know.
    Newer,
}

impl Refusal {
    pub fn words(&self) -> &'static str {
        i18n::t(match self {
            Refusal::TooLarge => Msg::LookTooLarge,
            Refusal::NotOne => Msg::LookNotOne,
            Refusal::Newer => Msg::LookNewer,
        })
    }
}

/// A name somebody gave, without anything that would break a line or hide.
fn tidy_name(name: &str) -> String {
    let visible = name.chars().filter(|c| !c.is_control());
    let name: String = visible.take(LONGEST_NAME).collect();
    let name = name.trim();
    if name.is_empty() { "Bridge" } else { name }.to_string()
}

fn picture_name(name: &str) -> bool {
    name.len() == 16 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Look {
    pub fn dial(&self, dial: Dial) -> f32 {
        self.dials[usize::from(dial.0)]
    }

    pub fn turn(&mut self, dial: Dial, value: f32) {
        self.dials[usize::from(dial.0)] = dial.within(value);
    }

    /// The name of what was picked.
    pub fn pick(&self, pick: Pick) -> &'static str {
        pick.info().options[usize::from(self.picks[usize::from(pick.0)])].0
    }

    /// Names that are not known change nothing.
    pub fn choose(&mut self, pick: Pick, option: &str) {
        if let Some(at) = pick.option(option) {
            self.picks[usize::from(pick.0)] = at;
        }
    }

    pub fn calm(&self) -> bool {
        self.pick(Pick::MOTION) != "usual" || self.pick(Pick::PACE) == "saver"
    }

    /// How often the window is drawn is a matter of the computer. It does not come with a look
    /// that somebody else made.
    pub fn pace_like(&mut self, other: &Look) {
        self.choose(Pick::PACE, other.pick(Pick::PACE));
        self.turn(Dial::RATE, other.dial(Dial::RATE));
        self.choose(Pick::DETAIL, other.pick(Pick::DETAIL));
    }

    /// The most pictures in a second, and whether the screen is kept fast after input.
    pub fn pace(&self, sparing: bool) -> (Option<u32>, bool) {
        match self.pick(Pick::PACE) {
            "performance" => (None, true),
            "balanced" => (None, false),
            "saver" => (Some(30), false),
            "custom" => (Some(self.dial(Dial::RATE) as u32), true),
            _ => (None, !sparing),
        }
    }

    /// Only what differs from the usual is written, so that the usual can become better later.
    pub fn to_json(&self) -> Value {
        let mut out = json!({ "format": FORMAT, "version": VERSION, "name": self.name });
        let mut put = |key: &str, value: Map<String, Value>| {
            if !value.is_empty() {
                out[key] = value.into();
            }
        };
        let colors = self.mixed.iter();
        let colors = colors.map(|(p, color)| (p.name().into(), theme::write_hex(*color).into()));
        put("colors", colors.collect());
        let turned = Dial::all().filter(|d| self.dial(*d) != d.info().usual);
        put(
            "dials",
            turned
                .map(|d| (d.key().into(), self.dial(d).into()))
                .collect(),
        );
        let picked = Pick::all().filter(|p| self.picks[usize::from(p.0)] != 0);
        put(
            "picks",
            picked
                .map(|p| (p.key().into(), self.pick(p).into()))
                .collect(),
        );
        let fonts = FONTS.iter().zip(&self.fonts);
        let fonts = fonts.filter_map(|((key, _), f)| Some((key.to_string(), f.clone()?.into())));
        put("fonts", fonts.collect());
        if let Some(theme) = self.theme {
            out["theme"] = theme.name().into();
        }
        out["accent"] = match self.tint {
            Tint::Named(accent) => Accent::ALL[accent as usize].1.into(),
            Tint::Own(color) => theme::write_hex(color).into(),
        };
        if self.header != Look::default().header {
            let name = |panel: &Panel| HEADER.iter().find(|(_, p)| p == panel).map(|(n, _)| *n);
            out["header"] = self.header.iter().filter_map(name).collect();
        }
        if !self.modules.is_empty() {
            out["modules"] = self.modules.iter().map(|m| m.key()).collect();
        }
        if let Some(picture) = &self.picture {
            out["picture"] = picture.as_str().into();
        }
        if let Some(package) = &self.package {
            out["package"] = package.as_str().into();
        }
        out
    }

    /// The look in `text`, and what in it was not understood.
    pub fn read(text: &[u8]) -> Result<(Look, Vec<String>), Refusal> {
        if text.len() > LARGEST {
            return Err(Refusal::TooLarge);
        }
        let mut value: Value = serde_json::from_slice(text).map_err(|_| Refusal::NotOne)?;
        if let Some(fields) = value.as_object_mut() {
            fields.remove("package");
        }
        Look::from_json(&value)
    }

    fn from_json(value: &Value) -> Result<(Look, Vec<String>), Refusal> {
        let fields = value.as_object().ok_or(Refusal::NotOne)?;
        if value["format"] != FORMAT {
            return Err(Refusal::NotOne);
        }
        // An older version will be brought up to date here, step by step.
        match value["version"].as_u64() {
            Some(VERSION) => {}
            Some(later) if later > VERSION => return Err(Refusal::Newer),
            _ => return Err(Refusal::NotOne),
        }
        let mut look = Look::default();
        let mut unknown = vec![];
        for (key, value) in fields {
            let mut each = |take: &mut dyn FnMut(&str, &Value) -> bool| match value.as_object() {
                Some(entries) => {
                    for (name, value) in entries {
                        if !take(name, value) {
                            unknown.push(format!("{key}.{name}"));
                        }
                    }
                    true
                }
                None => false,
            };
            let known = match key.as_str() {
                "format" | "version" => true,
                "name" => value.as_str().is_some_and(|name| {
                    look.name = tidy_name(name);
                    true
                }),
                "theme" => {
                    look.theme = value.as_str().and_then(Theme::named);
                    look.theme.is_some()
                }
                "accent" => value.as_str().is_some_and(|name| {
                    let named = Accent::ALL.iter().find(|a| a.1 == name);
                    let own = theme::parse_hex(name).filter(|_| name.starts_with('#'));
                    let tint = named.map(|a| Tint::Named(a.0)).or(own.map(Tint::Own));
                    look.tint = tint.unwrap_or_default();
                    tint.is_some()
                }),
                "colors" => each(&mut |name, value| {
                    let paint = theme::OWN.iter().find(|(p, _)| p.name() == name);
                    let color = value.as_str().and_then(theme::parse_hex);
                    if let (Some((paint, _)), Some(color)) = (paint, color) {
                        look.mixed.insert(*paint, color);
                        return true;
                    }
                    false
                }),
                "dials" => each(&mut |name, value| {
                    let dial = Dial::all().find(|d| d.key() == name);
                    if let (Some(dial), Some(value)) = (dial, value.as_f64()) {
                        look.turn(dial, value as f32);
                        return true;
                    }
                    false
                }),
                "picks" => each(&mut |name, value| {
                    let pick = Pick::all().find(|p| p.key() == name);
                    let option = value.as_str();
                    let known = pick.zip(option).filter(|(p, o)| p.option(o).is_some());
                    if let Some((pick, option)) = known {
                        look.choose(pick, option);
                    }
                    known.is_some()
                }),
                "fonts" => each(&mut |name, value| {
                    let at = FONTS.iter().position(|(key, _)| *key == name);
                    let font = value.as_str().filter(|f| !f.trim().is_empty());
                    if let (Some(at), Some(font)) = (at, font) {
                        look.fonts[at] = Some(tidy_name(font));
                        return true;
                    }
                    false
                }),
                "header" => value.as_array().is_some_and(|names| {
                    look.header.clear();
                    for name in names.iter().filter_map(Value::as_str) {
                        let panel = HEADER.iter().find(|(key, _)| *key == name);
                        match panel {
                            Some((_, p)) if !look.header.contains(p) => look.header.push(*p),
                            _ => unknown.push(format!("header.{name}").chars().take(80).collect()),
                        }
                    }
                    true
                }),
                "modules" => value.as_array().is_some_and(|names| {
                    look.modules.clear();
                    for name in names.iter().filter_map(Value::as_str) {
                        match Module::named(name) {
                            Some(m) if !look.modules.contains(&m) && look.modules.len() < LIKED => {
                                look.modules.push(m)
                            }
                            _ => unknown.push(format!("modules.{name}").chars().take(80).collect()),
                        }
                    }
                    true
                }),
                "picture" => {
                    look.picture = value.as_str().filter(|n| picture_name(n)).map(Into::into);
                    look.picture.is_some()
                }
                "package" => {
                    let id = value
                        .as_str()
                        .filter(|id| !id.is_empty() && id.len() <= 100);
                    look.package = id.map(Into::into);
                    look.package.is_some()
                }
                _ => false,
            };
            if !known {
                unknown.push(key.clone());
            }
        }
        unknown.truncate(20);
        for name in &mut unknown {
            *name = name.chars().filter(|c| !c.is_control()).take(80).collect();
        }
        Ok((look, unknown))
    }

    /// To give to somebody else. A picture is one's own and stays here.
    pub fn export(&self) -> String {
        let mut look = self.clone();
        look.package = None;
        if look.picture.take().is_some() && look.pick(Pick::GROUND) == "picture" {
            look.choose(Pick::GROUND, "solid");
        }
        serde_json::to_string_pretty(&look.to_json()).unwrap_or_default()
    }
}

/// An arrangement: its key, its name, and what is not as usual in it.
type Layout = (
    &'static str,
    Msg,
    &'static [(Pick, &'static str)],
    &'static [(Dial, f32)],
);

/// How large text is in the arrangement that looks as Bridge did before its scale was made larger.
const ORIGINAL_TEXT: f32 = 95.;
/// What had a button above the conversation then.
const ORIGINAL_HEADER: [Panel; 3] = [Panel::Pins, Panel::Notifications, Panel::Search];

/// Arrangements to begin with. What is not named is as usual; colours, the size of text and motion
/// stay as they are.
pub const LAYOUTS: [Layout; 9] = [
    ("bridge", Msg::LayoutBridge, &[], &[]),
    (
        "original",
        Msg::LayoutOriginal,
        &[(Pick::FRAME, "original")],
        &[(Dial::TEXT, ORIGINAL_TEXT)],
    ),
    (
        "community",
        Msg::LayoutCommunity,
        &[(Pick::STYLE, "cards")],
        &[(Dial::AVATAR, 40.)],
    ),
    (
        "messenger",
        Msg::LayoutMessenger,
        &[
            (Pick::RAIL, "bottom"),
            (Pick::STYLE, "bubbles"),
            (Pick::OWN_BAR, "top"),
            (Pick::COMPOSER, "right"),
        ],
        &[(Dial::AVATAR, 32.), (Dial::CORNER, 150.)],
    ),
    (
        "productivity",
        Msg::LayoutProductivity,
        &[
            (Pick::RAIL, "top"),
            (Pick::STYLE, "minimal"),
            (Pick::TIMES, "right"),
        ],
        &[(Dial::CORNER, 50.), (Dial::GAP, 6.)],
    ),
    (
        "gaming",
        Msg::LayoutGaming,
        &[
            (Pick::RAIL, "right"),
            (Pick::SIDEBAR, "right"),
            (Pick::ASIDE, "left"),
            (Pick::STYLE, "compact"),
            (Pick::ICONS, "filled"),
        ],
        &[(Dial::CORNER, 40.)],
    ),
    (
        "minimal",
        Msg::ThemeMinimal,
        &[
            (Pick::STYLE, "minimal"),
            (Pick::SHAPE, "none"),
            (Pick::TIMES, "hover"),
        ],
        &[(Dial::BORDER, 0.), (Dial::SHADOW, 0.), (Dial::STROKE, 140.)],
    ),
    (
        "compact",
        Msg::StyleCompact,
        &[(Pick::STYLE, "compact")],
        &[(Dial::AVATAR, 20.), (Dial::GAP, 2.), (Dial::LINES, 135.)],
    ),
    (
        "comfortable",
        Msg::LayoutComfortable,
        &[(Pick::STYLE, "spacious")],
        &[(Dial::AVATAR, 44.), (Dial::GAP, 18.), (Dial::LINES, 175.)],
    ),
];

impl Look {
    pub fn arrange_like(&mut self, layout: &str) {
        let Some((_, _, picks, dials)) = LAYOUTS.iter().find(|l| l.0 == layout) else {
            return;
        };
        let usual = Look::default();
        // Its size of text came with it, and goes with it.
        if self.pick(Pick::FRAME) == "original" && self.dial(Dial::TEXT) == ORIGINAL_TEXT {
            self.turn(Dial::TEXT, Dial::TEXT.info().usual);
        }
        let kept = [
            Pick::MOTION,
            Pick::PACE,
            Pick::DETAIL,
            Pick::GROUND,
            Pick::FIT,
            Pick::WATCH,
            Pick::VIDEO_NAMES,
            Pick::RING,
            Pick::VIDEO_GROUND,
        ];
        for pick in Pick::all().filter(|p| !kept.contains(p)) {
            self.choose(pick, usual.pick(pick));
        }
        let kept = [
            Dial::TEXT,
            Dial::SPEED,
            Dial::PANELS,
            Dial::ANGLE,
            Dial::PICTURE,
            Dial::BLUR,
            Dial::RATE,
            Dial::VIDEO_ROOM,
            Dial::VIDEO_GAP,
            Dial::VIDEO_CORNER,
        ];
        for dial in Dial::all().filter(|d| !kept.contains(d)) {
            self.turn(dial, dial.info().usual);
        }
        self.header = match layout {
            "original" => ORIGINAL_HEADER.into(),
            _ => usual.header,
        };
        picks
            .iter()
            .for_each(|(pick, option)| self.choose(*pick, option));
        dials
            .iter()
            .for_each(|(dial, value)| self.turn(*dial, *value));
    }

    /// Put on a theme that comes with Bridge. Colours of one's own go.
    pub fn dress(&mut self, theme: Option<Theme>) {
        self.theme = theme;
        self.mixed.clear();
        let glass = theme == Some(Theme::Glass);
        self.choose(Pick::GROUND, if glass { "gradient" } else { "solid" });
        self.turn(Dial::PANELS, if glass { 70. } else { 100. });
    }
}

/// When a profile puts itself on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum When {
    /// Between two times of the day, in minutes; it may go over midnight.
    Between(u16, u16),
    SystemLight,
    SystemDark,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    pub when: When,
    /// The name of the profile.
    pub profile: String,
}

pub fn clock(minutes: u16) -> String {
    format!("{:02}:{:02}", minutes / 60, minutes % 60)
}

pub fn parse_clock(text: &str) -> Option<u16> {
    let (h, m) = text.trim().split_once(':')?;
    let (h, m) = (h.parse::<u16>().ok()?, m.parse::<u16>().ok()?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

impl Rule {
    fn holds(&self, minute: u16, light: bool) -> bool {
        match self.when {
            When::Between(from, to) if from <= to => (from..to).contains(&minute),
            When::Between(from, to) => minute >= from || minute < to,
            When::SystemLight => light,
            When::SystemDark => !light,
        }
    }

    fn to_json(&self) -> Value {
        match self.when {
            When::Between(from, to) => {
                json!({"from": clock(from), "to": clock(to), "profile": self.profile})
            }
            When::SystemLight => json!({"system": "light", "profile": self.profile}),
            When::SystemDark => json!({"system": "dark", "profile": self.profile}),
        }
    }

    fn from_json(value: &Value) -> Option<Rule> {
        let when = match value["system"].as_str() {
            Some("light") => When::SystemLight,
            Some("dark") => When::SystemDark,
            _ => {
                let at = |key: &str| value[key].as_str().and_then(parse_clock);
                When::Between(at("from")?, at("to")?)
            }
        };
        let profile = tidy_name(value["profile"].as_str()?);
        Some(Rule { when, profile })
    }
}

/// The parts of the studio.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Page {
    #[default]
    Themes,
    Colours,
    Layout,
    Text,
    Surfaces,
    Profiles,
}

impl Page {
    pub const ALL: [(Page, &'static str, Msg); 6] = [
        (Page::Themes, "themes", Msg::StudioThemes),
        (Page::Colours, "colours", Msg::StudioColours),
        (Page::Layout, "layout", Msg::StudioLayout),
        (Page::Text, "text", Msg::StudioText),
        (Page::Surfaces, "surfaces", Msg::StudioSurfaces),
        (Page::Profiles, "profiles", Msg::StudioProfiles),
    ];
}

/// Where one is in the studio.
#[derive(Debug, Clone, Default)]
pub struct Studio {
    pub advanced: bool,
    pub page: Page,
    /// The colour that is mixed; without one it is the accent.
    pub paint: Option<Paint>,
    /// Which of `FONTS` is chosen.
    pub font: usize,
    /// A look from a file is shown: what in it was not understood.
    pub offered: Option<Vec<String>>,
    pub deleting: bool,
    pub error: Option<String>,
}

/// What is tried in the studio.
#[derive(Debug, Clone)]
pub struct Trial {
    look: Look,
    undo: Vec<Look>,
    redo: Vec<Look>,
    /// What was changed last: turning one dial is one step, however often it moves.
    last: String,
    /// Shows the look from before.
    pub compare: bool,
}

impl Trial {
    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }
}

#[derive(Debug, Clone)]
pub struct Looks {
    file: Option<PathBuf>,
    profiles: Vec<Look>,
    active: usize,
    pub rules: Vec<Rule>,
    /// It is the same on the person's other devices.
    pub(crate) shared: Option<Shared>,
    /// The rule that held last.
    held: Option<usize>,
    trial: Option<Trial>,
}

impl Default for Looks {
    fn default() -> Self {
        Looks {
            file: None,
            profiles: vec![Look::default()],
            active: 0,
            rules: vec![],
            shared: None,
            held: None,
            trial: None,
        }
    }
}

impl Looks {
    pub fn profiles(&self) -> &[Look] {
        &self.profiles
    }

    pub fn active(&self) -> usize {
        self.active
    }

    /// The look that is kept.
    pub fn kept(&self) -> &Look {
        &self.profiles[self.active]
    }

    /// The look that is edited or, without a trial, kept.
    pub fn edited(&self) -> &Look {
        self.trial.as_ref().map_or(self.kept(), |t| &t.look)
    }

    /// The pictures that a look has, or gets back when a step is undone.
    pub(crate) fn pictures(&self) -> std::collections::HashSet<String> {
        let trial = self.trial.iter();
        let tried = trial.flat_map(|t| t.undo.iter().chain(&t.redo).chain([&t.look]));
        let all = self.profiles.iter().chain(tried);
        all.filter_map(|look| look.picture.clone()).collect()
    }

    pub fn trial(&self) -> Option<&Trial> {
        self.trial.as_ref()
    }

    fn shown(&self) -> &Look {
        match &self.trial {
            Some(trial) if !trial.compare => &trial.look,
            _ => self.kept(),
        }
    }

    fn to_json(&self) -> Value {
        let mut out = json!({
            "version": VERSION,
            "active": self.kept().name,
            "profiles": self.profiles.iter().map(Look::to_json).collect::<Vec<_>>(),
            "rules": self.rules.iter().map(Rule::to_json).collect::<Vec<_>>(),
        });
        if let Some(shared) = &self.shared {
            out["shared"] = shared.to_json();
        }
        out
    }

    fn from_json(value: &Value) -> Option<Looks> {
        let kept = value["profiles"].as_array()?;
        let mut looks = Looks {
            profiles: vec![],
            ..Looks::default()
        };
        // The profile everybody begins with had the name of what is now one of the arrangements.
        let now = |name: &str| match name {
            "Bridge Original" => "Bridge".to_string(),
            name => name.to_string(),
        };
        for look in kept.iter().take(MOST_PROFILES) {
            let (mut look, _) = Look::from_json(look).ok()?;
            look.name = now(&look.name);
            looks.add(look);
        }
        if looks.profiles.is_empty() {
            return None;
        }
        let active = value["active"].as_str().map(now);
        let active = looks
            .profiles
            .iter()
            .position(|l| Some(&l.name) == active.as_ref());
        looks.active = active.unwrap_or(0);
        let rules = value["rules"].as_array().into_iter().flatten();
        let rules = rules.filter_map(Rule::from_json).map(|rule| Rule {
            profile: now(&rule.profile),
            ..rule
        });
        looks.rules = rules.take(20).collect();
        looks.shared = Shared::from_json(&value["shared"]);
        Some(looks)
    }

    fn read(file: &Path) -> Option<Looks> {
        let most = (MOST_PROFILES * LARGEST) as u64;
        if fs::metadata(file).ok()?.len() > most {
            return None;
        }
        let text = fs::read(file).ok()?;
        Looks::from_json(&serde_json::from_slice(&text).ok()?)
    }

    /// Adds a profile under a name nobody else has.
    fn add(&mut self, mut look: Look) -> usize {
        let taken = |name: &str| self.profiles.iter().any(|l| l.name == name);
        let wanted = tidy_name(&look.name);
        look.name = wanted.clone();
        let mut n = 2;
        while taken(&look.name) {
            let start: String = wanted.chars().take(LONGEST_NAME - 5).collect();
            look.name = format!("{start} {n}");
            n += 1;
        }
        self.profiles.push(look);
        self.profiles.len() - 1
    }
}

// The window is drawn by one thread; every test has its own.
thread_local! {
    static WORN: RefCell<Rc<Look>> = RefCell::new(Rc::new(Look::default()));
    static STRAINED: Cell<bool> = const { Cell::new(false) };
    static THROUGH: Cell<f32> = const { Cell::new(1.) };
}

/// The look that is drawn.
pub fn worn() -> Rc<Look> {
    WORN.with_borrow(Rc::clone)
}

/// Whether the window has to do with less than the look asks for: the computer is busy, and the
/// person left it to the program how fast to draw.
pub fn strained() -> bool {
    STRAINED.get() && picked(Pick::PACE) == "auto"
}

/// How many points the picture of the 3D world has.
pub fn world_size() -> (u32, u32) {
    match picked(Pick::DETAIL) {
        // As many as a sharp screen shows there.
        "fine" => (1152, 648),
        "plain" => (480, 270),
        _ if strained() || picked(Pick::PACE) == "saver" => (480, 270),
        _ => (720, 405),
    }
}

pub(crate) fn set_strained(strained: bool) {
    STRAINED.set(strained);
}

/// Nothing moves that does not have to.
pub fn calm() -> bool {
    worn().calm() || strained()
}

pub fn dial(dial: Dial) -> f32 {
    WORN.with_borrow(|look| look.dial(dial))
}

pub fn picked(pick: Pick) -> &'static str {
    WORN.with_borrow(|look| look.pick(pick))
}

/// How opaque the panels are drawn.
pub fn panels_alpha() -> f32 {
    THROUGH.get()
}

/// As opaque as the person wants the panels, or more: words on them can be read whatever shines
/// through.
fn panel_alpha(look: &Look) -> f32 {
    let ground = theme::GROUND.hex();
    let behind = match look.pick(Pick::GROUND) {
        "gradient" => [ground, theme::MARKED.hex()],
        "picture" => {
            let seen = look.dial(Dial::PICTURE) / 100.;
            [0, 0xffffff].map(|c| theme::blend(c, ground, seen))
        }
        _ => return 1.,
    };
    let mut alpha = look.dial(Dial::PANELS) / 100.;
    let can_read = |alpha: f32| {
        let grounds = [theme::CHAT, theme::HEAD, theme::PANEL, theme::ASIDE];
        grounds.iter().all(|panel| {
            behind.iter().all(|behind| {
                let seen = theme::blend(panel.hex(), *behind, alpha);
                let words = [theme::TEXT, theme::STRONG, theme::MUTED];
                words.iter().all(|w| theme::contrast(w.hex(), seen) >= 3.)
            })
        })
    };
    while alpha < 1. && !can_read(alpha) {
        alpha += 0.05;
    }
    alpha.min(1.)
}

fn sibling(file: &Path, name: &str) -> PathBuf {
    file.with_file_name(name)
}

const GOOD: &str = "appearance.good.json";
const TRYING: &str = "appearance.trying";
const BROKEN: &str = "appearance.broken.json";

impl AppState {
    /// Take the looks `file` has, and keep later changes in it. Without the file, what earlier
    /// versions kept in `theme.json` and `layout.json` next to it is taken over.
    ///
    /// Says something when the file could not be used and an older one was taken instead.
    pub fn keep_looks_in(&mut self, file: PathBuf) -> Option<Msg> {
        let (good, trying) = (sibling(&file, GOOD), sibling(&file, TRYING));
        let mut said = None;
        let looks = if !file.exists() {
            Some(before_profiles(&file))
        } else if trying.exists() {
            // The last start with these looks did not last until they were found good.
            said = Some(Msg::LookRestored);
            Looks::read(&good)
        } else {
            let looks = Looks::read(&file);
            if looks.is_none() {
                said = Some(Msg::LookRestored);
                // It is somebody's work: put aside, not thrown away.
                let _ = fs::copy(&file, sibling(&file, BROKEN));
            }
            looks.or_else(|| Looks::read(&good))
        };
        let _ = fs::remove_file(&trying);
        self.looks = looks.unwrap_or_default();
        let unproven = fs::read(&file).ok() != fs::read(&good).ok();
        self.looks.file = Some(file);
        if said.is_some() {
            self.keep_looks();
        } else if unproven {
            let _ = fs::write(&trying, b"");
        }
        self.wear_look();
        said
    }

    /// The window has been there for a while with these looks: they can be gone back to.
    pub fn looks_are_good(&mut self) {
        let Some(file) = &self.looks.file else {
            return;
        };
        let (good, trying) = (sibling(file, GOOD), sibling(file, TRYING));
        let kept = fs::read(file).ok();
        if let Some(kept) = kept.filter(|kept| fs::read(&good).ok().as_ref() != Some(kept)) {
            let _ = bridge_shell::fsutil::write_atomic(&good, &kept);
        }
        let _ = fs::remove_file(trying);
    }

    pub(crate) fn keep_looks(&mut self) {
        let Some(file) = &self.looks.file else {
            return;
        };
        let text = self.looks.to_json().to_string();
        if let Err(why) = bridge_shell::fsutil::write_atomic(file, text.as_bytes()) {
            eprintln!("the looks could not be kept: {why}");
            self.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
        }
    }

    fn wear_look(&self) {
        let look = self.looks.shown();
        theme::wear(look.theme, look.tint, &look.mixed);
        THROUGH.set(panel_alpha(look));
        WORN.set(Rc::new(look.clone()));
    }

    /// Change the look and keep it at once, for the quick choices outside the studio.
    pub fn change_look(&mut self, change: impl Fn(&mut Look)) {
        if let Some(trial) = &mut self.looks.trial {
            change(&mut trial.look);
        }
        let active = self.looks.active;
        change(&mut self.looks.profiles[active]);
        self.keep_looks();
        self.wear_look();
    }

    /// Change the look on trial. Changes with the same `name` in a row are one step.
    pub fn try_look(&mut self, name: &str, change: impl FnOnce(&mut Look)) {
        let look = self.looks.edited().clone();
        let trial = self.looks.trial.get_or_insert_with(|| Trial {
            look: look.clone(),
            undo: vec![],
            redo: vec![],
            last: String::new(),
            compare: false,
        });
        change(&mut trial.look);
        trial.compare = false;
        if trial.look != look {
            if name.is_empty() || trial.last != name {
                trial.undo.push(look);
                if trial.undo.len() > MOST_STEPS {
                    trial.undo.remove(0);
                }
            }
            trial.last = name.to_string();
            trial.redo.clear();
        }
        self.wear_look();
    }

    pub fn undo_look(&mut self) {
        if let Some(trial) = &mut self.looks.trial
            && let Some(before) = trial.undo.pop()
        {
            trial.redo.push(std::mem::replace(&mut trial.look, before));
            trial.last.clear();
        }
        self.wear_look();
    }

    pub fn redo_look(&mut self) {
        if let Some(trial) = &mut self.looks.trial
            && let Some(after) = trial.redo.pop()
        {
            trial.undo.push(std::mem::replace(&mut trial.look, after));
            trial.last.clear();
        }
        self.wear_look();
    }

    pub fn compare_look(&mut self) {
        if let Some(trial) = &mut self.looks.trial {
            trial.compare = !trial.compare;
        }
        self.wear_look();
    }

    /// Whether something is tried that is not kept yet.
    pub fn look_unkept(&self) -> bool {
        let trial = self.looks.trial.as_ref();
        trial.is_some_and(|t| t.look != *self.looks.kept())
    }

    pub fn apply_look(&mut self) {
        if let Some(trial) = self.looks.trial.take() {
            let active = self.looks.active;
            self.looks.profiles[active] = trial.look;
            self.keep_looks();
        }
        self.wear_look();
    }

    pub fn cancel_look(&mut self) {
        self.looks.trial = None;
        self.wear_look();
    }

    pub fn wear_profile(&mut self, at: usize) {
        if at < self.looks.profiles.len() {
            self.looks.trial = None;
            self.looks.active = at;
            self.keep_looks();
        }
        self.wear_look();
    }

    /// A new profile that begins as `look`; it is worn. False when there are too many.
    pub fn add_profile(&mut self, look: Look) -> bool {
        if self.looks.profiles.len() >= MOST_PROFILES {
            return false;
        }
        let at = self.looks.add(look);
        self.wear_profile(at);
        true
    }

    /// Wears the look of a package as a profile of its own; what the person made stays as it is.
    /// Another version takes the place of the one before. False when there are too many profiles.
    pub(crate) fn wear_package(&mut self, id: &str, mut look: Look) -> bool {
        let mine = self.looks.edited();
        look.pace_like(mine);
        look.modules = mine.modules.clone();
        look.picture = None;
        look.package = Some(id.into());
        self.replace_package(id, look)
    }

    /// The profile that came from `id`, or a new one.
    pub(crate) fn replace_package(&mut self, id: &str, mut look: Look) -> bool {
        let mut profiles = self.looks.profiles.iter();
        let Some(at) = profiles.position(|l| l.package.as_deref() == Some(id)) else {
            return self.add_profile(look);
        };
        look.name = self.looks.profiles[at].name.clone();
        self.looks.profiles[at] = look;
        self.wear_profile(at);
        true
    }

    /// False when nothing here came from that package.
    pub(crate) fn take_off_package(&mut self, id: &str) -> bool {
        let of = |l: &Look| l.package.as_deref() == Some(id);
        let Some(at) = self.looks.profiles.iter().position(of) else {
            return false;
        };
        if self.looks.profiles.len() == 1 {
            self.looks.add(Look::default());
        }
        self.remove_profile(at);
        true
    }

    pub fn rename_profile(&mut self, at: usize, name: &str) {
        if name.trim().is_empty() || at >= self.looks.profiles.len() {
            return;
        }
        let mut look = self.looks.profiles.remove(at);
        let before = std::mem::replace(&mut look.name, name.into());
        let added = self.looks.add(look);
        let look = self.looks.profiles.remove(added);
        let name = look.name.clone();
        self.looks.profiles.insert(at, look);
        for rule in self.looks.rules.iter_mut().filter(|r| r.profile == before) {
            rule.profile = name.clone();
        }
        if let Some(trial) = self
            .looks
            .trial
            .as_mut()
            .filter(|_| at == self.looks.active)
        {
            trial.look.name = name;
        }
        self.keep_looks();
    }

    /// The last profile stays.
    pub fn remove_profile(&mut self, at: usize) {
        if self.looks.profiles.len() < 2 || at >= self.looks.profiles.len() {
            return;
        }
        let gone = self.looks.profiles.remove(at);
        self.looks.rules.retain(|r| r.profile != gone.name);
        self.looks.held = None;
        if at == self.looks.active {
            self.looks.trial = None;
            self.looks.active = 0;
        } else if at < self.looks.active {
            self.looks.active -= 1;
        }
        self.keep_looks();
        self.wear_look();
    }

    pub fn set_look_rules(&mut self, rules: Vec<Rule>) {
        self.looks.rules = rules;
        self.looks.held = None;
        self.keep_looks();
    }

    /// The time or the system changed. A rule puts its profile on when it begins to hold; what the
    /// person chooses afterwards stays until another begins. True when the look is another one.
    pub fn follow_rules(&mut self, minute: u16) -> bool {
        let light = theme::is_system_light();
        let holds = self.looks.rules.iter().position(|r| r.holds(minute, light));
        if holds == self.looks.held {
            return false;
        }
        self.looks.held = holds;
        // Nobody's work in the studio is thrown away for this.
        if self.look_unkept() {
            return false;
        }
        let Some(rule) = holds.and_then(|at| self.looks.rules.get(at)) else {
            return false;
        };
        let at = self
            .looks
            .profiles
            .iter()
            .position(|l| l.name == rule.profile);
        let Some(at) = at.filter(|at| *at != self.looks.active) else {
            return false;
        };
        self.wear_profile(at);
        true
    }

    /// Back to a look that is known to work, whatever is worn: the way out when nothing can be read.
    /// The profiles stay.
    pub fn safe_look(&mut self) {
        self.looks.trial = None;
        let plain = Look {
            theme: Some(Theme::Dark),
            ..Look::default()
        };
        let same = |look: &Look| Look {
            name: String::new(),
            ..look.clone()
        };
        let there = (self.looks.profiles.iter()).position(|l| same(l) == same(&plain));
        let at = there.unwrap_or_else(|| self.looks.add(plain));
        self.wear_profile(at);
    }
}

/// What was kept before there were profiles.
fn before_profiles(file: &Path) -> Looks {
    let read = |name: &str| -> Value {
        let text = fs::read(sibling(file, name)).ok();
        let value = text.and_then(|text| serde_json::from_slice(&text).ok());
        value.unwrap_or_default()
    };
    let (theme, layout) = (read("theme.json"), read("layout.json"));
    let mut look = Look {
        theme: theme["theme"].as_str().and_then(Theme::named),
        ..Look::default()
    };
    let accent = Accent::ALL.iter().find(|a| theme["accent"] == a.1);
    look.tint = accent.map_or(Tint::default(), |a| Tint::Named(a.0));
    if let Some(size) = layout["text"].as_f64() {
        look.turn(Dial::TEXT, size as f32);
    }
    if layout["calm"] == true {
        look.choose(Pick::MOTION, "calm");
    }
    Looks {
        profiles: vec![look],
        ..Looks::default()
    }
}

/// What of a look would make words hard or impossible to read, in words.
pub fn warnings(look: &Look) -> (Vec<String>, Vec<Paint>) {
    let (palette, refused) = theme::mix(theme::of(look.theme), look.tint, &look.mixed);
    let label = |paint: Paint| {
        let own = theme::OWN.iter().find(|(p, _)| *p == paint);
        own.map_or(paint.name(), |(_, msg)| i18n::t(*msg))
    };
    let hard = palette.hard_to_read().into_iter().take(4);
    let hard = hard.map(|(front, back, c)| {
        let contrast = format!("{c:.1}");
        i18n::tf(
            Msg::ContrastLow,
            &[
                ("words", label(front)),
                ("ground", label(back)),
                ("n", &contrast),
            ],
        )
    });
    (hard.collect(), refused)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str) -> tempfile::TempDir {
        tempfile::Builder::new().prefix(name).tempdir().unwrap()
    }

    fn colourful() -> Look {
        let mut look = Look {
            name: "Gece".into(),
            theme: Some(Theme::Midnight),
            tint: Tint::Own(0x33aa77),
            header: vec![Panel::Search, Panel::Events],
            modules: vec![Module::World, Module::Center],
            picture: Some("00ff00ff00ff00ff".into()),
            ..Look::default()
        };
        look.mixed.insert(theme::CHAT, 0x101010);
        look.fonts[1] = Some("Atkinson Hyperlegible".into());
        for pick in Pick::all() {
            look.choose(pick, pick.info().options.last().unwrap().0);
        }
        for dial in Dial::all() {
            look.turn(dial, dial.info().least);
        }
        look
    }

    #[test]
    fn the_pace_is_the_one_asked_for() {
        let mut look = Look::default();
        assert_eq!(look.pace(false), (None, true));
        assert_eq!(look.pace(true), (None, false));
        look.choose(Pick::PACE, "performance");
        assert_eq!(look.pace(true), (None, true));
        look.choose(Pick::PACE, "custom");
        look.turn(Dial::RATE, 165.);
        assert_eq!(look.pace(false).0, Some(165));
        look.turn(Dial::RATE, 1.);
        assert_eq!(look.pace(false).0, Some(30));
        assert!(!look.calm());
        look.choose(Pick::PACE, "saver");
        assert_eq!(look.pace(false), (Some(30), false));
        assert!(look.calm());
        // An arrangement of the window says nothing about it.
        look.arrange_like("gaming");
        assert_eq!(look.pick(Pick::PACE), "saver");
    }

    #[test]
    fn the_picture_of_the_world_is_as_fine_as_asked_for() {
        let size = |detail, pace| {
            let mut look = Look::default();
            look.choose(Pick::DETAIL, detail);
            look.choose(Pick::PACE, pace);
            WORN.set(Rc::new(look));
            world_size()
        };
        assert_eq!(size("auto", "auto"), (720, 405));
        assert_eq!(size("auto", "saver"), (480, 270));
        assert_eq!(size("fine", "saver"), (1152, 648), "what was chosen counts");
        assert_eq!(size("plain", "performance"), (480, 270));
        set_strained(true);
        assert_eq!(size("auto", "auto"), (480, 270));
        assert_eq!(size("auto", "performance"), (720, 405));
        set_strained(false);
        WORN.take();
    }

    #[test]
    fn a_look_survives_the_file() {
        for look in [Look::default(), colourful()] {
            let text = look.to_json().to_string();
            assert_eq!(Look::read(text.as_bytes()), Ok((look, vec![])));
        }
        // The usual is not written down.
        let usual = Look::default().to_json();
        assert_eq!(usual.as_object().unwrap().len(), 4, "{usual}");
        // The picture is not given away.
        let (given, _) = Look::read(colourful().export().as_bytes()).unwrap();
        assert_eq!((given.pick(Pick::GROUND), given.picture), ("solid", None));
    }

    #[test]
    fn a_strange_file_changes_only_what_it_may() {
        let strange = json!({
            "format": FORMAT, "version": 1, "name": "\u{7}  Ada\n ", "theme": "sunset",
            "accent": "url(http://x)", "run": "rm -rf /", "picture": "../../secret",
            "colors": {"text": "#fff", "bad": "#000000", "ground": 7, "x": "#123456"},
            "dials": {"textSize": 9000, "gap": 3, "corner": "round", "timeSize": -5},
            "picks": {"rail": "nowhere", "messages": "bubbles"},
            "fonts": {"messages": "", "interface": "a\u{0}b"},
            "header": ["search", "search", "Controller", 3],
        });
        let (look, unknown) = Look::read(strange.to_string().as_bytes()).unwrap();
        assert_eq!((look.name.as_str(), look.theme), ("Ada", None));
        assert_eq!(look.mixed, Mixed::from([(theme::TEXT, 0xffffff)]));
        assert_eq!((look.dial(Dial::TEXT), look.dial(Dial::TIME)), (160., 9.));
        assert_eq!(look.pick(Pick::RAIL), "left");
        assert_eq!(look.pick(Pick::STYLE), "bubbles");
        assert_eq!(look.fonts, [Some("ab".into()), None, None]);
        assert_eq!((look.header, look.picture), (vec![Panel::Search], None));
        for name in [
            "theme",
            "accent",
            "run",
            "picture",
            "colors.bad",
            "dials.gap",
        ] {
            assert!(unknown.contains(&name.to_string()), "{name} in {unknown:?}");
        }
    }

    #[test]
    fn what_is_not_a_look_is_refused() {
        let refused = |text: &str| Look::read(text.as_bytes()).unwrap_err();
        for text in ["", "[]", "{}", "7", "{\"format\":\"bridge-appearance\"}"] {
            assert_eq!(refused(text), Refusal::NotOne, "{text}");
        }
        let later = r#"{"format":"bridge-appearance","version":2}"#;
        assert_eq!(refused(later), Refusal::Newer);
        assert_eq!(refused(&" ".repeat(LARGEST + 1)), Refusal::TooLarge);
        assert_eq!(refused(&"[".repeat(LARGEST)), Refusal::NotOne);
    }

    #[test]
    fn a_trial_is_kept_only_when_it_is_applied() {
        let dir = dir("trial");
        let file = dir.path().join("appearance.json");
        let mut s = AppState::default();
        s.keep_looks_in(file.clone());
        for size in [105., 110., 120.] {
            s.try_look("textSize", |l| l.turn(Dial::TEXT, size));
        }
        s.try_look("", |l| l.choose(Pick::RAIL, "top"));
        assert!(s.look_unkept() && !file.exists());
        assert_eq!((dial(Dial::TEXT), picked(Pick::RAIL)), (120., "top"));
        s.compare_look();
        assert_eq!((dial(Dial::TEXT), picked(Pick::RAIL)), (100., "left"));
        s.compare_look();
        s.undo_look();
        assert_eq!((dial(Dial::TEXT), picked(Pick::RAIL)), (120., "left"));
        s.undo_look();
        s.undo_look();
        assert_eq!(dial(Dial::TEXT), 100., "turning was one step");
        s.redo_look();
        assert_eq!(dial(Dial::TEXT), 120.);
        s.cancel_look();
        assert_eq!(dial(Dial::TEXT), 100.);
        s.try_look("", |l| l.dress(Some(Theme::Light)));
        s.apply_look();
        assert!(!s.look_unkept());

        let mut later = AppState::default();
        assert_eq!(later.keep_looks_in(file), None);
        assert_eq!(later.looks.kept().theme, Some(Theme::Light));
        assert_eq!(theme::current(), Theme::Light);
    }

    #[test]
    fn profiles_have_names_of_their_own_and_one_stays() {
        let mut s = AppState::default();
        s.add_profile(colourful());
        s.add_profile(colourful());
        let names = |s: &AppState| -> Vec<String> {
            s.looks.profiles().iter().map(|l| l.name.clone()).collect()
        };
        assert_eq!(names(&s), ["Bridge", "Gece", "Gece 2"]);
        assert_eq!(s.looks.active(), 2);
        s.set_look_rules(vec![Rule {
            when: When::SystemDark,
            profile: "Gece 2".into(),
        }]);
        s.rename_profile(2, "Oyun");
        assert_eq!(s.looks.rules[0].profile, "Oyun");
        s.rename_profile(2, "  ");
        s.remove_profile(1);
        assert_eq!(
            (names(&s), s.looks.active()),
            (vec!["Bridge".into(), "Oyun".into()], 1)
        );
        s.remove_profile(1);
        s.remove_profile(0);
        assert_eq!(names(&s), ["Bridge"]);
        assert!(s.looks.rules.is_empty());
        while s.add_profile(Look::default()) {}
        assert_eq!(s.looks.profiles().len(), MOST_PROFILES);
    }

    #[test]
    fn a_rule_begins_once_and_the_person_has_the_last_word() {
        let mut s = AppState::default();
        s.add_profile(colourful());
        s.wear_profile(0);
        s.set_look_rules(vec![Rule {
            when: When::Between(20 * 60, 7 * 60),
            profile: "Gece".into(),
        }]);
        assert!(!s.follow_rules(12 * 60));
        assert!(s.follow_rules(20 * 60));
        assert_eq!(s.looks.kept().name, "Gece");
        s.wear_profile(0);
        assert!(!s.follow_rules(3 * 60), "still the same night");
        assert_eq!(s.looks.kept().name, "Bridge");
        s.follow_rules(7 * 60);
        assert!(s.follow_rules(21 * 60), "the next night");
        assert_eq!(parse_clock(" 07:05 "), Some(425));
        assert_eq!(clock(425), "07:05");
        for bad in ["24:00", "7", "12:60", "-1:00", ""] {
            assert_eq!(parse_clock(bad), None, "{bad}");
        }
    }

    #[test]
    fn what_was_kept_before_is_taken_over() {
        let dir = dir("before");
        let at = |name: &str| dir.path().join(name);
        fs::write(at("theme.json"), r#"{"theme":"aurora","accent":"rose"}"#).unwrap();
        fs::write(at("layout.json"), r#"{"text":115,"calm":true}"#).unwrap();
        let mut s = AppState::default();
        assert_eq!(s.keep_looks_in(at("appearance.json")), None);
        let look = s.looks.kept();
        assert_eq!(
            (look.theme, look.tint),
            (Some(Theme::Aurora), Tint::Named(Accent::Rose))
        );
        assert!(look.calm() && look.dial(Dial::TEXT) == 115.);
    }

    #[test]
    fn a_look_that_cannot_be_used_gives_way_to_the_last_good_one() {
        let dir = dir("good");
        let at = |name: &str| dir.path().join(name);
        let start = || {
            let mut s = AppState::default();
            let said = s.keep_looks_in(at("appearance.json"));
            (s, said)
        };
        let (mut s, _) = start();
        s.change_look(|l| l.theme = Some(Theme::Aurora));
        s.looks_are_good();

        // The file is broken: the good one is used, and the broken one is not lost.
        fs::write(at("appearance.json"), "{ half").unwrap();
        let (mut s, said) = start();
        assert_eq!(said, Some(Msg::LookRestored));
        assert_eq!(s.looks.kept().theme, Some(Theme::Aurora));
        assert_eq!(fs::read(at(BROKEN)).unwrap(), b"{ half");

        // A start with something new that does not last is not repeated.
        s.change_look(|l| l.theme = Some(Theme::Light));
        let (s, said) = start();
        assert_eq!((said, s.looks.kept().theme), (None, Some(Theme::Light)));
        assert!(at(TRYING).exists());
        let (mut s, said) = start();
        assert_eq!(said, Some(Msg::LookRestored));
        assert_eq!(s.looks.kept().theme, Some(Theme::Aurora));
        s.looks_are_good();
        assert!(!at(TRYING).exists());
        let (_, said) = start();
        assert_eq!(said, None);
        assert!(
            !at(TRYING).exists(),
            "a proven look is started without a word"
        );
    }

    #[test]
    fn there_is_always_a_way_back() {
        let mut s = AppState::default();
        s.add_profile(colourful());
        s.try_look("", |l| l.turn(Dial::TEXT, 160.));
        s.safe_look();
        assert_eq!((dial(Dial::TEXT), theme::current()), (100., Theme::Dark));
        assert_eq!(picked(Pick::RAIL), "left");
        let n = s.looks.profiles().len();
        s.wear_profile(1);
        s.safe_look();
        assert_eq!(s.looks.profiles().len(), n, "one such profile is enough");
    }

    #[test]
    fn the_arrangements_differ_and_leave_the_rest_alone() {
        let mut seen: Vec<Look> = vec![];
        for (name, _, picks, dials) in LAYOUTS {
            for (pick, option) in picks {
                assert!(pick.option(option).is_some(), "{name}: {option}");
            }
            for (dial, value) in dials {
                assert_eq!(dial.within(*value), *value, "{name}");
            }
            let mut look = colourful();
            look.arrange_like(name);
            assert_eq!(look.theme, Some(Theme::Midnight));
            assert_eq!(look.pick(Pick::MOTION), "calm");
            assert!(!seen.contains(&look), "{name}");
            seen.push(look);
        }
    }

    #[test]
    fn the_look_from_before_can_be_had_again_to_the_pixel() {
        let mut look = Look::default();
        look.arrange_like("original");
        assert_eq!(look.header, ORIGINAL_HEADER);
        assert_eq!(look.pick(Pick::FRAME), "original");
        let size = |size: f32| (size * look.dial(Dial::TEXT) / 100.).round();
        use crate::kit::{BODY, CAPTION, EMOJI, HEADLINE, LABEL, NOTE, TINY, TITLE, WORDS};
        let sizes = [
            TINY, CAPTION, LABEL, NOTE, BODY, WORDS, TITLE, EMOJI, HEADLINE,
        ];
        let before = [10., 11., 12., 13., 14., 15., 16., 20., 22.];
        assert_eq!(sizes.map(size), before);
        assert_eq!(size(look.dial(Dial::TIME)), 11.);
        // And one leaves it as one came.
        look.arrange_like("bridge");
        assert_eq!(look, Look::default());
        // Who chose a size of their own keeps it.
        look.turn(Dial::TEXT, 130.);
        look.arrange_like("compact");
        assert_eq!(look.dial(Dial::TEXT), 130.);
    }

    #[test]
    fn the_first_profile_has_a_new_name() {
        let look =
            json!({"format": FORMAT, "version": 1, "name": "Bridge Original", "accent": "rose"});
        let rule = json!({"system": "dark", "profile": "Bridge Original"});
        let kept = json!({"active": "Bridge Original", "profiles": [look], "rules": [rule]});
        let looks = Looks::from_json(&kept).unwrap();
        assert_eq!(looks.kept().name, "Bridge");
        assert_eq!(looks.rules[0].profile, "Bridge");
        assert_eq!(looks.kept().tint, Tint::Named(Accent::Rose));
    }

    #[test]
    fn words_stay_readable_over_any_picture() {
        let mut s = AppState::default();
        let mut through = 0;
        for (theme, name, _) in Theme::ALL {
            for ground in ["gradient", "picture"] {
                s.try_look("", |l| {
                    l.theme = Some(theme);
                    l.choose(Pick::GROUND, ground);
                    l.turn(Dial::PANELS, 0.);
                    l.turn(Dial::PICTURE, 100.);
                });
                let alpha = panels_alpha();
                assert!((0.55..=1.).contains(&alpha), "{name} {ground} {alpha}");
                through += usize::from(alpha < 0.9);
            }
        }
        assert!(through > 9, "most themes let something through: {through}");
        s.try_look("", |l| l.choose(Pick::GROUND, "solid"));
        assert_eq!(panels_alpha(), 1.);
    }

    #[test]
    fn every_dial_and_pick_has_a_key_of_its_own() {
        let keys: Vec<_> = (Dial::all().map(Dial::key))
            .chain(Pick::all().map(Pick::key))
            .collect();
        for (i, key) in keys.iter().enumerate() {
            assert!(!keys[..i].contains(key), "{key}");
        }
        for d in Dial::all() {
            let i = d.info();
            assert!(
                i.least < i.most && d.within(i.usual) == i.usual,
                "{}",
                i.key
            );
        }
    }
}
