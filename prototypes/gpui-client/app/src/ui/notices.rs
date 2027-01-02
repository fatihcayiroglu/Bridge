//! What waits for the person, and what they want to be told about.

use gpui::{AnyElement, Div};

use super::manage::{failed, page};
use super::*;
use crate::icons::icon;
use crate::kit::{Look, card, quiet as small_words, strong};
use crate::messaging::Face;
use crate::notifications::{Notice, WATCH_WORDS};
use crate::social::view::{line, row};

/// What the list can be narrowed to, as the server names it.
const KINDS: [(&str, Msg); 6] = [
    ("all", Msg::NoticesAll),
    ("mentions", Msg::NoticesMentions),
    ("replies", Msg::NoticesReplies),
    ("dms", Msg::NoticesPrivate),
    ("watches", Msg::WatchWords),
    ("reminders", Msg::NoticesReminders),
];
const HOUR: f64 = 3_600_000.;
/// For how long something can be kept silent.
const SILENT_HOURS: [u32; 3] = [1, 8, 24];

/// What is wanted of a channel or of a server.
#[derive(Clone)]
struct Wish {
    key: &'static str,
    title: String,
    level: String,
    until: Option<f64>,
    channel: Option<String>,
}

impl Wish {
    /// The silence may be over already.
    fn level(&self, now: f64) -> &str {
        let over = self.until.is_some_and(|until| until > 0. && until <= now);
        match (self.level.as_str(), self.channel.is_some()) {
            ("mute", in_channel) if over => ["all", "default"][usize::from(in_channel)],
            ("default" | "", false) => "all",
            ("", true) => "default",
            (level, _) => level,
        }
    }

    fn set(&self, state: &mut AppState, level: &str, until: Option<f64>) -> Vec<Command> {
        let until = until.map(|at| at as u64);
        match &self.channel {
            Some(channel) => state.put_channel_pref(channel, level, until),
            None => {
                let server = state.selected_server.clone().unwrap_or_default();
                state.put_server_pref(&server, level, until)
            }
        }
    }
}

/// `12:40` today, otherwise the day.
fn moment(ms: f64) -> String {
    let at = chrono::DateTime::from_timestamp_millis(ms as i64).unwrap_or_default();
    let here = at.with_timezone(&chrono::Local);
    if here.date_naive() == chrono::Local::now().date_naive() {
        here.format("%H:%M").to_string()
    } else {
        message::day_name(here.date_naive())
    }
}

/// What happened, and where.
fn told(notice: &Notice) -> (String, String) {
    let name = notice.sender.as_ref().map(|s| s.display_name.trim());
    let name = name.filter(|name| !name.is_empty());
    let name = name.unwrap_or(i18n::t(Msg::UnknownUser));
    let what = match notice.kind.as_str() {
        "mention" => Msg::AlertMention,
        "reply" => Msg::AlertReply,
        "watch" => Msg::AlertWatchWord,
        "reminder" => Msg::ReminderItem,
        _ => Msg::AlertMessage,
    };
    let place = match &notice.destination {
        InboxDestination::Channel {
            channel, server, ..
        } => {
            let channel = channel.as_ref().map(|c| format!("#{}", c.name));
            let server = server.as_ref().map(|s| s.name.clone());
            let parts: Vec<_> = server.into_iter().chain(channel).collect();
            parts.join(" · ")
        }
        InboxDestination::Gdm { group, .. } => {
            group.as_ref().map(|g| g.name.clone()).unwrap_or_default()
        }
        _ => String::new(),
    };
    (i18n::tf(what, &[("name", name)]), place)
}

impl ClientView {
    pub(super) fn notifications_panel(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let notices = self.state.notifications.as_ref()?;
        let t = i18n::t;
        let wanted = notices.filter.as_deref().unwrap_or("all");
        let counts = &notices.counts;
        let count = |kind| match kind {
            "mentions" => counts.mentions,
            "replies" => counts.replies,
            "dms" => counts.dms,
            "watches" => counts.watches,
            "reminders" => counts.reminders,
            _ => counts.all,
        };
        // Where nothing waits there is nothing to choose.
        let worth = |kind| kind == "all" || kind == wanted || count(kind) > 0;
        let kinds = KINDS.into_iter().filter(|(kind, _)| worth(kind));
        let kinds = kinds.map(|(kind, name)| {
            let words = match count(kind) {
                0 => t(name).to_string(),
                n => format!("{} {n}", t(name)),
            };
            let on = kind == wanted;
            let press = Press::new(format!("notifications-{kind}"), words.clone()).on(on);
            self.press(kit::chip(words, on), press, cx, move |v, _, cx| {
                v.act(|s| s.load_inbox(kind), cx);
                cx.notify();
            })
        });
        let none = notices.items.is_empty();
        let state = if notices.error.is_some() {
            failed(Msg::Notifications, notices.error.as_ref())
        } else if none && notices.loading {
            Some(line(t(Msg::Loading), theme::MUTED))
        } else if none {
            let words = [Msg::NoticesNone, Msg::SearchNoResults][usize::from(counts.all > 0)];
            Some(kit::nothing(Icon::Bell, t(words), t(Msg::NoticesHint)).pt_8())
        } else {
            None
        };
        let all_read = (!none).then(|| {
            let name = t(Msg::NoticesReadAll);
            let press = Press::new("notifications-read-all", name);
            div().flex().child(
                self.press(kit::button(name, Look::Soft), press, cx, |v, _, cx| {
                    v.act(|s| s.mark_inbox_read_all(), cx);
                    cx.notify();
                }),
            )
        });
        let rows = notices.items.iter().enumerate();
        let rows = rows.map(|(ix, notice)| self.notice_row(ix, notice, cx));
        let rows: Vec<_> = rows.collect();
        let panel = page("notifications-panel")
            .child(row().children(kinds))
            .children(state)
            .children(all_read)
            .children(rows);
        Some(panel.into_any_element())
    }

    fn notice_row(&self, ix: usize, notice: &Notice, cx: &Context<Self>) -> Div {
        let (what, place) = told(notice);
        // The server writes the words of a reminder in one language.
        let preview = match notice.kind.as_str() {
            "reminder" => i18n::t(Msg::NoticesReminderAbout).to_string(),
            _ => notice.preview.clone().unwrap_or_default(),
        };
        let time = moment(notice.created_at);
        let sign = match &notice.sender {
            Some(sender) => self.face(&sender.display_name, Some(&Face::of_sender(sender)), 32.),
            None => div()
                .size(px(32.))
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .child(icon(Icon::Clock, 20., theme::rgb(theme::SIGN))),
        };
        let more = (notice.unread_count > 1)
            .then(|| kit::count(notice.unread_count as usize, theme::BADGE, theme::ON_BADGE));
        let head = div()
            .flex()
            .items_start()
            .gap_2()
            .child(
                strong(what.clone())
                    .flex_1()
                    .whitespace_normal()
                    .line_clamp(2),
            )
            .child(small_words(time.clone()).flex_none())
            .children(more);
        let words = div()
            .flex_1()
            .min_w_0()
            .child(head)
            .children((!place.is_empty()).then(|| small_words(place.clone()).truncate()))
            .children((!preview.is_empty()).then(|| div().line_clamp(2).child(preview.clone())));
        let look = div()
            .flex_1()
            .min_w_0()
            .p_2p5()
            .flex()
            .items_start()
            .gap_2p5()
            .rounded(kit::corner(kit::ROUND))
            .bg(theme::rgb(theme::RAISED))
            .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
            .child(sign)
            .child(words);
        let heard = [what.as_str(), &place, &preview, &time];
        let heard: Vec<_> = heard.into_iter().filter(|w| !w.is_empty()).collect();
        let press = Press::new(format!("notification-item-{ix}"), heard.join(", "));
        let to = notice.clone();
        let open = self.press(look, press, cx, move |v, _, cx| v.open_notice(&to, cx));
        let id = notice.id.clone();
        let read = Press::new(
            format!("notification-read-{ix}"),
            format!("{}: {what}", i18n::t(Msg::NoticesRead)),
        );
        let read = self.icon_button(read, Icon::Check, false, cx, move |v, _, cx| {
            v.act(|s| s.mark_inbox_read(&id), cx);
            cx.notify();
        });
        div()
            .flex_none()
            .flex()
            .items_center()
            .gap_1()
            .child(open)
            .child(read)
    }

    /// Go to what somebody is told about; they have seen it then.
    fn open_notice(&mut self, notice: &Notice, cx: &mut Context<Self>) {
        match &notice.destination {
            InboxDestination::Channel {
                message_id,
                channel_id,
                server_id,
                ..
            } => {
                if self.state.selected_server.as_ref() != Some(server_id) {
                    self.select_server(server_id, cx);
                }
                self.show_message(channel_id, message_id, cx);
            }
            InboxDestination::Dm { dm_id } => {
                self.select_conversation(ConvKey::Dm(dm_id.clone()), cx)
            }
            InboxDestination::Gdm { group_id, .. } => {
                self.select_conversation(ConvKey::Group(group_id.clone()), cx)
            }
            InboxDestination::Saved { .. } => {
                self.act(|s| s.mark_inbox_read(&notice.id), cx);
                if !self.state.is_panel_open(Panel::Saved) {
                    self.toggle_panel(Panel::Saved, cx);
                }
                return;
            }
            InboxDestination::Unknown => {}
        }
        self.act(|s| s.mark_inbox_read(&notice.id), cx);
        cx.notify();
    }

    /// Whether this computer says that something came.
    pub(super) fn notices_tick(&self, cx: &Context<Self>) -> impl IntoElement + use<> {
        let on = self.state.alerts.on();
        let label = i18n::t(Msg::SystemNotices);
        let press = Press::new("system-notices", label).on(on);
        self.press(kit::tick(label, on), press, cx, |v, _, cx| {
            v.state.toggle_alerts();
            cx.notify();
        })
    }

    /// Quiet hours of this computer (D10-23-02): no notice and no sound from one hour until another.
    pub(super) fn quiet_hours(&self, cx: &Context<Self>) -> gpui::Div {
        let quiet = self.state.alerts.quiet;
        let label = i18n::t(Msg::QuietHours);
        let press = Press::new("quiet-hours", label).on(quiet.is_some());
        let tick = self.press(kit::tick(label, quiet.is_some()), press, cx, |v, _, cx| {
            v.state.toggle_quiet_hours();
            cx.notify();
        });
        let mut part = div().flex().flex_col().gap_1().child(tick);
        if let Some((from, to)) = quiet {
            let step = |key: &'static str, words: &'static str, first: bool, later: bool| {
                let press = Press::new(key, words);
                self.press(
                    kit::button(if later { "+" } else { "−" }, kit::Look::Soft),
                    press,
                    cx,
                    move |v, _, cx| {
                        v.state.shift_quiet_hours(first, later);
                        cx.notify();
                    },
                )
            };
            let hour = |h: u8| format!("{h:02}:00");
            let row = div()
                .flex()
                .items_center()
                .gap_2()
                .child(i18n::t(Msg::QuietFrom))
                .child(step(
                    "quiet-from-earlier",
                    i18n::t(Msg::QuietFromEarlier),
                    true,
                    false,
                ))
                .child(hour(from))
                .child(step(
                    "quiet-from-later",
                    i18n::t(Msg::QuietFromLater),
                    true,
                    true,
                ))
                .child(i18n::t(Msg::QuietTo))
                .child(step(
                    "quiet-to-earlier",
                    i18n::t(Msg::QuietToEarlier),
                    false,
                    false,
                ))
                .child(hour(to))
                .child(step(
                    "quiet-to-later",
                    i18n::t(Msg::QuietToLater),
                    false,
                    true,
                ));
            let note = i18n::tf(
                Msg::QuietHoursNote,
                &[("from", &hour(from)), ("to", &hour(to))],
            );
            part = part.child(row).child(kit::quiet(note));
        }
        part
    }

    pub(super) fn notification_prefs_panel(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let notices = self.state.notifications.as_ref()?;
        let t = i18n::t;
        let system = self.notices_tick(cx);
        let state = match &notices.prefs_error {
            Some(_) => failed(Msg::NotificationSettings, notices.prefs_error.as_ref()),
            None => (notices.prefs_loading && notices.prefs.is_none())
                .then(|| line(t(Msg::Loading), theme::MUTED)),
        };
        let panel = page("notification-prefs-panel")
            .child(card().child(system).child(self.quiet_hours(cx)))
            .child(self.cues_card(cx))
            .children(state);
        let Some(prefs) = &notices.prefs else {
            return Some(panel.into_any_element());
        };
        let server = Wish {
            key: "server",
            title: t(Msg::NoticesServer).into(),
            level: prefs.server_level.clone(),
            until: prefs.server_mute_until,
            channel: None,
        };
        let channel = self.state.selected_channel.as_ref().map(|id| {
            let wish = prefs.channels.iter().find(|c| c.channel_id == *id);
            let name = self.state.channel(id).map(|c| c.name.as_str());
            Wish {
                key: "channel",
                title: i18n::tf(Msg::NoticesChannel, &[("name", name.unwrap_or_default())]),
                level: wish.map(|w| w.level.clone()).unwrap_or_default(),
                until: wish.and_then(|w| w.mute_until),
                channel: Some(id.clone()),
            }
        });
        let panel = panel
            .child(self.wish_card(server, cx))
            .children(channel.map(|wish| self.wish_card(wish, cx)))
            .child(self.watch_words_card(notices, &prefs.watch_words, cx));
        Some(panel.into_any_element())
    }

    /// The sounds of this computer (crate::cues): each one on or off and heard once, and whether a
    /// screen reader is told of each.
    fn cues_card(&self, cx: &Context<Self>) -> Div {
        let t = i18n::t;
        let rows = crate::cues::CueKind::ALL.into_iter().map(|kind| {
            let on = self.state.cues.sounds(kind);
            let label = t(kind.label());
            let press = Press::new(format!("cue-{}", kind.name()), label).on(on);
            let toggle = self.press(kit::tick(label, on), press, cx, move |v, _, cx| {
                v.state.toggle_cue(kind);
                cx.notify();
            });
            let words = t(Msg::SoundPlay);
            let press = Press::new(
                format!("cue-try-{}", kind.name()),
                format!("{words}: {label}"),
            );
            let sample = self.press(kit::chip(words, false), press, cx, move |v, _, cx| {
                let cmds = v.state.try_cue(kind);
                v.dispatch(cmds, cx);
            });
            row().child(toggle).child(sample)
        });
        let volume = self.state.cues.volume;
        let vol_label = t(Msg::SoundLoudness);
        let quieter = self.press(
            kit::chip("-", false),
            Press::new("cue-volume-down", format!("{vol_label}: -10%")),
            cx,
            |v, _, cx| {
                v.state.step_cue_volume(-10);
                cx.notify();
            },
        );
        let louder = self.press(
            kit::chip("+", false),
            Press::new("cue-volume-up", format!("{vol_label}: +10%")),
            cx,
            |v, _, cx| {
                v.state.step_cue_volume(10);
                cx.notify();
            },
        );
        let volume_row = row()
            .child(kit::quiet(format!("{vol_label}: {volume}%")))
            .child(quieter)
            .child(louder);
        let announce = self.state.cues.announce;
        let label = t(Msg::CueAnnounce);
        let press = Press::new("cue-announce", label).on(announce);
        let tell = self.press(kit::tick(label, announce), press, cx, |v, _, cx| {
            v.state.toggle_cue_announce();
            cx.notify();
        });
        card()
            .child(kit::title(t(Msg::CueTitle)))
            .child(volume_row)
            .children(rows)
            .child(tell)
    }

    fn wish_card(&self, wish: Wish, cx: &Context<Self>) -> Div {
        let t = i18n::t;
        let key = wish.key;
        let now = now_ms();
        let level = wish.level(now).to_string();
        let button = |name: String, words: String, on, level: &'static str, hours: Option<u32>| {
            let press = Press::new(name, format!("{}: {words}", wish.title)).on(on);
            let wish = wish.clone();
            self.press(kit::chip(words, on), press, cx, move |v, _, cx| {
                let until = hours.map(|hours| now_ms() + f64::from(hours) * HOUR);
                v.act(|s| wish.set(s, level, until), cx);
                cx.notify();
            })
        };
        let levels = [
            ("default", Msg::NoticesAsServer),
            ("all", Msg::NoticesEvery),
            ("mentions", Msg::NoticesOnlyMe),
            ("mute", Msg::NoticesSilent),
        ];
        let levels = levels.into_iter().skip(usize::from(key == "server"));
        let levels = levels.map(|(value, name)| {
            let on = value == level;
            button(
                format!("notify-{key}-{value}"),
                t(name).into(),
                on,
                value,
                None,
            )
        });
        let silence = (level == "mute").then(|| {
            let until = wish.until.filter(|until| *until > 0.);
            let hours = SILENT_HOURS.into_iter().map(|hours| {
                let words = i18n::tf(Msg::HoursN, &[("n", &hours.to_string())]);
                let name = format!("notify-{key}-hours-{hours}");
                button(name, words, false, "mute", Some(hours))
            });
            let until = until.map(|until| {
                let at = match until - now < 24. * HOUR {
                    true => date_of(until as i64),
                    false => moment(until),
                };
                small_words(i18n::tf(Msg::NoticesSilentUntil, &[("time", &at)]))
            });
            let forever = (until.is_none()).then(|| small_words(t(Msg::NoticesSilentForever)));
            div()
                .flex()
                .flex_col()
                .gap_1p5()
                .children(until)
                .children(forever)
                .child(
                    row()
                        .child(small_words(t(Msg::NoticesSilentFor)))
                        .children(hours),
                )
        });
        card()
            .child(kit::title(wish.title.clone()))
            .child(row().children(levels))
            .children(silence)
    }

    fn watch_words_card(
        &self,
        notices: &crate::notifications::Notifications,
        words: &[String],
        cx: &Context<Self>,
    ) -> Div {
        let t = i18n::t;
        let editing = notices.editing_watch_word_idx;
        let count = format!("{}/{WATCH_WORDS}", words.len());
        let chips = words.iter().enumerate().map(|(ix, word)| {
            let edit = Press::new(
                format!("watch-word-edit-{ix}"),
                format!("{}: {word}", t(Msg::EditWatchWord)),
            );
            let edit = edit.on(editing == Some(ix));
            let edit = self.press(
                div().px_1().child(word.clone()),
                edit,
                cx,
                move |v, window, cx| v.edit_watch_word(Some(ix), window, cx),
            );
            let remove = Press::new(
                format!("watch-word-remove-{ix}"),
                format!("{}: {word}", t(Msg::RemoveWatchWord)),
            );
            let remove = self
                .icon_button(remove, Icon::Close, false, cx, move |v, _, cx| {
                    v.act(|s| s.drop_watch_word(ix), cx);
                    cx.notify();
                })
                .size(px(22.));
            kit::plate(if editing == Some(ix) {
                Look::Primary
            } else {
                Look::Soft
            })
            .pl_1p5()
            .pr_0p5()
            .child(edit)
            .child(remove)
        });
        let save = t(if editing.is_some() {
            Msg::Save
        } else {
            Msg::Add
        });
        let save = self.press(
            kit::button(save, Look::Primary).min_h(px(34.)),
            Press::new("watch-words-add", save),
            cx,
            |v, _, cx| v.submit_watch_words(cx),
        );
        let cancel = editing.map(|_| {
            let name = t(Msg::ModerationCancel);
            self.press(
                kit::button(name, Look::Soft).min_h(px(34.)),
                Press::new("watch-word-cancel", name),
                cx,
                |v, window, cx| v.edit_watch_word(None, window, cx),
            )
        });
        let clear = (words.len() > 1 && editing.is_none()).then(|| {
            let name = t(Msg::ClearWatchWords);
            let press = Press::new("watch-words-clear", name);
            let look = kit::button(name, Look::Soft).text_color(theme::rgb(theme::BAD));
            div().flex().child(self.press(look, press, cx, |v, _, cx| {
                let server = v.state.selected_server.clone().unwrap_or_default();
                v.act(|s| s.put_watch_words(&server, vec![]).0, cx);
                cx.notify();
            }))
        });
        card()
            .child(
                div()
                    .flex()
                    .justify_between()
                    .child(strong(t(Msg::WatchWords)))
                    .child(small_words(count)),
            )
            .children((!words.is_empty()).then(|| row().children(chips)))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(self.apart(forms::Field::WatchWords).flex_1())
                    .child(save)
                    .children(cancel),
            )
            .children(clear)
    }

    /// Put a word into the field to change it, or stop that.
    fn edit_watch_word(&mut self, ix: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        let word = self.state.edit_watch_word(ix).unwrap_or_default();
        self.watch_words_text_field
            .update(cx, |f, cx| f.set_text(&word, cx));
        window.focus(&self.watch_words_text_field.focus_handle(cx));
        cx.notify();
    }

    pub(super) fn submit_watch_words(&mut self, cx: &mut Context<Self>) {
        let words = self.watch_words_text_field.read(cx).text().to_string();
        let commands = self.state.write_watch_words(&words);
        // What was refused stays to be corrected.
        if !commands.is_empty() {
            self.watch_words_text_field
                .update(cx, |f, cx| f.set_text("", cx));
        }
        self.dispatch(commands, cx);
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wish(level: &str, until: Option<f64>, channel: bool) -> Wish {
        Wish {
            key: "",
            title: String::new(),
            level: level.into(),
            until,
            channel: channel.then(String::new),
        }
    }

    #[test]
    fn a_silence_that_is_over_counts_no_more() {
        assert_eq!(wish("mute", None, false).level(5.), "mute");
        assert_eq!(wish("mute", Some(9.), false).level(5.), "mute");
        assert_eq!(wish("mute", Some(4.), false).level(5.), "all");
        assert_eq!(wish("mute", Some(4.), true).level(5.), "default");
        assert_eq!(wish("default", None, false).level(5.), "all");
        assert_eq!(wish("", None, true).level(5.), "default");
        assert_eq!(wish("mentions", None, true).level(5.), "mentions");
    }
}
