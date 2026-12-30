//! The channels of the open server: their order and categories, and what is chosen about one of
//! them, with the permissions roles have only there.

use bridge_net::{
    Category, Channel, ChannelPlace, ChannelRule, ChannelRules, ChannelSetting, EVERYONE,
};

use super::servers::{ServerChange, Writing};
use super::{Cmd, Listing, s};
use crate::i18n::Msg;
use crate::state::{AppState, Command};

/// Bits of sound a second that are worth a button.
pub const BITRATES: [u32; 5] = [32_000, 64_000, 96_000, 128_000, 256_000];

/// Where people talk, where they write, or both.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Heard {
    Voice,
    Text,
    Both,
}

const PERMISSIONS: [(u64, Msg, Heard); 12] = [
    (1 << 0, Msg::PermView, Heard::Both),
    (1 << 1, Msg::PermManageChannel, Heard::Both),
    (1 << 8, Msg::PermSend, Heard::Text),
    (1 << 9, Msg::PermManageMessages, Heard::Text),
    (1 << 10, Msg::PermEmbed, Heard::Text),
    (1 << 11, Msg::PermAttach, Heard::Text),
    (1 << 12, Msg::PermReact, Heard::Text),
    (1 << 13, Msg::PermSlash, Heard::Text),
    (1 << 14, Msg::PermEveryone, Heard::Text),
    (1 << 15, Msg::PermHistory, Heard::Text),
    (1 << 16, Msg::PermConnect, Heard::Voice),
    (1 << 17, Msg::PermSpeak, Heard::Voice),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CategoryChange {
    Create(String),
    Rename {
        id: String,
        name: String,
    },
    Delete(String),
    /// All of them, in the order they get.
    Order(Vec<String>),
}

/// The rules of the channel being edited.
#[derive(Debug, Default)]
pub struct Rules {
    pub list: Listing<ChannelRules>,
    of: Option<String>,
    /// Whose are on screen; everybody's at first.
    role: Option<String>,
}

impl Rules {
    pub fn role(&self) -> &str {
        self.role.as_deref().unwrap_or(EVERYONE)
    }

    pub(super) fn interrupted(&mut self) {
        self.list.changing = false;
    }

    fn of_role(&self, role: &str) -> ChannelRule {
        let mut rules = self.list.items.iter().flat_map(|rules| &rules.overrides);
        let known = rules.find(|rule| rule.role_id == role).cloned();
        known.unwrap_or_else(|| ChannelRule {
            role_id: role.into(),
            allow: 0,
            deny: 0,
        })
    }
}

fn is_voice(channel: &Channel) -> bool {
    matches!(channel.kind.as_str(), "voice" | "stage")
}

/// The one before or after `at` that `beside` accepts.
fn next_to<T>(list: &[T], at: usize, up: bool, beside: impl Fn(&T) -> bool) -> Option<usize> {
    match up {
        true => (0..at).rev().find(|i| beside(&list[*i])),
        false => (at + 1..list.len()).find(|i| beside(&list[*i])),
    }
}

/// What stands above this channel in a list that shows only these.
pub fn heading_above<'a>(channels: &[&'a Channel], at: usize) -> Option<&'a str> {
    let channel = channels.get(at)?;
    let key = |c: &Channel| (c.category_id.clone(), c.section.clone());
    let begins = at == 0 || key(channels[at - 1]) != key(channel);
    (begins && !channel.section.is_empty()).then_some(channel.section.as_str())
}

impl AppState {
    fn open_channels(&self) -> &[Channel] {
        let server = self.selected_server.as_ref();
        let list = server.and_then(|id| self.channels.get(id));
        list.map(Vec::as_slice).unwrap_or_default()
    }

    pub fn open_categories(&self) -> &[Category] {
        let server = self.selected_server.as_ref();
        let list = server.and_then(|id| self.categories.get(id));
        list.map(Vec::as_slice).unwrap_or_default()
    }

    /// A category that is gone is none.
    pub fn category_of(&self, channel: &Channel) -> Option<&Category> {
        let id = channel.category_id.as_ref()?;
        self.open_categories().iter().find(|c| &c.id == id)
    }

    fn channel_beside(&self, id: &str, up: bool) -> Option<(usize, usize)> {
        let list = self.open_channels();
        let at = list.iter().position(|c| c.id == id)?;
        let same = |c: &Channel| {
            c.section == list[at].section
                && is_voice(c) == is_voice(&list[at])
                && self.category_of(c).map(|c| &c.id) == self.category_of(&list[at]).map(|c| &c.id)
        };
        next_to(list, at, up, same).map(|other| (at, other))
    }

    pub fn can_move_channel(&self, id: &str, up: bool) -> bool {
        self.channel_beside(id, up).is_some()
    }

    /// Past the next one of its kind in its category.
    pub fn move_channel(&mut self, id: &str, up: bool) -> Vec<Command> {
        let Some((server_id, (at, other))) =
            (self.selected_server.clone()).zip(self.channel_beside(id, up))
        else {
            return vec![];
        };
        let mut list: Vec<&Channel> = self.open_channels().iter().collect();
        list.swap(at, other);
        let places = list.into_iter().enumerate().filter_map(|(order, channel)| {
            let place = ChannelPlace {
                id: channel.id.clone(),
                order: order as u32,
                category_id: self.category_of(channel).map(|c| c.id.clone()),
            };
            (channel.position != order as f64).then_some(place)
        });
        let places = places.collect();
        self.change_server(ServerChange::Arrange { server_id, places })
    }

    fn category_beside(&self, id: &str, up: bool) -> Option<(usize, usize)> {
        let list = self.open_categories();
        let at = list.iter().position(|c| c.id == id)?;
        next_to(list, at, up, |_| true).map(|other| (at, other))
    }

    pub fn can_move_category(&self, id: &str, up: bool) -> bool {
        self.category_beside(id, up).is_some()
    }

    pub fn move_category(&mut self, id: &str, up: bool) -> Vec<Command> {
        let Some((at, other)) = self.category_beside(id, up) else {
            return vec![];
        };
        let mut order: Vec<_> = (self.open_categories().iter())
            .map(|c| c.id.clone())
            .collect();
        order.swap(at, other);
        self.change_category(CategoryChange::Order(order))
    }

    pub(super) fn change_category(&mut self, change: CategoryChange) -> Vec<Command> {
        match self.selected_server.clone() {
            Some(server_id) if self.may_create_channels() => {
                self.change_server(ServerChange::Category { server_id, change })
            }
            _ => vec![],
        }
    }

    pub fn rename_category(&mut self, id: &str) {
        let category = self.open_categories().iter().find(|c| c.id == id);
        let name = category.map(|c| c.name.clone());
        if let Some(name) = name.filter(|_| self.may_create_channels()) {
            self.write_server(Some(Writing::CategoryName));
            self.social.servers.editing = Some(id.into());
            self.social.servers.fill = Some([name, String::new()]);
        }
    }

    /// The category being renamed, while it is in the open server.
    pub fn edited_category(&self) -> Option<&Category> {
        let servers = &self.social.servers;
        let id = servers.editing.as_ref();
        let id = id.filter(|_| servers.writing == Some(Writing::CategoryName))?;
        self.open_categories().iter().find(|c| &c.id == id)
    }

    /// Something about the channel being edited.
    pub fn set_channel(&mut self, setting: ChannelSetting) -> Vec<Command> {
        let channel = self.edited_channel().map(|channel| channel.id.clone());
        match (self.selected_server.clone(), channel) {
            (Some(server_id), Some(channel_id)) => self.change_server(ServerChange::Set {
                server_id,
                channel_id,
                setting,
            }),
            _ => vec![],
        }
    }

    /// `None` where nobody writes.
    pub fn slow_mode(&self) -> Option<u32> {
        let channel = self.edited_channel()?;
        let seconds = channel.extra.get("slowmode");
        (!is_voice(channel)).then(|| seconds.and_then(|s| s.as_u64()).unwrap_or(0) as u32)
    }

    /// `None` where nobody talks.
    pub fn sound_quality(&self) -> Option<u32> {
        let channel = self.edited_channel()?;
        is_voice(channel).then(|| channel.bitrate().unwrap_or(64_000))
    }

    pub(super) fn load_rules(&mut self) -> Vec<Command> {
        self.ask_rules(None)
    }

    fn ask_rules(&mut self, change: Option<ChannelRule>) -> Vec<Command> {
        let channel = self.edited_channel().map(|channel| channel.id.clone());
        let Some((server_id, channel_id)) = self.selected_server.clone().zip(channel) else {
            return vec![];
        };
        if self.social.rules.of.as_ref() != Some(&channel_id) {
            self.social.rules = Rules {
                of: Some(channel_id.clone()),
                ..Rules::default()
            };
        }
        let generation = self.social.next();
        if !self.social.rules.list.ask(generation, change.is_some()) {
            return vec![];
        }
        s(Cmd::Rules {
            generation,
            server_id,
            channel_id,
            change,
        })
    }

    /// Somebody changed permissions in the server.
    pub(crate) fn rules_changed(&mut self) -> Vec<Command> {
        self.load_rules()
    }

    pub fn choose_rule_role(&mut self, role: &str) {
        self.social.rules.role = Some(role.into());
    }

    /// The permissions that mean something in the channel being edited, with what the chosen role
    /// has: allowed, denied, or as in the rest of the server.
    pub fn channel_rules(&self) -> Vec<(u64, Msg, Option<bool>)> {
        let Some(channel) = self.edited_channel() else {
            return vec![];
        };
        let heard = match is_voice(channel) {
            true => Heard::Voice,
            false => Heard::Text,
        };
        let rule = self.social.rules.of_role(self.social.rules.role());
        let state = |bit| match (rule.deny & bit != 0, rule.allow & bit != 0) {
            (true, _) => Some(false),
            (_, true) => Some(true),
            _ => None,
        };
        PERMISSIONS
            .iter()
            .filter(|(.., place)| *place == Heard::Both || *place == heard)
            .map(|(bit, label, _)| (*bit, *label, state(*bit)))
            .collect()
    }

    pub fn set_rule(&mut self, bit: u64, allowed: Option<bool>) -> Vec<Command> {
        // Without the rules as they are, the others of this role would be lost.
        if self.social.rules.list.items.is_none() {
            return vec![];
        }
        let mut rule = self.social.rules.of_role(self.social.rules.role());
        rule.allow &= !bit;
        rule.deny &= !bit;
        match allowed {
            Some(true) => rule.allow |= bit,
            Some(false) => rule.deny |= bit,
            None => {}
        }
        self.ask_rules(Some(rule))
    }

    pub(super) fn apply_rules(
        &mut self,
        generation: u64,
        refused: Option<String>,
        result: Result<ChannelRules, String>,
    ) {
        if self.social.rules.list.answer(generation, result) && refused.is_some() {
            self.inbox.notice = refused;
        }
    }
}

#[cfg(test)]
mod tests {
    use bridge_net::ChannelList;
    use serde_json::{Value, json};

    use super::super::MANAGE_CHANNELS;
    use super::*;
    use crate::social::Event;

    fn open() -> AppState {
        let mut s = AppState::default();
        s.servers = serde_json::from_value(json!([{"_id": "s1", "name": "s"}])).unwrap();
        s.selected_server = Some("s1".into());
        s.social.permissions = Some(("s1".into(), MANAGE_CHANNELS));
        let channel = |id: &str, kind: &str, position: u32, category: Value| {
            json!({"_id": id, "serverId": "s1", "name": id, "type": kind,
                "position": position, "categoryId": category})
        };
        let channels = json!([
            channel("t1", "text", 0, json!("k1")),
            channel("v1", "voice", 1, json!("k1")),
            channel("t2", "text", 2, json!("k1")),
            channel("t3", "text", 9, json!("gone")),
        ]);
        let categories = json!([{"_id": "k1", "name": "EV", "position": 0},
            {"_id": "k2", "name": "EV", "position": 1}]);
        let list = ChannelList::new(
            serde_json::from_value(channels).unwrap(),
            serde_json::from_value(categories).unwrap(),
        );
        s.channels.insert("s1".into(), list.channels);
        s.categories.insert("s1".into(), list.categories);
        s
    }

    fn change(commands: &[Command]) -> ServerChange {
        match commands {
            [Command::Social(Cmd::Server { change, .. })] => change.clone(),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_channel_moves_past_the_next_of_its_kind() {
        let mut s = open();
        assert!(!s.can_move_channel("t3", false), "alone without a category");
        assert!(!s.can_move_channel("v1", true) && !s.can_move_channel("t1", true));
        let ServerChange::Arrange { places, .. } = change(&s.move_channel("t1", false)) else {
            panic!()
        };
        let places: Vec<_> = (places.iter())
            .map(|p| (&p.id[..], p.order, p.category_id.as_deref()))
            .collect();
        // A category that is gone is not sent: the server would refuse all of them.
        let k1 = Some("k1");
        assert_eq!(
            places,
            [("t3", 0, None), ("t2", 1, k1), ("v1", 2, k1), ("t1", 3, k1)]
        );
    }

    #[test]
    fn categories_are_ordered_and_named() {
        let mut s = open();
        assert!(s.move_category("k1", true).is_empty());
        let moved = change(&s.move_category("k2", true));
        let order = CategoryChange::Order(vec!["k2".into(), "k1".into()]);
        assert!(matches!(moved, ServerChange::Category { change, .. } if change == order));
        s.social.servers.interrupted();
        s.rename_category("k2");
        assert_eq!(s.edited_category().unwrap().id, "k2");
        assert!(s.submit_server(" ", "").is_empty() && s.social.servers.refused.is_some());
        let named = change(&s.submit_server(" oda ", ""));
        assert!(matches!(named, ServerChange::Category {
            change: CategoryChange::Rename { id, name }, .. } if id == "k2" && name == "oda"));
    }

    #[test]
    fn a_heading_stands_where_a_category_begins() {
        let mut s = open();
        let list: Vec<&Channel> = s.channels["s1"].iter().collect();
        let above = |list: &[&Channel]| -> Vec<Option<String>> {
            (0..list.len())
                .map(|at| heading_above(list, at).map(String::from))
                .collect()
        };
        assert_eq!(above(&list), [None, Some("EV".into()), None, None]);
        // Two categories may have the same name.
        s.channels.get_mut("s1").unwrap()[3].category_id = Some("k2".into());
        let list: Vec<&Channel> = s.channels["s1"].iter().collect();
        assert_eq!(above(&list)[3], Some("EV".into()));
    }

    #[test]
    fn a_rule_changes_one_permission_and_keeps_the_others() {
        let mut s = open();
        let asked = |commands: &[Command]| match commands {
            [
                Command::Social(Cmd::Rules {
                    generation, change, ..
                }),
            ] => (*generation, change.clone()),
            other => panic!("{other:?}"),
        };
        let commands = s.edit_channel("t1");
        let (first, none) = asked(&commands);
        assert!(none.is_none());
        assert!(s.set_rule(1, Some(false)).is_empty(), "not known yet");
        let rules = |allow: u64, deny: u64| json!({"roles": [], "overrides": [{"roleId": EVERYONE, "allow": allow, "deny": deny}]});
        let answer = |s: &mut AppState, generation, refused, rules: Value| {
            s.apply_social(Event::Rules {
                generation,
                refused,
                result: Ok(serde_json::from_value(rules).unwrap()),
            })
        };
        answer(&mut s, first, None, rules(1 << 40 | 1 << 8, 1));
        let shown = |s: &AppState, wanted: u64| {
            let rules = s.channel_rules();
            rules.iter().find(|(bit, ..)| *bit == wanted).map(|r| r.2)
        };
        assert_eq!(shown(&s, 1), Some(Some(false)));
        assert_eq!(shown(&s, 1 << 8), Some(Some(true)));
        assert_eq!(shown(&s, 1 << 9), Some(None));
        assert_eq!(shown(&s, 1 << 17), None, "nobody speaks in a text channel");
        let sent = s.set_rule(1 << 8, Some(false));
        let (second, change) = asked(&sent);
        let change = change.unwrap();
        assert_eq!((change.allow, change.deny), (1 << 40, 1 | 1 << 8));
        assert!(s.set_rule(1, None).is_empty(), "one at a time");
        answer(&mut s, second, Some("olmaz".into()), rules(0, 1));
        assert_eq!(s.inbox.notice.as_deref(), Some("olmaz"));
        s.choose_rule_role("r1");
        assert_eq!(shown(&s, 1), Some(None), "another role has its own");
        assert_eq!(asked(&s.edit_channel("v1")).1, None);
        assert!(s.social.rules.list.items.is_none() && s.social.rules.role() == EVERYONE);
        assert_eq!(shown(&s, 1 << 17), Some(None));
        assert_eq!((s.slow_mode(), s.sound_quality()), (None, Some(64_000)));
    }
}
