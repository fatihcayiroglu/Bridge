//! Private groups: making one out of friends, its name, who is in it, and leaving.

use std::collections::BTreeSet;

use bridge_net::{GroupDm, User};

use super::{Cmd, s};
use crate::i18n::{self, Msg};
use crate::messaging::{ConvKey, Event as MsgEvent};
use crate::state::{AppState, Command, ConnState};

/// More than these are refused by the server.
pub const GROUP_MOST: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GroupChange {
    Create {
        name: String,
        icon: String,
        members: Vec<String>,
    },
    Rename {
        group_id: String,
        name: String,
        icon: String,
    },
    Add {
        group_id: String,
        user_id: String,
    },
    Remove {
        group_id: String,
        user_id: String,
    },
    /// `user_id` is this person's own.
    Leave {
        group_id: String,
        user_id: String,
    },
    Delete {
        group_id: String,
    },
}

/// What is asked about before it is done.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GroupAsk {
    /// The id of the one who has to go.
    Remove(String),
    Leave,
    Delete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupWriting {
    New,
    Rename,
}

#[derive(Debug, Default)]
pub struct Groups {
    pub writing: Option<GroupWriting>,
    /// Who shall be in the new one.
    pub picked: BTreeSet<String>,
    pub refused: Option<String>,
    /// About the group with this id.
    asking: Option<(String, GroupAsk)>,
    /// The change on its way.
    generation: Option<u64>,
}

impl Groups {
    pub fn changing(&self) -> bool {
        self.generation.is_some()
    }

    pub(super) fn interrupted(&mut self) {
        self.generation = None;
    }
}

impl AppState {
    /// The group on screen.
    pub fn open_group(&self) -> Option<&GroupDm> {
        match self.inbox.selected.as_ref()? {
            ConvKey::Group(id) => self.inbox.groups.get(id),
            ConvKey::Dm(_) => None,
        }
    }

    pub fn group_icon(&self, id: &str) -> &str {
        let icon = self.inbox.groups.get(id).and_then(|g| g.icon.as_deref());
        icon.unwrap_or("👥")
    }

    pub fn owns_group(&self) -> bool {
        let owner = self.open_group().and_then(|g| g.owner_id.as_deref());
        owner.is_some() && owner == self.me_id()
    }

    pub fn open_groups(&mut self) -> Vec<Command> {
        self.write_group(None);
        self.load_friends()
    }

    pub fn write_group(&mut self, writing: Option<GroupWriting>) {
        let owner = self.owns_group();
        let writing = writing.filter(|w| *w == GroupWriting::New || owner);
        let group = self
            .open_group()
            .filter(|_| writing == Some(GroupWriting::Rename));
        let texts = group.map(|group| [group.name.clone(), group.icon.clone().unwrap_or_default()]);
        let groups = &mut self.social.groups;
        groups.writing = writing;
        groups.refused = None;
        groups.asking = None;
        groups.picked.clear();
        // One name is written at a time, in one field.
        self.social.servers.fill = Some(texts.unwrap_or_default());
    }

    /// The friends who can still be put into the open group, or into the new one.
    pub fn group_candidates(&self) -> Vec<&User> {
        let making = self.social.groups.writing == Some(GroupWriting::New);
        let there = self.open_group().filter(|_| !making);
        let full = there.is_some_and(|group| group.members.len() >= GROUP_MOST);
        let friends = self.social.friends.items.iter().flat_map(|l| &l.friends);
        friends
            .filter(|friend| {
                let member = |m: &User| m.id == friend.id;
                !full && !there.is_some_and(|group| group.members.iter().any(member))
            })
            .collect()
    }

    pub fn pick_for_group(&mut self, user_id: &str) {
        let picked = &mut self.social.groups.picked;
        // One place is this person's own.
        if !picked.remove(user_id) && picked.len() < GROUP_MOST - 1 {
            picked.insert(user_id.into());
        }
    }

    fn change_group(&mut self, change: GroupChange) -> Vec<Command> {
        if self.social.groups.changing() || self.conn != Some(ConnState::Online) {
            return vec![];
        }
        let generation = self.social.next();
        self.social.groups.generation = Some(generation);
        self.social.groups.refused = None;
        s(Cmd::Group { generation, change })
    }

    pub fn submit_group(&mut self, name: &str, icon: &str) -> Vec<Command> {
        let [name, icon] = [name, icon].map(|text| text.trim().to_string());
        let groups = &self.social.groups;
        let members: Vec<String> = groups.picked.iter().cloned().collect();
        let open = self.open_group().map(|group| group.id.clone());
        let wrong = match groups.writing {
            None => return vec![],
            Some(_) if name.is_empty() => Msg::GroupNameNeeded,
            Some(GroupWriting::New) if members.is_empty() => Msg::GroupNobody,
            Some(GroupWriting::New) => {
                return self.change_group(GroupChange::Create {
                    name,
                    icon,
                    members,
                });
            }
            Some(GroupWriting::Rename) => {
                let change = open.map(|group_id| GroupChange::Rename {
                    group_id,
                    name,
                    icon,
                });
                return change.map_or(vec![], |change| self.change_group(change));
            }
        };
        self.social.groups.refused = Some(i18n::t(wrong).into());
        vec![]
    }

    pub fn add_to_group(&mut self, user_id: &str) -> Vec<Command> {
        let group = self.open_group().filter(|_| self.owns_group());
        let Some(group_id) = group.map(|group| group.id.clone()) else {
            return vec![];
        };
        self.change_group(GroupChange::Add {
            group_id,
            user_id: user_id.into(),
        })
    }

    /// The question on screen, if it is about the open group.
    pub fn group_question(&self) -> Option<&GroupAsk> {
        let (group, ask) = self.social.groups.asking.as_ref()?;
        (&self.open_group()?.id == group).then_some(ask)
    }

    pub fn ask_group(&mut self, ask: Option<GroupAsk>) {
        let ask = ask.filter(|ask| *ask == GroupAsk::Leave || self.owns_group());
        let group = self.open_group().map(|group| group.id.clone());
        self.social.groups.asking = group.zip(ask);
    }

    /// Yes to the question on screen.
    pub fn answer_group(&mut self) -> Vec<Command> {
        let ask = self.group_question().cloned();
        let group = self.open_group().map(|group| group.id.clone());
        let me = self.me_id().map(str::to_string);
        let (Some(group_id), Some(ask), Some(user_id)) = (group, ask, me) else {
            return vec![];
        };
        let commands = self.change_group(match ask {
            GroupAsk::Remove(user_id) => GroupChange::Remove { group_id, user_id },
            GroupAsk::Leave => GroupChange::Leave { group_id, user_id },
            GroupAsk::Delete => GroupChange::Delete { group_id },
        });
        // The question stays while another change is on its way.
        if !commands.is_empty() {
            self.social.groups.asking = None;
        }
        commands
    }

    /// `result`: the group as it is now, or nothing when this person is no longer in it.
    pub(super) fn apply_group(
        &mut self,
        generation: u64,
        change: GroupChange,
        result: Result<Option<GroupDm>, String>,
    ) -> Vec<Command> {
        let groups = &mut self.social.groups;
        if groups.generation != Some(generation) {
            return vec![];
        }
        groups.generation = None;
        let group = match result {
            Ok(group) => group,
            Err(why) => {
                groups.refused = Some(why);
                return vec![];
            }
        };
        if matches!(
            change,
            GroupChange::Create { .. } | GroupChange::Rename { .. }
        ) {
            self.write_group(None);
        }
        match (change, group) {
            (GroupChange::Create { .. }, Some(group)) => {
                self.apply_messaging(MsgEvent::GroupCreated(group))
            }
            (_, Some(group)) => self.group_updated(group),
            (GroupChange::Leave { group_id, .. } | GroupChange::Delete { group_id }, None) => {
                self.group_removed(group_id)
            }
            (_, None) => vec![],
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::{Event, FriendLists};

    fn person(id: &str) -> User {
        serde_json::from_value(json!({"_id": id, "username": id, "displayName": id})).unwrap()
    }

    fn group(owner: &str, members: &[&str]) -> GroupDm {
        let members: Vec<_> = members.iter().map(|id| json!({"_id": id})).collect();
        let group = json!({"_id": "g1", "name": "Ekip", "ownerId": owner, "members": members});
        serde_json::from_value(group).unwrap()
    }

    fn state() -> AppState {
        let mut s = AppState::default();
        s.me = Some(person("u1"));
        s.conn = Some(ConnState::Online);
        s.social.friends.items = Some(FriendLists {
            friends: ["u2", "u3"].map(person).to_vec(),
            ..FriendLists::default()
        });
        s
    }

    fn change(commands: &[Command]) -> (u64, GroupChange) {
        match commands {
            [Command::Social(Cmd::Group { generation, change })] => (*generation, change.clone()),
            other => panic!("{other:?}"),
        }
    }

    fn answer(
        s: &mut AppState,
        commands: &[Command],
        result: Result<Option<GroupDm>, String>,
    ) -> Vec<Command> {
        let (generation, change) = change(commands);
        s.apply_social(Event::Group {
            generation,
            change,
            result,
        })
    }

    fn names(s: &AppState) -> Vec<&str> {
        s.group_candidates().iter().map(|u| u.id.as_str()).collect()
    }

    #[test]
    fn a_group_is_made_out_of_friends_and_opens() {
        let mut s = state();
        s.write_group(Some(GroupWriting::New));
        assert!(s.submit_group(" ", "").is_empty());
        assert!(s.submit_group("Ekip", "").is_empty(), "nobody is in it");
        assert_eq!(
            s.social.groups.refused.as_deref(),
            Some(i18n::t(Msg::GroupNobody))
        );
        assert_eq!(names(&s), ["u2", "u3"]);
        for id in ["u2", "u3", "u3"] {
            s.pick_for_group(id);
        }
        let sent = s.submit_group(" Ekip ", " 🎲 ");
        let (_, made) = change(&sent);
        let members = vec!["u2".to_string()];
        let [name, icon] = ["Ekip", "🎲"].map(str::to_string);
        assert_eq!(
            made,
            GroupChange::Create {
                name,
                icon,
                members,
            }
        );
        assert!(s.submit_group("Ekip", "").is_empty(), "once");
        answer(&mut s, &sent, Err("dolu".into()));
        assert_eq!(s.social.groups.refused.as_deref(), Some("dolu"));
        assert_eq!(s.social.groups.picked.len(), 1, "nothing is lost");
        let sent = s.submit_group("Ekip", "");
        answer(&mut s, &sent, Ok(Some(group("u1", &["u1", "u2"]))));
        assert_eq!(s.social.groups.writing, None);
        assert_eq!(s.open_group().unwrap().name, "Ekip");
        assert_eq!(names(&s), ["u3"], "who is not in it yet");
    }

    #[test]
    fn only_the_owner_changes_a_group_and_everybody_sees_it() {
        let mut s = state();
        s.apply_messaging(MsgEvent::GroupCreated(group("u1", &["u1", "u2"])));
        let sent = s.add_to_group("u3");
        assert!(matches!(change(&sent).1, GroupChange::Add { .. }));
        answer(&mut s, &sent, Ok(Some(group("u1", &["u1", "u2", "u3"]))));
        assert!(names(&s).is_empty());
        s.ask_group(Some(GroupAsk::Remove("u2".into())));
        let sent = s.answer_group();
        assert!(matches!(change(&sent).1, GroupChange::Remove { .. }));
        answer(&mut s, &sent, Ok(Some(group("u1", &["u1", "u3"]))));

        // Another device made somebody else the owner, under another name.
        let mut theirs = group("u3", &["u1", "u3"]);
        theirs.name = "Takım".into();
        let news = bridge_net::MessagingEvent::GroupUpdated(theirs);
        s.apply_messaging(MsgEvent::Live(news));
        assert_eq!(s.selected_conversation().unwrap().title, "Takım");
        assert!(s.add_to_group("u2").is_empty());
        s.write_group(Some(GroupWriting::Rename));
        assert_eq!(s.social.groups.writing, None);
        for ask in [GroupAsk::Delete, GroupAsk::Remove("u3".into())] {
            s.ask_group(Some(ask));
            assert_eq!(s.group_question(), None);
        }
        s.ask_group(Some(GroupAsk::Leave));
        let sent = s.answer_group();
        assert!(matches!(change(&sent).1, GroupChange::Leave { .. }));
        answer(&mut s, &sent, Ok(None));
        assert!(s.open_group().is_none() && s.inbox.convs.is_empty());
    }
}
