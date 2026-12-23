//! The panels: friends, pinned messages, saved messages, polls, messages sent later.

use gpui::{AnyElement, Context, FontWeight, IntoElement, div, prelude::*, px, rgb};

use bridge_net::{ForumSort, Poll, PostFlag, SavedItem, ScheduledMessage, Thread, User};

use super::polls::{can_vote, is_closed};
use super::{ChannelKind, Confirm, FriendChange, Listing, Writing};
use crate::i18n::{self, Msg, t};
use crate::press::Press;
use crate::ui::{ClientView, now_ms};

type Run = Box<dyn Fn(&mut ClientView, &mut Context<ClientView>)>;

const GREY: u32 = 0x949ba4;
const YELLOW: u32 = 0xf0b232;
const RED: u32 = 0xf23f43;
const HOUR_MS: i64 = 3_600_000;
const QUARTER_MS: i64 = HOUR_MS / 4;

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

    /// A small button that is on or off.
    fn chip(
        &self,
        key: String,
        label: &str,
        on: bool,
        cx: &Context<Self>,
        run: impl Fn(&mut Self, &mut Context<Self>) + 'static,
    ) -> AnyElement {
        let look = div()
            .px_2()
            .rounded(px(4.))
            .bg(rgb(if on { 0x5865f2 } else { 0x404249 }))
            .child(label.to_string());
        let press = Press::new(key, label).on(on);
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
            .bg(rgb(0x2b2d31))
            .child(open)
            .children(can_manage.then(|| {
                row()
                    .child(flag("pin", pin, PostFlag::Pinned, !post.pinned))
                    .child(flag("lock", lock, PostFlag::Locked, !post.locked))
            }))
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
            |v, _, cx| v.act(|s| s.open_polls(), cx),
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
            .bg(rgb(0x232428))
            .child(title)
            .children(options)
            .children(fixed.then(|| line(t(Msg::PollVoteFixed), GREY)))
            .child(actions)
            .into_any_element()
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
        row()
            .child(div().flex_1().child(about.clone()))
            .child(
                self.small(key, Msg::ModerationCancel, &about, cx, move |v, cx| {
                    v.act(|s| s.cancel_later(&id, now_ms() as i64), cx)
                }),
            )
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
        let mut actions = row().child(self.small(
            "server-invite".into(),
            Msg::InvitePeople,
            name,
            cx,
            |v, cx| v.act(|s| s.invite_people(), cx),
        ));
        if self.state.may_create_channels() && servers.writing.is_none() {
            let text = Writing::Channel(ChannelKind::Text);
            actions = actions.child(write("channel-new", Msg::ChannelCreate, text));
        }
        if servers.leaving.is_some() {
            actions = actions
                .child(format!("{}: {name}?", t(Msg::ServerLeave)))
                .child(self.small(
                    "server-leave-yes".into(),
                    Msg::ServerLeave,
                    name,
                    cx,
                    |v, cx| v.act(|s| s.leave_server(), cx),
                ))
                .child(self.small(
                    "server-leave-no".into(),
                    Msg::ModerationCancel,
                    "",
                    cx,
                    |v, cx| {
                        v.state.ask_leave_server(false);
                        cx.notify();
                    },
                ));
        } else if self.state.may_leave_server() {
            let about = format!("{name}…");
            let ask = self.small(
                "server-leave".into(),
                Msg::ServerLeave,
                &about,
                cx,
                |v, cx| {
                    v.state.ask_leave_server(true);
                    cx.notify();
                },
            );
            actions = actions.child(ask);
        }
        view = view.child(heading(name.clone())).child(actions);
        if let Some(link) = self.state.invite_link() {
            let copy = link.to_string();
            view = view.child(line(link, 0xf2f3f5)).child(self.small(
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

    /// The field is emptied now: later it would take what was typed meanwhile.
    pub(crate) fn write_server(&mut self, writing: Option<Writing>, cx: &mut Context<Self>) {
        self.state.write_server(writing);
        self.clear_used_fields(cx);
        cx.notify();
    }

    pub(crate) fn submit_server(&mut self, cx: &mut Context<Self>) {
        let text = self.server_field.read(cx).text().to_string();
        self.act(|s| s.submit_server(&text), cx);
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
        if std::mem::take(&mut self.state.social.servers.clear_field) {
            self.server_field.update(cx, |f, cx| f.set_text("", cx));
        }
        self.clear_forum_fields(cx);
    }

    /// Another forum is open, or the post was created.
    fn clear_forum_fields(&mut self, cx: &mut Context<Self>) {
        if !std::mem::take(&mut self.state.social.forum.clear_fields) {
            return;
        }
        for field in &self.post_fields {
            field.update(cx, |f, cx| f.set_text("", cx));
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
