//! One's own profile: the name others see, a few words, whether one is there, and who may write.

use std::path::PathBuf;

use bridge_net::User;

use super::{Cmd, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command};

/// What the server takes. The fields stop there; a name is judged as the server judges it.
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
    /// What is in the fields, and what the server had when they were filled.
    typed: [String; 4],
    base: Option<[String; 4]>,
    /// The name another device chose while one was being typed here.
    pub elsewhere: Option<String>,
}

/// Why the server would not take this name. The same rule as `server/lib/displayName.ts`: what is not seen does not count,
/// and the length is counted as JavaScript counts it. Both are held to `server/tests/fixtures/display-names.json`.
pub fn name_problem(raw: &str) -> Option<Msg> {
    use unicode_normalization::UnicodeNormalization;
    let unseen = |c: &char| {
        matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{200b}'..='\u{200f}' | '\u{61c}'
            | '\u{2060}' | '\u{feff}' | '\u{180e}' | '\0'..='\u{1f}' | '\u{7f}'..='\u{9f}')
    };
    let mark = |c: char| {
        matches!(c, '\u{300}'..='\u{36f}' | '\u{1ab0}'..='\u{1aff}' | '\u{1dc0}'..='\u{1dff}'
            | '\u{20d0}'..='\u{20ff}' | '\u{fe20}'..='\u{fe2f}')
    };
    let seen: String = raw.nfkc().filter(|c| !unseen(c)).collect();
    let words: Vec<&str> = seen.split_whitespace().collect();
    let mut run = 0;
    let length: usize = (words.join(" ").chars())
        .filter(|c| {
            run = if mark(*c) { run + 1 } else { 0 };
            run <= 2
        })
        .map(char::len_utf16)
        .sum();
    match length {
        0 => Some(Msg::DisplayNameNeeded),
        n if n > NAME_MAX => Some(Msg::DisplayNameLong),
        _ => None,
    }
}

impl Profile {
    pub fn changing(&self) -> bool {
        self.changing
    }

    /// Told whenever a field changes.
    pub(crate) fn typing(&mut self, typed: [String; 4]) {
        self.typed = typed;
        if !self.differs(0) {
            self.elsewhere = None;
        }
    }

    fn differs(&self, field: usize) -> bool {
        let base = self.base.as_ref();
        base.is_some_and(|base| base[field].trim() != self.typed[field].trim())
    }

    /// Something was typed and is not saved.
    pub fn unsaved(&self) -> bool {
        (0..4).any(|field| self.differs(field))
    }

    /// Why the name, the words about oneself and the pronouns cannot be saved now.
    pub fn cannot_save(&self) -> Option<Msg> {
        if self.changing {
            return Some(Msg::ProfileSaving);
        }
        if self.base.is_some() && !(0..3).any(|field| self.differs(field)) {
            return Some(Msg::NothingChanged);
        }
        name_problem(&self.typed[0])
    }

    pub fn cannot_save_status(&self) -> Option<Msg> {
        match self.changing {
            true => Some(Msg::ProfileSaving),
            false => (self.base.is_some() && !self.differs(3)).then_some(Msg::NothingChanged),
        }
    }

    /// What the server has now. What is being typed stays, except for what was just `sent`.
    fn take_over(&mut self, now: [String; 4], sent: [Option<&str>; 4]) {
        let renamed = self.base.as_ref().is_some_and(|base| base[0] != now[0]);
        let mut texts = now.clone();
        for (field, text) in texts.iter_mut().enumerate() {
            if self.differs(field) && sent[field] != Some(self.typed[field].trim()) {
                *text = self.typed[field].clone();
            }
        }
        if texts[0] == now[0] {
            self.elsewhere = None;
        } else if renamed && sent[0].is_none() {
            self.elsewhere = Some(now[0].clone());
        }
        self.base = Some(now);
        if texts != self.typed {
            self.typed = texts.clone();
            self.fill = Some(texts);
        }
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

    /// What was typed before and not saved is still there.
    pub fn open_profile(&mut self) -> Vec<Command> {
        self.take_over([None; 4]);
        self.profile(None)
    }

    fn take_over(&mut self, sent: [Option<&str>; 4]) {
        let Some(me) = &self.me else {
            return;
        };
        let name = me.display_name.clone();
        let [bio, pronouns, status] =
            ["bio", "pronouns", "statusText"].map(|key| self.own(key).to_string());
        let now = [name, bio, pronouns, status];
        self.social.profile.take_over(now, sent);
    }

    /// The fields show again what the server has.
    pub fn undo_profile(&mut self) -> Vec<Command> {
        let profile = &mut self.social.profile;
        profile.typed = profile.base.clone().unwrap_or_default();
        profile.fill = Some(profile.typed.clone());
        profile.refused = None;
        profile.elsewhere = None;
        vec![]
    }

    /// Another device of this person changed the name or the presence; also what each new connection says first.
    pub(super) fn own_changed(&mut self, now: &serde_json::Value) {
        let Some(me) = &mut self.me else {
            return;
        };
        let text = |key: &str| now.get(key).and_then(|v| v.as_str());
        if let Some(name) = text("displayName").filter(|name| !name.is_empty()) {
            me.display_name = name.into();
        }
        for key in ["status", "statusText", "statusEmoji"] {
            if let Some(words) = text(key) {
                me.extra.insert(key.into(), words.into());
            }
        }
        if let Some(status) = text("presenceStatus")
            && PRESENCES.iter().any(|(known, _)| *known == status)
        {
            me.extra.insert("presenceStatus".into(), status.into());
        }
        if let Some(seen @ ("visible" | "hidden")) = text("presenceVisibility") {
            me.extra.insert("presenceVisibility".into(), seen.into());
        }
        if self.social.profile.base.is_some() {
            self.take_over([None; 4]);
        }
    }

    pub fn save_profile(&mut self, name: &str, bio: &str, pronouns: &str) -> Vec<Command> {
        let name = name.trim().to_string();
        if let Some(problem) = name_problem(&name) {
            let words = i18n::tf(problem, &[("max", &NAME_MAX.to_string())]);
            self.social.profile.refused = Some(words);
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
        // What was sent is taken as the server keeps it; what is being typed otherwise stays.
        if self.social.profile.base.is_some() {
            self.take_over(match &change {
                Some(ProfileChange::Save {
                    name,
                    bio,
                    pronouns,
                }) => [Some(name), Some(bio), Some(pronouns), None],
                Some(ProfileChange::Presence { text, .. }) => [None, None, None, Some(text)],
                _ => [None; 4],
            });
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
    fn names_are_judged_as_the_server_does() {
        let all: Vec<(String, Option<String>)> = serde_json::from_str(include_str!(
            "../../../../../server/tests/fixtures/display-names.json"
        ))
        .unwrap();
        assert!(all.len() > 20);
        for (name, problem) in all {
            let ours = name_problem(&name).map(|m| match m {
                Msg::DisplayNameNeeded => "empty",
                _ => "too_long",
            });
            assert_eq!(ours, problem.as_deref(), "{name:?}");
        }
    }

    /// As the window does it: what is put into the fields is what is in them.
    fn typed(s: &mut AppState, at: usize, words: &str) {
        let mut texts = s.social.profile.typed.clone();
        texts[at] = words.into();
        s.social.profile.fill = None;
        s.social.profile.typing(texts);
    }

    #[test]
    fn it_can_be_saved_only_when_something_valid_changed() {
        let mut s = open();
        let sent = s.open_profile();
        answer(&mut s, &sent, None, Some(me(json!({}))));
        let p = |s: &AppState| (s.social.profile.cannot_save(), s.social.profile.unsaved());
        assert_eq!(p(&s), (Some(Msg::NothingChanged), false));
        typed(&mut s, 0, " Ben ");
        assert_eq!(p(&s), (Some(Msg::NothingChanged), false));
        typed(&mut s, 0, "  ");
        assert_eq!(p(&s), (Some(Msg::DisplayNameNeeded), true));
        typed(&mut s, 0, "Deniz");
        assert_eq!(p(&s), (None, true));
        let nothing = Some(Msg::NothingChanged);
        assert_eq!(s.social.profile.cannot_save_status(), nothing);
        let sent = s.save_profile("Deniz", "", "");
        assert_eq!(p(&s).0, Some(Msg::ProfileSaving));
        answer(
            &mut s,
            &sent,
            None,
            Some(me(json!({"displayName": "Deniz"}))),
        );
        assert_eq!(p(&s), (Some(Msg::NothingChanged), false));
    }

    #[test]
    fn what_was_typed_outlives_the_panel_until_it_is_taken_back() {
        let mut s = open();
        s.open_profile();
        typed(&mut s, 1, "yarım kalan");
        s.social.profile.interrupted();
        s.open_profile();
        assert_eq!(s.social.profile.typed[1], "yarım kalan");
        assert!(s.social.profile.unsaved());
        s.undo_profile();
        assert_eq!(s.social.profile.fill.as_ref().unwrap()[1], "");
        assert!(!s.social.profile.unsaved());
    }

    #[test]
    fn another_device_is_followed_and_does_not_take_what_is_typed() {
        let mut s = open();
        s.open_profile();
        s.own_changed(
            &json!({"displayName": "Ada", "presenceStatus": "dnd", "presenceVisibility": "hidden"}),
        );
        assert_eq!((s.own_presence(), s.own_presence_hidden()), ("dnd", true));
        assert_eq!(s.social.profile.fill.as_ref().unwrap()[0], "Ada");
        typed(&mut s, 0, "Benim");
        s.own_changed(
            &json!({"displayName": "Onun", "presenceStatus": "root", "presenceVisibility": 3}),
        );
        assert_eq!(s.social.profile.typed[0], "Benim");
        assert_eq!(s.social.profile.elsewhere.as_deref(), Some("Onun"));
        assert_eq!(s.own_presence(), "dnd", "what is not known is not taken");
        typed(&mut s, 0, "Onun");
        assert!(s.social.profile.elsewhere.is_none());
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
