//! The panels: friends, pinned messages, saved messages.

use gpui::{AnyElement, Context, FontWeight, IntoElement, div, prelude::*, px, rgb};

use bridge_net::{SavedItem, User};

use super::{Confirm, FriendChange, Listing};
use crate::i18n::{self, Msg, t};
use crate::press::Press;
use crate::ui::{ClientView, now_ms};

type Run = Box<dyn Fn(&mut ClientView, &mut Context<ClientView>)>;

const GREY: u32 = 0x949ba4;
const YELLOW: u32 = 0xf0b232;
const RED: u32 = 0xf23f43;
const HOUR_MS: i64 = 3_600_000;

fn panel(id: &'static str, title: Msg) -> gpui::Stateful<gpui::Div> {
    div()
        .id(id)
        .w_full()
        .h_full()
        .overflow_y_scroll()
        .flex()
        .flex_col()
        .gap_1()
        .px_3()
        .py_2()
        .bg(rgb(0x2b2d31))
        .text_size(px(12.))
        .child(
            div()
                .font_weight(FontWeight::BOLD)
                .text_size(px(14.))
                .child(t(title)),
        )
}

fn line(text: impl Into<String>, color: u32) -> gpui::Div {
    div().text_color(rgb(color)).child(text.into())
}

fn heading(text: impl Into<String>) -> gpui::Div {
    line(text, GREY).pt_2().font_weight(FontWeight::SEMIBOLD)
}

fn row() -> gpui::Div {
    div().flex().flex_wrap().items_center().gap_1()
}

/// What there is to say about a list besides its rows.
fn state_of<T>(list: &Listing<T>, empty: bool, failed: Msg, none: Msg) -> Option<gpui::Div> {
    if let Some(e) = &list.error {
        return Some(line(format!("{} {e}", t(failed)), YELLOW));
    }
    match (&list.items, empty) {
        (None, _) => Some(line(t(Msg::Loading), GREY)),
        (Some(_), true) => Some(line(t(none), GREY)),
        _ => None,
    }
}

fn when(ms: i64) -> String {
    let at = chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default();
    let here = at.with_timezone(&chrono::Local);
    here.format("%Y-%m-%d %H:%M").to_string()
}

fn name_of(user: Option<&User>) -> String {
    user.map(|u| u.display_name.trim())
        .filter(|name| !name.is_empty())
        .map_or_else(|| t(Msg::UnknownUser).to_string(), str::to_string)
}

impl ClientView {
    /// A button with the words `label`. `about` completes them for somebody who cannot see the row.
    fn small(
        &self,
        key: String,
        label: Msg,
        about: &str,
        cx: &Context<Self>,
        run: impl Fn(&mut Self, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        let look = div()
            .px_2()
            .rounded(px(4.))
            .bg(rgb(0x404249))
            .child(t(label));
        let name = if about.is_empty() {
            t(label).to_string()
        } else {
            format!("{}: {about}", t(label))
        };
        self.press(look, Press::new(key, name), cx, move |v, _, cx| run(v, cx))
            .into_any_element()
    }

    /// Ask before `change` is made.
    fn ask_button(
        &self,
        key: String,
        label: Msg,
        name: &str,
        change: FriendChange,
        cx: &Context<Self>,
    ) -> AnyElement {
        let about = name.to_string();
        self.small(key, label, name, cx, move |v, cx| {
            v.act(|s| s.ask_friend_change(change.clone(), &about), cx)
        })
    }

    fn confirm_view(&self, confirm: &Confirm, cx: &Context<Self>) -> AnyElement {
        let label = match confirm.change {
            FriendChange::Block { .. } => Msg::BlockUser,
            _ => Msg::FriendRemove,
        };
        row()
            .p_2()
            .bg(rgb(0x3a2f1a))
            .child(format!("{}: {}?", t(label), confirm.name))
            .child(self.small(
                "friend-confirm".into(),
                label,
                &confirm.name,
                cx,
                |v, cx| v.act(|s| s.confirm_friend_change(), cx),
            ))
            .child(self.small(
                "friend-cancel".into(),
                Msg::ModerationCancel,
                "",
                cx,
                |v, cx| {
                    v.state.cancel_friend_change();
                    cx.notify();
                },
            ))
            .into_any_element()
    }

    pub(crate) fn friends_panel(&self, cx: &Context<Self>) -> AnyElement {
        let social = &self.state.social;
        let mut view = panel("friends-panel", Msg::Friends)
            .children(social.confirm.as_ref().map(|c| self.confirm_view(c, cx)))
            .children(
                crate::forms::friend(i18n::locale(), &self.state)
                    .map(|form| self.form_view(&form, cx)),
            );
        let Some(lists) = &social.friends.items else {
            // The error, if any, is in the form.
            return view
                .children(social.friends.loading.then(|| line(t(Msg::Loading), GREY)))
                .into_any_element();
        };
        let count = lists.requests.len().to_string();
        view = view.child(heading(i18n::tf(Msg::FriendsPending, &[("count", &count)])));
        if lists.requests.is_empty() {
            view = view.child(line(t(Msg::FriendsPendingNone), GREY));
        }
        for request in &lists.requests {
            let name = name_of(request.sender.as_ref());
            let answer = |accept: bool, label| {
                let id = request.id.clone();
                let key = format!("friend-answer-{accept}-{id}");
                self.small(key, label, &name, cx, move |v, cx| {
                    v.act(|s| s.answer_friend(&id, accept), cx)
                })
            };
            let block = FriendChange::Block {
                user_id: request.user_id.clone(),
            };
            let key = format!("block-{}", request.user_id);
            view = view.child(
                row()
                    .child(name.clone())
                    .child(answer(true, Msg::FriendAccept))
                    .child(answer(false, Msg::FriendDecline))
                    .child(self.ask_button(key, Msg::BlockUser, &name, block, cx)),
            );
        }
        view = view.child(heading(t(Msg::Friends)));
        if lists.friends.is_empty() {
            view = view.child(line(t(Msg::FriendsNone), GREY));
        }
        for friend in &lists.friends {
            let name = name_of(Some(friend));
            let (id, user_id) = (friend.id.clone(), friend.id.clone());
            let remove = FriendChange::Remove {
                user_id: user_id.clone(),
            };
            let block = FriendChange::Block { user_id };
            let keys = ["message", "unfriend", "block"].map(|k| format!("{k}-{id}"));
            let [message, unfriend, blocking] = keys;
            view = view.child(
                row()
                    .child(name.clone())
                    .child(
                        self.small(message, Msg::FriendMessage, &name, cx, move |v, cx| {
                            v.act(|s| s.open_dm(&id), cx)
                        }),
                    )
                    .child(self.ask_button(unfriend, Msg::FriendRemove, &name, remove, cx))
                    .child(self.ask_button(blocking, Msg::BlockUser, &name, block, cx)),
            );
        }
        if !lists.blocked.is_empty() {
            view = view.child(heading(t(Msg::BlockedUsers)));
        }
        for blocked in &lists.blocked {
            let name = name_of(blocked.user.as_ref());
            let id = blocked.user_id.clone();
            view = view.child(row().child(name.clone()).child(self.small(
                format!("unblock-{id}"),
                Msg::Unblock,
                &name,
                cx,
                move |v, cx| v.act(|s| s.unblock(&id), cx),
            )));
        }
        view.into_any_element()
    }

    pub(crate) fn pins_panel(&self, cx: &Context<Self>) -> AnyElement {
        let list = &self.state.social.pins;
        let pins = list.items.as_deref().unwrap_or_default();
        let can_pin = self.state.can_pin();
        panel("pins-panel", Msg::PinnedMessages)
            .children(state_of(
                list,
                pins.is_empty(),
                Msg::PinsLoadFailed,
                Msg::PinsEmpty,
            ))
            .children(pins.iter().map(|pin| {
                let text = format!("{}: {}", pin.author_name, pin.content);
                let (id, unpin) = (pin.id.clone(), pin.id.clone());
                let open = self
                    .press(
                        div().flex_1().py_1().child(text.clone()),
                        Press::new(format!("pin-open-{id}"), text.clone()),
                        cx,
                        move |v, _, cx| v.show_pinned(&id, cx),
                    )
                    .into_any_element();
                row().child(open).children(can_pin.then(|| {
                    let key = format!("pin-remove-{unpin}");
                    self.small(key, Msg::Unpin, &text, cx, move |v, cx| {
                        v.act(|s| s.set_pin(&unpin, false), cx)
                    })
                }))
            }))
            .into_any_element()
    }

    /// Bring a pinned message into view in the open channel.
    fn show_pinned(&mut self, id: &str, cx: &mut Context<Self>) {
        let log = self.state.current_log();
        let at = log.and_then(|log| log.rows.iter().position(|r| r.id == id));
        match at {
            Some(at) => self.row_list(false).scroll_to_reveal_item(at),
            None => self.state.say(Msg::PinNotLoaded),
        }
        cx.notify();
    }

    pub(crate) fn saved_panel(&self, cx: &Context<Self>) -> AnyElement {
        let list = &self.state.social.saved;
        let items = list.items.as_deref().unwrap_or_default();
        panel("saved-panel", Msg::Saved)
            .children(state_of(
                list,
                items.is_empty(),
                Msg::SavedLoadFailed,
                Msg::SavedEmpty,
            ))
            .children(items.iter().map(|item| self.saved_row(item, cx)))
            .into_any_element()
    }

    fn saved_row(&self, item: &SavedItem, cx: &Context<Self>) -> AnyElement {
        let sender = item.sender.as_ref().map(|s| s.display_name.as_str());
        let text = if item.unavailable {
            t(Msg::SavedUnavailable).to_string()
        } else {
            format!(
                "{}: {}",
                sender.unwrap_or(t(Msg::UnknownUser)),
                item.preview
            )
        };
        let button = |what: &str, label, run: fn(&mut Self, &str, &mut Context<Self>)| {
            let id = item.id.clone();
            let key = format!("saved-{what}-{id}");
            self.small(key, label, &text, cx, move |v, cx| run(v, &id, cx))
        };
        let reminder = item
            .remind_at
            .map(|at| format!("{}: {}", t(Msg::Reminder), when(at)));
        let reminded = item
            .reminded_at
            .map(|at| i18n::tf(Msg::RemindedAt, &[("date", &when(at))]));
        let mut actions = row();
        if !item.unavailable {
            actions = actions.child(button("open", Msg::SavedOpen, |v, id, cx| {
                v.open_saved(id, cx)
            }));
            actions = actions
                .child(line(t(Msg::Remind), GREY))
                .child(button("hour", Msg::OneHour, |v, id, cx| {
                    v.act(|s| s.remind_saved(id, Some(now_ms() as i64 + HOUR_MS)), cx)
                }))
                .child(button("day", Msg::OneDay, |v, id, cx| {
                    let at = now_ms() as i64 + 24 * HOUR_MS;
                    v.act(|s| s.remind_saved(id, Some(at)), cx)
                }));
        }
        if item.remind_at.is_some() {
            actions = actions.child(button("forget", Msg::ReminderRemove, |v, id, cx| {
                v.act(|s| s.remind_saved(id, None), cx)
            }));
        }
        actions = actions.child(button("remove", Msg::SavedRemove, |v, id, cx| {
            v.act(|s| s.remove_saved(id), cx)
        }));
        div()
            .flex()
            .flex_col()
            .gap_1()
            .py_1()
            .border_b_1()
            .border_color(rgb(0x1f2023))
            .child(line(
                text.clone(),
                if item.unavailable { GREY } else { 0xdbdee1 },
            ))
            .children(reminded.or(reminder).map(|r| line(r, GREY)))
            .child(actions)
            .into_any_element()
    }

    /// Pin, save and block, in the buttons of a message.
    pub(crate) fn keep_buttons(
        &self,
        row_id: &str,
        pinned: bool,
        cx: &Context<Self>,
    ) -> Vec<AnyElement> {
        let button = |key: &str, label: Msg, color, run: Run| {
            let look = div()
                .px_1()
                .rounded(px(4.))
                .bg(rgb(0x2b2d31))
                .text_color(rgb(color))
                .text_size(px(12.))
                .child(t(label));
            let press = Press::new(format!("{key}-{row_id}"), t(label)).of_row(false, row_id);
            self.press(look, press, cx, move |v, _, cx| run(v, cx))
                .into_any_element()
        };
        let mut buttons = vec![];
        if self.state.can_pin() {
            let id = row_id.to_string();
            let label = if pinned { Msg::Unpin } else { Msg::Pin };
            let run =
                move |v: &mut Self, cx: &mut Context<Self>| v.act(|s| s.set_pin(&id, !pinned), cx);
            buttons.push(button("pin", label, 0xdbdee1, Box::new(run)));
        }
        let id = row_id.to_string();
        let run = move |v: &mut Self, cx: &mut Context<Self>| v.act(|s| s.save_row(&id), cx);
        buttons.push(button("save", Msg::SaveForLater, 0xdbdee1, Box::new(run)));
        if let Some((user_id, name)) = self.state.blockable(row_id) {
            let run = move |v: &mut Self, cx: &mut Context<Self>| {
                let change = FriendChange::Block {
                    user_id: user_id.clone(),
                };
                v.act(|s| s.ask_friend_change(change, &name), cx)
            };
            buttons.push(button("block-author", Msg::BlockUser, RED, Box::new(run)));
        }
        buttons
    }

    pub(crate) fn submit_friend(&mut self, cx: &mut Context<Self>) {
        let name = self.friend_name.read(cx).text().to_string();
        self.act(|s| s.request_friend(&name), cx);
        cx.notify();
    }
}
