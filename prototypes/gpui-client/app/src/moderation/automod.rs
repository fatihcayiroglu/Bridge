//! An AutoMod rule as a person sees it: what is looked for, how much of it, and what happens then.
//! What the server accepts is in `server/lib/automodPolicy.ts`.

use bridge_net::AutomodRule;
use serde_json::{Map, Value, json};

use crate::i18n::{self, Msg, t};
use crate::state::{AppState, Command};

/// A number of a rule: its key, what the server takes when it is missing, the least and the most.
type Number = (&'static str, u32, u32, u32);

pub struct Kind {
    pub key: &'static str,
    pub label: Msg,
    pub hint: Msg,
    pub limit: Option<Number>,
}

const fn kind(key: &'static str, label: Msg, hint: Msg, limit: Option<Number>) -> Kind {
    Kind {
        key,
        label,
        hint,
        limit,
    }
}

const WORDS: &str = "blocked_words";
const SPAM: &str = "spam_messages";
const WINDOW: Number = ("windowSecs", 5, 1, 60);
/// A week.
const MOST_MINUTES: u32 = 7 * 24 * 60;

pub const KINDS: [Kind; 7] = [
    kind(WORDS, Msg::RuleWordsKind, Msg::RuleWordsHint, None),
    kind(
        SPAM,
        Msg::RuleSpam,
        Msg::RuleSpamHint,
        Some(("maxMessages", 5, 2, 20)),
    ),
    kind(
        "caps_lock",
        Msg::RuleCaps,
        Msg::RuleCapsHint,
        Some(("minLength", 8, 4, 50)),
    ),
    kind("link_filter", Msg::RuleLinks, Msg::RuleLinksHint, None),
    kind(
        "invite_filter",
        Msg::RuleInvites,
        Msg::RuleInvitesHint,
        None,
    ),
    kind(
        "mention_spam",
        Msg::RuleMentions,
        Msg::RuleMentionsHint,
        Some(("maxMentions", 5, 2, 20)),
    ),
    kind(
        "repeated_chars",
        Msg::RuleRepeats,
        Msg::RuleRepeatsHint,
        Some(("minRepeat", 10, 5, 30)),
    ),
];

/// What happens to a message a rule finds, and to its author.
pub const ACTIONS: [(&str, Msg); 3] = [
    ("delete", Msg::RuleDeletes),
    ("timeout", Msg::RuleTimesOut),
    ("delete_and_timeout", Msg::RuleDoesBoth),
];

pub fn kind_of(key: &str) -> Option<&'static Kind> {
    KINDS.iter().find(|kind| kind.key == key)
}

/// A rule that is being written.
#[derive(Debug, Clone, PartialEq)]
pub struct RuleDraft {
    /// None while it is new.
    pub id: Option<String>,
    /// Which of `KINDS`.
    pub kind: usize,
    /// Which of `ACTIONS`.
    pub action: usize,
    pub enabled: bool,
    pub log: Option<String>,
    pub exempt: Vec<String>,
    pub error: Option<String>,
}

/// What stands in the fields: words, limit, seconds, minutes.
pub type Written = [String; 4];

impl RuleDraft {
    pub fn new() -> (Self, Written) {
        Self::read(None, 0, true, &json!({}))
    }

    /// A rule of a kind this client does not know cannot be written here.
    pub fn of(rule: &AutomodRule) -> Option<(Self, Written)> {
        let kind = KINDS.iter().position(|kind| kind.key == rule.rule_type)?;
        let id = Some(rule.id.clone());
        Some(Self::read(id, kind, rule.enabled, &rule.config))
    }

    fn read(id: Option<String>, kind: usize, enabled: bool, config: &Value) -> (Self, Written) {
        let text = |value: &Value| value.as_str().map(str::to_string);
        let list = |key: &str| -> Vec<String> {
            let list = config[key].as_array().into_iter().flatten();
            list.filter_map(text).collect()
        };
        let number = |(key, usual, ..): Number| {
            let number = config[key].as_u64().unwrap_or(u64::from(usual));
            number.to_string()
        };
        let action = config["action"].as_str().unwrap_or("delete");
        let minutes = config["timeoutMs"].as_u64().unwrap_or(60_000) / 60_000;
        let draft = RuleDraft {
            id,
            kind,
            action: ACTIONS.iter().position(|a| a.0 == action).unwrap_or(0),
            enabled,
            log: text(&config["logChannelId"]),
            exempt: list("exemptRoles"),
            error: None,
        };
        let written = [
            list("words").join(", "),
            KINDS[kind].limit.map(number).unwrap_or_default(),
            number(WINDOW),
            minutes.max(1).to_string(),
        ];
        (draft, written)
    }

    pub fn kind(&self) -> &'static Kind {
        &KINDS[self.kind]
    }

    pub fn has_words(&self) -> bool {
        self.kind().key == WORDS
    }

    pub fn has_window(&self) -> bool {
        self.kind().key == SPAM
    }

    pub fn times_out(&self) -> bool {
        ACTIONS[self.action].0 != "delete"
    }

    /// What is sent, or what is wrong with it.
    fn config(&self, written: &Written) -> Result<Value, String> {
        let [words, limit, window, minutes] = written;
        let number = |text: &str, label: Msg, least: u32, most: u32| {
            let number = text.trim().parse::<u32>().ok();
            number.filter(|n| (least..=most).contains(n)).ok_or({
                let (least, most) = (least.to_string(), most.to_string());
                let about = [("name", t(label)), ("least", &least), ("most", &most)];
                i18n::tf(Msg::NumberBetween, &about)
            })
        };
        let mut config = Map::new();
        config.insert("action".into(), json!(ACTIONS[self.action].0));
        config.insert("logChannelId".into(), json!(self.log));
        config.insert("exemptRoles".into(), json!(self.exempt));
        if self.times_out() {
            let minutes = number(minutes, Msg::RuleMinutes, 1, MOST_MINUTES)?;
            config.insert("timeoutMs".into(), json!(u64::from(minutes) * 60_000));
        }
        if self.has_words() {
            let words = words.split([',', '\n']).map(str::trim);
            let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
            // The server counts as JavaScript does.
            let long = |word: &&str| word.encode_utf16().count() > 50;
            if words.is_empty() || words.len() > 100 || words.iter().any(long) {
                return Err(t(Msg::RuleWordsWrong).into());
            }
            config.insert("words".into(), json!(words));
        }
        if let Some((key, _, least, most)) = self.kind().limit {
            let limit = number(limit, Msg::RuleLimit, least, most)?;
            config.insert(key.into(), json!(limit));
        }
        if self.has_window() {
            let (key, _, least, most) = WINDOW;
            let window = number(window, Msg::RuleWindow, least, most)?;
            config.insert(key.into(), json!(window));
        }
        Ok(Value::Object(config))
    }
}

/// What a rule does, in words.
pub fn summary(rule: &AutomodRule) -> String {
    let Some((draft, [words, limit, window, minutes])) = RuleDraft::of(rule) else {
        return String::new();
    };
    let mut parts = vec![];
    if draft.has_words() {
        parts.push(words);
    }
    if draft.kind().limit.is_some() {
        parts.push(format!("{}: {limit}", t(Msg::RuleLimit)));
    }
    if draft.has_window() {
        parts.push(i18n::tf(Msg::SecondsN, &[("n", &window)]));
    }
    parts.push(t(ACTIONS[draft.action].1).into());
    if draft.times_out() {
        parts.push(i18n::tf(Msg::ControlMinutes, &[("n", &minutes)]));
    }
    parts.join(" · ")
}

/// The server takes only the names of the integrations a rule leaves alone, and keeps those it has
/// when none are sent. Sending back what it told is refused.
pub(super) fn without_bindings(mut config: Value) -> Value {
    if let Some(config) = config.as_object_mut() {
        config.remove("exemptIntegrations");
    }
    config
}

impl AppState {
    /// Send the rule that is being written. It stays open when something is wrong with it.
    pub fn submit_rule(&mut self, server_id: &str, written: &Written) -> Vec<Command> {
        let moderation = self.moderation.as_mut();
        let Some(draft) = moderation.and_then(|m| m.rule.as_mut()) else {
            return vec![];
        };
        let config = match draft.config(written) {
            Ok(config) => config,
            Err(wrong) => {
                draft.error = Some(wrong);
                return vec![];
            }
        };
        let (id, enabled, kind) = (draft.id.clone(), draft.enabled, draft.kind().key);
        if let Some(m) = self.moderation.as_mut() {
            m.rule = None;
        }
        match id {
            Some(id) => self.update_automod_rule(server_id, &id, config, enabled),
            None => self.create_automod_rule(server_id, kind, config, true),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::moderation::{Cmd, Moderation};

    fn rule(kind: &str, config: Value) -> AutomodRule {
        AutomodRule {
            id: "r1".into(),
            server_id: "s1".into(),
            rule_type: kind.into(),
            enabled: false,
            config,
            created_by: "u1".into(),
            updated_at: 1,
        }
    }

    fn write(kind: &str, config: Value) -> (RuleDraft, Written) {
        RuleDraft::of(&rule(kind, config)).unwrap()
    }

    #[test]
    fn what_was_read_is_written_the_same_way() {
        for (kind, config) in [
            (WORDS, json!({"words": ["kötü", "iki kelime"]})),
            (SPAM, json!({"maxMessages": 7, "windowSecs": 9})),
            ("caps_lock", json!({"minLength": 12})),
            ("link_filter", json!({})),
            ("invite_filter", json!({})),
            ("mention_spam", json!({"maxMentions": 3})),
            ("repeated_chars", json!({"minRepeat": 30})),
        ] {
            let mut whole = json!({"action": "delete_and_timeout", "timeoutMs": 600_000,
                "logChannelId": "c9", "exemptRoles": ["r7"]});
            let object = whole.as_object_mut().unwrap();
            object.extend(config.as_object().unwrap().clone());
            let (draft, written) = write(kind, whole.clone());
            assert_eq!(draft.config(&written), Ok(whole), "{kind}");
            assert!(!draft.enabled && draft.id.as_deref() == Some("r1"));
        }
        assert!(RuleDraft::of(&rule("something_new", json!({}))).is_none());
        assert_eq!(summary(&rule("something_new", json!({}))), "");
    }

    #[test]
    fn a_wrong_number_or_word_is_not_sent() {
        let (draft, mut written) = write(SPAM, json!({}));
        assert!(draft.config(&written).is_ok());
        for wrong in ["", "1", "21", "-3", "beş", "5.5"] {
            written[1] = wrong.into();
            assert!(draft.config(&written).is_err(), "{wrong}");
        }
        let (draft, mut written) = write(WORDS, json!({"words": ["a"]}));
        for wrong in [" , ,", &"x".repeat(51), &"a,".repeat(101)] {
            written[0] = wrong.into();
            assert!(draft.config(&written).is_err(), "{wrong}");
        }
        written[0] = " bir ,, iki\nüç".into();
        let config = draft.config(&written).unwrap();
        assert_eq!(config["words"], json!(["bir", "iki", "üç"]));
        // The minutes count only when somebody is timed out.
        written[3] = "0".into();
        assert!(draft.config(&written).is_ok());
        let stern = RuleDraft { action: 1, ..draft };
        assert!(stern.config(&written).is_err());
    }

    #[test]
    fn a_rule_is_sent_once_and_kept_open_when_it_is_wrong() {
        let mut s = AppState::default();
        let (draft, mut written) = RuleDraft::new();
        s.moderation = Some(Moderation {
            rule: Some(draft),
            ..Moderation::default()
        });
        assert!(s.submit_rule("s1", &written).is_empty(), "no words yet");
        let kept = s.moderation.as_ref().unwrap().rule.as_ref().unwrap();
        assert!(kept.error.is_some());
        written[0] = "spam".into();
        let sent = s.submit_rule("s1", &written);
        assert!(matches!(&sent[..],
            [Command::Moderation(Cmd::CreateAutoModRule { rule_type, enabled: true, .. })]
                if rule_type == WORDS));
        assert!(s.submit_rule("s1", &written).is_empty(), "it is closed");
    }

    #[test]
    fn a_changed_rule_keeps_the_integrations_it_leaves_alone() {
        let mut s = AppState::default();
        let bound = json!([{"principal": "bot:b1", "installationId": "i1"}]);
        let config = json!({"action": "delete", "exemptIntegrations": bound});
        let sent = s.update_automod_rule("s1", "r1", config, false);
        assert!(matches!(&sent[..],
            [Command::Moderation(Cmd::UpdateAutoModRule { config, .. })]
                if *config == json!({"action": "delete"})));
    }
}
