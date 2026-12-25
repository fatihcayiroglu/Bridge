//! Roles by reaction, in the panel of the roles.

use bridge_net::ReactionRule;
use gpui::{AnyElement, Context, IntoElement, div, prelude::*};

use super::reaction_roles::open_to_all;
use super::view::{GREY, YELLOW, heading, line, row, state_of};
use crate::i18n::{self, Msg, t};
use crate::kit::{self, Look};
use crate::press::Press;
use crate::state::Panel;
use crate::ui::ClientView;

impl ClientView {
    /// Open the panel of the roles with a new rule for this message.
    pub(crate) fn begin_reaction_role(&mut self, message_id: &str, cx: &mut Context<Self>) {
        if !self.state.write_reaction_role(message_id) {
            return;
        }
        if !self.state.is_panel_open(Panel::Roles) {
            self.toggle_panel(Panel::Roles, cx);
        }
        self.fill_now(cx);
        cx.notify();
    }

    pub(crate) fn submit_reaction_role(&mut self, cx: &mut Context<Self>) {
        let emoji = self.reaction_role_field.read(cx).text().to_string();
        self.act(|s| s.submit_reaction_role(&emoji), cx);
        cx.notify();
    }

    fn role_name(&self, id: &str) -> String {
        let roles = self.state.moderation.iter().flat_map(|m| &m.roles);
        let role = roles.into_iter().find(|role| role.id == id);
        role.map_or_else(|| id.to_string(), |role| role.name.clone())
    }

    pub(crate) fn reaction_roles(&self, cx: &Context<Self>) -> AnyElement {
        let server = self.state.selected_server.clone().unwrap_or_default();
        let rules = &self.state.social.reaction_roles;
        let shown: Vec<_> = rules.of(&server).collect();
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(heading(t(Msg::ReactionRoles)))
            .child(line(t(Msg::ReactionRolesHint), GREY))
            .children(state_of(
                &rules.list,
                shown.is_empty(),
                Msg::ReactionRolesFailed,
                Msg::ReactionRolesNone,
            ))
            .children(shown.into_iter().map(|rule| self.reaction_rule(rule, cx)))
            .into_any_element()
    }

    fn reaction_rule(&self, rule: &ReactionRule, cx: &Context<Self>) -> gpui::Div {
        let role = self.role_name(&rule.role_id);
        let name = format!("{} {role}", rule.emoji);
        let channel = self.state.channel(&rule.channel_id);
        let place = channel.map(|channel| line(super::channel_name(channel), GREY));
        let note = |shown: bool, words, paint| shown.then(|| line(t(words), paint));
        let on = rule.exclusive;
        let label = t(Msg::ReactionRoleExclusive);
        let key = format!("reaction-role-exclusive-{}", rule.id);
        let press = Press::new(key, format!("{label}: {name}")).on(on);
        let id = rule.id.clone();
        let exclusive = self.press(kit::chip(label, on), press, cx, move |v, _, cx| {
            v.act(|s| s.set_reaction_role_exclusive(&id, !on), cx)
        });
        let label = t(Msg::Delete);
        let key = format!("reaction-role-delete-{}", rule.id);
        let press = Press::new(key, format!("{label}: {name}"));
        let (server, id) = (rule.server_id.clone(), rule.id.clone());
        let look = kit::button(label, Look::Danger);
        let delete = self.press(look, press, cx, move |v, _, cx| {
            let state = &mut v.state;
            state.confirm_destructive("delete_reaction_role", &server, &id, "");
            cx.notify();
        });
        let works = rule.works != Some(false);
        kit::card()
            .child(kit::title(name))
            .children(place)
            .children(note(!works, Msg::ReactionRoleRests, YELLOW))
            .children(note(
                works && rule.needs_another_role,
                Msg::ReactionRoleNeedsRole,
                YELLOW,
            ))
            .children(note(rule.by_platform, Msg::ReactionRoleByPlatform, GREY))
            .child(row().child(exclusive).child(delete))
    }

    /// The rule that is being made: which role, and whether it is one of several.
    pub(crate) fn reaction_role_form(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let draft = self.state.reaction_role_draft()?;
        let form = crate::forms::reaction_role(i18n::locale(), &self.state)?;
        let roles = self.state.moderation.iter().flat_map(|m| &m.roles);
        let roles = roles.filter(|role| role.server_id == draft.server_id);
        let roles = roles.filter(|role| open_to_all(role.permissions));
        let roles = roles.map(|role| {
            let on = draft.role_id.as_ref() == Some(&role.id);
            let key = format!("reaction-role-role-{}", role.id);
            let press = Press::new(key, role.name.clone()).on(on);
            let id = role.id.clone();
            self.press(kit::chip(&role.name, on), press, cx, move |v, _, cx| {
                v.state.edit_reaction_role(|d| d.role_id = Some(id.clone()));
                cx.notify();
            })
        });
        let on = draft.exclusive;
        let label = t(Msg::ReactionRoleExclusive);
        let press = Press::new("reaction-role-exclusive", label).on(on);
        let exclusive = self.press(kit::chip(label, on), press, cx, move |v, _, cx| {
            v.state.edit_reaction_role(|d| d.exclusive = !on);
            cx.notify();
        });
        let above = div()
            .flex()
            .flex_col()
            .gap_2()
            .pb_2()
            .child(heading(t(Msg::ReactionRoleWhich)))
            .child(row().children(roles))
            .child(row().child(exclusive))
            .child(line(t(Msg::ReactionRoleExclusiveAbout), GREY));
        Some(self.form_card(&form, Some(above.into_any_element()), cx))
    }
}
