//! Who is in the open server: the list, whether they are there, and what can be done about one of
//! them. The server sends a hundred at a time.

use std::collections::BTreeSet;

use bridge_net::User;
use serde_json::Value;

use super::{Cmd, Listing, Panel, s};
use crate::messaging::Face;
use crate::state::{AppState, Command};

const MANAGE_ROLES: u64 = 1 << 2;
/// Kick, ban, time out.
const MODERATE: u64 = 1 << 4 | 1 << 5 | 1 << 7;
/// This many come by themselves; more are asked for.
const BY_THEMSELVES: usize = 1000;

#[derive(Debug, Clone, PartialEq)]
pub struct Member {
    pub id: String,
    /// What they are called in this server.
    pub name: String,
    pub username: String,
    pub status: String,
    pub words: String,
    pub about: String,
    pub face: Face,
    /// The highest role the server sets apart for them in the list; presentation only.
    pub group: Option<ListGroup>,
}

/// A role whose members stand apart in the list (D11-07-07). The server sends only roles shown on profiles.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListGroup {
    pub id: String,
    pub name: String,
    /// `0xrrggbb`, only from a plain hex colour.
    pub color: Option<u32>,
    pub position: i64,
}

impl ListGroup {
    /// Anything malformed sets nobody apart.
    fn of(value: Option<&Value>) -> Option<Self> {
        let value = value?;
        let id = value.get("id")?.as_str()?.trim();
        let name = value.get("name")?.as_str()?.trim();
        if id.is_empty() || name.is_empty() {
            return None;
        }
        let color = value.get("color").and_then(Value::as_str).and_then(hex);
        let position = value.get("position").and_then(Value::as_i64).unwrap_or(0);
        let name = name.chars().take(100).collect();
        Some(ListGroup {
            id: id.into(),
            name,
            color,
            position,
        })
    }
}

/// `#rgb` or `#rrggbb` as `0xrrggbb`; nothing else.
fn hex(text: &str) -> Option<u32> {
    let digits = text.strip_prefix('#')?;
    if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    match digits.len() {
        6 => u32::from_str_radix(digits, 16).ok(),
        3 => {
            let wide: String = digits.chars().flat_map(|c| [c, c]).collect();
            u32::from_str_radix(&wide, 16).ok()
        }
        _ => None,
    }
}

/// A part of the list: a role set apart, the rest who are there, or who is away.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Part {
    Role(ListGroup),
    There,
    Away,
}

impl Part {
    /// What a part is folded by.
    pub fn key(&self) -> String {
        match self {
            Part::Role(group) => format!("role:{}", group.id),
            Part::There => "online".into(),
            Part::Away => "offline".into(),
        }
    }
}

impl Member {
    fn of(user: User) -> Self {
        let text = |key: &str| {
            let text = user.extra.get(key).and_then(Value::as_str);
            text.unwrap_or_default().trim().to_string()
        };
        let nickname = text("nickname");
        Member {
            name: match nickname.is_empty() {
                true => user.display_name.clone(),
                false => nickname,
            },
            status: text("status"),
            words: said(&text("statusEmoji"), &text("statusText")),
            about: text("bio"),
            face: Face::of(&user.extra),
            group: ListGroup::of(user.extra.get("listGroup")),
            username: user.username,
            id: user.id,
        }
    }

    pub fn is_there(&self) -> bool {
        matches!(self.status.as_str(), "online" | "idle" | "dnd")
    }

    fn matches(&self, wanted: &str) -> bool {
        self.name.to_lowercase().contains(wanted) || self.username.to_lowercase().contains(wanted)
    }
}

fn said(emoji: &str, text: &str) -> String {
    format!("{emoji} {text}").trim().to_string()
}

/// Something about a member changed (`user:status`, `member:nicknameUpdate`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemberChange {
    Status {
        user_id: String,
        status: String,
        /// Not told when somebody only comes or goes.
        words: Option<String>,
    },
    Name {
        user_id: String,
        server_id: String,
        nickname: Option<String>,
    },
}

impl MemberChange {
    pub fn from_realtime(event: &str, payload: &Value) -> Option<Self> {
        let text = |key: &str| payload.get(key).and_then(Value::as_str);
        let user_id = text("userId").filter(|id| !id.is_empty())?.to_string();
        match event {
            "user:status" => Some(Self::Status {
                user_id,
                status: text("status")?.into(),
                words: text("statusText").map(|t| said(text("statusEmoji").unwrap_or(""), t)),
            }),
            "member:nicknameUpdate" => Some(Self::Name {
                user_id,
                server_id: text("serverId")?.into(),
                nickname: text("nickname").filter(|n| !n.is_empty()).map(Into::into),
            }),
            _ => None,
        }
    }
}

#[derive(Debug, Default)]
pub struct Members {
    pub list: Listing<Vec<Member>>,
    pub(super) of: Option<String>,
    /// Where the next hundred begin.
    pub next: Option<String>,
    /// Who the panel, a moderator's action or a role is about.
    pub picked: Option<String>,
    /// Parts of the list folded away, by `Part::key`; for the open server only.
    pub folded: BTreeSet<String>,
}

impl Members {
    pub(super) fn interrupted(&mut self) {
        // Who came and went meanwhile is not known.
        self.of = None;
    }

    pub fn all(&self) -> &[Member] {
        self.list.items.as_deref().unwrap_or_default()
    }

    pub fn picked(&self) -> Option<&Member> {
        let id = self.picked.as_ref()?;
        self.all().iter().find(|m| m.id == *id)
    }

    /// Those whose name has `wanted` in it: who is there first, then by name.
    pub fn found(&self, wanted: &str) -> Vec<&Member> {
        let wanted = wanted.trim().trim_start_matches('@').to_lowercase();
        let mut found: Vec<&Member> = self.all().iter().filter(|m| m.matches(&wanted)).collect();
        found.sort_by_cached_key(|m| (!m.is_there(), m.name.to_lowercase()));
        found
    }

    /// The list in its parts: who is there under the highest role set apart for them, highest role first, then the
    /// rest who are there, then who is away, who is never set apart (D11-07-07). Empty parts are left out.
    pub fn parts(&self, wanted: &str) -> Vec<(Part, Vec<&Member>)> {
        let mut roles: Vec<(ListGroup, Vec<&Member>)> = vec![];
        let (mut there, mut away) = (vec![], vec![]);
        for member in self.found(wanted) {
            match (member.is_there(), &member.group) {
                (false, _) => away.push(member),
                (true, None) => there.push(member),
                (true, Some(group)) => match roles.iter_mut().find(|(g, _)| g.id == group.id) {
                    Some((_, list)) => list.push(member),
                    None => roles.push((group.clone(), vec![member])),
                },
            }
        }
        roles.sort_by(|(a, _), (b, _)| {
            b.position
                .cmp(&a.position)
                .then_with(|| a.name.cmp(&b.name))
        });
        let roles = roles.into_iter().map(|(g, list)| (Part::Role(g), list));
        let rest = [(Part::There, there), (Part::Away, away)];
        roles
            .chain(rest)
            .filter(|(_, list)| !list.is_empty())
            .collect()
    }

    /// Folds a part away, or opens it again.
    pub fn fold(&mut self, part: &Part) {
        let key = part.key();
        if !self.folded.remove(&key) {
            self.folded.insert(key);
        }
    }

    pub fn is_folded(&self, part: &Part) -> bool {
        self.folded.contains(&part.key())
    }
}

impl AppState {
    /// Ask for the members of the open server, from the start.
    pub fn load_members(&mut self) -> Vec<Command> {
        let Some(server) = self.selected_server.clone() else {
            return vec![];
        };
        let members = &mut self.social.members;
        if members.of.as_ref() != Some(&server) {
            // After a lost connection it may be another server too: nobody stays picked.
            *members = Members {
                of: Some(server),
                ..Members::default()
            };
        }
        self.ask_members(None)
    }

    pub fn more_members(&mut self) -> Vec<Command> {
        let next = self.social.members.next.clone();
        match self.social.members.list.loading {
            false if next.is_some() => self.ask_members(next),
            _ => vec![],
        }
    }

    fn ask_members(&mut self, cursor: Option<String>) -> Vec<Command> {
        let generation = self.social.next();
        let members = &mut self.social.members;
        let Some(server_id) = members.of.clone() else {
            return vec![];
        };
        members.list.ask(generation, false);
        s(Cmd::Members {
            generation,
            server_id,
            cursor,
        })
    }

    /// The panels that need the members, when another server was opened or the connection was lost.
    pub(super) fn members_due(&mut self) -> Vec<Command> {
        let needed = [
            Panel::Members,
            Panel::Moderation,
            Panel::Roles,
            Panel::Games,
        ];
        let needed = needed.iter().any(|panel| self.is_panel_open(*panel));
        if needed && self.social.members.of != self.selected_server {
            return self.load_members();
        }
        vec![]
    }

    pub(super) fn apply_members(
        &mut self,
        generation: u64,
        first: bool,
        result: Result<(Vec<User>, Option<String>), String>,
    ) -> Vec<Command> {
        let members = &mut self.social.members;
        if generation != members.list.generation {
            return vec![];
        }
        let failed = result.is_err();
        let (result, next) = match result {
            Ok((users, next)) => {
                let mut all = match first {
                    true => vec![],
                    false => members.list.items.take().unwrap_or_default(),
                };
                for member in users.into_iter().map(Member::of) {
                    if !all.iter().any(|m: &Member| m.id == member.id) {
                        all.push(member);
                    }
                }
                (Ok(all), next)
            }
            Err(e) => (Err(e), members.next.take()),
        };
        members.list.answer(generation, result);
        members.next = next;
        let names: Vec<(String, String)> = (members.all().iter())
            .map(|m| (m.id.clone(), m.name.clone()))
            .collect();
        let few = names.len() < BY_THEMSELVES;
        self.learn_names(names);
        match few && !failed {
            true => self.more_members(),
            false => vec![],
        }
    }

    pub(super) fn member_changed(&mut self, change: MemberChange) {
        let members = &mut self.social.members;
        let of = members.of.clone();
        let all = members.list.items.iter_mut().flatten();
        match change {
            MemberChange::Status {
                user_id,
                status,
                words,
            } => {
                for member in all.filter(|m| m.id == user_id) {
                    member.status = status.clone();
                    if let Some(words) = &words {
                        member.words = words.clone();
                    }
                }
            }
            MemberChange::Name {
                user_id,
                server_id,
                nickname,
            } if of.as_ref() == Some(&server_id) => {
                for member in all.filter(|m| m.id == user_id) {
                    // Without a nickname the name of the account comes with the next list.
                    let name = nickname.clone().unwrap_or_else(|| member.username.clone());
                    member.name = name;
                }
            }
            MemberChange::Name { .. } => {}
        }
    }

    /// The server decides again; these only keep off the screen what cannot work.
    pub fn can_give_roles(&self) -> bool {
        self.may(MANAGE_ROLES)
    }

    pub fn can_moderate(&self) -> bool {
        self.may(MODERATE)
    }

    /// The member, role, rule or report a question is about, in words.
    pub fn meant_by(&self, pending: &crate::state::PendingModeration) -> Vec<String> {
        let moderation = self.moderation.as_ref();
        let role = |id: &str| {
            let role = moderation.and_then(|m| m.roles.iter().find(|r| r.id == id));
            role.map(|role| role.name.clone())
        };
        let member = |id: &str| {
            let found = self.social.members.all().iter().find(|m| m.id == id);
            let found = found.map(|m| format!("{} (@{})", m.name, m.username));
            found.or_else(|| {
                let ban = moderation.and_then(|m| m.bans.iter().find(|b| b.user_id == id));
                ban.map(|ban| ban.name().to_string())
            })
        };
        let target = pending.target.as_str();
        let known = match pending.action.as_str() {
            "delete_role" => role(target),
            "delete_automod" => moderation.and_then(|m| {
                let rule = m.automod_rules.iter().find(|rule| rule.id == target)?;
                let kind = crate::moderation::automod::kind_of(&rule.rule_type)?;
                Some(crate::i18n::t(kind.label).to_string())
            }),
            "delete_reaction_role" => {
                let rules = &self.social.reaction_roles;
                let rule = rules.of(&pending.server_id).find(|rule| rule.id == target);
                rule.map(|rule| {
                    let id = &rule.role_id;
                    let role = role(id).unwrap_or_else(|| id.clone());
                    format!("{} {role}", rule.emoji)
                })
            }
            "resolve_report" | "dismiss_report" => moderation.and_then(|m| {
                let report = m.reports.iter().find(|report| report.id == target)?;
                Some(report.lines(crate::i18n::locale()).swap_remove(1))
            }),
            _ => member(target),
        };
        // What has no name is told by its number, never left out.
        let mut lines = vec![known.unwrap_or_else(|| target.to_string())];
        if matches!(pending.action.as_str(), "assign_role" | "remove_role") {
            let details = pending.details.as_str();
            lines.push(role(details).unwrap_or_else(|| details.to_string()));
        }
        lines
    }

    /// The account that is meant: the one that was picked, a member's username, or an identifier.
    /// Who was banned is no member any more.
    pub fn member_meant(&self, typed: &str) -> String {
        let members = &self.social.members;
        let typed = typed.trim().trim_start_matches('@');
        if typed.is_empty() {
            return members.picked.clone().unwrap_or_default();
        }
        let named = members.all().iter().find(|m| m.username == typed);
        named.map_or(typed.to_string(), |m| m.id.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::social::Event;
    use serde_json::json;

    fn user(id: &str, name: &str, status: &str) -> User {
        let user = json!({"_id": id, "username": id, "displayName": name, "status": status});
        serde_json::from_value(user).unwrap()
    }

    fn open() -> AppState {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        s
    }

    fn asked(commands: &[Command]) -> (u64, Option<String>) {
        match commands {
            [
                Command::Social(Cmd::Members {
                    generation, cursor, ..
                }),
            ] => (*generation, cursor.clone()),
            other => panic!("{other:?}"),
        }
    }

    fn answer(
        s: &mut AppState,
        generation: u64,
        first: bool,
        users: Vec<User>,
        next: Option<&str>,
    ) -> Vec<Command> {
        s.apply_social(Event::Members {
            generation,
            first,
            result: Ok((users, next.map(Into::into))),
        })
    }

    #[test]
    fn the_pages_are_put_together_and_sorted_by_who_is_there() {
        let mut s = open();
        let (generation, cursor) = asked(&s.load_members());
        assert_eq!(cursor, None);
        let page = vec![user("u1", "Zeynep", "online"), user("u2", "Ali", "offline")];
        let (second, cursor) = asked(&answer(&mut s, generation, true, page, Some("c")));
        assert_eq!(cursor.as_deref(), Some("c"));
        // An answer to the first question again changes nothing.
        assert!(answer(&mut s, generation, true, vec![], None).is_empty());
        let page = vec![user("u2", "Ali", "offline"), user("u3", "Can", "dnd")];
        assert!(answer(&mut s, second, false, page, None).is_empty());
        let names = |s: &AppState, wanted: &str| -> Vec<String> {
            let found = s.social.members.found(wanted);
            found.iter().map(|m| m.name.clone()).collect()
        };
        assert_eq!(names(&s, ""), ["Can", "Zeynep", "Ali"]);
        assert_eq!(names(&s, "@U3"), ["Can"]);
        let idle = json!({"userId": "u2", "status": "idle", "statusText": "kahve"});
        let change = MemberChange::from_realtime("user:status", &idle).unwrap();
        s.apply_social(Event::MemberChanged(change));
        assert_eq!(names(&s, ""), ["Ali", "Can", "Zeynep"]);
        assert_eq!(s.social.members.found("ali")[0].words, "kahve");
    }

    #[test]
    fn who_is_there_stands_under_their_highest_role_set_apart_and_parts_fold() {
        let grouped = |id: &str, name: &str, status: &str, group: Value| -> User {
            let user = json!({"_id": id, "username": id, "displayName": name, "status": status, "listGroup": group});
            serde_json::from_value(user).unwrap()
        };
        let staff = json!({"id": "staff", "name": "Staff", "color": "#f00", "position": 30});
        let helpers =
            json!({"id": "helpers", "name": "Helpers", "color": "#00ff00", "position": 20});
        let mut s = open();
        let (generation, _) = asked(&s.load_members());
        let page = vec![
            grouped("u1", "Ana", "online", staff.clone()),
            grouped("u2", "Ben", "idle", helpers.clone()),
            grouped("u3", "Cem", "dnd", helpers),
            user("u4", "Dia", "online"),
            grouped(
                "u5",
                "Eli",
                "online",
                json!({"id": "x", "name": "  ", "color": "#fff"}),
            ),
            grouped(
                "u6",
                "Fay",
                "online",
                json!({"id": "evil", "name": "Evil", "color": "red;x", "position": 99}),
            ),
            grouped("u7", "Gus", "offline", staff),
        ];
        answer(&mut s, generation, true, page, None);
        let members = &s.social.members;
        let shape = |members: &Members, wanted: &str| -> Vec<(String, Vec<String>)> {
            let parts = members.parts(wanted).into_iter();
            parts
                .map(|(p, list)| (p.key(), list.iter().map(|m| m.name.clone()).collect()))
                .collect()
        };
        let names = |list: &[&str]| list.iter().map(|n| n.to_string()).collect::<Vec<_>>();
        assert_eq!(
            shape(members, ""),
            [
                ("role:evil".into(), names(&["Fay"])),
                ("role:staff".into(), names(&["Ana"])),
                ("role:helpers".into(), names(&["Ben", "Cem"])),
                ("online".into(), names(&["Dia", "Eli"])),
                ("offline".into(), names(&["Gus"])),
            ]
        );
        // Only a plain hex colour is kept.
        let colour = |id: &str| {
            members
                .all()
                .iter()
                .find(|m| m.id == id)
                .and_then(|m| m.group.as_ref()?.color)
        };
        assert_eq!(
            (colour("u1"), colour("u2"), colour("u6")),
            (Some(0xff0000), Some(0x00ff00), None)
        );
        assert_eq!(
            shape(members, "ana"),
            [("role:staff".into(), names(&["Ana"]))]
        );
        // Going away moves a member out of their role's part.
        let away = json!({"userId": "u1", "status": "offline"});
        s.apply_social(Event::MemberChanged(
            MemberChange::from_realtime("user:status", &away).unwrap(),
        ));
        let keys: Vec<String> = s
            .social
            .members
            .parts("")
            .iter()
            .map(|(p, _)| p.key())
            .collect();
        assert_eq!(keys, ["role:evil", "role:helpers", "online", "offline"]);
        // A part folds and opens again, by its key.
        let helpers = s.social.members.parts("")[1].0.clone();
        s.social.members.fold(&helpers);
        assert!(s.social.members.is_folded(&helpers));
        s.social.members.fold(&helpers);
        assert!(!s.social.members.is_folded(&helpers));
    }

    #[test]
    fn a_nickname_counts_in_its_own_server_only() {
        let mut s = open();
        let (generation, _) = asked(&s.load_members());
        let ali = vec![user("u1", "Ali", "online")];
        answer(&mut s, generation, true, ali, None);
        let mut rename = |server: &str, name: Value| {
            let payload = json!({"userId": "u1", "serverId": server, "nickname": name});
            let change = MemberChange::from_realtime("member:nicknameUpdate", &payload).unwrap();
            s.apply_social(Event::MemberChanged(change));
            s.social.members.all()[0].name.clone()
        };
        assert_eq!(rename("s2", json!("Kaptan")), "Ali");
        assert_eq!(rename("s1", json!("Kaptan")), "Kaptan");
        assert_eq!(rename("s1", json!(null)), "u1");
        let nobody = json!({"userId": "", "status": "online"});
        assert_eq!(MemberChange::from_realtime("user:status", &nobody), None);
    }

    #[test]
    fn a_member_is_meant_by_name_by_choice_or_by_identifier() {
        let mut s = open();
        let (generation, _) = asked(&s.load_members());
        let ali = json!({"_id": "id-1", "username": "ali", "displayName": "Ali"});
        let ali = serde_json::from_value(ali).unwrap();
        answer(&mut s, generation, true, vec![ali], None);
        assert_eq!(s.member_meant(""), "");
        assert_eq!(s.member_meant(" @ali "), "id-1");
        assert_eq!(s.member_meant("a-banned-one"), "a-banned-one");
        s.social.members.picked = Some("id-1".into());
        assert_eq!(s.member_meant(""), "id-1");
        // In another server nobody is picked, so that no action meets the wrong place.
        s.selected_server = Some("s2".into());
        s.load_members();
        assert_eq!(s.member_meant(""), "");
    }
}
