//! What the person folded away and how wide things are on this computer. Where they stand and how they
//! look is in `appearance`.

use std::{collections::BTreeSet, path::PathBuf};

use serde_json::{Value, json};

use crate::i18n::{self, Msg};
use crate::state::AppState;

pub const SIDEBAR: (f32, f32, f32) = (200., 248., 380.);
pub const ASIDE: (f32, f32, f32) = (280., 340., 560.);

#[derive(Debug, Clone, PartialEq)]
pub struct Layout {
    file: Option<PathBuf>,
    pub sidebar: f32,
    pub aside: f32,
    pub sidebar_hidden: bool,
    /// The floating picture: from the left, from the top, how wide.
    pub float: Option<(f32, f32, f32)>,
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
            float: None,
            folded: BTreeSet::new(),
        }
    }
}

fn within((least, usual, most): (f32, f32, f32), kept: &Value) -> f32 {
    kept.as_f64()
        .map_or(usual, |v| (v as f32).clamp(least, most))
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
            float: float(&kept["float"]),
            folded: folded.map(str::to_string).collect(),
        };
    }

    /// Change the arrangement and keep it.
    pub fn arrange(&mut self, change: impl FnOnce(&mut Layout)) {
        change(&mut self.layout);
        let layout = &mut self.layout;
        layout.sidebar = layout.sidebar.clamp(SIDEBAR.0, SIDEBAR.2);
        layout.aside = layout.aside.clamp(ASIDE.0, ASIDE.2);
        let Some(file) = &layout.file else {
            return;
        };
        let kept = json!({
            "sidebar": layout.sidebar,
            "aside": layout.aside,
            "sidebarHidden": layout.sidebar_hidden,
            "float": layout.float,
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
            l.float = Some((10., 20., 400.));
            l.folded.insert("s1/c1".into());
        });
        assert_eq!(s.layout.sidebar, SIDEBAR.2);

        let mut later = AppState::default();
        later.keep_layout_in(file.clone());
        assert_eq!(later.layout, s.layout);

        std::fs::write(
            &file,
            r#"{"sidebar":-3,"aside":"wide","folded":7,"float":[1,"x"]}"#,
        )
        .unwrap();
        later.keep_layout_in(file);
        let layout = &later.layout;
        assert_eq!((layout.sidebar, layout.aside), (SIDEBAR.0, ASIDE.1));
        assert!(layout.folded.is_empty() && layout.float.is_none());
    }
}
