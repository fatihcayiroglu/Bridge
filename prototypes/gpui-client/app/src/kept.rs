//! What to do when something kept on this computer cannot be read or written: say why, repair it,
//! never throw it away. Also a note of the last internal error, without anything it was about.

use std::fs;
use std::path::{Path, PathBuf};

use bridge_core::device;
use serde_json::{Value, json};

use crate::drafts::Drafts;
use crate::i18n::Msg;

/// The largest file of settings that is read.
const LARGEST: u64 = 1 << 20;

/// Why drafts and waiting messages are not kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotKept {
    Damaged,
    NoKeys,
    /// The disk is full, or Bridge may not write there.
    NoPlace,
}

impl NotKept {
    /// Slow for a large database: ask once, when something has failed.
    pub fn find(file: Option<&Path>, drafts: Option<&Drafts>, user: &str) -> Self {
        if file.is_some_and(device::is_damaged) || drafts.is_some_and(Drafts::unreadable) {
            Self::Damaged
        } else if file.is_some() && !Drafts::keys_answer(user) {
            Self::NoKeys
        } else {
            Self::NoPlace
        }
    }

    pub fn words(self) -> Msg {
        match self {
            Self::Damaged => Msg::DraftsDamaged,
            Self::NoKeys => Msg::DraftsNotKept,
            Self::NoPlace => Msg::DraftsNoPlace,
        }
    }
}

fn beside(file: &Path, ending: &str) -> PathBuf {
    let mut name = file.file_name().unwrap_or_default().to_os_string();
    name.push(ending);
    file.with_file_name(name)
}

/// The settings in `file`. One that makes no sense is put aside as `….broken`, because the next
/// change would write over it.
pub fn settings(file: &Path) -> Option<Value> {
    let size = fs::metadata(file).ok()?.len();
    let found = if size > LARGEST {
        None
    } else {
        serde_json::from_slice::<Value>(&fs::read(file).ok()?).ok()
    };
    let found = found.filter(Value::is_object);
    if found.is_none() {
        let name = file.file_name().unwrap_or_default().to_string_lossy();
        match fs::rename(file, beside(file, ".broken")) {
            Ok(()) => eprintln!("{name} could not be understood and was put aside"),
            Err(why) => eprintln!("{name} could not be understood or put aside: {why}"),
        }
    }
    found
}

const CRASH: &str = "last-error.json";

/// The last internal error: when, and where in the program. What was said is left out, for it
/// may quote what somebody wrote.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fault {
    pub at: i64,
    pub place: String,
}

impl Fault {
    pub fn last(dir: &Path) -> Option<Self> {
        let kept = settings(&dir.join(CRASH))?;
        Some(Self {
            at: kept["at"].as_i64()?,
            place: kept["place"].as_str()?.chars().take(120).collect(),
        })
    }

    fn keep(&self, dir: &Path) -> std::io::Result<()> {
        let version = env!("CARGO_PKG_VERSION");
        let note = json!({ "at": self.at, "place": self.place, "version": version });
        bridge_shell::fsutil::write_atomic(&dir.join(CRASH), note.to_string().as_bytes())
    }

    /// Keep a note of every panic from now on, next to what is done about it already.
    pub fn watch(dir: PathBuf) {
        let before = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let place = info.location().map(|l| {
                // Where the source lay on the machine that built it is nobody's business.
                let file = l.file().replace('\\', "/");
                let short = file.rsplit("/").next().unwrap_or_default();
                format!("{short}:{}", l.line())
            });
            let fault = Self {
                at: chrono::Utc::now().timestamp_millis(),
                place: place.unwrap_or_default(),
            };
            let _ = fault.keep(&dir);
            before(info);
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_that_make_no_sense_are_put_aside() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("layout.json");
        assert_eq!(settings(&file), None);
        fs::write(&file, r#"{"sidebar":200}"#).unwrap();
        assert_eq!(settings(&file).unwrap()["sidebar"], 200);
        for broken in [&b"{\"sidebar\":2"[..], b"[1]", b"\0\0\0\0", b""] {
            fs::write(&file, broken).unwrap();
            assert_eq!(settings(&file), None);
            assert!(!file.exists());
            assert_eq!(fs::read(beside(&file, ".broken")).unwrap(), broken);
        }
    }

    #[test]
    fn an_internal_error_leaves_a_note_without_its_words() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(Fault::last(dir.path()), None);
        Fault::watch(dir.path().into());
        let broke = std::thread::spawn(|| panic!("gizli mesaj")).join();
        assert!(broke.is_err());
        let fault = Fault::last(dir.path()).unwrap();
        assert!(fault.place.starts_with("kept.rs:"), "{fault:?}");
        let note = fs::read_to_string(dir.path().join(CRASH)).unwrap();
        assert!(!note.contains("gizli"), "{note}");
    }
}
