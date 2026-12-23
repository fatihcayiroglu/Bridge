//! How the person arranged the window: widths, what is folded away, the size of text, and whether
//! things may move. Kept on this computer.

use std::{collections::BTreeSet, path::PathBuf};

use serde_json::{Value, json};

use crate::i18n::{self, Msg};
use crate::kit;
use crate::state::AppState;

pub const SIDEBAR: (f32, f32, f32) = (200., 248., 380.);
pub const ASIDE: (f32, f32, f32) = (280., 340., 560.);

#[derive(Debug, Clone, PartialEq)]
pub struct Layout {
    file: Option<PathBuf>,
    pub sidebar: f32,
    pub aside: f32,
    pub sidebar_hidden: bool,
    /// Categories whose channels are folded away, by server and category.
    pub folded: BTreeSet<String>,
    pub calm: bool,
    pub text: u32,
}

impl Default for Layout {
    fn default() -> Self {
        Layout {
            file: None,
            sidebar: SIDEBAR.1,
            aside: ASIDE.1,
            sidebar_hidden: false,
            folded: BTreeSet::new(),
            calm: false,
            text: 100,
        }
    }
}

fn within((least, usual, most): (f32, f32, f32), kept: &Value) -> f32 {
    kept.as_f64()
        .map_or(usual, |v| (v as f32).clamp(least, most))
}

impl AppState {
    /// Take what `file` says, and keep later changes in it.
    pub fn keep_layout_in(&mut self, file: PathBuf) {
        let kept = std::fs::read(&file).ok();
        let kept: Option<Value> = kept.and_then(|text| serde_json::from_slice(&text).ok());
        let kept = kept.unwrap_or_default();
        let folded = kept["folded"].as_array();
        let folded = folded.into_iter().flatten().filter_map(Value::as_str);
        let size = kit::TEXT_SCALES
            .into_iter()
            .find(|s| kept["text"] == *s)
            .unwrap_or(100);
        self.layout = Layout {
            file: Some(file),
            sidebar: within(SIDEBAR, &kept["sidebar"]),
            aside: within(ASIDE, &kept["aside"]),
            sidebar_hidden: kept["sidebarHidden"] == true,
            folded: folded.map(str::to_string).collect(),
            calm: kept["calm"] == true,
            text: size,
        };
        kit::set_text_scale(size);
    }

    /// Change the arrangement and keep it.
    pub fn arrange(&mut self, change: impl FnOnce(&mut Layout)) {
        change(&mut self.layout);
        let layout = &mut self.layout;
        layout.sidebar = layout.sidebar.clamp(SIDEBAR.0, SIDEBAR.2);
        layout.aside = layout.aside.clamp(ASIDE.0, ASIDE.2);
        kit::set_text_scale(layout.text);
        let Some(file) = &layout.file else {
            return;
        };
        let kept = json!({
            "sidebar": layout.sidebar,
            "aside": layout.aside,
            "sidebarHidden": layout.sidebar_hidden,
            "folded": layout.folded,
            "calm": layout.calm,
            "text": layout.text,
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
        assert_eq!((s.layout.sidebar, s.layout.text), (SIDEBAR.1, 100));
        s.arrange(|l| {
            l.sidebar = 9_000.;
            l.sidebar_hidden = true;
            l.folded.insert("s1/c1".into());
            l.calm = true;
        });
        assert_eq!(s.layout.sidebar, SIDEBAR.2);

        let mut later = AppState::default();
        later.keep_layout_in(file.clone());
        assert_eq!(later.layout, s.layout);

        std::fs::write(
            &file,
            r#"{"sidebar":-3,"aside":"wide","text":900,"folded":7}"#,
        )
        .unwrap();
        later.keep_layout_in(file);
        let layout = &later.layout;
        assert_eq!(
            (layout.sidebar, layout.aside, layout.text),
            (SIDEBAR.0, ASIDE.1, 100)
        );
        assert!(layout.folded.is_empty() && !layout.calm);
    }
}
