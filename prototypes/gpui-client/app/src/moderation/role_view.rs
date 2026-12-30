//! Making and changing a role: its name, its color, and what it may do.

use gpui::{Context, div, prelude::*};

use crate::i18n::{self, Msg, t};
use crate::kit;
use crate::press::Press;
use crate::social::view::{heading, row};
use crate::ui::ClientView;

const ADMINISTRATOR: u64 = 1 << 30;

/// Every permission the server knows (`server/lib/permissionMaskInvariant.ts`), as the web client
/// groups them.
const PERMISSIONS: [(Msg, &[(u64, Msg)]); 4] = [
    (
        Msg::PermGroupGeneral,
        &[
            (1, Msg::PermView),
            (1 << 8, Msg::PermSend),
            (1 << 15, Msg::PermHistory),
            (1 << 10, Msg::PermEmbed),
            (1 << 11, Msg::PermAttach),
            (1 << 12, Msg::PermReact),
            (1 << 13, Msg::PermSlash),
            (1 << 14, Msg::PermEveryone),
            (1 << 21, Msg::PermBots),
        ],
    ),
    (
        Msg::PermGroupVoice,
        &[
            (1 << 16, Msg::PermConnect),
            (1 << 17, Msg::PermSpeak),
            (1 << 18, Msg::PermMute),
            (1 << 19, Msg::PermDeafen),
            (1 << 20, Msg::PermMove),
        ],
    ),
    (
        Msg::PermGroupModeration,
        &[
            (1 << 4, Msg::PermKick),
            (1 << 5, Msg::PermBan),
            (1 << 6, Msg::PermNicknames),
            (1 << 7, Msg::PermTimeout),
            (1 << 9, Msg::PermManageMessages),
            (1 << 1, Msg::PermManageChannel),
            (1 << 2, Msg::PermManageRoles),
            (1 << 3, Msg::PermManageServer),
            (1 << 24, Msg::PermManageWebhooks),
        ],
    ),
    (
        Msg::PermGroupAdmin,
        &[(ADMINISTRATOR, Msg::PermAdministrator)],
    ),
];

/// What the server gives everybody, and a new role starts with: view, send, embed, attach, react,
/// history, connect and speak.
pub const NEW_ROLE_PERMISSIONS: u64 = 0x3_9D01;
const NEW_ROLE_COLOR: &str = "#99aab5";

/// The names of what is allowed. An administrator may do everything.
pub(crate) fn permission_names(bits: u64) -> String {
    if bits & ADMINISTRATOR != 0 {
        return t(Msg::PermAdministrator).into();
    }
    let all = PERMISSIONS.iter().flat_map(|(_, list)| list.iter());
    let names = all.filter(|(bit, _)| bits & bit != 0);
    names
        .map(|(_, name)| t(*name))
        .collect::<Vec<_>>()
        .join(", ")
}

/// What a server may ask for before a command of a bot is used, by the names the server uses.
pub(crate) const COMMAND_PERMISSIONS: [(&str, Msg); 9] = [
    ("KICK_MEMBERS", Msg::PermKick),
    ("BAN_MEMBERS", Msg::PermBan),
    ("TIMEOUT_MEMBERS", Msg::PermTimeout),
    ("MANAGE_NICKNAMES", Msg::PermNicknames),
    ("MANAGE_MESSAGES", Msg::PermManageMessages),
    ("MANAGE_CHANNELS", Msg::PermManageChannel),
    ("MANAGE_ROLES", Msg::PermManageRoles),
    ("MANAGE_SERVER", Msg::PermManageServer),
    ("ADMINISTRATOR", Msg::PermAdministrator),
];

/// Another one a bot asks for is shown as the server writes it.
pub(crate) fn permission_called(name: &str) -> &str {
    let known = COMMAND_PERMISSIONS.iter().find(|(one, _)| *one == name);
    known.map_or(name, |(_, words)| t(*words))
}

impl ClientView {
    /// Put a role, or a new one, into the form.
    pub(crate) fn write_role(&mut self, index: Option<usize>, cx: &mut Context<Self>) {
        self.state.cancel_role_edit();
        let moderation = self.state.moderation.as_ref();
        let role = index.and_then(|index| moderation?.roles.get(index).cloned());
        let (name, color, permissions) = match &role {
            Some(role) => (role.name.as_str(), role.color.as_str(), role.permissions),
            None => ("", NEW_ROLE_COLOR, NEW_ROLE_PERMISSIONS),
        };
        self.role_permissions = permissions;
        for (field, text) in [
            (&self.role_name_text_field, name),
            (&self.role_color_text_field, color),
        ] {
            field.update(cx, |f, cx| f.set_text(text, cx));
        }
        if let Some(index) = index {
            self.state.start_role_edit(index);
        }
        cx.notify();
    }

    pub(crate) fn submit_role(&mut self, cx: &mut Context<Self>) {
        let [name, color] = [&self.role_name_text_field, &self.role_color_text_field]
            .map(|field| field.read(cx).text().trim().to_string());
        let server = self.state.selected_server.clone().unwrap_or_default();
        let permissions = self.role_permissions;
        let commands = self.state.submit_role(&server, &name, &color, permissions);
        let sent = !commands.is_empty();
        self.dispatch(commands, cx);
        if sent {
            self.write_role(None, cx);
        }
        cx.notify();
    }

    pub(crate) fn role_form(&self, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let form = crate::forms::role(i18n::locale(), &self.state)?;
        let groups = PERMISSIONS.map(|(title, list)| {
            let boxes = list.iter().map(|&(bit, label)| {
                let on = self.role_permissions & bit != 0;
                let name = t(label);
                let look = kit::chip(name, on);
                let press = Press::new(format!("role-permission-{bit}"), name).on(on);
                self.press(look, press, cx, move |v, _, cx| {
                    v.role_permissions ^= bit;
                    cx.notify();
                })
            });
            div()
                .child(heading(t(title)))
                .child(row().flex_wrap().children(boxes))
        });
        let may = heading(t(Msg::Permissions));
        let may = div().pb_2().child(may).children(groups);
        Some(self.form_card(&form, Some(may.into_any_element()), cx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_permission_is_listed_once_and_an_administrator_may_do_all() {
        let bits: Vec<u64> = PERMISSIONS
            .iter()
            .flat_map(|(_, list)| list.iter().map(|(bit, _)| *bit))
            .collect();
        let all = bits.iter().fold(0, |all, bit| all | bit);
        assert_eq!(all.count_ones() as usize, bits.len());
        assert_eq!(NEW_ROLE_PERMISSIONS & !all, 0);
        assert_eq!(NEW_ROLE_PERMISSIONS.count_ones(), 8);
        let everything = t(Msg::PermAdministrator);
        assert_eq!(permission_names(ADMINISTRATOR | 1 << 8), everything);
        assert_eq!(permission_names(1 | 1 << 8).split(", ").count(), 2);
        assert_eq!(permission_names(0), "");
    }
}
