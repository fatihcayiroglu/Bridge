//! What the person folded away and how wide things are on this computer. Where they stand and how they
//! look is in `appearance`.

use std::{collections::BTreeSet, path::PathBuf};

use serde_json::{Value, json};

use crate::i18n::{self, Msg};
use crate::state::AppState;

pub const SIDEBAR: (f32, f32, f32) = (200., 248., 380.);
pub const ASIDE: (f32, f32, f32) = (280., 340., 560.);

/// How high the voice card may be made, in percent of the window.
pub const VOICE_HIGH: (f32, f32) = (15., 80.);

/// How much of the window for choosing what to share the picture and the settings have, in percent.
pub const SHARE_SIDE: (f32, f32) = (28., 72.);

/// How somebody likes to watch.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Watch {
    /// How much of the window the pictures may take, in percent. `None`: what the look says.
    pub room: Option<f32>,
    /// Whether who speaks becomes large.
    pub follow: bool,
    /// Whether a camera fills its place, and loses what does not fit.
    pub fill: bool,
    /// What stands in front, `screens` or `cameras`.
    pub first: Option<String>,
    /// Pictures that were put into an order, by their key.
    pub order: Vec<String>,
}

/// In percent of the window, at least and at most.
pub const WATCH_ROOM: (f32, f32) = (12., 85.);
/// More than anybody arranges; older ones are forgotten.
const ORDERED: usize = 64;

impl Watch {
    fn from_kept(kept: &Value) -> Self {
        let room = kept["room"].as_f64().map(|v| v as f32);
        let first = kept["first"].as_str();
        let order = kept["order"].as_array().into_iter().flatten();
        Watch {
            room: room.map(|v| v.clamp(WATCH_ROOM.0, WATCH_ROOM.1)),
            follow: kept["follow"] == true,
            fill: kept["fill"] == true,
            first: first
                .filter(|v| ["screens", "cameras"].contains(v))
                .map(str::to_string),
            order: order
                .filter_map(Value::as_str)
                .take(ORDERED)
                .map(str::to_string)
                .collect(),
        }
    }

    fn kept(&self) -> Value {
        json!({
            "room": self.room,
            "follow": self.follow,
            "fill": self.fill,
            "first": self.first,
            "order": self.order,
        })
    }

    /// Puts `key` where `at` stands among those that are shown now.
    pub fn put(&mut self, key: &str, at: &str, shown: &[&str]) {
        let find = |key: &str| shown.iter().position(|k| *k == key);
        let (Some(from), Some(to)) = (find(key), find(at)) else {
            return;
        };
        let mut now: Vec<String> = shown.iter().map(|k| k.to_string()).collect();
        let one = now.remove(from);
        now.insert(to, one);
        // People who are not here keep the place they had among each other.
        let away = self.order.iter().filter(|k| find(k).is_none()).cloned();
        now.extend(away.collect::<Vec<_>>());
        now.truncate(ORDERED);
        self.order = now;
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Layout {
    file: Option<PathBuf>,
    pub sidebar: f32,
    pub aside: f32,
    pub sidebar_hidden: bool,
    /// The rail of servers and modules is folded away; the palette and the list of modules still lead everywhere
    /// (D12-04-08).
    pub rail_hidden: bool,
    /// The floating picture: from the left, from the top, how wide.
    pub float: Option<(f32, f32, f32)>,
    pub watch: Watch,
    pub share_side: Option<f32>,
    /// How high the voice card may be, in percent of the window.
    pub voice_high: Option<f32>,
    /// Categories whose channels are folded away, by server and category.
    pub folded: BTreeSet<String>,
}

impl Default for Layout {
    fn default() -> Self {
        Layout {
            file: None,
            sidebar: SIDEBAR.1,
            aside: ASIDE.1,
            sidebar_hidden: false,
            rail_hidden: false,
            float: None,
            watch: Watch::default(),
            share_side: None,
            voice_high: None,
            folded: BTreeSet::new(),
        }
    }
}

fn within((least, usual, most): (f32, f32, f32), kept: &Value) -> f32 {
    kept.as_f64()
        .map_or(usual, |v| (v as f32).clamp(least, most))
}

fn percent((least, most): (f32, f32), kept: &Value) -> Option<f32> {
    kept.as_f64().map(|v| (v as f32).clamp(least, most))
}

/// Where it is and how large is made to fit when it is drawn.
fn float(kept: &Value) -> Option<(f32, f32, f32)> {
    let at = |i| kept.get(i)?.as_f64().map(|v: f64| v as f32);
    Some((at(0)?, at(1)?, at(2)?))
}

impl AppState {
    /// Take what `file` says, and keep later changes in it.
    pub fn keep_layout_in(&mut self, file: PathBuf) {
        let kept = crate::kept::settings(&file).unwrap_or_default();
        let folded = kept["folded"].as_array();
        let folded = folded.into_iter().flatten().filter_map(Value::as_str);
        self.layout = Layout {
            file: Some(file),
            sidebar: within(SIDEBAR, &kept["sidebar"]),
            aside: within(ASIDE, &kept["aside"]),
            sidebar_hidden: kept["sidebarHidden"] == true,
            rail_hidden: kept["railHidden"] == true,
            float: float(&kept["float"]),
            watch: Watch::from_kept(&kept["watch"]),
            share_side: percent(SHARE_SIDE, &kept["shareSide"]),
            voice_high: percent(VOICE_HIGH, &kept["voiceHigh"]),
            folded: folded.map(str::to_string).collect(),
        };
    }

    /// Change the arrangement and keep it.
    pub fn arrange(&mut self, change: impl FnOnce(&mut Layout)) {
        change(&mut self.layout);
        let layout = &mut self.layout;
        layout.sidebar = layout.sidebar.clamp(SIDEBAR.0, SIDEBAR.2);
        layout.aside = layout.aside.clamp(ASIDE.0, ASIDE.2);
        let into = |n: Option<f32>, (least, most): (f32, f32)| n.map(|n| n.clamp(least, most));
        layout.share_side = into(layout.share_side, SHARE_SIDE);
        layout.voice_high = into(layout.voice_high, VOICE_HIGH);
        let Some(file) = &layout.file else {
            return;
        };
        let kept = json!({
            "sidebar": layout.sidebar,
            "aside": layout.aside,
            "sidebarHidden": layout.sidebar_hidden,
            "railHidden": layout.rail_hidden,
            "float": layout.float,
            "watch": layout.watch.kept(),
            "shareSide": layout.share_side,
            "voiceHigh": layout.voice_high,
            "folded": layout.folded,
        });
        if let Err(why) = bridge_shell::fsutil::write_atomic(file, kept.to_string().as_bytes()) {
            eprintln!("the arrangement of the window could not be kept: {why}");
            self.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_arrangement_is_kept_and_nonsense_is_not_believed() {
        let dir = std::env::temp_dir().join(format!("bridge-layout-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("layout.json");
        let mut s = AppState::default();
        s.keep_layout_in(file.clone());
        assert_eq!(s.layout.sidebar, SIDEBAR.1);
        s.arrange(|l| {
            l.sidebar = 9_000.;
            l.sidebar_hidden = true;
            l.rail_hidden = true;
            l.float = Some((10., 20., 400.));
            l.folded.insert("s1/c1".into());
            l.watch.room = Some(55.);
            l.share_side = Some(900.);
            l.voice_high = Some(40.);
            l.watch.first = Some("screens".into());
            l.watch.put("c", "a", &["a", "b", "c"]);
        });
        assert_eq!(s.layout.sidebar, SIDEBAR.2);
        assert_eq!(s.layout.share_side, Some(SHARE_SIDE.1));

        let mut later = AppState::default();
        later.keep_layout_in(file.clone());
        assert_eq!(later.layout, s.layout);

        std::fs::write(
            &file,
            r#"{"sidebar":-3,"aside":"wide","folded":7,"float":[1,"x"],"watch":{"room":900,"first":"x","order":[1]}}"#,
        )
        .unwrap();
        later.keep_layout_in(file);
        let layout = &later.layout;
        assert_eq!((layout.sidebar, layout.aside), (SIDEBAR.0, ASIDE.1));
        assert!(layout.folded.is_empty() && layout.float.is_none());
        let watch = Watch {
            room: Some(WATCH_ROOM.1),
            ..Watch::default()
        };
        assert_eq!(layout.watch, watch);
    }

    #[test]
    fn pictures_are_put_into_an_order_and_who_is_away_is_not_forgotten() {
        let mut watch = Watch::default();
        watch.put("c", "a", &["a", "b", "c"]);
        assert_eq!(watch.order, ["c", "a", "b"]);
        watch.put("a", "b", &["a", "b"]);
        assert_eq!(watch.order, ["b", "a", "c"]);
        watch.put("a", "nobody", &["a", "b"]);
        assert_eq!(watch.order, ["b", "a", "c"]);
    }
}
