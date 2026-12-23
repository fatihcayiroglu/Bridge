//! One's own profile: the name others see, a few words, whether one is there, and who may write.

use std::path::PathBuf;

use bridge_net::User;

use super::{Cmd, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command};

/// What the server keeps; the rest is cut off there.
pub const NAME_MAX: usize = 32;
pub const BIO_MAX: usize = 180;
pub const PRONOUNS_MAX: usize = 40;
pub const STATUS_MAX: usize = 128;

/// The value as the server names it, and how it is shown.
pub const PRESENCES: [(&str, Msg); 4] = [
    ("online", Msg::PresenceOnline),
    ("idle", Msg::PresenceIdle),
    ("dnd", Msg::PresenceDnd),
    ("offline", Msg::ConnOffline),
];
pub const DM_FROM: [(&str, Msg); 3] = [
    ("everyone", Msg::DmEveryone),
    ("friends", Msg::DmFriends),
    ("none", Msg::DmNobody),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProfileChange {
    Save {
        name: String,
        bio: String,
        pronouns: String,
    },
    /// The words next to the name are sent with it: without them the server takes them away.
    Presence {
        status: String,
        text: String,
        emoji: String,
    },
    DmFrom(String),
    Hidden(bool),
    /// `None` takes the picture away.
    Picture(Option<PathBuf>),
}

#[derive(Debug, Default)]
pub struct Profile {
    pub refused: Option<String>,
    generation: Option<u64>,
    /// What is on its way is a change, not a reading.
    changing: bool,
    /// Put into the fields: name, about, pronouns, the words of the status.
    pub(crate) fill: Option<[String; 4]>,
}

impl Profile {
    pub fn changing(&self) -> bool {
        self.changing
    }

    pub(super) fn of_another_account() -> Self {
        Profile {
            fill: Some(Default::default()),
            ..Profile::default()
        }
    }

    pub(super) fn interrupted(&mut self) {
        self.generation = None;
        self.changing = false;
    }
}

impl AppState {
    fn own(&self, key: &str) -> &str {
        let me = self.me.as_ref();
        me.and_then(|me| me.extra.get(key)?.as_str())
            .unwrap_or_default()
    }

    /// Chosen by the person: a hidden one is still "online" here.
    pub fn own_presence(&self) -> &str {
        match self.own("presenceStatus") {
            "" => "online",
            status => status,
        }
    }

    pub fn own_dm_from(&self) -> &str {
        match self.own("dmPrivacy") {
            "" => "everyone",
            who => who,
        }
    }

    pub fn own_presence_hidden(&self) -> bool {
        self.own("presenceVisibility") == "hidden"
    }

    fn profile(&mut self, change: Option<ProfileChange>) -> Vec<Command> {
        if self.me.is_none() || self.social.profile.changing {
            return vec![];
        }
        let generation = self.social.next();
        let profile = &mut self.social.profile;
        profile.generation = Some(generation);
        profile.changing = change.is_some();
        profile.refused = None;
        s(Cmd::Profile { generation, change })
    }

    pub fn open_profile(&mut self) -> Vec<Command> {
        self.fill_profile();
        self.profile(None)
    }

    fn fill_profile(&mut self) {
        let Some(me) = &self.me else {
            return;
        };
        let name = me.display_name.clone();
        let [bio, pronouns, status] =
            ["bio", "pronouns", "statusText"].map(|key| self.own(key).to_string());
        self.social.profile.fill = Some([name, bio, pronouns, status]);
    }

    pub fn save_profile(&mut self, name: &str, bio: &str, pronouns: &str) -> Vec<Command> {
        let name = name.trim().to_string();
        if name.is_empty() {
            // The server would keep the old one without a word.
            self.social.profile.refused = Some(i18n::t(Msg::DisplayNameNeeded).into());
            return vec![];
        }
        self.profile(Some(ProfileChange::Save {
            name,
            bio: bio.trim().into(),
            pronouns: pronouns.trim().into(),
        }))
    }

    pub fn choose_presence(&mut self, status: &str) -> Vec<Command> {
        let (text, emoji) = (
            self.own("statusText").into(),
            self.own("statusEmoji").into(),
        );
        self.profile(Some(ProfileChange::Presence {
            status: status.into(),
            text,
            emoji,
        }))
    }

    pub fn save_status_text(&mut self, text: &str) -> Vec<Command> {
        let status = self.own_presence().to_string();
        let emoji = self.own("statusEmoji").into();
        self.profile(Some(ProfileChange::Presence {
            status,
            text: text.trim().into(),
            emoji,
        }))
    }

    pub fn choose_dm_from(&mut self, who: &str) -> Vec<Command> {
        self.profile(Some(ProfileChange::DmFrom(who.into())))
    }

    pub fn toggle_presence_hidden(&mut self) -> Vec<Command> {
        let hidden = !self.own_presence_hidden();
        self.profile(Some(ProfileChange::Hidden(hidden)))
    }

    pub fn own_picture(&mut self, file: Option<PathBuf>) -> Vec<Command> {
        self.profile(Some(ProfileChange::Picture(file)))
    }

    pub(super) fn apply_profile(
        &mut self,
        generation: u64,
        change: Option<ProfileChange>,
        refused: Option<String>,
        me: Option<User>,
    ) {
        let profile = &mut self.social.profile;
        if profile.generation != Some(generation) {
            return;
        }
        profile.interrupted();
        profile.refused = refused;
        if let Some(me) = me.filter(|me| self.me.as_ref().is_some_and(|old| old.id == me.id)) {
            self.pictures.extend(me.avatar_url.clone());
            self.me = Some(me);
        }
        if self.social.profile.refused.is_some() {
            return;
        }
        // What is being typed stays when only a button was pressed.
        if matches!(change, None | Some(ProfileChange::Save { .. })) {
            let status = self.social.profile.fill.take().map(|[.., status]| status);
            if change.is_none() || status.is_some() {
                self.fill_profile();
            }
        }
        if change.is_some() {
            self.inbox.notice = Some(i18n::t(Msg::ProfileSaved).into());
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::Event;

    fn me(extra: serde_json::Value) -> User {
        let mut user = json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
        user.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(user).unwrap()
    }

    fn asked(commands: &[Command]) -> (u64, Option<ProfileChange>) {
        match commands {
            [Command::Social(Cmd::Profile { generation, change })] => (*generation, change.clone()),
            other => panic!("{other:?}"),
        }
    }

    fn answer(s: &mut AppState, sent: &[Command], refused: Option<&str>, me: Option<User>) {
        let (generation, change) = asked(sent);
        s.apply_social(Event::Profile {
            generation,
            change,
            refused: refused.map(str::to_string),
            me,
        });
    }

    fn open() -> AppState {
        let mut s = AppState::default();
        s.me = Some(me(json!({"statusText": "kahve", "statusEmoji": "☕"})));
        s
    }

    #[test]
    fn the_fields_show_what_the_server_knows() {
        let mut s = open();
        let sent = s.open_profile();
        assert_eq!(s.social.profile.fill.take().unwrap()[3], "kahve", "at once");
        answer(&mut s, &sent, None, Some(me(json!({"bio": "selam"}))));
        assert_eq!(s.social.profile.fill.take().unwrap()[1], "selam");
        assert_eq!((s.own_presence(), s.own_dm_from()), ("online", "everyone"));
    }

    #[test]
    fn a_button_does_not_touch_what_is_being_typed() {
        let mut s = open();
        let sent = s.choose_presence("dnd");
        let expected = ProfileChange::Presence {
            status: "dnd".into(),
            text: "kahve".into(),
            emoji: "☕".into(),
        };
        assert_eq!(asked(&sent).1, Some(expected), "the words are kept");
        assert!(s.choose_dm_from("none").is_empty(), "one at a time");
        answer(
            &mut s,
            &sent,
            None,
            Some(me(json!({"presenceStatus": "dnd"}))),
        );
        assert_eq!(s.own_presence(), "dnd");
        assert!(s.social.profile.fill.is_none());
        let sent = s.toggle_presence_hidden();
        assert_eq!(asked(&sent).1, Some(ProfileChange::Hidden(true)));
    }

    #[test]
    fn a_refusal_is_said_and_nothing_is_lost() {
        let mut s = open();
        assert!(s.save_profile(" ", "", "").is_empty());
        assert!(s.social.profile.refused.is_some());
        let sent = s.save_profile(" Yeni ", "b", "o");
        answer(&mut s, &sent, Some("olmaz"), None);
        assert_eq!(s.social.profile.refused.as_deref(), Some("olmaz"));
        assert!(s.social.profile.fill.is_none(), "kept, to be corrected");
        assert!(!s.social.profile.changing());
    }

    #[test]
    fn an_answer_for_another_account_is_ignored() {
        let mut s = open();
        let sent = s.open_profile();
        s.social.reset();
        let mut other = me(json!({}));
        other.id = "u2".into();
        s.me = Some(other);
        answer(&mut s, &sent, None, Some(me(json!({}))));
        assert_eq!(s.me.as_ref().unwrap().id, "u2");
    }
}
