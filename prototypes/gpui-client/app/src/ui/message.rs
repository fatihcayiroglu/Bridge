//! A message as it is drawn: grouped with those before it, with its buttons near when the mouse or
//! the keyboard is on it, and everything else one can do in its menu.

use gpui::{AnyElement, relative};

use super::menu::{Item, Overlay};
use super::*;
use crate::appearance::{self, Dial, Pick};
use crate::icons::{Icon, icon};
use crate::kit;
use crate::messaging::{AttachmentState, RowMeta};
use crate::state::Row;

/// Between the edge and the words, besides the picture.
const INDENT: f32 = 26.;
/// Messages of one person closer than this stand together.
const TOGETHER_MS: f64 = 5. * 60_000.;

/// How a message stands to the one before it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct Place {
    /// The day, when it is the first of one.
    pub day: Option<String>,
    /// It goes on where the one before ended: no name, no picture.
    pub joined: bool,
    /// The next one does not go on here.
    pub last: bool,
    /// The first that was new when this was opened.
    pub fresh: bool,
}

/// How messages are drawn in one kind of place.
struct Manner {
    style: &'static str,
    shape: &'static str,
    times: &'static str,
    face: f32,
    gap: f32,
}

impl Manner {
    fn of(conversation: Option<&ConvKey>) -> Self {
        let own = match conversation {
            None => "same",
            Some(ConvKey::Dm(_)) => appearance::picked(Pick::DIRECT),
            Some(ConvKey::Group(_)) => appearance::picked(Pick::GROUPS),
        };
        let style = match own {
            "same" => appearance::picked(Pick::STYLE),
            own => own,
        };
        let shape = appearance::picked(Pick::SHAPE);
        let (face, gap) = (appearance::dial(Dial::AVATAR), appearance::dial(Dial::GAP));
        Manner {
            style,
            shape,
            times: appearance::picked(Pick::TIMES),
            face: match style {
                _ if shape == "none" => 0.,
                "minimal" => 0.,
                "compact" => face.min(20.),
                _ => face,
            },
            gap: match style {
                "compact" => gap * 0.3,
                "spacious" => gap * 1.8,
                _ => gap,
            },
        }
    }
}

fn day_of(ms: f64) -> chrono::NaiveDate {
    let at = chrono::DateTime::from_timestamp_millis(ms as i64).unwrap_or_default();
    at.with_timezone(&chrono::Local).date_naive()
}

pub(super) fn day_name(day: chrono::NaiveDate) -> String {
    let today = chrono::Local::now().date_naive();
    match (today - day).num_days() {
        0 => i18n::t(Msg::Today).into(),
        1 => i18n::t(Msg::Yesterday).into(),
        _ => date_name(day),
    }
}

/// The date in the order of the language.
pub(super) fn date_name(day: chrono::NaiveDate) -> String {
    let part = |form: &str| day.format(form).to_string();
    let parts = [part("%d"), part("%m"), part("%Y")];
    let [day, month, year] = &parts;
    let parts = [("day", day.as_str()), ("month", month), ("year", year)];
    i18n::tf(Msg::DayForm, &parts)
}

pub(super) fn place(log: &ChannelLog, ix: usize, fresh: Option<&str>) -> Place {
    let mut place = after(log, ix, fresh);
    place.last = ix + 1 >= log.rows.len() || !after(log, ix + 1, fresh).joined;
    place
}

fn after(log: &ChannelLog, ix: usize, fresh: Option<&str>) -> Place {
    let row = &log.rows[ix];
    let before = ix.checked_sub(1).map(|i| &log.rows[i]);
    // A message that is being sent may not have a time yet.
    let known = row.created_at > 0.;
    let day = day_of(row.created_at);
    let new_day = known && before.is_none_or(|b| b.created_at > 0. && day_of(b.created_at) != day);
    let fresh = fresh == Some(row.id.as_str());
    let whose = |r: &Row| {
        let meta = log.meta.get(&r.id);
        let id = meta.and_then(|m| m.author_id.clone());
        (id, r.author.clone(), meta.is_some_and(|m| m.automatic))
    };
    let joined = before.is_some_and(|b| {
        let near = !known || (row.created_at - b.created_at).abs() < TOGETHER_MS;
        // An answer begins anew, so that it is seen to be one.
        let answers = log.meta.get(&row.id).is_some_and(|m| m.quote.is_some());
        near && !answers && whose(b) == whose(row)
    });
    Place {
        day: new_day.then(|| day_name(day)),
        joined: joined && !new_day && !fresh,
        last: true,
        fresh,
    }
}

/// A line with a word on it.
fn divider(words: &str, line: theme::Paint, color: theme::Paint) -> gpui::Div {
    let half = || div().flex_1().h(px(1.)).bg(theme::rgb(line));
    div()
        .flex()
        .items_center()
        .gap_2()
        .px_4()
        .pt_3()
        .pb_1()
        .child(half())
        .child(
            div()
                .text_size(kit::text(kit::CAPTION))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(theme::rgb(color))
                .child(words.to_string()),
        )
        .child(half())
}

/// A small button that stands in a message for good.
fn inline(label: impl Into<SharedString>) -> gpui::Div {
    div()
        .flex()
        .items_center()
        .gap_1()
        .h(px(24.))
        .px_2()
        .rounded(px(12.))
        .bg(theme::rgb(theme::RAISED))
        .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
        .text_size(kit::text(kit::LABEL))
        .child(label.into())
}

impl ClientView {
    pub(super) fn row_element(
        &self,
        ix: usize,
        pane: Pane,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        let log = match pane {
            Pane::Main => self.state.current_log(),
            Pane::Thread => self.state.inbox.thread.as_ref().map(|p| &p.log),
        };
        let Some((log, row)) = log.and_then(|l| Some((l, l.rows.get(ix)?))) else {
            return div().into_any_element();
        };
        let meta = log.meta.get(&row.id);
        let main = pane == Pane::Main;
        let place = place(log, ix, self.fresh_row(pane));
        let automatic = meta.is_some_and(|m| m.automatic);
        let at = (row.created_at > 0.0).then(|| hour_of(row.created_at as i64));
        let small = |words: String| {
            div()
                .text_size(kit::text(kit::CAPTION))
                .text_color(theme::rgb(theme::MUTED))
                .child(words)
        };
        let edited = meta.is_some_and(|m| m.edited);
        let edited = edited.then(|| small(i18n::t(Msg::Edited).to_string()));
        let menu = Overlay::Row {
            in_thread: !main,
            id: row.id.clone(),
        };
        let open = self.shell.overlay.as_ref() == Some(&menu);
        let here = self.on_row(!main, &row.id) || open;
        let manner = Manner::of(self.state.inbox.selected.as_ref().filter(|_| main));
        let (style, bubbles) = (manner.style, manner.style == "bubbles");
        let own = bubbles && self.state.is_own(&row.id);
        let hour = |words: String| {
            let size = appearance::dial(Dial::TIME);
            small(words).flex_none().text_size(kit::text(size))
        };
        let beside = at.clone().filter(|_| manner.times == "beside");
        let near = at.clone().filter(|_| manner.times == "hover");
        let near = near.map(|at| {
            hour(at)
                .when(!here, |d| d.invisible())
                .group_hover("message", |d| d.visible())
        });
        let name = div()
            .flex()
            .flex_none()
            .items_center()
            .gap_2()
            .child(
                kit::headline(div())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(theme::rgb(theme::STRONG))
                    .child(row.author.clone()),
            )
            .when(automatic, |d| {
                d.child(
                    div()
                        .px_1()
                        .rounded(px(4.))
                        .bg(theme::rgb(theme::CHOSEN))
                        .text_size(kit::text(kit::TINY))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(i18n::t(Msg::BotBadge)),
                )
            })
            .children(beside.clone().map(hour))
            .children(near);
        let indent = match (style, manner.face > 0.) {
            // One's own bubbles stand on the other side.
            _ if own => 0.,
            ("compact", true) => manner.face + 18.,
            (_, true) => manner.face + INDENT,
            _ => 16.,
        };
        let gutter = div().w(px(indent)).flex_none().flex().justify_center();
        let gutter = if manner.face == 0. || own {
            gutter
        } else if place.joined {
            // The hour is near without filling every line with it.
            let known = at.as_deref().and_then(|at| at.split(' ').next_back());
            let known = known.filter(|_| manner.times == "beside" && manner.face > 25.);
            gutter.children(known.map(|known| {
                hour(known.to_string())
                    .pt(px(3.))
                    .when(!here, |d| d.invisible())
                    .group_hover("message", |d| d.visible())
            }))
        } else {
            let face = self.face_as(
                &row.author,
                meta.map(|m| &m.face),
                manner.face,
                manner.shape,
            );
            gutter.pt(px(2.)).child(face)
        };
        let compact = style == "compact";
        let body = div()
            .min_w_0()
            .flex()
            .map(|d| match compact {
                true => d.flex_wrap().gap_x_2(),
                false => d.flex_col().gap(px(2.)),
            })
            .when(!place.joined && !own, |d| d.child(name))
            .children(self.quote(row, meta, main, cx))
            .when(!row.content.is_empty(), |d| {
                d.child(
                    div()
                        .min_w_0()
                        .max_w_full()
                        .flex()
                        .flex_wrap()
                        .items_end()
                        .gap_1()
                        .child(self.words(row).max_w_full())
                        .children(edited),
                )
            })
            .children(self.enclosed(row, meta, main, cx))
            .children(self.under(row, meta, main, cx))
            // One's own bubble has no name for the time to stand next to.
            .children(
                beside
                    .filter(|_| own && place.last)
                    .map(|at| div().flex().justify_end().child(hour(at))),
            );
        let round = px(appearance::dial(Dial::BUBBLE));
        let body = if bubbles {
            let ground = if own {
                theme::OWN_BUBBLE
            } else {
                theme::BUBBLE
            };
            let bubble = body
                .px_3()
                .py_1p5()
                .max_w(relative(0.78))
                .rounded(round)
                .bg(theme::rgb(ground));
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .when(own, |d| d.justify_end())
                .child(bubble)
        } else {
            body.flex_1()
        };
        let right = at.filter(|_| manner.times == "right").map(|at| {
            let short = at.split(' ').next_back().unwrap_or_default().to_string();
            hour(short).pt(px(3.)).pl_2()
        });
        let always = appearance::picked(Pick::TOOLS) == "always";
        let tools = self.tools(row, meta, main, cx).map(|tools| {
            if always {
                return tools.flex_none().ml_2();
            }
            tools
                .absolute()
                .right(px(16.))
                // Over the line with the name, whose right end is free, and not over the words of
                // the message above.
                .top(px(if place.joined || kit::original() {
                    -14.
                } else {
                    -manner.gap.min(8.)
                }))
                .when(!here, |d| d.invisible())
                .group_hover("message", |d| d.visible())
        });
        let track = if main {
            a11y::message_id(ix)
        } else {
            a11y::thread_message_id(ix)
        };
        let rid = row.id.clone();
        let line = div()
            .group("message")
            .relative()
            .flex()
            .items_start()
            .pr_4()
            .py(px(if place.joined { 1. } else { 3. }))
            .when(style == "cards", |d| {
                let round = kit::corner(kit::CARD);
                d.mx_4()
                    .bg(theme::rgb(theme::RAISED))
                    .when(!place.joined, |d| d.rounded_t(round).pt_2())
                    .when(place.last, |d| d.rounded_b(round).pb_2())
            })
            .when(here, |d| d.bg(theme::rgb(theme::HERE)))
            .when(self.state.shown.as_ref() == Some(&row.id), |d| {
                // Stands out without hiding a mention or a link in it.
                let mut ground = theme::rgb(theme::CHOSEN);
                ground.a = 0.3;
                d.bg(ground)
            })
            .when(!bubbles, |d| d.hover(|d| d.bg(theme::rgb(theme::HERE))))
            .text_size(kit::text(kit::WORDS))
            .child(gutter)
            .child(body)
            .children(right)
            .children(tools)
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |v, e: &gpui::MouseDownEvent, w, cx| {
                    let id = rid.clone();
                    let menu = Overlay::Row {
                        in_thread: !main,
                        id,
                    };
                    v.open_menu(menu, w, cx);
                    // It opens to the right of the mouse and not of the button.
                    let room = gpui::size(px(250.), px(0.));
                    v.shell.overlay_from = gpui::Bounds::new(e.position, room);
                }),
            )
            .child(a11y::track(track, &self.bounds));
        div()
            .when(!place.joined, |d| d.pt(px(manner.gap)))
            .children((place.day.as_ref()).map(|day| divider(day, theme::LINE, theme::MUTED)))
            .children(
                (place.fresh).then(|| divider(i18n::t(Msg::NewMessages), theme::BAD, theme::BAD)),
            )
            .child(line)
            // The last one does not stick to the composer.
            .when(ix + 1 == log.rows.len(), |d| d.pb_3())
            .into_any_element()
    }

    /// The message this one answers: whose it was, how it began, and the way there.
    fn quote(
        &self,
        row: &Row,
        meta: Option<&RowMeta>,
        main: bool,
        cx: &Context<Self>,
    ) -> Option<AnyElement> {
        let quote = meta?.quote.as_ref()?;
        let words = match (quote.gone, quote.words.as_str()) {
            (true, _) => i18n::t(Msg::QuoteGone),
            (_, "") => i18n::t(Msg::QuoteFile),
            (_, words) => words,
        };
        let look = div()
            .max_w_full()
            .flex()
            .items_center()
            .gap_1p5()
            .pr_2()
            .py_0p5()
            .rounded(kit::corner(kit::SMALL))
            .text_size(kit::text(kit::LABEL))
            .text_color(theme::rgb(theme::MUTED))
            .child(
                div()
                    .flex_none()
                    .w(px(3.))
                    .h(px(16.))
                    .rounded(px(2.))
                    .bg(theme::rgb(theme::CHOSEN_EDGE)),
            )
            .when(!quote.gone, |d| {
                d.hover(|d| d.bg(theme::rgb(theme::BUTTON))).child(
                    div()
                        .flex_none()
                        .max_w(px(160.))
                        .truncate()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(theme::rgb(theme::TEXT))
                        .child(quote.name.clone()),
                )
            })
            .child(div().min_w_0().truncate().child(words.to_string()));
        let line = div().max_w_full().flex();
        if quote.gone || !main {
            return Some(line.child(look).into_any_element());
        }
        let name = [("name", quote.name.as_str()), ("words", words)];
        let press = Press::new(format!("quote-{}", row.id), i18n::tf(Msg::QuoteOf, &name));
        let id = quote.id.clone();
        let look = self.press(look, press.of_row(!main, &row.id), cx, move |v, _, cx| {
            if let Some(channel) = v.state.selected_channel.clone() {
                v.show_message(&channel, &id, cx)
            }
        });
        Some(line.child(look.min_w_0()).into_any_element())
    }

    /// The first message that was new, in this list.
    pub(super) fn fresh_row(&self, pane: Pane) -> Option<&str> {
        let fresh = self.fresh.as_ref().filter(|_| pane == Pane::Main)?;
        (fresh.key == self.main_list.key).then_some(fresh.row.as_deref()?)
    }

    /// The text, with the names of whoever it mentions.
    fn words(&self, row: &Row) -> gpui::Div {
        let color = match &row.delivery {
            Delivery::Sent => theme::TEXT,
            Delivery::Sending { .. } => theme::MUTED,
            Delivery::Failed { .. } => theme::BAD,
        };
        let me = self.state.me.as_ref();
        let me = mentions::Me {
            id: me.map(|u| u.id.as_str()).unwrap_or(""),
            username: me.map(|u| u.username.as_str()).unwrap_or(""),
        };
        let names = &self.state.inbox.names;
        let parts = mentions::segments(&row.content, &me, &|id: &str| names.get(id).cloned());
        // Right-to-left messages are right-aligned; the order of the letters is the text system's.
        let worn = appearance::worn();
        div()
            .min_w_0()
            .flex()
            .flex_wrap()
            .line_height(relative(worn.dial(Dial::LINES) / 100.))
            .font_weight(FontWeight(worn.dial(Dial::WEIGHT)))
            .when_some(worn.fonts[1].clone(), |d, font| d.font_family(font))
            .text_color(theme::rgb(color))
            .when(i18n::is_rtl(&row.content), |d| d.justify_end())
            .children(parts.into_iter().map(|part| {
                match part {
                    Segment::Text(t) => styled(&t),
                    Segment::Mention { label, me } => div()
                        .px_0p5()
                        .rounded(px(3.))
                        .bg(theme::rgb(if me { theme::FOR_ME } else { theme::MARKED }))
                        .text_color(theme::rgb(if me { theme::WARN } else { theme::MENTION }))
                        .child(label),
                }
            }))
    }

    /// Voice, sticker, picture or file.
    fn enclosed(
        &self,
        row: &Row,
        meta: Option<&RowMeta>,
        main: bool,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let Some(meta) = meta else {
            return vec![];
        };
        let mut parts = vec![];
        if let Some(file) = &meta.attachment {
            if file.is_sound() {
                parts.push(self.note_player(row, meta, !main, cx).into_any_element());
            }
            let picture = self.message_picture(&file.url, (420., IMAGE_MAX_H));
            let state = match self.state.inbox.attachments.get(&file.url) {
                Some(AttachmentState::Loading) => Some(i18n::t(Msg::Loading).to_string()),
                Some(AttachmentState::Failed(e)) => {
                    Some(i18n::tf(Msg::AttachmentPreviewFailed, &[("error", e)]))
                }
                _ => None,
            };
            let rid = row.id.clone();
            let save = Press::new(format!("save-{}", row.id), i18n::t(Msg::Download));
            let save = self
                .icon_button(
                    save.of_row(!main, &row.id),
                    Icon::Download,
                    false,
                    cx,
                    move |v, _, cx| v.act(|s| s.save_attachment(&rid), cx),
                )
                .size(px(28.));
            let card = div()
                .flex()
                .items_center()
                .gap_2()
                .max_w(px(420.))
                .px_2()
                .py_1()
                .rounded(kit::corner(kit::ROUND))
                .bg(theme::rgb(theme::RAISED))
                .child(icon(Icon::Attach, 18., theme::rgb(theme::MUTED)))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(
                            div()
                                .truncate()
                                .text_size(kit::text(kit::NOTE))
                                .child(file.file_name.clone()),
                        )
                        .children(state.map(|state| {
                            div()
                                .text_size(kit::text(kit::CAPTION))
                                .text_color(theme::rgb(theme::MUTED))
                                .child(state)
                        })),
                )
                .child(save);
            let part = div().flex().flex_col().items_start().gap_1().py_1();
            parts.push(part.children(picture).child(card).into_any_element());
        }
        if let Some(sticker) = &meta.sticker {
            let picture = self.message_picture(&sticker.url, (STICKER, STICKER));
            let name = i18n::tf(Msg::StickerNamed, &[("name", &sticker.name)]);
            let part = div()
                .flex()
                .when(picture.is_none(), |d| d.child(name))
                .children(picture);
            parts.push(part.into_any_element());
        }
        parts
    }

    /// A picture with the size it is shown in. One that had to go keeps its place until it is back.
    fn message_picture(&self, url: &str, most: (f32, f32)) -> Option<AnyElement> {
        let (wide, tall) = self.images.size(url)?;
        let scale = (most.0 / wide).min(most.1 / tall).min(1.);
        let (wide, tall) = (px(wide * scale), px(tall * scale));
        let round = kit::corner(kit::ROUND);
        Some(match self.images.get(url) {
            Some(picture) => img(picture)
                .w(wide)
                .h(tall)
                .rounded(round)
                .into_any_element(),
            None => {
                let ground = theme::rgb(theme::RAISED);
                let place = div().w(wide).h(tall).rounded(round).bg(ground);
                place.into_any_element()
            }
        })
    }

    /// What was added to the message, and what became of sending it.
    fn under(
        &self,
        row: &Row,
        meta: Option<&RowMeta>,
        main: bool,
        cx: &Context<Self>,
    ) -> Option<gpui::Div> {
        let mut parts: Vec<AnyElement> = vec![];
        let press = |key: String, name: String| Press::new(key, name).of_row(!main, &row.id);
        let sent = row.delivery == Delivery::Sent;
        let in_conv = self.state.inbox.selected.is_some();
        if sent && let Some(meta) = meta {
            let me = self.state.me.as_ref().map(|u| u.id.as_str()).unwrap_or("");
            for (emoji, users) in &meta.reactions {
                let mine = users.iter().any(|id| id == me);
                let (rid, e) = (row.id.clone(), emoji.clone());
                let name = format!("{emoji} {}", users.len());
                let look = inline(name.clone()).when(mine, |d| d.bg(theme::rgb(theme::MARKED)));
                let press = press(format!("react-{}-{emoji}", row.id), name).on(mine);
                let button = self.press(look, press, cx, move |v, _, cx| {
                    v.act(|s| s.toggle_reaction(&rid, &e, now_ms()), cx)
                });
                parts.push(button.into_any_element());
            }
            if main && !in_conv && meta.thread_count > 0 {
                let rid = row.id.clone();
                let n = meta.thread_count.to_string();
                let name = i18n::tf(Msg::ReplyCount, &[("n", &n)]);
                let look = inline(name.clone())
                    .text_color(theme::rgb(theme::MENTION))
                    .child(icon(Icon::Right, 12., theme::rgb(theme::MENTION)));
                let press = press(format!("replies-{}", row.id), name);
                let button = self.press(look, press, cx, move |v, _, cx| {
                    v.act(|s| s.open_thread(&rid), cx)
                });
                parts.push(button.into_any_element());
            }
        }
        let note = |words: String, color| {
            div()
                .text_size(kit::text(kit::LABEL))
                .text_color(theme::rgb(color))
                .child(words)
        };
        match &row.delivery {
            Delivery::Sent => {}
            Delivery::Sending { .. } => {
                let words = i18n::t(Msg::DeliverySending).to_string();
                parts.push(note(words, theme::MUTED).into_any_element());
            }
            Delivery::Failed { ack_id, error } => {
                let words = i18n::tf(Msg::DeliveryFailedWithError, &[("error", error)]);
                let sign = icon(Icon::Warning, 14., theme::rgb(theme::BAD));
                parts.push(sign.into_any_element());
                parts.push(note(words, theme::BAD).into_any_element());
                let ack = ack_id.clone();
                let elsewhere = in_conv || !main;
                let name = i18n::t(Msg::Retry).to_string();
                let again = self.press(
                    inline(name.clone()),
                    press(format!("retry-{}", row.id), name),
                    cx,
                    move |v, _, cx| {
                        v.act(
                            |s| {
                                if elsewhere {
                                    s.retry_messaging(&ack)
                                } else {
                                    s.retry(&ack)
                                }
                            },
                            cx,
                        )
                    },
                );
                parts.push(again.into_any_element());
                // An upload can be given up for good.
                if self.state.pending_uploads.contains_key(ack_id) {
                    let ack = ack_id.clone();
                    let name = i18n::t(Msg::ModerationCancel).to_string();
                    let stop = self.press(
                        inline(name.clone()),
                        press(format!("cancel-upload-{}", row.id), name),
                        cx,
                        move |v, _, cx| v.cancel_upload(&ack, cx),
                    );
                    parts.push(stop.into_any_element());
                }
            }
        }
        let row = div().flex().flex_wrap().items_center().gap_1().py_0p5();
        (!parts.is_empty()).then(|| row.children(parts))
    }

    /// The few buttons that are near the message; the rest is in its menu.
    fn tools(
        &self,
        row: &Row,
        meta: Option<&RowMeta>,
        main: bool,
        cx: &Context<Self>,
    ) -> Option<gpui::Div> {
        if row.delivery != Delivery::Sent {
            return None;
        }
        let meta = meta?;
        let press = |key: &str, name: String| {
            Press::new(format!("{key}-{}", row.id), name).of_row(!main, &row.id)
        };
        let mut tools = kit::raised().p(px(2.)).flex().items_center();
        let in_group = matches!(self.state.inbox.selected, Some(ConvKey::Group(_)));
        // The server has no reactions for groups.
        if main && !in_group {
            for emoji in QUICK_REACTIONS {
                if meta.reactions.contains_key(emoji) {
                    continue;
                }
                let rid = row.id.clone();
                let look = div()
                    .size(px(28.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(kit::corner(kit::SMALL))
                    .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
                    .text_size(crate::kit::text(crate::kit::WORDS))
                    .child(emoji);
                let name = format!("{} {emoji}", i18n::t(Msg::AddReaction));
                let press = Press::new(format!("quick-{}-{emoji}", row.id), name);
                let press = press.of_row(!main, &row.id);
                tools = tools.child(self.press(look, press, cx, move |v, _, cx| {
                    v.act(|s| s.toggle_reaction(&rid, emoji, now_ms()), cx)
                }));
            }
        }
        if self.can_answer(main) {
            let rid = row.id.clone();
            let press = press("answer", i18n::t(Msg::Reply).to_string());
            let button = self.icon_button(press, Icon::Reply, false, cx, move |v, w, cx| {
                v.begin_answer(&rid, w, cx)
            });
            tools = tools.child(button.size(px(28.)));
        }
        if self.can_edit(&row.id, meta, main) {
            let rid = row.id.clone();
            let press = press("edit", i18n::t(Msg::Edit).to_string());
            let button = self.icon_button(press, Icon::Edit, false, cx, move |v, w, cx| {
                v.begin_edit(&rid, w, cx)
            });
            tools = tools.child(button.size(px(28.)));
        }
        let menu = Overlay::Row {
            in_thread: !main,
            id: row.id.clone(),
        };
        let on = self.shell.overlay.as_ref() == Some(&menu);
        let press = press("row-more", i18n::t(Msg::MoreActions).to_string()).on(on);
        let more = self.icon_button(press, Icon::More, on, cx, move |v, w, cx| {
            v.open_menu(menu.clone(), w, cx)
        });
        Some(tools.child(more.size(px(28.))))
    }

    fn can_answer(&self, main: bool) -> bool {
        main && self.state.inbox.selected.is_none()
    }

    fn can_edit(&self, id: &str, meta: &RowMeta, main: bool) -> bool {
        let plain = meta.kind == "normal" || meta.kind == "text";
        if main && self.state.can_alter_sealed(id) {
            return true;
        }
        self.can_answer(main) && self.state.is_own(id) && plain
    }

    /// Everything one can do with a message.
    pub(super) fn row_items(&self, in_thread: bool, id: &str) -> Vec<Item> {
        use crate::social::FriendChange;
        let log = if in_thread {
            self.state.inbox.thread.as_ref().map(|p| &p.log)
        } else {
            self.state.current_log()
        };
        let Some((log, row)) = log.and_then(|l| Some((l, l.rows.iter().find(|r| r.id == id)?)))
        else {
            return vec![];
        };
        let main = !in_thread;
        let sent = row.delivery == Delivery::Sent;
        let mut items = vec![];
        let rid = || id.to_string();
        let key = |key: &str| format!("{key}-{id}");
        if sent && self.can_answer(main) {
            let answered = rid();
            let name = i18n::t(Msg::Reply);
            items.push(Item::new(
                key("menu-answer"),
                Icon::Reply,
                name,
                move |v, w, cx| v.begin_answer(&answered, w, cx),
            ));
            let rid = rid();
            let run = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                v.act(|s| s.open_thread(&rid), cx)
            };
            let name = i18n::t(Msg::ReplyInThread);
            items.push(Item::new(key("menu-thread"), Icon::Hash, name, run));
        }
        let meta = log.meta.get(id);
        if sent && meta.is_some_and(|m| self.can_edit(id, m, main)) {
            let rid = rid();
            let run = move |v: &mut Self, w: &mut Window, cx: &mut Context<Self>| {
                v.begin_edit(&rid, w, cx)
            };
            let name = i18n::t(Msg::Edit);
            items.push(Item::new(key("menu-edit"), Icon::Edit, name, run));
        }
        if !row.content.is_empty() {
            let rid = rid();
            let run = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                v.copy_row(in_thread, &rid, cx)
            };
            let name = i18n::t(Msg::CopyText);
            items.push(Item::new(key("copy"), Icon::Copy, name, run));
        }
        if sent && main {
            let pinned = meta.is_some_and(|m| m.pinned);
            if self.state.can_pin() {
                let rid = rid();
                let name = i18n::t(if pinned { Msg::Unpin } else { Msg::Pin });
                items.push(Item::new(key("pin"), Icon::Pin, name, move |v, _, cx| {
                    v.act(|s| s.set_pin(&rid, !pinned), cx)
                }));
            }
            if self.state.can_make_reaction_role() && !crate::sealed::is_sealed_row(id) {
                let rid = rid();
                let name = i18n::t(Msg::ReactionRoleNew);
                items.push(Item::new(
                    key("reaction-role"),
                    Icon::Smile,
                    name,
                    move |v, _, cx| v.begin_reaction_role(&rid, cx),
                ));
            }
            // What is kept for later is kept by the server, which has nothing of it.
            if !crate::sealed::is_sealed_row(id) {
                let rid = rid();
                let name = i18n::t(Msg::SaveForLater);
                items.push(Item::new(
                    key("save"),
                    Icon::Bookmark,
                    name,
                    move |v, _, cx| v.act(|s| s.save_row(&rid), cx),
                ));
            }
        }
        if self.state.can_report(id, in_thread) {
            let rid = rid();
            let name = i18n::t(Msg::ReportMessage);
            let run = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                v.begin_report(&rid, in_thread, cx)
            };
            items.push(Item::new(key("report"), Icon::Flag, name, run));
        }
        if sent
            && main
            && let Some((user_id, name)) = self.state.blockable(id)
        {
            let run = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                let user_id = user_id.clone();
                let change = FriendChange::Block { user_id };
                v.act(|s| s.ask_friend_change(change, &name), cx)
            };
            let label = i18n::t(Msg::BlockUser);
            items.push(Item::new(key("block-author"), Icon::Close, label, run).bad());
        }
        let may_delete = self.state.is_own(id) || self.state.owns_selected_server();
        let sealed = main && self.state.can_delete_sealed(id);
        if sent && (sealed || self.can_answer(main) && may_delete) {
            let rid = rid();
            let name = i18n::t(Msg::Delete);
            let run = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                v.act(|s| s.delete_row(&rid, now_ms()), cx)
            };
            items.push(Item::new(key("delete"), Icon::Trash, name, run).bad());
        }
        items
    }
}

/// A run of a message as it was marked: bold, slanted, struck, code, or a block of code.
fn styled(text: &str) -> gpui::Div {
    use crate::messaging::markup::{Run, runs};
    let parts = runs(text).into_iter().map(|run| match run {
        Run::Text(words, look) => div()
            .min_w_0()
            .when(look.bold, |d| d.font_weight(FontWeight::BOLD))
            .when(look.slanted, |d| d.italic())
            .when(look.struck, |d| d.line_through())
            .when(look.underlined, |d| d.underline())
            .when(look.code, |d| {
                d.font_family("monospace")
                    .px_0p5()
                    .rounded(px(3.))
                    .bg(theme::rgb(theme::RAISED))
            })
            .child(words),
        Run::Block(code) => div()
            .w_full()
            .my_1()
            .px_2()
            .py_1()
            .rounded(kit::corner(kit::ROUND))
            .bg(theme::rgb(theme::RAISED))
            .font_family("monospace")
            .text_size(kit::text(kit::NOTE))
            .child(code),
    });
    div().min_w_0().flex().flex_wrap().children(parts)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log(rows: &[(&str, &str, f64)]) -> ChannelLog {
        let mut log = ChannelLog::default();
        for (id, author, at) in rows {
            log.rows.push(Row {
                id: (*id).into(),
                author: (*author).into(),
                content: "x".into(),
                created_at: *at,
                delivery: Delivery::Sent,
            });
        }
        log
    }

    #[test]
    fn messages_of_one_person_stand_together_until_somebody_else_or_time_comes_between() {
        let noon = 1_700_000_000_000.;
        let minute = 60_000.;
        let l = log(&[
            ("a", "Ada", noon),
            ("b", "Ada", noon + minute),
            ("c", "Can", noon + 2. * minute),
            ("d", "Can", noon + 9. * minute),
            ("e", "Can", noon + 26. * 60. * minute),
            // Being sent: no time yet.
            ("f", "Can", 0.),
        ]);
        let joined: Vec<bool> = (0..6).map(|i| place(&l, i, None).joined).collect();
        assert_eq!(joined, [false, true, false, false, false, true]);
        let last: Vec<bool> = (0..6).map(|i| place(&l, i, None).last).collect();
        assert_eq!(last, [false, true, true, true, false, true]);
        let days: Vec<bool> = (0..6).map(|i| place(&l, i, None).day.is_some()).collect();
        assert_eq!(days, [true, false, false, false, true, false]);
        // What is new begins with a name.
        let fresh = place(&l, 1, Some("b"));
        assert!(fresh.fresh && !fresh.joined);
    }
}
