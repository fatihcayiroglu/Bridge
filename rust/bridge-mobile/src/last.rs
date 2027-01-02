//! The conversation open last, so that the app opens it again when it starts, as the Capacitor app did
//! (`client/js/core/navigation-selection.ts`, kept on Android by `NavigationPreferenceStore`). Kept beside the
//! encrypted history in the app's own folder, one small file per account, holding only ids; erased with that
//! history when the person signs out.

use std::path::{Path, PathBuf};

use crate::bridge::{Bridge, Inner};
use crate::links::Opened;
use crate::views::Place;

fn file(dir: &Path, user: &str) -> Option<PathBuf> {
    bridge_e2ee::valid_id(user).then(|| dir.join(format!("{user}.place")))
}

/// What is written: the kind and its ids, tab-separated.
fn written(place: &Place) -> String {
    match place {
        Place::Channel {
            server_id,
            channel_id,
        } => format!("channel\t{server_id}\t{channel_id}"),
        Place::Direct { user_id, .. } => format!("direct\t{user_id}"),
        Place::Group { group_id } => format!("group\t{group_id}"),
    }
}

/// What was written, read back as the link to it; anything else is nothing.
fn read(text: &str) -> Option<Opened> {
    let id = |part: &str| crate::links::token(part, 64);
    match text.trim_end().split('\t').collect::<Vec<_>>().as_slice() {
        ["channel", server, channel] => Some(Opened::Channel {
            server_id: Some(id(server)?),
            channel_id: id(channel)?,
        }),
        ["direct", user] => id(user).map(|user_id| Opened::Direct { user_id }),
        ["group", group] => id(group).map(|group_id| Opened::Group { group_id }),
        _ => None,
    }
}

impl Inner {
    fn place_file(&self) -> Option<PathBuf> {
        let dir = self.home().dir.clone()?;
        let user = self.state().me.as_ref()?.id.clone();
        file(&dir, &user)
    }

    /// The conversation just opened is the one to open again.
    pub(crate) fn remember_place(&self, place: &Place) {
        if let Some(path) = self.place_file() {
            let _ = std::fs::write(path, written(place));
        }
    }

    /// Signed out here: nothing of where the person was stays.
    pub(crate) fn forget_place(&self) {
        if let Some(path) = self.place_file() {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[uniffi::export]
impl Bridge {
    /// The conversation open last on this phone, as a link the app follows with `place_of_link` when it starts;
    /// `None` before any, after signing out, or where the folder is not given.
    pub fn last_place(&self) -> Option<Opened> {
        let path = self.inner().place_file()?;
        read(&std::fs::read_to_string(path).ok()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_written_is_read_back_and_nothing_else_is() {
        let channel = Place::Channel {
            server_id: "s1".into(),
            channel_id: "c_2".into(),
        };
        assert_eq!(
            read(&written(&channel)),
            Some(Opened::Channel {
                server_id: Some("s1".into()),
                channel_id: "c_2".into()
            })
        );
        let direct = Place::Direct {
            dm_id: "dm9".into(),
            user_id: "u7".into(),
        };
        assert_eq!(
            read(&written(&direct)),
            Some(Opened::Direct {
                user_id: "u7".into()
            })
        );
        let group = Place::Group {
            group_id: "g3".into(),
        };
        assert_eq!(
            read(&written(&group)),
            Some(Opened::Group {
                group_id: "g3".into()
            })
        );
        for bad in [
            "",
            "channel\ts1",
            "channel\ts/1\tc",
            "direct\t../x",
            "elsewhere\ta",
            "direct\ta\tb",
        ] {
            assert_eq!(read(bad), None, "{bad:?}");
        }
        assert_eq!(file(Path::new("/d"), "../up"), None);
    }
}
