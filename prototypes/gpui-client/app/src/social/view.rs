//! The panels: friends, pinned messages, saved messages, polls, messages sent later.

use gpui::{AnyElement, Context, FontWeight, IntoElement, div, prelude::*, px};

use bridge_net::{
    Category, Channel, ChannelSetting, Coming, EVERYONE, EventScope, ForumSort, Poll, PostFlag,
    Repeat, SavedItem, ScheduledMessage, ServerEvent, Thread, User,
};

use super::events;
use super::polls::{can_vote, is_closed};
use super::{
    Ask, BITRATES, ChannelKind, Cmd as SocialCmd, Confirm, DM_FROM, EventChange, EventWriting,
    FriendChange, GroupAsk, GroupWriting, Listing, PRESENCES, SLOW_SECONDS, Writing, event_ref,
    heading_above,
};
use crate::i18n::{self, Msg, t};
use crate::press::Press;
use crate::state::{AppState, Command};
use crate::theme::{self, Paint, Theme};
use crate::ui::{ClientView, now_ms};

fn coming_label(coming: Coming) -> Msg {
    match coming {
        Coming::Going => Msg::EventGoing,
        Coming::Interested => Msg::EventMaybe,
        Coming::NotGoing => Msg::EventNotGoing,
    }
}

type Run = Box<dyn Fn(&mut ClientView, &mut Context<ClientView>)>;

pub(crate) const GREY: Paint = theme::MUTED;
const YELLOW: Paint = theme::WARN;
pub(crate) const RED: Paint = theme::BAD;
const HOUR_MS: i64 = 3_600_000;
const QUARTER_MS: i64 = HOUR_MS / 4;

pub(crate) fn channel_name(channel: &Channel) -> String {
    let mark = match channel.kind.as_str() {
        "voice" => "🔊",
        "stage" => "🎙",
        _ => "#",
    };
    let limit = if channel.age_limited() { " 18+" } else { "" };
    format!("{mark} {}{limit}", channel.name)
}

pub(super) fn panel(id: &'static str, title: Msg) -> gpui::Stateful<gpui::Div> {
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
        .bg(theme::rgb(theme::PANEL))
        .text_size(px(12.))
        .child(
            div()
                .font_weight(FontWeight::BOLD)
                .text_size(px(14.))
                .child(t(title)),
        )
}

pub(crate) fn line(text: impl Into<String>, color: Paint) -> gpui::Div {
    div().text_color(theme::rgb(color)).child(text.into())
}

pub(crate) fn heading(text: impl Into<String>) -> gpui::Div {
    line(text, GREY).pt_2().font_weight(FontWeight::SEMIBOLD)
}

fn slow_label(seconds: u32) -> String {
    let (msg, n) = match seconds {
        0 => return t(Msg::SlowOff).into(),
        s if s % 3600 == 0 => (Msg::HoursN, s / 3600),
        s if s % 60 == 0 => (Msg::ControlMinutes, s / 60),
        s => (Msg::SecondsN, s),
    };
    i18n::tf(msg, &[("n", &n.to_string())])
}

pub(crate) fn row() -> gpui::Div {
    div().flex().flex_wrap().items_center().gap_1()
}

/// What there is to say about a list besides its rows.
pub(super) fn state_of<T>(
    list: &Listing<T>,
    empty: bool,
    failed: Msg,
    none: Msg,
) -> Option<gpui::Div> {
    if let Some(e) = &list.error {
        return Some(line(format!("{} {e}", t(failed)), YELLOW));
    }
    match (&list.items, empty) {
        (None, _) => Some(line(t(Msg::Loading), GREY)),
        (Some(_), true) => Some(line(t(none), GREY)),
        _ => None,
    }
}

pub(super) fn when(ms: i64) -> String {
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
    pub(crate) fn small(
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
            .bg(theme::rgb(theme::BUTTON))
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
            .bg(theme::rgb(theme::WARN_BACK))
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
            .border_color(theme::rgb(theme::LINE))
            .child(line(
                text.clone(),
                if item.unavailable { GREY } else { theme::TEXT },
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
                .bg(theme::rgb(theme::PANEL))
                .text_color(theme::rgb(color))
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
            buttons.push(button("pin", label, theme::TEXT, Box::new(run)));
        }
        let id = row_id.to_string();
        let run = move |v: &mut Self, cx: &mut Context<Self>| v.act(|s| s.save_row(&id), cx);
        buttons.push(button(
            "save",
            Msg::SaveForLater,
            theme::TEXT,
            Box::new(run),
        ));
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

    /// A small button that is on or off.
    pub(crate) fn chip(
        &self,
        key: String,
        label: &str,
        on: bool,
        cx: &Context<Self>,
        run: impl Fn(&mut Self, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        self.chip_about(key, label, "", on, cx, run)
    }

    /// `about` completes the label for somebody who cannot see the row.
    pub(crate) fn chip_about(
        &self,
        key: String,
        label: &str,
        about: &str,
        on: bool,
        cx: &Context<Self>,
        run: impl Fn(&mut Self, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        let look = div()
            .px_2()
            .rounded(px(4.))
            .bg(theme::rgb(if on { theme::CHOSEN } else { theme::BUTTON }))
            .child(label.to_string());
        let name = match about {
            "" => label.to_string(),
            about => format!("{label}: {about}"),
        };
        let press = Press::new(key, name).on(on);
        self.press(look, press, cx, move |v, _, cx| run(v, cx))
            .into_any_element()
    }

    /// The posts of the open forum, in the place of the messages.
    pub(crate) fn forum_view(&self, cx: &Context<Self>) -> AnyElement {
        let forum = &self.state.social.forum;
        let list = forum.posts.items.as_ref();
        let posts = list.map_or(&[][..], |l| &l.posts);
        let can_manage = list.is_some_and(|l| l.can_manage);
        let sorts = [
            (ForumSort::Latest, "latest", Msg::ForumSortLatest),
            (ForumSort::New, "new", Msg::ForumSortNew),
            (ForumSort::Top, "top", Msg::ForumSortTop),
        ];
        let sorts = sorts.map(|(sort, key, label)| {
            let key = format!("forum-sort-{key}");
            let on = forum.query.sort == sort;
            self.chip(key, t(label), on, cx, move |v, cx| {
                v.act(|s| s.sort_forum(sort), cx)
            })
        });
        let tag = |tag: &str, label: &str| {
            let on = forum.query.tag == tag;
            let tag = tag.to_string();
            self.chip(format!("forum-tag-{tag}"), label, on, cx, move |v, cx| {
                v.act(|s| s.filter_forum(&tag), cx)
            })
        };
        let form = crate::forms::forum(i18n::locale(), &self.state);
        let mut tags = row();
        if !forum.tags.is_empty() {
            tags = tags
                .child(tag("", t(Msg::ForumAllTags)))
                .children(forum.tags.iter().map(|t| tag(t, t)));
        }
        div()
            .id("forum")
            .track_scroll(&self.forum_scroll)
            .size_full()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_2()
            .px_4()
            .py_2()
            .text_size(px(13.))
            .children((!forum.writing).then(|| {
                let key = "forum-write".to_string();
                row().child(self.small(key, Msg::ForumNewPost, "", cx, |v, cx| {
                    v.state.write_post(true);
                    cx.notify();
                }))
            }))
            .children(form.map(|form| self.form_view(&form, cx)))
            .child(row().children(sorts))
            .child(tags)
            .children(state_of(
                &forum.posts,
                posts.is_empty(),
                Msg::ForumLoadFailed,
                Msg::ForumEmpty,
            ))
            .children(posts.iter().map(|p| self.post_row(p, can_manage, cx)))
            .into_any_element()
    }

    fn post_row(&self, post: &Thread, can_manage: bool, cx: &Context<Self>) -> AnyElement {
        let count = post.message_count.to_string();
        let replies = i18n::tf(Msg::ForumReplies, &[("count", &count)]);
        let active = when(post.last_message_at as i64);
        // Read aloud, the signs are words.
        let mut said = vec![post.name.clone()];
        let mut title = String::new();
        for (on, sign, word) in [
            (post.pinned, "📌 ", Msg::ForumPinned),
            (post.locked, "🔒 ", Msg::ForumLocked),
        ] {
            if on {
                title.push_str(sign);
                said.push(t(word).into());
            }
        }
        title.push_str(&post.name);
        said.push(post.first_message.clone());
        said.extend(post.tags.iter().cloned());
        said.extend([replies.clone(), active.clone()]);
        said.retain(|s| !s.is_empty());
        let look = div()
            .py_1()
            .child(div().font_weight(FontWeight::SEMIBOLD).child(title))
            .children((!post.first_message.is_empty()).then(|| post.first_message.clone()))
            .child(line(
                [post.tags.join(" · "), replies, active]
                    .into_iter()
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(" — "),
                GREY,
            ));
        let id = post.id.clone();
        let open = self.press(
            look,
            Press::new(format!("post-{id}"), said.join(", ")),
            cx,
            move |v, _, cx| v.act(|s| s.open_post(&id), cx),
        );
        let flag = |what: &str, label, flag, on| {
            let id = post.id.clone();
            let key = format!("post-{what}-{id}");
            self.small(key, label, &post.name, cx, move |v, cx| {
                v.act(|s| s.flag_post(&id, flag, on), cx)
            })
        };
        let pin = if post.pinned { Msg::Unpin } else { Msg::Pin };
        let lock = if post.locked {
            Msg::ForumUnlock
        } else {
            Msg::ForumLock
        };
        div()
            .p_2()
            .rounded(px(6.))
            .bg(theme::rgb(theme::PANEL))
            .child(open)
            .child(
                row()
                    .children(can_manage.then(|| flag("pin", pin, PostFlag::Pinned, !post.pinned)))
                    .children(
                        can_manage.then(|| flag("lock", lock, PostFlag::Locked, !post.locked)),
                    )
                    .children(self.state.may_edit_post(post).then(|| {
                        let (id, key) = (post.id.clone(), format!("post-edit-{}", post.id));
                        self.small(key, Msg::Edit, &post.name, cx, move |v, cx| {
                            v.state.edit_post(&id);
                            v.fill_now(cx);
                        })
                    }))
                    .children(can_manage.then(|| self.post_deletion(post, cx))),
            )
            .into_any_element()
    }

    fn post_deletion(&self, post: &Thread, cx: &Context<Self>) -> AnyElement {
        let asked = self.state.social.forum.asking.as_ref() == Some(&post.id);
        let delete = |key: &str, about: String| {
            let id = post.id.clone();
            let key = format!("post-{key}-{id}");
            self.small(key, Msg::Delete, &about, cx, move |v, cx| {
                v.act(|s| s.delete_post(&id), cx);
                cx.notify();
            })
        };
        if !asked {
            return delete("delete", format!("{}…", post.name));
        }
        let key = format!("post-keep-{}", post.id);
        let keep = self.small(key, Msg::ModerationCancel, "", cx, |v, cx| {
            v.state.social.forum.asking = None;
            cx.notify();
        });
        row()
            .child(line(t(Msg::ForumDeleteAsk), RED))
            .child(delete("delete-yes", post.name.clone()))
            .child(keep)
            .into_any_element()
    }

    pub(crate) fn polls_panel(&self, cx: &Context<Self>) -> AnyElement {
        let view = panel("polls-panel", Msg::Polls);
        if self.state.channel_on_screen().is_none() {
            return view
                .child(line(t(Msg::OnlyInTextChannels), GREY))
                .into_any_element();
        }
        let polls = &self.state.social.polls;
        let items = polls.list.items.as_deref().unwrap_or_default();
        let view = match crate::forms::poll(i18n::locale(), &self.state) {
            Some(form) => view
                .child(self.poll_choices(cx))
                .child(self.form_view(&form, cx)),
            None if polls.writing => view,
            None => view.child(row().child(self.small(
                "poll-write".into(),
                Msg::PollNew,
                "",
                cx,
                |v, cx| {
                    v.state.write_poll(true);
                    cx.notify();
                },
            ))),
        };
        view.children(state_of(
            &polls.list,
            items.is_empty(),
            Msg::PollsLoadFailed,
            Msg::PollsEmpty,
        ))
        .children(items.iter().map(|p| self.poll_card(p, cx)))
        .into_any_element()
    }

    /// How a new poll works.
    fn poll_choices(&self, cx: &Context<Self>) -> gpui::Div {
        let polls = &self.state.social.polls;
        let ends = [
            (0, Msg::PollNoEnd),
            (60, Msg::OneHour),
            (24 * 60, Msg::OneDay),
            (3 * 24 * 60, Msg::ThreeDays),
            (7 * 24 * 60, Msg::SevenDays),
        ];
        let ends = ends.map(|(minutes, label)| {
            let key = format!("poll-minutes-{minutes}");
            let on = polls.minutes == minutes;
            self.chip(key, t(label), on, cx, move |v, cx| {
                v.state.social.polls.minutes = minutes;
                cx.notify();
            })
        });
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                row()
                    .child(self.chip(
                        "poll-multiple".into(),
                        t(Msg::PollMultiple),
                        polls.multiple,
                        cx,
                        |v, cx| {
                            v.state.social.polls.multiple ^= true;
                            cx.notify();
                        },
                    ))
                    .child(self.chip(
                        "poll-changeable".into(),
                        t(Msg::PollChangeable),
                        !polls.fixed,
                        cx,
                        |v, cx| {
                            v.state.social.polls.fixed ^= true;
                            cx.notify();
                        },
                    )),
            )
            .child(row().child(line(t(Msg::PollDuration), GREY)).children(ends))
    }

    fn poll_card(&self, poll: &Poll, cx: &Context<Self>) -> AnyElement {
        let polls = &self.state.social.polls;
        let now = now_ms() as i64;
        let (closed, votable) = (is_closed(poll, now), can_vote(poll, now));
        let total: u32 = poll.options.iter().map(|o| o.vote_count).sum();
        let count = |n: u32| i18n::tf(Msg::PollVotes, &[("count", &n.to_string())]);
        let state = if closed {
            Msg::PollClosed
        } else {
            Msg::PollOpen
        };
        let mut about = vec![t(state).to_string(), count(total)];
        if let Some(at) = poll.expires_at {
            about.push(i18n::tf(Msg::PollEnds, &[("date", &when(at))]));
        }
        let results = poll.options.iter().map(|o| {
            let percent = (o.vote_count * 100 + total / 2).checked_div(total);
            let percent = percent.unwrap_or(0);
            let mut text = format!("{} — {percent}% · {}", o.text, count(o.vote_count));
            if o.voted_by_me {
                text.push_str(&format!(" ({})", t(Msg::PollOwnVote)));
            }
            text
        });
        let results: Vec<String> = results.collect();
        // Without buttons for the options the results are read aloud with the question.
        let mut said = vec![poll.question.clone(), about.join(", ")];
        if !votable {
            said.extend(results.iter().cloned());
        }
        let title = self.press(
            div()
                .child(
                    div()
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(poll.question.clone()),
                )
                .child(line(about.join(" · "), GREY)),
            Press::new(format!("poll-{}", poll.id), said.join(", ")),
            cx,
            |v, _, cx| v.act(|s| s.open_polls(now_ms() as i64), cx),
        );
        let options = poll.options.iter().zip(results).map(|(option, text)| {
            if !votable {
                return div().child(text).into_any_element();
            }
            let (id, option_id) = (poll.id.clone(), option.id.clone());
            let on = polls.is_picked(poll, &option.id);
            let key = format!("poll-option-{id}-{option_id}");
            self.chip(key, &text, on, cx, move |v, cx| {
                v.state.pick(&id, &option_id);
                cx.notify();
            })
        });
        let options: Vec<AnyElement> = options.collect();
        let button = |what: &str, label, run: fn(&mut Self, &str, &mut Context<Self>)| {
            let id = poll.id.clone();
            let key = format!("poll-{what}-{id}");
            self.small(key, label, &poll.question, cx, move |v, cx| run(v, &id, cx))
        };
        let mut actions = row();
        if votable && polls.unsent(poll) {
            actions = actions.child(button("vote", Msg::PollSaveVote, |v, id, cx| {
                v.act(|s| s.vote(id), cx)
            }));
        }
        if polls.confirm.as_ref() == Some(&poll.id) {
            actions = actions
                .child(format!("{}?", t(Msg::PollDelete)))
                .child(button("delete-yes", Msg::PollDelete, |v, _, cx| {
                    v.act(|s| s.delete_poll(), cx)
                }))
                .child(button("delete-no", Msg::ModerationCancel, |v, _, cx| {
                    v.state.ask_delete_poll(None);
                    cx.notify();
                }));
        } else if self.state.can_manage_poll(poll) {
            if !closed {
                actions = actions.child(button("close", Msg::PollClose, |v, id, cx| {
                    v.act(|s| s.close_poll(id), cx)
                }));
            }
            actions = actions.child(button("delete", Msg::PollDelete, |v, id, cx| {
                v.state.ask_delete_poll(Some(id));
                cx.notify();
            }));
        }
        let fixed = !votable && !closed;
        div()
            .flex()
            .flex_col()
            .gap_1()
            .p_2()
            .rounded(px(6.))
            .bg(theme::rgb(theme::ASIDE))
            .child(title)
            .children(options)
            .children(fixed.then(|| line(t(Msg::PollVoteFixed), GREY)))
            .child(actions)
            .into_any_element()
    }

    pub(crate) fn write_event(&mut self, writing: Option<EventWriting>, cx: &mut Context<Self>) {
        self.state.write_event(writing);
        self.fill_now(cx);
    }

    pub(crate) fn submit_event(&mut self, cx: &mut Context<Self>) {
        let texts = (self.event_fields.each_ref()).map(|f| f.read(cx).text().to_string());
        let texts = texts.each_ref().map(String::as_str);
        self.act(|s| s.submit_event(texts, now_ms() as i64), cx);
        cx.notify();
    }

    pub(crate) fn submit_event_guest(&mut self, cx: &mut Context<Self>) {
        let name = self.event_guest.read(cx).text().to_string();
        self.act(|s| s.invite_to_event(&name), cx);
        cx.notify();
    }

    pub(crate) fn events_panel(&self, cx: &Context<Self>) -> AnyElement {
        let events = &self.state.social.events;
        let rows = events.list.items.iter().flat_map(|page| &page.events);
        let form = crate::forms::event(i18n::locale(), &self.state);
        let plan = self.state.may_plan_events(true) && form.is_none();
        let scopes = [
            (EventScope::Upcoming, Msg::EventUpcoming),
            (EventScope::Past, Msg::EventPast),
            (EventScope::Everywhere, Msg::EventEverywhere),
        ];
        let scopes = scopes.map(|(scope, label)| {
            let on = events.scope == scope;
            self.chip(
                format!("events-{scope:?}"),
                t(label),
                on,
                cx,
                move |v, cx| v.act(|s| s.show_events(scope), cx),
            )
        });
        let empty = rows.clone().next().is_none();
        panel("events-panel", Msg::Events)
            .children(plan.then(|| {
                self.small("event-new".into(), Msg::EventNew, "", cx, |v, cx| {
                    v.write_event(Some(EventWriting::New), cx)
                })
            }))
            .children(form.map(|form| self.form_view(&form, cx)))
            .children(self.event_audience(cx))
            .child(row().children(scopes))
            .children(state_of(
                &events.list,
                empty,
                Msg::EventsLoadFailed,
                Msg::EventsNone,
            ))
            .children(rows.map(|event| self.event_row(event, cx)))
            .into_any_element()
    }

    /// Who shall see the new event.
    fn event_audience(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let events = &self.state.social.events;
        let channel = self.state.channel_on_screen()?;
        let channel = self.state.channel(channel)?;
        if events.writing != Some(EventWriting::New) || !self.state.may_plan_events(false) {
            return None;
        }
        let here = i18n::tf(Msg::EventOnlyHere, &[("name", &channel.name)]);
        let one = |only: bool, name: &str| {
            let on = events.only_here == only;
            self.chip(
                format!("event-audience-{only}"),
                name,
                on,
                cx,
                move |v, cx| {
                    v.state.event_only_here(only);
                    cx.notify();
                },
            )
        };
        Some(
            row()
                .child(one(false, t(Msg::EventForAll)))
                .child(one(true, &here)),
        )
    }

    fn event_row(&self, event: &ServerEvent, cx: &Context<Self>) -> gpui::Div {
        let events = &self.state.social.events;
        let of = event_ref(event);
        let title = event.title.as_str();
        let key = |what: &str| format!("event-{what}-{}", event.id);
        let start = event
            .next_occurrence_at
            .as_ref()
            .unwrap_or(&event.starts_at);
        let mut about = vec![events::at(start)];
        // The end is that of the first date.
        if let (Some(end), None) = (&event.ends_at, event.recurrence_freq) {
            about[0] = format!("{} – {}", about[0], events::at(end));
        }
        if let (Some(repeat), Some(times)) = (event.recurrence_freq, event.recurrence_count) {
            let how = match repeat {
                Repeat::Daily => Msg::EventDaily,
                Repeat::Weekly => Msg::EventWeekly,
                Repeat::Monthly => Msg::EventMonthly,
            };
            about.push(format!("{} × {times}", t(how)));
        }
        let elsewhere = self.state.selected_server.as_ref() != Some(&event.server_id);
        about.extend(event.server_name.clone().filter(|_| elsewhere));
        let channel = event.channel_id.as_deref();
        let channel = channel.and_then(|c| self.state.channel(c));
        about.extend(channel.map(|c| format!("#{}", c.name)));
        about.extend(event.location.clone().filter(|place| !place.is_empty()));
        let open = events.unfolded.as_ref() == Some(&of);
        let count = event.rsvp_count.to_string();
        let people = i18n::tf(Msg::EventPeople, &[("n", &count)]);
        let who = of.clone();
        let people = self.chip_about(key("people"), &people, title, open, cx, move |v, cx| {
            v.act(|s| s.unfold_event(who.clone()), cx);
            cx.notify();
        });
        let file = SocialCmd::EventFile {
            of: of.clone(),
            title: title.into(),
        };
        let past = events.scope == EventScope::Past;
        let answers = row()
            .children((!past).then(|| self.event_answers(event, cx)))
            .child(people)
            .child(
                self.small(key("file"), Msg::EventFile, title, cx, move |v, cx| {
                    v.dispatch(vec![Command::Social(file.clone())], cx)
                }),
            );
        let named = events
            .list
            .items
            .as_ref()
            .and_then(|page| page.people.as_ref());
        let named = named.filter(|(id, _)| open && *id == event.id);
        let named = named.into_iter().flat_map(|(_, people)| people).map(|p| {
            let name = p.display_name.as_deref().unwrap_or(&p.username);
            line(format!("{name} · {}", t(coming_label(p.status))), GREY)
        });
        let description = event.description.clone().filter(|text| !text.is_empty());
        let invited = event.my_invitation.as_deref() == Some("pending") && !past;
        let asking = events.asking.as_ref() == Some(&of);
        let manage = self.state.may_manage_event(event);
        div()
            .flex()
            .flex_col()
            .gap_1()
            .py_1()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(event.title.clone()),
            )
            .child(line(about.join(" · "), GREY))
            .children(description)
            .children(invited.then(|| self.event_invitation(event, cx)))
            .child(answers)
            .children(named)
            .children((manage && !asking).then(|| self.event_tools(event, past, cx)))
            .children(asking.then(|| self.event_question(title, cx)))
    }

    /// The answer this person gave is marked; pressing it again takes it back.
    fn event_answers(&self, event: &ServerEvent, cx: &Context<Self>) -> gpui::Div {
        row().children(
            [Coming::Going, Coming::Interested, Coming::NotGoing].map(|coming| {
                let on = event.my_rsvp == Some(coming);
                let change = EventChange::Answer(event_ref(event), (!on).then_some(coming));
                let key = format!("event-{coming:?}-{}", event.id);
                let label = t(coming_label(coming));
                self.chip_about(key, label, &event.title, on, cx, move |v, cx| {
                    v.act(|s| s.change_event(change.clone()), cx)
                })
            }),
        )
    }

    fn event_change(
        &self,
        what: &str,
        label: Msg,
        about: &str,
        change: EventChange,
        cx: &Context<Self>,
    ) -> AnyElement {
        self.small(format!("event-{what}"), label, about, cx, move |v, cx| {
            v.act(|s| s.change_event(change.clone()), cx)
        })
    }

    fn event_invitation(&self, event: &ServerEvent, cx: &Context<Self>) -> gpui::Div {
        let answer = |accept: bool, label| {
            let of = event_ref(event);
            let change = EventChange::Invitation { of, accept };
            let key = format!("invitation-{accept}-{}", event.id);
            self.event_change(&key, label, &event.title, change, cx)
        };
        row()
            .child(line(t(Msg::EventInvited), YELLOW))
            .child(answer(true, Msg::FriendAccept))
            .child(answer(false, Msg::FriendDecline))
    }

    fn event_tools(&self, event: &ServerEvent, past: bool, cx: &Context<Self>) -> gpui::Div {
        let (of, title) = (event_ref(event), event.title.as_str());
        let key = |what: &str| format!("event-{what}-{}", event.id);
        let write = |what: &str, label, writing: EventWriting| {
            self.small(key(what), label, title, cx, move |v, cx| {
                v.write_event(Some(writing.clone()), cx)
            })
        };
        let date = |label, at: String, cancelled: bool| {
            let about = format!("{title}, {}", events::at(&at));
            let what = format!("date-{at}-{}", event.id);
            let of = of.clone();
            let change = EventChange::Date { of, at, cancelled };
            self.event_change(&what, label, &about, change, cx)
        };
        let repeats = event.recurrence_freq.is_some() && !past;
        let next = event.next_occurrence_at.clone().filter(|_| repeats);
        let back = events::skipped(event, now_ms() as i64).into_iter();
        let deleted = of.clone();
        row()
            .children((!past).then(|| write("edit", Msg::Edit, EventWriting::Edit(of.clone()))))
            .children(
                (!past)
                    .then(|| write("invite", Msg::EventInvite, EventWriting::Invite(of.clone()))),
            )
            .children(next.map(|at| date(Msg::EventSkip, at, true)))
            .children(back.filter(|_| repeats).map(|at| {
                let text = line(events::at(&at), GREY).line_through();
                row().child(text).child(date(Msg::EventRestore, at, false))
            }))
            .child(
                self.small(key("delete"), Msg::Delete, title, cx, move |v, cx| {
                    v.state.ask_event_delete(Some(deleted.clone()));
                    cx.notify();
                }),
            )
    }

    fn event_question(&self, title: &str, cx: &Context<Self>) -> gpui::Div {
        let question = i18n::tf(Msg::DeleteForAll, &[("name", title)]);
        let yes = |v: &mut Self, cx: &mut Context<Self>| v.act(|s| s.delete_event(), cx);
        let no = |v: &mut Self, cx: &mut Context<Self>| {
            v.state.ask_event_delete(None);
            cx.notify();
        };
        row()
            .child(line(question, YELLOW))
            .child(self.small("event-yes".into(), Msg::EventDelete, title, cx, yes))
            .child(self.small("event-no".into(), Msg::ModerationCancel, "", cx, no))
    }

    pub(crate) fn later_panel(&self, cx: &Context<Self>) -> AnyElement {
        let list = &self.state.social.later.list;
        let items = list.items.as_deref().unwrap_or_default();
        let view = panel("later-panel", Msg::Later);
        let view = match crate::forms::later(i18n::locale(), &self.state) {
            Some(form) => {
                let after = |key: &str, label, ms| {
                    let key = format!("later-{key}");
                    self.small(key, label, t(Msg::LaterTime), cx, move |v, cx| {
                        v.set_later_time(ms, cx)
                    })
                };
                view.child(self.form_view(&form, cx)).child(
                    row()
                        .child(after("hour", Msg::OneHour, HOUR_MS))
                        .child(after("day", Msg::OneDay, 24 * HOUR_MS)),
                )
            }
            None if self.state.later_channel().is_none() => {
                view.child(line(t(Msg::OnlyInTextChannels), GREY))
            }
            None => view,
        };
        view.child(heading(t(Msg::LaterWaiting)))
            .children(state_of(
                list,
                items.is_empty(),
                Msg::LaterLoadFailed,
                Msg::LaterNone,
            ))
            .children(items.iter().map(|m| self.later_row(m, cx)))
            .into_any_element()
    }

    fn later_row(&self, message: &ScheduledMessage, cx: &Context<Self>) -> AnyElement {
        let channel = self.state.channel(&message.channel_id);
        let channel = channel.map_or(String::new(), |c| format!(" · #{}", c.name));
        let about = format!("{}{channel}: {}", when(message.send_at), message.content);
        let id = message.id.clone();
        let key = format!("later-cancel-{id}");
        let failed = message.failed_at.is_some();
        let away = if failed {
            Msg::Delete
        } else {
            Msg::ModerationCancel
        };
        row()
            .child(div().flex_1().child(about.clone()))
            .when(failed, |row| row.child(line(t(Msg::LaterFailed), RED)))
            .child(self.small(key, away, &about, cx, move |v, cx| {
                v.act(|s| s.cancel_later(&id, now_ms() as i64), cx)
            }))
            .into_any_element()
    }

    fn set_later_time(&mut self, after: i64, cx: &mut Context<Self>) {
        let at = when(now_ms() as i64 + after);
        self.later_fields[1].update(cx, |f, cx| f.set_text(&at, cx));
    }

    /// The time in the field is from when the panel was open last.
    pub(crate) fn offer_later_time(&mut self, cx: &mut Context<Self>) {
        if self.later_fields[0].read(cx).text().is_empty() {
            self.set_later_time(QUARTER_MS, cx);
        }
    }

    pub(crate) fn submit_later(&mut self, cx: &mut Context<Self>) {
        let [text, time] =
            (self.later_fields.each_ref()).map(|field| field.read(cx).text().to_string());
        self.act(|s| s.send_later(&text, &time, now_ms() as i64), cx);
        cx.notify();
    }

    pub(crate) fn servers_panel(&self, cx: &Context<Self>) -> AnyElement {
        let servers = &self.state.social.servers;
        let write = |key: &str, label, writing| {
            self.small(key.into(), label, "", cx, move |v, cx| {
                v.write_server(Some(writing), cx)
            })
        };
        let mut view = panel("servers-panel", Msg::ServerAdd);
        if let Some(form) = crate::forms::server(i18n::locale(), &self.state) {
            view = view.child(self.form_view(&form, cx));
        } else if servers.writing.is_none() {
            view = view.child(
                row()
                    .child(write("server-new", Msg::ServerCreate, Writing::Server))
                    .child(write("server-join", Msg::ServerJoin, Writing::Invite)),
            );
        }
        let selected = self.state.selected_server.as_ref();
        let Some(server) = selected.and_then(|id| self.state.servers.iter().find(|s| &s.id == id))
        else {
            return view.into_any_element();
        };
        let name = &server.name;
        let ask = |key: String, label, about: &str, ask: Ask| {
            self.small(key, label, &format!("{about}…"), cx, move |v, cx| {
                v.state.ask_server(Some(ask.clone()));
                cx.notify();
            })
        };
        let owner = self.state.owns_selected_server();
        let channels = self.state.may_create_channels();
        let idle = servers.writing.is_none();
        let mut actions = row().child(self.small(
            "server-invite".into(),
            Msg::InvitePeople,
            name,
            cx,
            |v, cx| v.act(|s| s.invite_people(), cx),
        ));
        if channels && idle {
            let text = Writing::Channel(ChannelKind::Text);
            actions = actions.child(write("channel-new", Msg::ChannelCreate, text));
        }
        if owner && idle {
            let rename = |v: &mut Self, cx: &mut Context<Self>| {
                v.state.rename_server();
                v.fill_now(cx);
            };
            actions = actions.child(self.small(
                "server-name".into(),
                Msg::ServerRename,
                name,
                cx,
                rename,
            ));
        }
        let question = self.state.server_question();
        let of_channel = matches!(
            question,
            Some(Ask::DeleteChannel(_) | Ask::DeleteCategory(_))
        );
        match question {
            Some(question) if !of_channel => {
                actions = actions.child(self.server_question(question, name, cx));
            }
            _ if owner => {
                let key = "server-delete".to_string();
                actions = actions.child(ask(key, Msg::ServerDelete, name, Ask::DeleteServer));
            }
            _ if self.state.may_leave_server() => {
                let key = "server-leave".to_string();
                actions = actions.child(ask(key, Msg::ServerLeave, name, Ask::Leave));
            }
            _ => {}
        }
        let picture = self.state.may_manage_assets().then(|| {
            let url = server.icon_url.as_ref();
            self.picture_part("server", name, url, cx, AppState::server_picture)
        });
        view = view
            .child(heading(name.clone()))
            .child(actions)
            .children(picture);
        if let Some(channel) = self.state.edited_channel() {
            view = view.children(self.channel_settings(channel, cx));
        }
        if channels && idle {
            view = view.children(self.categories_part(cx));
        }
        let list: Vec<&Channel> = match channels && idle {
            true => (self.state.channels.get(&server.id).into_iter())
                .flatten()
                .collect(),
            false => vec![],
        };
        for (at, channel) in list.iter().enumerate() {
            view = view.children(heading_above(&list, at).map(|name| line(name, GREY)));
            let (id, name) = (channel.id.clone(), &channel.name);
            let line = row().child(line(channel_name(channel), theme::STRONG));
            let asked = question == Some(&Ask::DeleteChannel(id.clone()));
            view = view.child(if asked {
                line.child(self.server_question(&Ask::DeleteChannel(id), name, cx))
            } else {
                let delete = Ask::DeleteChannel(id.clone());
                let moved = |up| {
                    let id = id.clone();
                    let can = self.state.can_move_channel(&id, up);
                    can.then(|| {
                        self.order_button("channel", &id.clone(), name, up, cx, move |s| {
                            s.move_channel(&id, up)
                        })
                    })
                };
                line.children([true, false].map(moved).into_iter().flatten())
                    .child(self.small(
                        format!("channel-edit-{id}"),
                        Msg::ChannelSettings,
                        name,
                        cx,
                        move |v, cx| {
                            v.act(|s| s.edit_channel(&id), cx);
                            v.fill_now(cx);
                        },
                    ))
                    .child(ask(
                        format!("channel-delete-{}", channel.id),
                        Msg::ChannelDelete,
                        name,
                        delete,
                    ))
            });
        }
        if let Some(link) = self.state.invite_link() {
            let copy = link.to_string();
            view = view.child(line(link, theme::STRONG)).child(self.small(
                "invite-copy".into(),
                Msg::CopyLink,
                link,
                cx,
                move |v, cx| {
                    cx.write_to_clipboard(gpui::ClipboardItem::new_string(copy.clone()));
                    v.state.inbox.notice = Some(t(Msg::Copied).into());
                    cx.notify();
                },
            ));
        }
        view.into_any_element()
    }

    pub(crate) fn groups_panel(&self, cx: &Context<Self>) -> AnyElement {
        let groups = &self.state.social.groups;
        let making = groups.writing == Some(GroupWriting::New);
        let mut view = panel("groups-panel", Msg::Groups);
        if let Some(form) = crate::forms::group(i18n::locale(), &self.state) {
            view = view.child(self.form_view(&form, cx));
        } else {
            view = view.children(groups.refused.clone().map(|why| line(why, YELLOW)));
        }
        if groups.writing.is_none() {
            let start = |v: &mut Self, cx: &mut Context<Self>| {
                v.write_group(Some(GroupWriting::New), cx);
            };
            view = view.child(self.small("group-new".into(), Msg::GroupNew, "", cx, start));
        }
        let candidates = self.state.group_candidates();
        if making {
            view = view.child(heading(t(Msg::GroupPick)));
            if candidates.is_empty() {
                view = view.child(line(t(Msg::FriendsNone), GREY));
            }
            for friend in candidates {
                let (id, name) = (friend.id.clone(), name_of(Some(friend)));
                let on = groups.picked.contains(&id);
                let look = div()
                    .px_2()
                    .rounded(px(4.))
                    .bg(theme::rgb(if on { theme::CHOSEN } else { theme::BUTTON }))
                    .child(name.clone());
                let press = Press::new(format!("group-pick-{id}"), name).on(on);
                view = view.child(self.press(look, press, cx, move |v, _, cx| {
                    v.state.pick_for_group(&id);
                    cx.notify();
                }));
            }
            return view.into_any_element();
        }
        let Some(group) = self.state.open_group() else {
            return view.into_any_element();
        };
        let owner = self.state.owns_group();
        let ask = |key: String, label, about: &str, ask: GroupAsk| {
            self.small(key, label, &format!("{about}…"), cx, move |v, cx| {
                v.state.ask_group(Some(ask.clone()));
                cx.notify();
            })
        };
        let question = self.state.group_question();
        let mut actions = row();
        if owner && groups.writing.is_none() {
            let rename = |v: &mut Self, cx: &mut Context<Self>| {
                v.write_group(Some(GroupWriting::Rename), cx);
            };
            let key = "group-rename".to_string();
            actions = actions.child(self.small(key, Msg::GroupRename, &group.name, cx, rename));
        }
        if matches!(question, None | Some(GroupAsk::Remove(_))) {
            let key = "group-leave".to_string();
            actions = actions.child(ask(key, Msg::GroupLeave, &group.name, GroupAsk::Leave));
            if owner {
                let key = "group-delete".to_string();
                actions = actions.child(ask(key, Msg::GroupDelete, &group.name, GroupAsk::Delete));
            }
        }
        let count = group.members.len().to_string();
        view = view
            .child(heading(group.name.clone()))
            .child(actions)
            .children(question.and_then(|ask| match ask {
                GroupAsk::Remove(_) => None,
                ask => Some(self.group_question(ask, &group.name, cx)),
            }))
            .child(heading(i18n::tf(Msg::GroupMembers, &[("count", &count)])));
        let me = self.state.me.as_ref().map(|me| &me.id);
        for member in &group.members {
            let (id, name) = (member.id.clone(), name_of(Some(member)));
            let owns = group.owner_id.as_ref() == Some(&id);
            let mark = owns.then(|| line(t(Msg::GroupOwner), GREY));
            let remove = GroupAsk::Remove(id.clone());
            let line = row().child(name.clone()).children(mark);
            view = view.child(if question == Some(&remove) {
                line.child(self.group_question(&remove, &name, cx))
            } else if owner && me != Some(&id) {
                line.child(ask(
                    format!("group-remove-{id}"),
                    Msg::GroupRemove,
                    &name,
                    remove,
                ))
            } else {
                line
            });
        }
        if owner && !candidates.is_empty() {
            view = view.child(heading(t(Msg::GroupAdd)));
            for friend in candidates {
                let (id, name) = (friend.id.clone(), name_of(Some(friend)));
                let key = format!("group-add-{id}");
                view = view.child(row().child(name.clone()).child(self.small(
                    key,
                    Msg::GroupAdd,
                    &name,
                    cx,
                    move |v, cx| v.act(|s| s.add_to_group(&id), cx),
                )));
            }
        }
        view.into_any_element()
    }

    fn group_question(&self, ask: &GroupAsk, name: &str, cx: &Context<Self>) -> gpui::Div {
        let (label, question) = match ask {
            GroupAsk::Remove(_) => (Msg::GroupRemove, None),
            GroupAsk::Leave => (Msg::GroupLeave, None),
            GroupAsk::Delete => (
                Msg::GroupDelete,
                Some(i18n::tf(Msg::DeleteForAll, &[("name", name)])),
            ),
        };
        let question = question.unwrap_or_else(|| format!("{}: {name}?", t(label)));
        let yes = |v: &mut Self, cx: &mut Context<Self>| v.act(|s| s.answer_group(), cx);
        let no = |v: &mut Self, cx: &mut Context<Self>| {
            v.state.ask_group(None);
            cx.notify();
        };
        row()
            .child(line(question, YELLOW))
            .child(self.small("group-yes".into(), label, name, cx, yes))
            .child(self.small("group-no".into(), Msg::ModerationCancel, "", cx, no))
    }

    pub(crate) fn write_group(&mut self, writing: Option<GroupWriting>, cx: &mut Context<Self>) {
        self.state.write_group(writing);
        self.fill_now(cx);
    }

    pub(crate) fn submit_group(&mut self, cx: &mut Context<Self>) {
        let name = self.server_field.read(cx).text().to_string();
        let icon = self.topic_field.read(cx).text().to_string();
        self.act(|s| s.submit_group(&name, &icon), cx);
        cx.notify();
    }

    /// Yes or no, before something is lost.
    fn order_button(
        &self,
        what: &str,
        id: &str,
        name: &str,
        up: bool,
        cx: &Context<Self>,
        run: impl Fn(&mut AppState) -> Vec<Command> + 'static,
    ) -> AnyElement {
        let (mark, label) = match up {
            true => ("↑", Msg::MoveUp),
            false => ("↓", Msg::MoveDown),
        };
        let look = div()
            .px_2()
            .rounded(px(4.))
            .bg(theme::rgb(theme::BUTTON))
            .child(mark);
        let key = format!("{what}-move-{up}-{id}");
        let press = Press::new(key, format!("{}: {name}", t(label)));
        self.press(look, press, cx, move |v, _, cx| v.act(&run, cx))
            .into_any_element()
    }

    /// The categories of the open server, and a new one.
    fn categories_part(&self, cx: &Context<Self>) -> Vec<AnyElement> {
        let new = |v: &mut Self, cx: &mut Context<Self>| {
            v.write_server(Some(Writing::Category), cx);
        };
        let title = row()
            .child(line(t(Msg::Categories), GREY))
            .child(self.small("category-new".into(), Msg::CategoryNew, "", cx, new));
        let categories = self.state.open_categories();
        let rows = categories.iter().map(|c| self.category_row(c, cx));
        [title.into_any_element()].into_iter().chain(rows).collect()
    }

    fn category_row(&self, category: &Category, cx: &Context<Self>) -> AnyElement {
        let (id, name) = (category.id.clone(), &category.name);
        let look = row().child(line(name.clone(), theme::STRONG));
        let ask = Ask::DeleteCategory(id.clone());
        if self.state.server_question() == Some(&ask) {
            return look
                .child(self.server_question(&ask, name, cx))
                .into_any_element();
        }
        let moves = [true, false].map(|up| {
            let id = id.clone();
            let can = self.state.can_move_category(&id, up);
            can.then(|| {
                self.order_button("category", &id.clone(), name, up, cx, move |s| {
                    s.move_category(&id, up)
                })
            })
        });
        let rename = format!("category-name-{id}");
        let delete = format!("category-delete-{id}");
        look.children(moves.into_iter().flatten())
            .child(
                self.small(rename, Msg::CategoryName, name, cx, move |v, cx| {
                    v.state.rename_category(&id);
                    v.fill_now(cx);
                }),
            )
            .child(self.small(
                delete,
                Msg::CategoryDelete,
                &format!("{name}…"),
                cx,
                move |v, cx| {
                    v.state.ask_server(Some(ask.clone()));
                    cx.notify();
                },
            ))
            .into_any_element()
    }

    /// One of several settings of the channel being edited.
    fn channel_choice(
        &self,
        key: String,
        what: Msg,
        label: &str,
        on: bool,
        setting: ChannelSetting,
        cx: &Context<Self>,
    ) -> AnyElement {
        let look = div()
            .px_2()
            .rounded(px(4.))
            .bg(theme::rgb(if on { theme::CHOSEN } else { theme::BUTTON }))
            .child(label.to_string());
        let press = Press::new(key, format!("{}: {label}", t(what))).on(on);
        self.press(look, press, cx, move |v, _, cx| {
            v.act(|s| s.set_channel(setting.clone()), cx)
        })
        .into_any_element()
    }

    /// What is chosen about a channel, below the form with its name and topic.
    fn channel_settings(&self, channel: &Channel, cx: &Context<Self>) -> Vec<AnyElement> {
        let titled = |what| row().child(line(t(what), GREY));
        let mut parts = vec![];
        if let Some(now) = self.state.slow_mode() {
            parts.push(titled(Msg::SlowMode).children(SLOW_SECONDS.map(|seconds| {
                let set = ChannelSetting::Slow(seconds);
                let (key, label) = (format!("slow-{seconds}"), slow_label(seconds));
                self.channel_choice(key, Msg::SlowMode, &label, now == seconds, set, cx)
            })));
        }
        if let Some(now) = self.state.sound_quality() {
            parts.push(titled(Msg::SoundQuality).children(BITRATES.map(|bits| {
                let set = ChannelSetting::Bitrate(bits);
                let (key, label) = (format!("sound-{bits}"), format!("{} kbps", bits / 1000));
                self.channel_choice(key, Msg::SoundQuality, &label, now == bits, set, cx)
            })));
        }
        let categories = self.state.open_categories();
        if !categories.is_empty() {
            let now = self.state.category_of(channel).map(|c| &c.id);
            let none = (None, t(Msg::CategoryNone));
            let all = categories.iter().map(|c| (Some(&c.id), &c.name[..]));
            let chips = [none].into_iter().chain(all).map(|(id, label)| {
                let key = format!("in-category-{}", id.map_or("", |id| id));
                let set = ChannelSetting::Category(id.cloned());
                self.channel_choice(key, Msg::Categories, label, now == id, set, cx)
            });
            parts.push(titled(Msg::Categories).children(chips));
        }
        let limited = channel.age_limited();
        let limit = move |v: &mut Self, cx: &mut Context<Self>| {
            v.act(|s| s.set_channel(ChannelSetting::AgeLimit(!limited)), cx)
        };
        let label = t(Msg::AgeLimit);
        parts.push(row().child(self.chip("age-limit".into(), label, limited, cx, limit)));
        let mut parts: Vec<_> = parts.into_iter().map(|p| p.into_any_element()).collect();
        parts.extend(self.channel_rules_part(cx));
        parts
    }

    /// What each role may do in the channel being edited.
    fn channel_rules_part(&self, cx: &Context<Self>) -> Vec<AnyElement> {
        let rules = &self.state.social.rules;
        let mut parts = vec![heading(t(Msg::ChannelRules)).into_any_element()];
        parts.extend(
            state_of(
                &rules.list,
                false,
                Msg::ChannelRulesFailed,
                Msg::ChannelRules,
            )
            .map(|l| l.into_any_element()),
        );
        let Some(known) = &rules.list.items else {
            return parts;
        };
        let everyone = (EVERYONE, "@everyone");
        let roles = known.roles.iter().map(|r| (&r.id[..], &r.name[..]));
        let chips = [everyone].into_iter().chain(roles).map(|(id, name)| {
            let (key, on, id) = (
                format!("rule-role-{id}"),
                rules.role() == id,
                id.to_string(),
            );
            self.chip(key, name, on, cx, move |v, cx| {
                v.state.choose_rule_role(&id);
                cx.notify();
            })
        });
        parts.push(row().children(chips).into_any_element());
        for (bit, label, now) in self.state.channel_rules() {
            let choices = [
                (Msg::RuleAllow, Some(true)),
                (Msg::RuleDefault, None),
                (Msg::RuleDeny, Some(false)),
            ];
            let chips = choices.map(|(choice, allowed)| {
                let key = format!("rule-{bit}-{allowed:?}");
                let set = move |v: &mut Self, cx: &mut Context<Self>| {
                    v.act(|s| s.set_rule(bit, allowed), cx)
                };
                self.chip_about(key, t(choice), t(label), now == allowed, cx, set)
            });
            let name = div().flex_1().child(line(t(label), theme::STRONG));
            parts.push(row().child(name).children(chips).into_any_element());
        }
        parts
    }

    fn server_question(&self, ask: &Ask, name: &str, cx: &Context<Self>) -> gpui::Div {
        let (label, question) = match ask {
            Ask::Leave => (
                Msg::ServerLeave,
                format!("{}: {name}?", t(Msg::ServerLeave)),
            ),
            Ask::DeleteServer => (
                Msg::ServerDelete,
                i18n::tf(Msg::DeleteForAll, &[("name", name)]),
            ),
            Ask::DeleteChannel(_) => (
                Msg::ChannelDelete,
                i18n::tf(Msg::DeleteForAll, &[("name", name)]),
            ),
            Ask::DeleteCategory(_) => (
                Msg::CategoryDelete,
                format!("{}: {name}?", t(Msg::CategoryDelete)),
            ),
        };
        row()
            .child(line(question, YELLOW))
            .child(self.small("server-yes".into(), label, name, cx, |v, cx| {
                v.act(|s| s.answer_server(), cx)
            }))
            .child(self.small(
                "server-no".into(),
                Msg::ModerationCancel,
                "",
                cx,
                |v, cx| {
                    v.state.ask_server(None);
                    cx.notify();
                },
            ))
    }

    /// One's own name and words, and who sees and reaches one.
    pub(crate) fn profile_panel(&self, cx: &Context<Self>) -> AnyElement {
        type Choices = &'static [(&'static str, Msg)];
        type Choose = fn(&mut AppState, &str) -> Vec<Command>;
        let picture = self.state.me.as_ref().and_then(|me| me.avatar_url.as_ref());
        let mut view = panel("profile-panel", Msg::Profile).child(self.picture_part(
            "own",
            "",
            picture,
            cx,
            AppState::own_picture,
        ));
        if let Some(form) = crate::forms::profile(i18n::locale(), &self.state) {
            view = view.child(self.form_view(&form, cx));
        }
        let groups: [(Msg, Choices, &str, Choose); 2] = [
            (
                Msg::PresenceStatus,
                &PRESENCES,
                self.state.own_presence(),
                AppState::choose_presence,
            ),
            (
                Msg::DmFrom,
                &DM_FROM,
                self.state.own_dm_from(),
                AppState::choose_dm_from,
            ),
        ];
        let choice = |key: String, label: &str, name: String, on: bool| {
            let look = div()
                .px_2()
                .rounded(px(4.))
                .bg(theme::rgb(if on { theme::CHOSEN } else { theme::BUTTON }))
                .child(label.to_string());
            (look, Press::new(key, name).on(on))
        };
        for (title, choices, now, choose) in groups {
            let mut buttons = row();
            for &(value, label) in choices {
                let name = format!("{}: {}", t(title), t(label));
                let (look, press) =
                    choice(format!("profile-{value}"), t(label), name, value == now);
                buttons = buttons.child(self.press(look, press, cx, move |v, _, cx| {
                    v.act(|s| choose(s, value), cx)
                }));
            }
            view = view.child(heading(t(title))).child(buttons);
        }
        let label = t(Msg::ProfileHidden);
        let hidden = self.state.own_presence_hidden();
        let (look, press) = choice("profile-hidden".into(), label, label.into(), hidden);
        let hide = self.press(look, press, cx, |v, _, cx| {
            v.act(|s| s.toggle_presence_hidden(), cx)
        });
        let themes = [(None, "system", Msg::ThemeSystem)]
            .into_iter()
            .chain(Theme::ALL.map(|(theme, key, label)| (Some(theme), key, label)));
        let mut colours = row();
        for (theme, key, label) in themes {
            let on = theme::choice() == theme;
            let name = format!("{}: {}", t(Msg::Theme), t(label));
            let (look, press) = choice(format!("theme-{key}"), t(label), name, on);
            colours = colours.child(self.press(look, press, cx, move |v, _, cx| {
                v.state.choose_theme(theme);
                theme::apply(cx);
            }));
        }
        view.child(row().pt_2().child(hide))
            .child(heading(t(Msg::Theme)))
            .child(colours)
            .into_any_element()
    }

    pub(crate) fn save_profile(&mut self, cx: &mut Context<Self>) {
        let [name, bio, pronouns, _] =
            (self.profile_fields.each_ref()).map(|field| field.read(cx).text().to_string());
        self.act(|s| s.save_profile(&name, &bio, &pronouns), cx);
        cx.notify();
    }

    pub(crate) fn save_status_text(&mut self, cx: &mut Context<Self>) {
        let text = self.profile_fields[3].read(cx).text().to_string();
        self.act(|s| s.save_status_text(&text), cx);
        cx.notify();
    }

    pub(crate) fn fill_now(&mut self, cx: &mut Context<Self>) {
        self.clear_used_fields(cx);
        cx.notify();
    }

    /// The field is emptied now: later it would take what was typed meanwhile.
    pub(crate) fn write_server(&mut self, writing: Option<Writing>, cx: &mut Context<Self>) {
        self.state.write_server(writing);
        self.fill_now(cx);
    }

    pub(crate) fn submit_server(&mut self, cx: &mut Context<Self>) {
        let text = self.server_field.read(cx).text().to_string();
        let topic = self.topic_field.read(cx).text().to_string();
        self.act(|s| s.submit_server(&text, &topic), cx);
        cx.notify();
    }

    pub(crate) fn submit_poll(&mut self, cx: &mut Context<Self>) {
        let [question, options] =
            (self.poll_fields.each_ref()).map(|field| field.read(cx).text().to_string());
        self.act(|s| s.create_poll(&question, &options), cx);
        cx.notify();
    }

    /// A page up or down in what the middle of the window shows.
    pub(crate) fn scroll_main(&mut self, by: f32, cx: &mut Context<Self>) {
        if self.state.forum_channel().is_some() {
            let scroll = &self.forum_scroll;
            let mut at = scroll.offset();
            at.y = (at.y - px(by)).clamp(-scroll.max_offset().height, px(0.));
            scroll.set_offset(at);
        } else {
            self.list_state.scroll_by(px(by));
        }
        cx.notify();
    }

    pub(crate) fn submit_post(&mut self, cx: &mut Context<Self>) {
        let [title, text, tags] =
            (self.post_fields.each_ref()).map(|field| field.read(cx).text().to_string());
        self.act(|s| s.create_post(&title, &text, &tags), cx);
        cx.notify();
    }

    pub(crate) fn submit_forum_search(&mut self, cx: &mut Context<Self>) {
        let text = self.forum_search.read(cx).text().to_string();
        self.act(|s| s.search_forum(&text), cx);
        cx.notify();
    }

    /// What was written was sent, or belongs to another channel or account.
    pub(crate) fn clear_used_fields(&mut self, cx: &mut Context<Self>) {
        let social = &mut self.state.social;
        if std::mem::take(&mut social.polls.clear_fields) {
            for field in &self.poll_fields {
                field.update(cx, |f, cx| f.set_text("", cx));
            }
        }
        if std::mem::take(&mut social.later.clear_fields) {
            self.later_fields[0].update(cx, |f, cx| f.set_text("", cx));
            self.set_later_time(QUARTER_MS, cx);
        }
        if let Some([name, topic]) = self.state.social.servers.fill.take() {
            self.server_field.update(cx, |f, cx| f.set_text(&name, cx));
            self.topic_field.update(cx, |f, cx| f.set_text(&topic, cx));
        }
        if let Some(texts) = self.state.social.events.fill.take() {
            for (field, text) in self.event_fields.iter().zip(texts) {
                field.update(cx, |f, cx| f.set_text(&text, cx));
            }
            self.event_guest.update(cx, |f, cx| f.set_text("", cx));
        }
        if std::mem::take(&mut self.state.social.security.clear_fields) {
            for field in &self.security_fields {
                field.update(cx, |f, cx| f.clear_submitted_text(cx));
            }
        }
        if std::mem::take(&mut self.state.social.bots.clear_fields) {
            for field in &self.bot_fields {
                field.update(cx, |f, cx| f.clear_submitted_text(cx));
            }
        }
        if let Some([name, address]) = self.state.social.bots.fill.take() {
            self.bot_fields[0].update(cx, |f, cx| f.set_text(&name, cx));
            self.bot_fields[2].update(cx, |f, cx| f.set_text(&address, cx));
        }
        if let Some(name) = self.state.social.assets.fill.take() {
            self.asset_name.update(cx, |f, cx| f.set_text(&name, cx));
        }
        if let Some(texts) = self.state.social.profile.fill.take() {
            for (field, text) in self.profile_fields.iter().zip(texts) {
                field.update(cx, |f, cx| f.set_text(&text, cx));
            }
        }
        self.clear_forum_fields(cx);
    }

    /// Another forum is open, or the post was created.
    fn clear_forum_fields(&mut self, cx: &mut Context<Self>) {
        let forum = &mut self.state.social.forum;
        let clear = std::mem::take(&mut forum.clear_fields);
        let texts = forum.fill.take().or(clear.then(Default::default));
        for (field, text) in self.post_fields.iter().zip(texts.into_iter().flatten()) {
            field.update(cx, |f, cx| f.set_text(&text, cx));
        }
        if !clear {
            return;
        }
        self.forum_scroll.set_offset(gpui::Point::default());
        if self.state.social.forum.query.search.is_empty() {
            self.forum_search.update(cx, |f, cx| f.set_text("", cx));
        }
    }

    pub(crate) fn submit_friend(&mut self, cx: &mut Context<Self>) {
        let name = self.friend_name.read(cx).text().to_string();
        self.act(|s| s.request_friend(&name), cx);
        cx.notify();
    }
}
