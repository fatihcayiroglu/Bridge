//! Roles people take with a reaction: the rules of the open server, and one that is being made for
//! a message.

use bridge_net::{ApiError, NewReactionRule, REACTION_MAX, ReactionRule};

use super::{Cmd, Listing, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel};

/// Rights over others or over the server (`server/lib/reactionRoles.ts`): a role with one of them is
/// not for everybody to take.
const OVER_OTHERS: u64 = 1 << 30
    | 1 << 1
    | 1 << 2
    | 1 << 3
    | 1 << 4
    | 1 << 5
    | 1 << 6
    | 1 << 7
    | 1 << 9
    | 1 << 14
    | 1 << 18
    | 1 << 19
    | 1 << 20
    | 1 << 24;

pub fn open_to_all(permissions: u64) -> bool {
    permissions & OVER_OTHERS == 0
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReactionRoleDraft {
    pub server_id: String,
    pub channel_id: String,
    pub message_id: String,
    pub role_id: Option<String>,
    pub exclusive: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReactionRoleChange {
    Create(NewReactionRule),
    Exclusive { id: String, exclusive: bool },
    Delete(String),
}

#[derive(Debug, Default)]
pub struct ReactionRoles {
    pub list: Listing<Vec<ReactionRule>>,
    pub draft: Option<ReactionRoleDraft>,
    pub refused: Option<String>,
    /// The field belongs to another message now, or was used.
    pub(crate) clear_fields: bool,
}

impl ReactionRoles {
    pub(super) fn of_another_account() -> Self {
        ReactionRoles {
            clear_fields: true,
            ..ReactionRoles::default()
        }
    }

    pub(super) fn interrupted(&mut self) {
        (self.list.changing, self.list.loading) = (false, false);
    }

    pub fn changing(&self) -> bool {
        self.list.changing
    }

    /// Those of one server; the list may still be that of the last one.
    pub fn of<'a>(&'a self, server_id: &'a str) -> impl Iterator<Item = &'a ReactionRule> {
        let all = self.list.items.iter().flatten();
        all.filter(move |rule| rule.server_id == server_id)
    }
}

/// The words for a refusal: the server only sends its name.
pub(crate) fn refusal(error: &ApiError) -> Option<Msg> {
    let ApiError::Http { status, body, .. } = error else {
        return None;
    };
    let body: Option<serde_json::Value> = serde_json::from_str(body).ok();
    let code = body.as_ref().and_then(|body| body.get("error")?.as_str());
    Some(match (code, status) {
        (Some("role_has_rights_over_others"), _) => Msg::ReactionRoleRights,
        (Some("too_many_rules"), _) => Msg::ReactionRoleTooMany,
        (_, 403) => Msg::ReactionRoleForbidden,
        (_, 404) => Msg::ReactionRoleNotFound,
        (_, 409) => Msg::ReactionRoleExists,
        _ => return None,
    })
}

impl AppState {
    pub fn load_reaction_roles(&mut self) -> Vec<Command> {
        self.change_reaction_roles(None)
    }

    fn change_reaction_roles(&mut self, change: Option<ReactionRoleChange>) -> Vec<Command> {
        let Some(server_id) = self.selected_server.clone() else {
            return vec![];
        };
        let generation = self.social.next();
        let rules = &mut self.social.reaction_roles;
        if !rules.list.ask(generation, change.is_some()) {
            return vec![];
        }
        rules.refused = None;
        s(Cmd::ReactionRoles {
            generation,
            server_id,
            change,
        })
    }

    /// Whether a rule can be made for messages on screen.
    pub fn can_make_reaction_role(&self) -> bool {
        self.channel_on_screen().is_some() && self.can_give_roles()
    }

    /// Start one for this message of the open channel.
    pub fn write_reaction_role(&mut self, message_id: &str) -> bool {
        let (true, Some(server_id), Some(channel_id)) = (
            self.can_make_reaction_role() && !self.social.reaction_roles.changing(),
            self.selected_server.clone(),
            self.selected_channel.clone(),
        ) else {
            return false;
        };
        let rules = &mut self.social.reaction_roles;
        (rules.refused, rules.clear_fields) = (None, true);
        rules.draft = Some(ReactionRoleDraft {
            server_id,
            channel_id,
            message_id: message_id.into(),
            role_id: None,
            exclusive: false,
        });
        true
    }

    pub fn cancel_reaction_role(&mut self) {
        let rules = &mut self.social.reaction_roles;
        if !rules.changing() {
            (rules.draft, rules.refused, rules.clear_fields) = (None, None, true);
        }
    }

    /// The one being made, while its server is open and the panel shows it.
    pub fn reaction_role_draft(&self) -> Option<&ReactionRoleDraft> {
        let draft = self.social.reaction_roles.draft.as_ref()?;
        let here = self.selected_server.as_ref() == Some(&draft.server_id);
        (here && self.is_panel_open(Panel::Roles)).then_some(draft)
    }

    pub fn edit_reaction_role(&mut self, edit: impl FnOnce(&mut ReactionRoleDraft)) {
        let rules = &mut self.social.reaction_roles;
        if let Some(draft) = rules.draft.as_mut().filter(|_| !rules.list.changing) {
            edit(draft);
        }
    }

    pub fn submit_reaction_role(&mut self, emoji: &str) -> Vec<Command> {
        let Some(draft) = self.reaction_role_draft().cloned() else {
            return vec![];
        };
        let emoji = emoji.trim();
        let fits = !emoji.is_empty() && emoji.encode_utf16().count() <= REACTION_MAX;
        let (true, Some(role_id)) = (fits, draft.role_id) else {
            let needed = i18n::t(Msg::ReactionRoleIncomplete).to_string();
            self.social.reaction_roles.refused = Some(needed);
            return vec![];
        };
        self.change_reaction_roles(Some(ReactionRoleChange::Create(NewReactionRule {
            channel_id: draft.channel_id,
            message_id: draft.message_id,
            emoji: emoji.into(),
            role_id,
            exclusive: draft.exclusive,
        })))
    }

    pub fn set_reaction_role_exclusive(&mut self, id: &str, exclusive: bool) -> Vec<Command> {
        let id = id.into();
        self.change_reaction_roles(Some(ReactionRoleChange::Exclusive { id, exclusive }))
    }

    pub fn delete_reaction_role(&mut self, id: &str) -> Vec<Command> {
        self.change_reaction_roles(Some(ReactionRoleChange::Delete(id.into())))
    }

    pub(super) fn apply_reaction_roles(
        &mut self,
        generation: u64,
        change: Option<ReactionRoleChange>,
        refused: Option<String>,
        result: Result<Vec<ReactionRule>, String>,
    ) {
        let rules = &mut self.social.reaction_roles;
        if !rules.list.answer(generation, result) {
            return;
        }
        match (change, refused) {
            (None, _) => {}
            // What was chosen stays where it was.
            (Some(ReactionRoleChange::Create(_)), Some(why)) => rules.refused = Some(why),
            (Some(_), Some(why)) => self.inbox.notice = Some(why),
            (Some(ReactionRoleChange::Create(_)), None) => {
                self.cancel_reaction_role();
                self.say(Msg::ReactionRoleMade);
            }
            (Some(_), None) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ConnState;

    fn ready() -> AppState {
        let mut s = AppState::default();
        s.conn = Some(ConnState::Online);
        s.selected_server = Some("s1".into());
        s.selected_channel = Some("c1".into());
        s.active_panel = Some(Panel::Roles);
        s.social.permissions = Some(("s1".into(), 1 << 2));
        s
    }

    fn sent(commands: &[Command]) -> (u64, Option<ReactionRoleChange>) {
        match commands {
            [
                Command::Social(Cmd::ReactionRoles {
                    generation, change, ..
                }),
            ] => (*generation, change.clone()),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_rule_is_made_for_a_message_and_what_was_chosen_stays_when_it_is_refused() {
        let mut s = ready();
        assert!(s.write_reaction_role("m1"));
        assert!(s.submit_reaction_role("🎉").is_empty(), "no role yet");
        assert!(s.social.reaction_roles.refused.is_some());
        s.edit_reaction_role(|draft| draft.role_id = Some("r1".into()));
        for wrong in ["  ", &"x".repeat(33)] {
            assert!(s.submit_reaction_role(wrong).is_empty(), "{wrong:?}");
        }
        let (generation, change) = sent(&s.submit_reaction_role(" 🎉 "));
        let Some(ReactionRoleChange::Create(rule)) = &change else {
            panic!("{change:?}");
        };
        assert_eq!((&*rule.emoji, &*rule.message_id), ("🎉", "m1"));
        assert!(s.submit_reaction_role("🎉").is_empty(), "one at a time");
        s.apply_reaction_roles(generation, change.clone(), Some("no".into()), Ok(vec![]));
        assert!(s.reaction_role_draft().is_some());
        let (generation, change) = sent(&s.submit_reaction_role("🎉"));
        s.apply_reaction_roles(generation, change, None, Ok(vec![]));
        assert!(s.reaction_role_draft().is_none());
    }

    #[test]
    fn it_is_offered_only_with_the_right_and_stays_with_its_server() {
        let mut s = ready();
        s.social.permissions = Some(("s1".into(), 1 << 9));
        assert!(!s.write_reaction_role("m1"));
        s.social.permissions = Some(("s1".into(), 1 << 30));
        assert!(s.write_reaction_role("m1"));
        s.selected_server = Some("s2".into());
        assert!(s.reaction_role_draft().is_none());
        assert!(s.submit_reaction_role("🎉").is_empty());
    }

    #[test]
    fn refusals_have_words_and_roles_over_others_are_not_offered() {
        let http = |status, body: &str| ApiError::Http {
            status,
            body: body.into(),
        };
        let rights = http(403, r#"{"error":"role_has_rights_over_others"}"#);
        assert_eq!(refusal(&rights), Some(Msg::ReactionRoleRights));
        assert_eq!(refusal(&http(403, "{}")), Some(Msg::ReactionRoleForbidden));
        assert_eq!(refusal(&http(500, "")), None);
        assert!(open_to_all(crate::moderation::NEW_ROLE_PERMISSIONS));
        assert!(!open_to_all(1 << 5) && !open_to_all(1 << 30));
    }
}
