//! The members of a server beside the conversation, and picking one of them elsewhere.

use gpui::{AnyElement, Context, FontWeight, IntoElement, div, prelude::*, px, uniform_list};

use super::members::{Member, Part};
use super::view::{GREY, line};
use crate::forms::Field;
use crate::i18n::{self, Msg, t};
use crate::icons::Icon;
use crate::kit;
use crate::press::Press;
use crate::state::Panel;
use crate::theme;
use crate::ui::ClientView;

/// This many are offered under the field that asks for a member.
const OFFERED: usize = 6;
const ROW: f32 = 44.;

/// A line of the list; all are of one height.
enum Line {
    /// The words, the part it opens and folds, whether it is folded, and a role's colour.
    Heading(String, Part, bool, Option<u32>),
    Member(Box<Member>),
}

type Run = Box<dyn Fn(&mut ClientView, &mut Context<ClientView>)>;

impl ClientView {
    pub(crate) fn members_panel(&self, cx: &Context<Self>) -> AnyElement {
        let members = &self.state.social.members;
        let parts = members.parts(self.member_filter.read(cx).text());
        let found = !parts.is_empty();
        let mut lines = vec![];
        // Who is there stands under the highest role set apart for them (D11-07-07); every part folds.
        for (part, group) in parts {
            let count = group.len().to_string();
            let (words, colour) = match &part {
                Part::Role(role) => {
                    let words = i18n::tf(
                        Msg::MembersGroup,
                        &[("name", &role.name), ("count", &count)],
                    );
                    (words, role.color)
                }
                Part::There => (i18n::tf(Msg::MembersThere, &[("count", &count)]), None),
                Part::Away => (i18n::tf(Msg::MembersAway, &[("count", &count)]), None),
            };
            let folded = members.is_folded(&part);
            lines.push(Line::Heading(words, part, folded, colour));
            if !folded {
                lines.extend(group.iter().map(|m| Line::Member(Box::new((*m).clone()))));
            }
        }
        let state = match (&members.list.error, members.list.loading) {
            (Some(e), _) => Some(line(e.clone(), theme::WARN)),
            (None, true) if members.all().is_empty() => Some(line(t(Msg::Loading), GREY)),
            _ if !found => Some(line(t(Msg::SearchNoResults), GREY)),
            _ => None,
        };
        let more = members.next.is_some() && !members.list.loading;
        let more = more.then(|| {
            self.small("members-more".into(), Msg::MoreResults, "", cx, |v, cx| {
                v.act(|s| s.more_members(), cx)
            })
        });
        let list = uniform_list(
            "member-list",
            lines.len(),
            cx.processor(move |v, range: std::ops::Range<usize>, _, cx| {
                let shown = lines[range].iter().map(|line| match line {
                    Line::Heading(words, part, folded, colour) => {
                        v.member_heading(words, part, *folded, *colour, cx)
                    }
                    Line::Member(member) => v.member_row(member, cx),
                });
                shown.collect::<Vec<_>>()
            }),
        );
        let form = crate::forms::members(i18n::locale(), &self.state);
        div()
            .size_full()
            .flex()
            .flex_col()
            .text_size(kit::text(kit::NOTE))
            .child(
                div()
                    .px_3()
                    .pt_3()
                    .children(form.map(|form| self.form_view(&form, cx)))
                    .children(state),
            )
            .children(members.picked().map(|m| self.member_card(m, cx)))
            .child(list.flex_1().px_1())
            .children(more.map(|more| div().p_2().child(more)))
            .into_any_element()
    }

    /// The heading of a part, pressed to fold it away or open it again.
    fn member_heading(
        &self,
        words: &str,
        part: &Part,
        folded: bool,
        colour: Option<u32>,
        cx: &Context<Self>,
    ) -> AnyElement {
        let arrow = match folded {
            true => "▸",
            false => "▾",
        };
        let dot = colour.map(|c| {
            div()
                .size(px(8.))
                .flex_none()
                .rounded_full()
                .bg(gpui::rgb(c))
        });
        let look = div()
            .w_full()
            .h(px(ROW))
            .px_2()
            .pb_1()
            .flex()
            .items_end()
            .gap_1()
            .rounded(kit::corner(kit::SMALL))
            .hover(|d| d.bg(theme::rgb(theme::RAISED)))
            .child(kit::overline(arrow))
            .children(dot.map(|d| div().pb(px(4.)).child(d)))
            .child(kit::overline(words.to_string()));
        // Open is on; assistive technology hears whether it is folded.
        let press =
            Press::new(format!("member-part-{}", part.key()), words.to_string()).on(!folded);
        let part = part.clone();
        self.press(look, press, cx, move |v, _, cx| {
            v.state.social.members.fold(&part);
            cx.notify();
        })
        .into_any_element()
    }

    fn member_face(&self, member: &Member, size: f32) -> gpui::Div {
        let dot = div().absolute().right(px(-3.)).bottom(px(-3.));
        div()
            .relative()
            .flex_none()
            .child(self.face(&member.name, Some(&member.face), size))
            .child(dot.child(kit::presence(&member.status)))
    }

    fn member_row(&self, member: &Member, cx: &Context<Self>) -> AnyElement {
        let on = self.state.social.members.picked.as_ref() == Some(&member.id);
        let words = match member.words.as_str() {
            "" => format!("@{}", member.username),
            words => words.to_string(),
        };
        let names = div()
            .min_w_0()
            .flex_1()
            .child(div().truncate().child(member.name.clone()))
            .child(
                div()
                    .truncate()
                    .text_size(kit::text(kit::CAPTION))
                    .text_color(theme::rgb(theme::MUTED))
                    .child(words),
            );
        let look = div()
            .w_full()
            .h(px(ROW))
            .px_2()
            .flex()
            .items_center()
            .gap_2p5()
            .rounded(kit::corner(kit::SMALL))
            .when(on, |d| d.bg(theme::rgb(theme::RAISED)))
            .hover(|d| d.bg(theme::rgb(theme::RAISED)))
            .child(self.member_face(member, 30.))
            .child(names);
        // Assistive technology hears what the dot shows.
        let there = match member.status.as_str() {
            "online" => Msg::PresenceOnline,
            "idle" => Msg::PresenceIdle,
            "dnd" => Msg::PresenceDnd,
            _ => Msg::PresenceAway,
        };
        let press = Press::new(
            format!("member-{}", member.id),
            format!("{}, {}", member.name, t(there)),
        );
        let id = member.id.clone();
        self.press(look, press.on(on), cx, move |v, _, cx| {
            let picked = &mut v.state.social.members.picked;
            *picked = Some(id.clone()).filter(|id| picked.as_ref() != Some(id));
            cx.notify();
        })
        .into_any_element()
    }

    /// The one that was picked, and what can be done about them.
    fn member_card(&self, member: &Member, cx: &Context<Self>) -> gpui::Div {
        let me = self.state.me.as_ref().map(|me| me.id.as_str());
        let own = me == Some(member.id.as_str());
        let button = |key: &str, msg, run: Run| {
            self.small(format!("member-{key}"), msg, &member.name, cx, run)
        };
        let to = |panel: Panel| -> Run {
            Box::new(move |v, cx| {
                v.moderation_target.update(cx, |f, cx| f.set_text("", cx));
                v.toggle_panel(panel, cx)
            })
        };
        let mut buttons = vec![];
        if !own {
            let id = member.id.clone();
            let run: Run = Box::new(move |v, cx| v.act(|s| s.open_dm(&id), cx));
            buttons.push(button("message", Msg::FriendMessage, run));
            let name = member.username.clone();
            let run: Run = Box::new(move |v, cx| {
                v.toggle_panel(Panel::Friends, cx);
                v.state.social.friends.loading = false;
                v.act(|s| s.request_friend(&name), cx);
            });
            buttons.push(button("friend", Msg::AddFriend, run));
        }
        if self.state.can_give_roles() {
            buttons.push(button("roles", Msg::Roles, to(Panel::Roles)));
        }
        if !own && self.state.can_moderate() {
            buttons.push(button("moderate", Msg::Moderation, to(Panel::Moderation)));
        }
        let name = div()
            .truncate()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(theme::rgb(theme::STRONG))
            .child(member.name.clone());
        let words = (!member.words.is_empty()).then(|| div().child(member.words.clone()));
        let about = (!member.about.is_empty()).then(|| div().child(member.about.clone()));
        let who = div()
            .min_w_0()
            .child(name)
            .child(line(format!("@{}", member.username), GREY))
            .children(words);
        let head = div()
            .flex()
            .items_center()
            .gap_3()
            .child(self.member_face(member, 44.))
            .child(who);
        div()
            .mx_3()
            .my_2()
            .p_3()
            .flex()
            .flex_col()
            .gap_2()
            .rounded(kit::corner(kit::CARD))
            .bg(theme::rgb(theme::RAISED))
            .child(head)
            .children(about)
            .child(div().flex().flex_wrap().gap_1().children(buttons))
    }

    /// A field that belongs to the form of the panel and stands elsewhere.
    pub(crate) fn apart(&self, field: Field) -> gpui::Div {
        div()
            .relative()
            .child(self.form_field(field).clone())
            .child(crate::a11y::track(field.id().0, &self.bounds))
    }

    /// Asks for a member by name; an identifier works for somebody who is no member any more.
    pub(crate) fn member_picker(&self, cx: &Context<Self>) -> gpui::Div {
        let members = &self.state.social.members;
        let typed = self.moderation_target.read(cx).text().trim();
        let offered = match typed.is_empty() {
            true => vec![],
            false => members.found(typed),
        };
        let offered = offered.into_iter().take(OFFERED).map(|member| {
            let look = kit::chip(member.name.clone(), false);
            let press = Press::new(format!("pick-{}", member.id), member.name.clone());
            let id = member.id.clone();
            self.press(look, press, cx, move |v, _, cx| {
                v.state.social.members.picked = Some(id.clone());
                v.moderation_target.update(cx, |f, cx| f.set_text("", cx));
                cx.notify();
            })
        });
        let offered: Vec<_> = offered.collect();
        let picked = members.picked().filter(|_| typed.is_empty()).map(|member| {
            let name = format!("{} (@{})", member.name, member.username);
            let clear = Press::new("pick-none", format!("{}: {name}", t(Msg::Close)));
            let clear = self.icon_button(clear, Icon::Close, false, cx, |v, _, cx| {
                v.state.social.members.picked = None;
                cx.notify();
            });
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(self.member_face(member, 28.))
                .child(div().min_w_0().truncate().child(name))
                .child(clear)
        });
        let offered =
            (!offered.is_empty()).then(|| div().flex().flex_wrap().gap_1().children(offered));
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(t(Msg::MemberNameOrId))
            .child(self.apart(Field::MemberMeant))
            .children(offered)
            .children(picked)
    }
}
