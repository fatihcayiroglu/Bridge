//! The icons of the client, drawn for Bridge: 24 × 24, one line width, round ends. They take the
//! colour given to them, so they follow every theme and state.

use std::borrow::Cow;

use crate::appearance::{self, Dial, Pick};
use gpui::{AssetSource, Result, Rgba, SharedString, Svg, prelude::*, px, svg};

macro_rules! icons {
    ($($name:ident = $path:literal,)*) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum Icon { $($name,)* }

        impl Icon {
            pub const ALL: &'static [Icon] = &[$(Icon::$name,)*];

            fn name(self) -> &'static str {
                match self { $(Icon::$name => stringify!($name),)* }
            }

            /// What stands inside the `svg` element.
            fn body(self) -> &'static str {
                match self { $(Icon::$name => $path,)* }
            }
        }
    };
}

icons! {
    Search = r#"<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>"#,
    Bell = r#"<path d="M6 16V10.5a6 6 0 0 1 12 0V16l2 2H4zM10 21h4"/>"#,
    BellOff = r#"<path d="M8.5 5.6A6 6 0 0 1 18 10.5V15M6 9v7l-2 2h13M10 21h4M3.5 3.5l17 17"/>"#,
    Shield = r#"<path d="M12 3 4.5 6v5.5c0 4.6 3.1 7.7 7.5 9.5 4.4-1.8 7.5-4.9 7.5-9.5V6z"/>"#,
    ShieldCheck = r#"<path d="M12 3 4.5 6v5.5c0 4.6 3.1 7.7 7.5 9.5 4.4-1.8 7.5-4.9 7.5-9.5V6zM8.8 12l2.3 2.3 4.2-4.4"/>"#,
    Badge = r#"<circle cx="12" cy="9" r="5.5"/><path d="m8.5 13.5-1.5 7 5-2.5 5 2.5-1.5-7"/>"#,
    Filter = r#"<path d="M4 5h16l-6.2 7.4V19l-3.6 1.8v-8.4z"/>"#,
    Globe = r#"<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c5 5 5 12 0 17M12 3.5c-5 5-5 12 0 17"/>"#,
    Box = r#"<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9"/>"#,
    Friends = r#"<circle cx="9" cy="8.5" r="3.5"/><path d="M2.5 20c.4-4 3-6 6.5-6s6.1 2 6.5 6M15.5 5.300a3.500 3.500 0 0 1 0 6.400M18 14.700c2 .8 3.200 2.600 3.500 5.300"/>"#,
    Pin = r#"<path d="M9 3h6l-.7 6.500L18 13v2H6v-2l3.700-3.500zM12 15v6"/>"#,
    Bookmark = r#"<path d="M6.500 3.500h11v17L12 16.500l-5.500 4z"/>"#,
    Page = r#"<path d="M6 3.500h8l4.500 4.500v12.500H6zM14 3.500V8h4.500M9 12h6.500M9 16h6.500"/>"#,
    Poll = r#"<path d="M5 20v-7M12 20V4M19 20v-11"/>"#,
    Clock = r#"<circle cx="12" cy="12" r="8.500"/><path d="M12 7v5.300l3.500 2"/>"#,
    Calendar = r#"<rect x="3.500" y="5" width="17" height="15.500" rx="2.500"/><path d="M3.500 10h17M8 3v4M16 3v4"/>"#,
    Sticker = r#"<path d="M13.500 20.500h-7a3 3 0 0 1-3-3v-11a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3v7zM13.500 20.500v-4a3 3 0 0 1 3-3h4M8.500 9v.5M14.500 9v.5"/>"#,
    Sound = r#"<path d="M9 18V6l10-2v12"/><circle cx="6.500" cy="18" r="2.500"/><circle cx="16.500" cy="16" r="2.500"/>"#,
    Store = r#"<path d="M4 10v9.500h16V10M3 9.500L5 4.500h14l2 5a3 3 0 0 1-6 0 3 3 0 0 1-6 0 3 3 0 0 1-6 0zM10 19.500V14h4v5.500"/>"#,
    Bot = r#"<rect x="4" y="8" width="16" height="11.500" rx="3"/><path d="M12 8V4M9 13v1.500M15 13v1.500M2 13v2.500M22 13v2.500"/>"#,
    Group = r#"<circle cx="12" cy="8" r="3.500"/><path d="M5.500 20c.4-4 3-6 6.500-6s6.100 2 6.500 6M5.500 6.500a2.500 2.500 0 0 0 0 5M18.500 6.500a2.500 2.500 0 0 1 0 5"/>"#,
    Plus = r#"<path d="M12 5v14M5 12h14"/>"#,
    User = r#"<circle cx="12" cy="8" r="4"/><path d="M4.500 20.500c.5-4.500 3.500-6.500 7.500-6.500s7 2 7.500 6.500"/>"#,
    Lock = r#"<rect x="5" y="10.500" width="14" height="10" rx="2.500"/><path d="M8 10.500v-3a4 4 0 0 1 8 0v3M12 14.500v2"/>"#,
    Settings = r#"<path d="M4 7h8.800M17.200 7h2.800M4 17h2.800M11.200 17h8.800"/><circle cx="15" cy="7" r="2.200"/><circle cx="9" cy="17" r="2.200"/>"#,
    Mic = r#"<rect x="9" y="3" width="6" height="11.500" rx="3"/><path d="M5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v3"/>"#,
    MicOff = r#"<path d="M9 9v2.500a3 3 0 0 0 4.500 2.600M15 11V6a3 3 0 0 0-5.700-1.300M5.500 11.500a6.500 6.500 0 0 0 10.300 5.300M18.500 11.500a6 6 0 0 1-.5 2.500M12 18v3M3.500 3.500l17 17"/>"#,
    Headphones = r#"<path d="M4 15v-3a8 8 0 0 1 16 0v3"/><rect x="3.500" y="14" width="4" height="6.500" rx="1.500"/><rect x="16.500" y="14" width="4" height="6.500" rx="1.500"/>"#,
    HeadphonesOff = r#"<path d="M4 15v-3a8 8 0 0 1 1.700-5M9 4.600A8 8 0 0 1 20 12v3M3.500 3.500l17 17"/><rect x="3.500" y="14" width="4" height="6.500" rx="1.500"/>"#,
    Phone = r#"<path d="M5 4h4l1.500 4.500-2 1.700a12 12 0 0 0 5.300 5.300l1.700-2L20 15v4a1.500 1.500 0 0 1-1.500 1.500c-8 0-15-7-15-15A1.500 1.500 0 0 1 5 4z"/>"#,
    PhoneOff = r#"<path d="M3 15.500c-.5-1.500-.3-3 .8-3.800 4.700-3.600 11.700-3.600 16.400 0 1.100.8 1.300 2.300.8 3.800l-4.300-.8-.6-2.500a13 13 0 0 0-8.200 0l-.6 2.500z"/>"#,
    Video = r#"<rect x="3" y="6.500" width="12.500" height="11" rx="2.500"/><path d="m15.500 10.800 5.500-3v8.400l-5.500-3"/>"#,
    VideoOff = r#"<path d="M6.500 6.500h-1A2.500 2.500 0 0 0 3 9v6a2.500 2.500 0 0 0 2.500 2.500H14M11 6.500h2A2.500 2.500 0 0 1 15.500 9v1.800l5.500-3v8.400M3.500 3.500l17 17"/>"#,
    Eye = r#"<path d="M2.500 12c2.300-4.300 5.500-6.500 9.500-6.500s7.200 2.200 9.500 6.500c-2.300 4.300-5.500 6.500-9.500 6.500S4.800 16.300 2.500 12z"/><circle cx="12" cy="12" r="3"/>"#,
    EyeOff = r#"<path d="M9.500 5.800a9.500 9.500 0 0 1 2.500-.3c4 0 7.200 2.200 9.500 6.500a15 15 0 0 1-2.700 3.600M6.500 7.300A14 14 0 0 0 2.500 12c2.300 4.300 5.500 6.500 9.500 6.500 1.600 0 3-.3 4.300-1M10 10a3 3 0 0 0 4 4M3.500 3.500l17 17"/>"#,
    Handheld = r#"<rect x="7" y="3" width="10" height="18" rx="2.500"/><path d="M11 18h2"/>"#,
    Question = r#"<circle cx="12" cy="12" r="8.500"/><path d="M9.700 9.700a2.400 2.400 0 1 1 3.300 2.200c-.7.300-1 .8-1 1.600M12 16.500v.01"/>"#,
    Screen = r#"<rect x="3" y="4.500" width="18" height="12" rx="2"/><path d="M8.500 20.500h7M12 16.500v4"/>"#,
    Hash = r#"<path d="M9.500 4l-2 16M16.500 4l-2 16M4.500 9h16M3.500 15h16"/>"#,
    Speaker = r#"<path d="M4 9.500v5h3.500l5 4.500V5l-5 4.500zM16 9a4.500 4.500 0 0 1 0 6M18.700 6.500a8 8 0 0 1 0 11"/>"#,
    Stage = r#"<circle cx="12" cy="11" r="2.500"/><path d="M8 21c.3-3 1.800-4.500 4-4.500s3.700 1.500 4 4.500M7.500 14.500a6 6 0 1 1 9 0M4.700 17a9.500 9.500 0 1 1 14.600 0"/>"#,
    Forum = r#"<path d="M3.500 5h13v9H9l-3.500 3v-3h-2zM19 9h1.500v8.500h-2v3L15 17.500h-4"/>"#,
    Megaphone = r#"<path d="M4 10v4h3l9 5V5l-9 5zM7.500 14l1.500 6M19.500 9.500a4 4 0 0 1 0 5"/>"#,
    Message = r#"<path d="M4 5h16v11.500h-9l-4.500 4v-4H4z"/>"#,
    Reply = r#"<path d="M10 5l-6 6 6 6M4.500 11H14a6 6 0 0 1 6 6v2"/>"#,
    Edit = r#"<path d="M4 20l1-4.500 11-11L19.500 8l-11 11zM13.500 7l3.500 3.500"/>"#,
    Trash = r#"<path d="M4.500 7h15M9.500 7V4h5v3M6.500 7l1 13.500h9l1-13.500M10.500 11v5.500M13.500 11v5.500"/>"#,
    Flag = r#"<path d="M5.500 21V4c4-2 8 2.500 13 .5v10c-5 2-9-2.500-13-.5"/>"#,
    More = r#"<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>"#,
    Smile = r#"<circle cx="12" cy="12" r="8.500"/><path d="M8.500 14c1.700 2.700 5.300 2.700 7 0M9 9.500v.5M15 9.500v.5"/>"#,
    Send = r#"<path d="M3.500 11.500l17-7.500-5.500 16.500-4-7zM11 13.500l9.500-9.500"/>"#,
    Attach = r#"<path d="M19.500 11l-7.800 7.800a4.700 4.700 0 0 1-6.700-6.700l8-8a3.200 3.200 0 0 1 4.500 4.500l-8 8a1.600 1.600 0 0 1-2.300-2.300l7.300-7.300"/>"#,
    Download = r#"<path d="M12 4v11M7 10.500l5 5 5-5M4.500 20h15"/>"#,
    Copy = r#"<rect x="8.500" y="8.500" width="12" height="12" rx="2.500"/><path d="M15.500 8.500v-2A2.500 2.500 0 0 0 13 4H6a2.500 2.500 0 0 0-2.500 2.500v7A2.500 2.500 0 0 0 6 16h2.500"/>"#,
    Close = r#"<path d="M6 6l12 12M18 6L6 18"/>"#,
    Check = r#"<path d="M5 12.500l4.500 4.500L19 7.500"/>"#,
    Down = r#"<path d="M6 9.500l6 6 6-6"/>"#,
    Right = r#"<path d="M9.500 6l6 6-6 6"/>"#,
    Left = r#"<path d="M14.500 6l-6 6 6 6"/>"#,
    Retry = r#"<path d="M19.500 12a7.500 7.500 0 1 1-2.300-5.400L19.500 9M19.500 4v5h-5"/>"#,
    Play = r#"<path d="M7 4.500v15l12-7.500z"/>"#,
    Pause = r#"<path d="M8 5v14M16 5v14" stroke-width="3"/>"#,
    Sidebar = r#"<rect x="3.500" y="4.500" width="17" height="15" rx="2.500"/><path d="M9.500 4.500v15"/>"#,
    Palette = r#"<path d="M12 3.500a8.500 8.500 0 1 0 0 17c1.500 0 2-1 1.700-2.200-.5-1.800.5-3.300 2.300-3.300h1.500c1.800 0 3-1.300 3-3 0-4.700-3.800-8.500-8.500-8.500zM8 9.500v.01M12 7.500v.01M16 9.500v.01M7.500 13.500v.01"/>"#,
    Keyboard = r#"<rect x="2.500" y="6" width="19" height="12" rx="2.500"/><path d="M6.500 10v.01M10 10v.01M14 10v.01M17.500 10v.01M8 14h8"/>"#,
    Grid = r#"<rect x="4" y="4" width="6.500" height="6.500" rx="2"/><rect x="13.500" y="4" width="6.500" height="6.500" rx="2"/><rect x="4" y="13.500" width="6.500" height="6.500" rx="2"/><circle cx="16.750" cy="16.750" r="3.250"/>"#,
    Gamepad = r#"<path d="M7.500 7h9a5 5 0 0 1 4.900 4l.6 3.500a2.600 2.600 0 0 1-4.600 2L15.500 14h-7l-1.900 2.500a2.600 2.600 0 0 1-4.600-2L2.600 11a5 5 0 0 1 4.900-4zM8.500 9v3M7 10.500h3M15.500 9.800v.01M17.500 11.300v.01"/>"#,
    Cube = r#"<path d="M12 3.500l7.500 4.200v8.600L12 20.500l-7.500-4.200V7.700zM12 12v8.500M12 12L4.500 7.700M12 12l7.500-4.300"/>"#,
    Warning = r#"<path d="M12 4L2.500 20h19zM12 10v4.500M12 17.300v.01"/>"#,
    Info = r#"<circle cx="12" cy="12" r="8.500"/><path d="M12 11v5.500M12 7.500v.01"/>"#,
    Leave = r#"<path d="M14 4.500H7A2.500 2.500 0 0 0 4.500 7v10A2.500 2.500 0 0 0 7 19.500h7M10 12h10.500M16.500 8l4 4-4 4"/>"#,
}

impl Icon {
    /// The style and the width of the line (in hundredths) are part of the name, because GPUI keeps
    /// what it drew under it.
    fn path(self, style: &str, stroke: u32) -> SharedString {
        format!("icons/{style}-{stroke}/{}.svg", self.name()).into()
    }

    fn source(self, style: &str, stroke: u32) -> Option<String> {
        let (fill, cap, join) = match style {
            "outline" => ("none", "round", "round"),
            "filled" => ("#000", "round", "round"),
            "geometric" => ("none", "butt", "miter"),
            _ => return None,
        };
        let width = f64::from(stroke.clamp(100, 260)) / 100.;
        let body = self.body();
        Some(format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="{fill}" fill-opacity="0.3" stroke="#000" stroke-width="{width}" stroke-linecap="{cap}" stroke-linejoin="{join}">{body}</svg>"##
        ))
    }
}

/// `icon`, `size` pixels wide. It says nothing to a screen reader: what it stands in has a name.
pub fn icon(icon: Icon, size: f32, color: Rgba) -> Svg {
    let (style, stroke, scale) = (
        appearance::picked(Pick::ICONS),
        appearance::dial(Dial::STROKE),
        appearance::dial(Dial::ICON) / 100.,
    );
    svg()
        .path(icon.path(style, stroke as u32))
        .size(px((size * scale).round()))
        .flex_none()
        .text_color(color)
}

const MARK: &str = "bridge-mark.svg";

/// The sign of Bridge, the same as in the web client. It looks the same in every style of icons.
pub fn mark(size: f32, color: Rgba) -> Svg {
    svg()
        .path(MARK)
        .size(px(size))
        .flex_none()
        .text_color(color)
}

/// The files inside the program.
pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        if path == MARK {
            return Ok(Some(Cow::Borrowed(
                br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48" fill="none" stroke="#000" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M7 32h34M15.500 12v25M32.500 12v25M7 25.500c4.500-1.500 7-6 8.500-13.500 2.500 15 14.500 15 17 0 1.500 7.500 4 12 8.500 13.500"/></svg>"##,
            )));
        }
        let source = || {
            let name = path.strip_prefix("icons/")?.strip_suffix(".svg")?;
            let (look, name) = name.split_once('/')?;
            let (style, stroke) = look.split_once('-')?;
            let icon = Icon::ALL.iter().find(|i| i.name() == name)?;
            icon.source(style, stroke.parse().ok()?)
        };
        Ok(source().map(|text| Cow::Owned(text.into_bytes())))
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        let all = Icon::ALL.iter().map(|icon| icon.path("outline", 180));
        Ok(all.filter(|p| p.starts_with(path)).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_icon_is_a_file_with_a_picture() {
        let styles = Pick::ICONS.info().options.iter();
        let all = styles.flat_map(|(style, _)| Icon::ALL.iter().map(move |i| (*style, i)));
        for (style, icon) in all {
            let file = Assets.load(&icon.path(style, 180)).unwrap();
            let text = String::from_utf8(file.unwrap().into_owned()).unwrap();
            assert!(!icon.body().trim().is_empty(), "{icon:?}");
            // Every element closes itself, and nothing reaches out of the file.
            assert_eq!(
                text.matches('<').count() - 2,
                text.matches("/>").count(),
                "{icon:?}"
            );
            assert!(!text.contains("href"), "{icon:?}");
        }
        assert_eq!(Assets.list("icons/").unwrap().len(), Icon::ALL.len());
        assert!(Assets.load("icons/../secret").unwrap().is_none());
        for wrong in [
            "Search",
            "icons/neon-180/Search.svg",
            "icons/outline-x/Search.svg",
        ] {
            assert!(Assets.load(wrong).unwrap().is_none(), "{wrong}");
        }
    }
}
