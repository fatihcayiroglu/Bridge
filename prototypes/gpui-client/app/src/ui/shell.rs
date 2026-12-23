//! The frame of the window: the rail of servers, the sidebar, the header, the panel beside the
//! conversation and the window of the settings.

use gpui::{AnyElement, Point, deferred, relative};

use super::*;
use crate::icons::{Icon, icon};
use crate::kit;
use crate::layout;
use crate::messaging::{Face, initials};

/// Narrower than this the sidebar makes room for the conversation.
const NARROW: f32 = 760.;
/// Narrower than this the panel lies over the conversation instead of beside it.
const MEDIUM: f32 = 1040.;
const HEADER: f32 = 48.;
const RAIL: f32 = 68.;

/// What is dragged to another width.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Edge {
    Sidebar,
    Aside,
}

/// Parts of the frame that belong to this window only.
pub(crate) struct Shell {
    /// The sidebar lists conversations and not channels.
    pub home: bool,
    pub(super) drag: Option<Edge>,
    /// The sidebar was asked for in a narrow window.
    opened_narrow: bool,
    pub(super) overlay: Option<menu::Overlay>,
    pub(super) overlay_at: usize,
    /// What the menu hangs on.
    pub(super) overlay_from: gpui::Bounds<Pixels>,
    pub(super) menu_focus: FocusHandle,
    pub(super) palette_field: Entity<TextField>,
    /// What had the keyboard before.
    pub(super) back_to: Option<FocusHandle>,
    pub(super) side: Vec<SideRow>,
}

impl Shell {
    pub(super) fn new(cx: &mut Context<ClientView>) -> Self {
        let palette_field = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = i18n::t(Msg::PalettePrompt).into();
            f.multiline = false;
            f.bare = true;
            f.model.max_chars = Some(100);
            f.defer_submit_clear = true;
            f
        });
        cx.subscribe(&palette_field, |v, _, event: &TextFieldEvent, cx| {
            if let TextFieldEvent::Changed = event {
                v.shell.overlay_at = 0;
                cx.notify();
            }
        })
        .detach();
        Shell {
            home: false,
            drag: None,
            opened_narrow: false,
            overlay: None,
            overlay_at: 0,
            overlay_from: Default::default(),
            menu_focus: cx.focus_handle(),
            palette_field,
            back_to: None,
            side: vec![],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum SideItem {
    /// Its place among the text channels.
    Text(usize),
    /// Its place among the voice channels.
    Voice(usize),
}

/// The name above some channels.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct Heading {
    pub key: String,
    pub name: String,
    pub folded: bool,
}

/// A line of the sidebar.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct SideRow {
    pub heading: Option<Heading>,
    pub item: Option<SideItem>,
}

type Entry = (Panel, Icon, Msg);

/// The panels of the settings; the others open beside the conversation.
const ACCOUNT: [Entry; 4] = [
    (Panel::Profile, Icon::User, Msg::Profile),
    (Panel::Security, Icon::Lock, Msg::Security),
    (Panel::Appearance, Icon::Palette, Msg::Appearance),
    (Panel::Portability, Icon::Box, Msg::Portability),
];
pub(super) const SERVER: [Entry; 7] = [
    (Panel::Servers, Icon::Settings, Msg::ServerAdd),
    (
        Panel::NotificationPrefs,
        Icon::BellOff,
        Msg::NotificationSettings,
    ),
    (Panel::Roles, Icon::Badge, Msg::Roles),
    (Panel::Moderation, Icon::Shield, Msg::Moderation),
    (Panel::AutoMod, Icon::Filter, Msg::AutoMod),
    (Panel::Bots, Icon::Bot, Msg::Bots),
    (Panel::Community, Icon::Globe, Msg::Community),
];
pub(super) const BESIDE: [Entry; 11] = [
    (Panel::Search, Icon::Search, Msg::SearchPanel),
    (Panel::Notifications, Icon::Bell, Msg::Notifications),
    (Panel::Pins, Icon::Pin, Msg::PinnedMessages),
    (Panel::Saved, Icon::Bookmark, Msg::Saved),
    (Panel::Polls, Icon::Poll, Msg::Polls),
    (Panel::Later, Icon::Clock, Msg::Later),
    (Panel::Events, Icon::Calendar, Msg::Events),
    (Panel::Stickers, Icon::Sticker, Msg::Stickers),
    (Panel::Sounds, Icon::Sound, Msg::Soundboard),
    (Panel::Friends, Icon::Friends, Msg::Friends),
    (Panel::Groups, Icon::Group, Msg::Groups),
];

/// Every panel with its picture and its name.
pub(super) fn panels() -> impl Iterator<Item = Entry> {
    BESIDE.into_iter().chain(ACCOUNT).chain(SERVER)
}

pub(super) fn in_settings(panel: Panel) -> bool {
    ACCOUNT.iter().chain(&SERVER).any(|(p, ..)| *p == panel)
}

pub(super) fn channel_sign(kind: &str) -> Icon {
    match kind {
        "voice" => Icon::Speaker,
        "stage" => Icon::Stage,
        "forum" => Icon::Forum,
        "announcement" => Icon::Megaphone,
        _ => Icon::Hash,
    }
}

/// A colour for whoever has not chosen one, always the same for the same name.
fn color_of(name: &str) -> u32 {
    const COLORS: [u32; 8] = [
        0x2d6fc4, 0x1b8577, 0x7a5bd0, 0xb8456f, 0xa8641a, 0x3f8a43, 0x9a4ab8, 0x4a6fa5,
    ];
    let sum = name.bytes().fold(7u32, |sum, b| {
        sum.wrapping_mul(31).wrapping_add(u32::from(b))
    });
    COLORS[(sum % 8) as usize]
}

/// The lines of the sidebar: the channels by category, text before voice.
pub(super) fn side_rows(state: &AppState, server: &str) -> Vec<SideRow> {
    let text = state.text_channels(server);
    let voice = state.voice_channels(server);
    let all = (text
        .iter()
        .enumerate()
        .map(|(i, c)| (SideItem::Text(i), *c)))
    .chain((voice.iter().enumerate()).map(|(i, c)| (SideItem::Voice(i), *c)));
    let mut groups: Vec<(Heading, Vec<(SideItem, bool)>)> = vec![];
    for (item, channel) in all {
        let spoken = matches!(item, SideItem::Voice(_));
        let category = channel.category_id.as_deref().unwrap_or_default();
        let bare = channel.section.is_empty();
        let kind = if bare && spoken { "voice" } else { "" };
        let key = format!("{server}/{category}/{}{kind}", channel.section);
        let shown = if spoken {
            let joined = state.voice.as_ref();
            joined.is_some_and(|v| v.channel_id == channel.id)
        } else {
            state.selected_channel.as_deref() == Some(channel.id.as_str())
                || state.channel_unread.get(&channel.id).copied().unwrap_or(0) > 0
        };
        if let Some((_, items)) = groups.iter_mut().find(|(h, _)| h.key == key) {
            items.push((item, shown));
            continue;
        }
        let name = match (bare, spoken) {
            (true, true) => i18n::t(Msg::VoiceChannelsList),
            (true, false) => i18n::t(Msg::ChannelsList),
            _ => &channel.section,
        };
        let heading = Heading {
            folded: state.layout.folded.contains(&key),
            name: name.to_string(),
            key,
        };
        groups.push((heading, vec![(item, shown)]));
    }
    let mut rows = vec![];
    for (heading, items) in groups {
        // What is open or unread stays in sight.
        let folded = heading.folded;
        let mut heading = Some(heading);
        for (item, shown) in items {
            if shown || !folded {
                rows.push(SideRow {
                    heading: heading.take(),
                    item: Some(item),
                });
            }
        }
        if heading.is_some() {
            rows.push(SideRow {
                heading,
                item: None,
            });
        }
    }
    rows
}

impl ClientView {
    /// The picture of somebody, or their initials. The name stands next to it, so it says nothing to
    /// a screen reader.
    pub(super) fn face(&self, name: &str, face: Option<&Face>, size: f32) -> gpui::Div {
        let look = div().flex_none().size(px(size));
        let picture = face.and_then(|f| f.picture.as_ref());
        if let Some(picture) = picture.and_then(|url| self.images.get(url)) {
            let picture = img(picture.clone()).size_full().rounded(px(size / 2.));
            return look.child(picture.object_fit(gpui::ObjectFit::Cover));
        }
        let color = (face.and_then(|f| f.color)).unwrap_or_else(|| color_of(name));
        look.rounded(px(size / 2.))
            .flex()
            .items_center()
            .justify_center()
            .bg(gpui::rgb(color))
            .text_color(theme::on(color))
            .text_size(px((size * 0.38).round()))
            .font_weight(FontWeight::SEMIBOLD)
            .child(initials(name))
    }

    /// Whether the sidebar lists conversations.
    pub(super) fn at_home(&self) -> bool {
        self.shell.home
            || self.state.inbox.selected.is_some()
            || self.state.selected_server.is_none()
    }

    pub(super) fn sidebar_shown(&self, window: &Window) -> bool {
        if window.viewport_size().width < px(NARROW) {
            self.shell.opened_narrow
        } else {
            !self.state.layout.sidebar_hidden
        }
    }

    pub(super) fn toggle_sidebar(&mut self, window: &Window, cx: &mut Context<Self>) {
        if window.viewport_size().width < px(NARROW) {
            self.shell.opened_narrow = !self.shell.opened_narrow;
        } else {
            (self.state).arrange(|l| l.sidebar_hidden = !l.sidebar_hidden);
        }
        cx.notify();
    }

    // ── the rail ──

    pub(super) fn rail(&self, cx: &Context<Self>) -> gpui::Div {
        let home = self.at_home();
        let waiting: u64 = self.state.inbox.convs.iter().map(|c| c.unread).sum();
        let tile = |on: bool| {
            div()
                .size(px(44.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(if on { 14. } else { 22. }))
                .overflow_hidden()
                .text_size(px(15.))
                .font_weight(FontWeight::SEMIBOLD)
                .hover(|d| d.bg(theme::rgb(theme::CHOSEN)))
        };
        // Where one is, and where something is new.
        let slot = |on: bool, unread: bool| {
            let height = if on { 32. } else { 8. };
            let mark = div()
                .absolute()
                .left_0()
                .top(px((44. - height) / 2.))
                .w(px(4.))
                .h(px(height))
                .rounded_r(px(4.))
                .bg(theme::rgb(theme::STRONG));
            div()
                .relative()
                .w_full()
                .flex()
                .flex_none()
                .justify_center()
                .when(on || unread, |d| d.child(mark))
        };
        let ground = |on: bool| theme::rgb(if on { theme::CHOSEN } else { theme::RAISED });
        let name = i18n::t(Msg::DirectMessages);
        let look =
            tile(home)
                .bg(ground(home))
                .child(icon(Icon::Message, 22., theme::rgb(theme::STRONG)));
        let first = self
            .press(look, Press::new("home", name).on(home), cx, |v, _, cx| {
                v.shell.home = true;
                cx.notify();
            })
            .tooltip(move |_, cx| Hint::show(name, cx));
        let first = slot(home, waiting > 0).child(first).when(waiting > 0, |d| {
            d.child(
                div()
                    .absolute()
                    .right(px(6.))
                    .bottom(px(-2.))
                    .child(kit::count(waiting as usize, theme::BADGE, theme::ON_BADGE)),
            )
        });
        let servers = self.state.servers.iter().enumerate().map(|(i, s)| {
            let id = s.id.clone();
            let on = !home && self.state.selected_server.as_deref() == Some(s.id.as_str());
            let channels = self.state.text_channels(&s.id);
            let unread = channels
                .iter()
                .any(|c| self.state.channel_unread.get(&c.id).copied().unwrap_or(0) > 0);
            let picture = s.icon_url.as_ref().and_then(|url| self.images.get(url));
            let look = tile(on).bg(ground(on));
            let look = match picture {
                Some(picture) => look.child(
                    img(picture.clone())
                        .size_full()
                        .object_fit(gpui::ObjectFit::Cover),
                ),
                None => {
                    // Everybody who has not chosen one has the globe: initials say more.
                    let mark = s.icon.clone().filter(|mark| mark != "🌐");
                    look.child(mark.unwrap_or_else(|| initials(&s.name)))
                }
            };
            let name = s.name.clone();
            let press = Press::new(format!("server-{i}"), name.clone()).node(a11y::server_id(i));
            let button = self
                .press(look, press, cx, move |v, _, cx| {
                    v.shell.home = false;
                    v.select_server(&id, cx);
                    cx.notify();
                })
                .tooltip(move |_, cx| Hint::show(name.clone(), cx));
            slot(on, unread).child(button)
        });
        let add = i18n::t(Msg::ServerAdd);
        let look = tile(false).bg(theme::rgb(theme::PANEL)).child(icon(
            Icon::Plus,
            20.,
            theme::rgb(theme::GOOD),
        ));
        let add = self
            .press(look, Press::new("server-add", add), cx, |v, _, cx| {
                v.toggle_panel(Panel::Servers, cx)
            })
            .tooltip(move |_, cx| Hint::show(add, cx));
        div()
            .relative()
            .w(px(RAIL))
            .h_full()
            .flex_none()
            .flex()
            .flex_col()
            .items_center()
            .gap_2()
            .py_2()
            .bg(theme::rgb(theme::ASIDE))
            .child(first)
            .child(
                div()
                    .w(px(28.))
                    .h(px(1.))
                    .flex_none()
                    .bg(theme::rgb(theme::EDGE)),
            )
            .child(
                div()
                    .id("rail-servers")
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap_2()
                    .children(servers)
                    .child(slot(false, false).child(add)),
            )
            .child(a11y::track(a11y::SERVERS.0, &self.bounds))
    }

    // ── the sidebar ──

    pub(super) fn sidebar(&mut self, window: &Window, cx: &mut Context<Self>) -> gpui::Div {
        let home = self.at_home();
        let body = if home {
            self.conversation_list(cx)
        } else {
            self.channel_list_view(window, cx)
        };
        let voice = self.voice_card(cx);
        div()
            .relative()
            .w(px(self.state.layout.sidebar))
            .h_full()
            .flex_none()
            .flex()
            .flex_col()
            .bg(theme::rgb(theme::PANEL))
            .child(self.sidebar_head(home, cx))
            .child(body)
            .children(voice)
            .child(self.own_bar(cx))
            .child(self.edge(Edge::Sidebar, cx))
    }

    /// The line that is dragged to change a width.
    fn edge(&self, edge: Edge, cx: &Context<Self>) -> impl IntoElement {
        let dragged = self.shell.drag == Some(edge);
        div()
            .id(("edge", edge as usize))
            .absolute()
            .top_0()
            .bottom_0()
            .w(px(5.))
            .map(|d| match edge {
                Edge::Sidebar => d.right(px(-2.)),
                Edge::Aside => d.left(px(-2.)),
            })
            .cursor_col_resize()
            .hover(|d| d.bg(theme::rgb(theme::CHOSEN_EDGE)))
            .when(dragged, |d| d.bg(theme::rgb(theme::CHOSEN_EDGE)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |v, _, _, cx| {
                    v.shell.drag = Some(edge);
                    cx.stop_propagation();
                    cx.notify();
                }),
            )
    }

    /// The mouse moved while an edge is held.
    pub(super) fn drag_edge(
        &mut self,
        to: Point<Pixels>,
        held: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let Some(edge) = self.shell.drag else {
            return;
        };
        if !held {
            self.shell.drag = None;
            self.state.arrange(|_| {});
            return cx.notify();
        }
        let layout = &mut self.state.layout;
        match edge {
            Edge::Sidebar => {
                let width = f32::from(to.x) - RAIL;
                layout.sidebar = width.clamp(layout::SIDEBAR.0, layout::SIDEBAR.2);
            }
            Edge::Aside => {
                let width = f32::from(window.viewport_size().width - to.x);
                layout.aside = width.clamp(layout::ASIDE.0, layout::ASIDE.2);
            }
        }
        cx.notify();
    }

    fn sidebar_head(&self, home: bool, cx: &Context<Self>) -> gpui::Div {
        let head = div()
            .h(px(HEADER))
            .flex_none()
            .flex()
            .items_center()
            .px_2()
            .border_b_1()
            .border_color(theme::rgb(theme::LINE));
        if home {
            let name = i18n::t(Msg::PalettePrompt);
            let look = div()
                .w_full()
                .h(px(30.))
                .px_2()
                .flex()
                .items_center()
                .gap_2()
                .rounded(px(kit::SMALL))
                .bg(theme::rgb(theme::RAISED))
                .text_size(kit::text(kit::LABEL))
                .text_color(theme::rgb(theme::MUTED))
                .child(icon(Icon::Search, 14., theme::rgb(theme::MUTED)))
                .child(div().min_w_0().truncate().child(name));
            let press = Press::new("find", name);
            return head.child(self.press(look, press, cx, |v, w, cx| v.open_palette(w, cx)));
        }
        let selected = self.state.selected_server.as_ref();
        let server = (self.state.servers.iter()).find(|s| Some(&s.id) == selected);
        let server = server.map(|s| s.name.clone()).unwrap_or_default();
        let open = self.shell.overlay == Some(menu::Overlay::Server);
        let look = div()
            .w_full()
            .h(px(34.))
            .px_2()
            .flex()
            .items_center()
            .justify_between()
            .gap_2()
            .rounded(px(kit::SMALL))
            .when(open, |d| d.bg(theme::rgb(theme::BUTTON)))
            .hover(|d| d.bg(theme::rgb(theme::HERE)))
            .text_size(kit::text(15.))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(theme::rgb(theme::STRONG))
            .child(div().min_w_0().truncate().child(server.clone()))
            .child(icon(Icon::Down, 16., theme::rgb(theme::MUTED)));
        let name = format!("{server}: {}", i18n::t(Msg::SettingsServer));
        let press = Press::new("server-menu", name).on(open);
        head.child(self.press(look, press, cx, |v, w, cx| {
            v.open_menu(menu::Overlay::Server, w, cx)
        }))
    }

    fn channel_list_view(&mut self, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let this = cx.entity();
        let focused = self.channels_focus.is_focused(window);
        let render = list(self.channel_list.state.clone(), move |ix, _, cx| {
            this.update(cx, |v, cx| v.channel_row(ix, focused, cx))
        });
        div()
            .id("channel-list")
            .key_context(CTX_CHANNELS)
            .track_focus(&self.channels_focus)
            .relative()
            .flex_1()
            .min_h_0()
            .px_2()
            .on_action(cx.listener(|v, _: &ListUp, _, cx| {
                v.navigate(|s| s.step_channel(-1), cx);
                v.reveal_selected_channel();
            }))
            .on_action(cx.listener(|v, _: &ListDown, _, cx| {
                v.navigate(|s| s.step_channel(1), cx);
                v.reveal_selected_channel();
            }))
            .on_action(cx.listener(|v, _: &ListActivate, w, cx| {
                w.focus(&v.composer.read(cx).focus_handle(cx))
            }))
            .child(render.size_full())
            .child(a11y::track(a11y::CHANNELS.0, &self.bounds))
            .child(a11y::track(a11y::VOICE_CHANNELS.0, &self.bounds))
            .into_any_element()
    }

    /// Scroll the channel list to the selected channel (keyboard stepping).
    pub(super) fn reveal_selected_channel(&mut self) {
        let Some(server) = &self.state.selected_server else {
            return;
        };
        let selected = self.state.selected_channel.as_deref();
        let channels = self.state.text_channels(server);
        let at = (channels.iter()).position(|c| Some(c.id.as_str()) == selected);
        let Some(item) = at.map(SideItem::Text) else {
            return;
        };
        let row = (self.shell.side.iter()).position(|r| r.item == Some(item));
        if let Some(row) = row {
            self.channel_list.state.scroll_to_reveal_item(row);
        }
    }

    fn channel_row(&self, ix: usize, focused: bool, cx: &mut Context<Self>) -> AnyElement {
        let (Some(server), Some(row)) = (&self.state.selected_server, self.shell.side.get(ix))
        else {
            return div().into_any_element();
        };
        let heading = row.heading.as_ref().map(|h| self.category(h, ix, cx));
        let line = match row.item {
            Some(SideItem::Text(at)) => self.text_channel(server, at, focused, cx),
            Some(SideItem::Voice(at)) => self.voice_channel(server, at, cx),
            None => None,
        };
        div()
            .pb(px(2.))
            .children(heading)
            .children(line)
            .into_any_element()
    }

    fn category(&self, heading: &Heading, ix: usize, cx: &Context<Self>) -> impl IntoElement {
        let sign = if heading.folded {
            Icon::Right
        } else {
            Icon::Down
        };
        let look = div()
            .flex()
            .items_center()
            .gap_1()
            .px_1()
            .h(px(22.))
            .rounded(px(kit::SMALL))
            .hover(|d| d.text_color(theme::rgb(theme::TEXT)))
            .text_color(theme::rgb(theme::MUTED))
            .child(icon(sign, 11., theme::rgb(theme::MUTED)))
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(kit::text(kit::CAPTION))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(heading.name.clone()),
            );
        let key = heading.key.clone();
        let press = Press::new(format!("category-{key}"), heading.name.clone()).on(!heading.folded);
        let button = self.press(look, press, cx, move |v, _, cx| {
            v.state.arrange(|l| {
                if !l.folded.remove(&key) {
                    l.folded.insert(key.clone());
                }
            });
            cx.notify();
        });
        div().pt(px(if ix == 0 { 10. } else { 14. })).child(button)
    }

    fn channel_line(&self, channel: &bridge_net::Channel, on: bool, bright: bool) -> gpui::Div {
        let words = if on || bright {
            theme::STRONG
        } else {
            theme::MUTED
        };
        div()
            .flex()
            .items_center()
            .gap_1p5()
            .h(px(32.))
            .px_2()
            .rounded(px(kit::SMALL))
            .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
            .when(!on, |d| d.hover(|d| d.bg(theme::rgb(theme::HERE))))
            .text_color(theme::rgb(words))
            .text_size(kit::text(kit::BODY))
            .when(bright, |d| d.font_weight(FontWeight::SEMIBOLD))
            .child(icon(
                channel_sign(&channel.kind),
                17.,
                theme::rgb(theme::MUTED),
            ))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(channel.name.clone()),
            )
            .when(channel.age_limited(), |d| {
                d.child(
                    div()
                        .px_1()
                        .rounded(px(4.))
                        .bg(theme::rgb(theme::BAD_BACK))
                        .text_color(theme::rgb(theme::BAD))
                        .text_size(kit::text(10.))
                        .child("18+"),
                )
            })
    }

    fn text_channel(
        &self,
        server: &str,
        at: usize,
        focused: bool,
        cx: &Context<Self>,
    ) -> Option<AnyElement> {
        let channels = self.state.text_channels(server);
        let channel = channels.get(at)?;
        let id = channel.id.clone();
        let on = self.state.inbox.selected.is_none()
            && self.state.selected_channel.as_deref() == Some(channel.id.as_str());
        let unread = if on {
            0
        } else {
            (self.state.channel_unread.get(&channel.id).copied()).unwrap_or(0)
        };
        let line = self
            .channel_line(channel, on, unread > 0)
            .id(SharedString::from(format!("channel-{at}")))
            .relative()
            .cursor_pointer()
            .border_1()
            .when(on && focused, |d| {
                d.border_color(theme::rgb(theme::CHOSEN_EDGE))
            })
            .when(unread > 0, |d| {
                d.child(kit::count(unread as usize, theme::BADGE, theme::ON_BADGE))
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |v, _, _, cx| v.select_channel(&id, cx)),
            )
            .child(a11y::track(a11y::channel_id(at), &self.bounds));
        Some(line.into_any_element())
    }

    fn voice_channel(&self, server: &str, at: usize, cx: &Context<Self>) -> Option<AnyElement> {
        let channels = self.state.voice_channels(server);
        let channel = channels.get(at)?;
        let id = channel.id.clone();
        let joined = self.state.voice.as_ref();
        let on = joined.is_some_and(|v| v.channel_id == channel.id);
        let name = crate::social::channel_name(channel);
        let press =
            Press::new(format!("voice-channel-{at}"), name).node(a11y::voice_channel_id(at));
        let look = self.channel_line(channel, on, false);
        let line = self.press(look, press, cx, move |v, _, cx| {
            let commands = v.state.join_voice(&id);
            v.dispatch(commands, cx);
        });
        Some(line.into_any_element())
    }

    fn conversation_list(&self, cx: &Context<Self>) -> AnyElement {
        let open = self.state.inbox.selected.as_ref();
        let button = |key: &'static str, panel: Panel, sign, msg| {
            let on = self.state.is_panel_open(panel);
            let name = i18n::t(msg);
            let look = div()
                .flex()
                .items_center()
                .gap_2()
                .h(px(36.))
                .px_2()
                .rounded(px(kit::SMALL))
                .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
                .hover(|d| d.bg(theme::rgb(theme::HERE)))
                .text_size(kit::text(kit::BODY))
                .child(icon(sign, 18., theme::rgb(theme::MUTED)))
                .child(name);
            self.press(look, Press::new(key, name).on(on), cx, move |v, _, cx| {
                v.toggle_panel(panel, cx)
            })
        };
        let conversations = self.state.inbox.convs.iter().enumerate().map(|(i, c)| {
            let key = c.key.clone();
            let on = open == Some(&c.key);
            let bright = c.unread > 0 && !on;
            let (sign, name) = match &c.key {
                ConvKey::Dm(_) => (self.face(&c.title, None, 30.), format!("@ {}", c.title)),
                ConvKey::Group(id) => {
                    let mark = self.state.group_icon(id);
                    let tile = div()
                        .flex_none()
                        .size(px(30.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(10.))
                        .bg(theme::rgb(theme::RAISED))
                        .child(mark.to_string());
                    (tile, format!("{mark} {}", c.title))
                }
            };
            let look = div()
                .flex()
                .items_center()
                .gap_2()
                .h(px(42.))
                .px_2()
                .rounded(px(kit::SMALL))
                .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
                .when(!on, |d| d.hover(|d| d.bg(theme::rgb(theme::HERE))))
                .text_size(kit::text(kit::BODY))
                .when(on || bright, |d| d.text_color(theme::rgb(theme::STRONG)))
                .when(bright, |d| d.font_weight(FontWeight::SEMIBOLD))
                .child(sign)
                .child(div().flex_1().min_w_0().truncate().child(c.title.clone()))
                .when(c.unread > 0, |d| {
                    d.child(kit::count(c.unread as usize, theme::BADGE, theme::ON_BADGE))
                });
            let press = Press::new(format!("conv-{i}"), name).on(on);
            self.press(look, press, cx, move |v, _, cx| {
                v.select_conversation(key.clone(), cx)
            })
        });
        let none = self.state.inbox.convs.is_empty();
        let mentions = self.state.inbox.mentions;
        let mentions = (mentions > 0).then(|| {
            let look = kit::count(mentions as usize, theme::NOTICE, theme::ON_NOTICE);
            let press = Press::new("mentions-badge", format!("@ {mentions}"));
            self.press(look, press, cx, |v, _, cx| {
                v.state.clear_mentions();
                cx.notify();
            })
        });
        let new = Press::new("conversation-new", i18n::t(Msg::GroupNew));
        let new = self
            .icon_button(new, Icon::Plus, false, cx, |v, _, cx| {
                if !v.state.is_panel_open(Panel::Groups) {
                    v.toggle_panel(Panel::Groups, cx);
                }
            })
            .size(px(24.));
        let title = div()
            .pt_3()
            .pb_1()
            .px_2()
            .flex()
            .items_center()
            .justify_between()
            .child(kit::overline(i18n::t(Msg::DirectMessages)))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .children(mentions)
                    .child(new),
            );
        div()
            .id("conversation-list")
            .flex_1()
            .min_h_0()
            .px_2()
            .py_2()
            .flex()
            .flex_col()
            .gap(px(2.))
            .overflow_y_scroll()
            .child(button(
                "home-friends",
                Panel::Friends,
                Icon::Friends,
                Msg::Friends,
            ))
            .child(button(
                "home-saved",
                Panel::Saved,
                Icon::Bookmark,
                Msg::Saved,
            ))
            .child(title)
            .children(conversations)
            .when(none, |d| {
                d.child(
                    div()
                        .px_2()
                        .text_size(kit::text(kit::LABEL))
                        .text_color(theme::rgb(theme::MUTED))
                        .child(i18n::t(Msg::ConversationsNone)),
                )
            })
            .into_any_element()
    }

    /// The voice channel one is in, and what can be done there.
    pub(super) fn voice_card(&self, cx: &mut Context<Self>) -> Option<gpui::Div> {
        let voice = self.state.voice.as_ref()?;
        let l = i18n::locale();
        let phase = a11y::voice_phase(l, &self.state, voice);
        let channel = self.state.channel(&voice.channel_id);
        let name = channel.map_or_else(|| voice.channel_id.clone(), |c| c.name.clone());
        let connected = voice.phase == crate::state::VoicePhase::Connected;
        let color = if connected { theme::GOOD } else { theme::WARN };
        let prefs = &self.state.voice_prefs;
        let devices = &self.state.audio_devices;
        let device = |kind, name: &str| {
            i18n::tf(
                Msg::DeviceChoice,
                &[("kind", i18n::t(kind)), ("device", name)],
            )
        };
        let input = AppState::device_name(&devices.inputs, &prefs.input_device);
        let input = device(Msg::InputDevice, &input);
        let output = AppState::device_name(&devices.outputs, &prefs.output_device);
        let output = device(Msg::OutputDevice, &output);
        let talk = if prefs.push_to_talk {
            format!("{} (F8)", i18n::t(Msg::PushToTalk))
        } else {
            i18n::t(Msg::OpenMicrophone).to_string()
        };
        let line = |words: String| {
            div()
                .px_2()
                .h(px(26.))
                .flex()
                .items_center()
                .rounded(px(kit::SMALL))
                .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
                .text_size(kit::text(kit::LABEL))
                .child(div().min_w_0().truncate().child(words))
        };
        let small = |words: String, paint| {
            div()
                .truncate()
                .text_size(kit::text(kit::LABEL))
                .text_color(theme::rgb(paint))
                .child(words)
        };
        let leave = self.signed_button(
            Press::new("voice-leave", i18n::t(Msg::Leave)).node(a11y::VOICE_LEAVE.0),
            Icon::PhoneOff,
            theme::BAD,
            false,
            cx,
            |v, _, cx| {
                let commands = v.state.leave_voice();
                v.dispatch(commands, cx);
            },
        );
        let talk_press = Press::new("voice-ptt", talk.clone())
            .on(prefs.push_to_talk)
            .node(a11y::VOICE_PTT.0);
        let talk = self.press(line(talk), talk_press, cx, |v, _, cx| {
            let c = v.state.toggle_push_to_talk();
            v.dispatch(c, cx);
        });
        let input_press = Press::new("voice-input", input.clone()).node(a11y::VOICE_INPUT.0);
        let input = self.press(line(input), input_press, cx, |v, _, cx| {
            let c = v.state.cycle_input_device();
            v.dispatch(c, cx);
        });
        let output_press = Press::new("voice-output", output.clone()).node(a11y::VOICE_OUTPUT.0);
        let output = self.press(line(output), output_press, cx, |v, _, cx| {
            let c = v.state.cycle_output_device();
            v.dispatch(c, cx);
        });
        // Chess next to the channel: start it when the room is idle, join when somebody already
        // plays. The server decides who may.
        let chess = [ChessControl::Start, ChessControl::Join]
            .into_iter()
            .find(|control| control.visible(&self.state))
            .map(|control| self.chess_button(control, cx));
        let activities: Vec<_> = crate::draw_ui::ActivityButton::ALL
            .into_iter()
            .filter(|button| button.visible(&self.state))
            .map(|button| self.activity_button(button, cx))
            .collect();
        let status = [
            self.state.chess_activity_status(l),
            self.state.draw_activity_status(l),
            self.state.watch_activity_status(l),
        ];
        let status = status.into_iter().flatten();
        let status = status.map(|words| small(words.to_string(), theme::MUTED));
        let media = self.media_controls(cx);
        let head = div()
            .flex()
            .items_center()
            .gap_2()
            .child(icon(Icon::Speaker, 18., theme::rgb(color)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(small(phase.to_string(), color).font_weight(FontWeight::SEMIBOLD))
                    .child(small(name, theme::MUTED)),
            )
            .child(leave);
        Some(
            div()
                .relative()
                .flex_none()
                .mx_2()
                .mb_2()
                .p_2()
                .flex()
                .flex_col()
                .gap_1()
                .rounded(px(kit::ROUND))
                .bg(theme::rgb(theme::RAISED))
                .child(head)
                .children(status)
                .child(talk)
                .child(input)
                .child(output)
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_1()
                        .text_size(kit::text(kit::LABEL))
                        .children(chess)
                        .children(activities),
                )
                .children(media)
                .child(a11y::track(a11y::VOICE_STATUS.0, &self.bounds)),
        )
    }

    /// Who is signed in, the microphone, the headphones and the settings: always in reach.
    fn own_bar(&self, cx: &Context<Self>) -> gpui::Div {
        let me = self.state.me.as_ref();
        let name = me.map(|u| u.display_name.clone()).unwrap_or_default();
        let face = me.map(|u| Face {
            picture: u.avatar_url.clone(),
            ..Face::of(&u.extra)
        });
        let (words, color) = match self.state.conn {
            Some(ConnState::Online) => (Msg::ConnOnline, theme::MUTED),
            Some(ConnState::Reconnecting) => (Msg::ConnReconnecting, theme::WARN),
            Some(ConnState::Offline) => (Msg::ConnOffline, theme::BAD),
            Some(ConnState::Connecting) | None => (Msg::ConnConnecting, theme::WARN),
        };
        let there = match self.state.conn {
            Some(ConnState::Online) => self.state.own_presence(),
            _ => "offline",
        };
        let look = div()
            .flex()
            .items_center()
            .gap_2()
            .p_1()
            .rounded(px(kit::SMALL))
            .hover(|d| d.bg(theme::rgb(theme::HERE)))
            .child(
                div()
                    .relative()
                    .child(self.face(&name, face.as_ref(), 32.))
                    .child(
                        div()
                            .absolute()
                            .right(px(-2.))
                            .bottom(px(-2.))
                            .child(kit::presence(there)),
                    ),
            )
            .child(
                div()
                    .min_w_0()
                    .child(
                        div()
                            .truncate()
                            .text_size(kit::text(13.))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(theme::rgb(theme::STRONG))
                            .child(name.clone()),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_size(kit::text(kit::CAPTION))
                            .text_color(theme::rgb(color))
                            .child(i18n::t(words)),
                    ),
            );
        let own = format!("{name}: {}", i18n::t(Msg::Profile));
        let own = self.press(look, Press::new("own-profile", own), cx, |v, _, cx| {
            v.toggle_panel(Panel::Profile, cx)
        });
        let prefs = &self.state.voice_prefs;
        // They have a place of their own in the tree while one is in a voice channel.
        let in_voice = self.state.voice.is_some();
        let sound = |key: &str, off: bool, signs: [Icon; 2], names: [Msg; 2], node: u64| {
            let name = i18n::t(names[usize::from(off)]);
            let press = if in_voice {
                Press::new(format!("voice-{key}"), name).node(node)
            } else {
                Press::new(key, name)
            };
            let color = if off { theme::BAD } else { theme::MUTED };
            (press.on(off), signs[usize::from(off)], color)
        };
        let (mic, mic_sign, mic_color) = sound(
            "mute",
            prefs.muted,
            [Icon::Mic, Icon::MicOff],
            [Msg::Mute, Msg::Unmute],
            a11y::VOICE_MUTE.0,
        );
        let mic = self.signed_button(mic, mic_sign, mic_color, false, cx, |v, _, cx| {
            let c = v.state.toggle_mute();
            v.dispatch(c, cx);
        });
        let (ears, ears_sign, ears_color) = sound(
            "deafen",
            prefs.deafened,
            [Icon::Headphones, Icon::HeadphonesOff],
            [Msg::Deafen, Msg::Undeafen],
            a11y::VOICE_DEAFEN.0,
        );
        let ears = self.signed_button(ears, ears_sign, ears_color, false, cx, |v, _, cx| {
            let c = v.state.toggle_deafen();
            v.dispatch(c, cx);
        });
        let on = self.state.is_panel_open(Panel::Appearance);
        let settings = Press::new("settings", i18n::t(Msg::SettingsTitle)).on(on);
        let settings = self.icon_button(settings, Icon::Settings, on, cx, |v, _, cx| {
            v.toggle_panel(Panel::Appearance, cx)
        });
        div()
            .relative()
            .flex_none()
            .flex()
            .items_center()
            .h(px(56.))
            .px_2()
            .border_t_1()
            .border_color(theme::rgb(theme::LINE))
            .child(own.flex_1().min_w_0())
            .child(mic.size(px(30.)))
            .child(ears.size(px(30.)))
            .child(settings.size(px(30.)))
            .child(a11y::track(a11y::STATUS.0, &self.bounds))
    }

    // ── above the conversation ──

    pub(super) fn header(&self, window: &Window, cx: &Context<Self>) -> gpui::Div {
        let channel = self.state.selected_channel.as_ref();
        let (sign, title, about) = match self.state.selected_conversation() {
            Some(c) => {
                let sign = match &c.key {
                    ConvKey::Dm(_) => Icon::Message,
                    ConvKey::Group(_) => Icon::Group,
                };
                (sign, c.title.clone(), String::new())
            }
            None => match channel.and_then(|c| self.state.channel(c)) {
                Some(c) => {
                    let topic = c.extra.get("topic").and_then(|t| t.as_str());
                    let topic = topic.unwrap_or_default().replace('\n', " ");
                    (channel_sign(&c.kind), c.name.clone(), topic)
                }
                None => (Icon::Message, "Bridge".into(), String::new()),
            },
        };
        let beside = |(panel, sign, msg): Entry| {
            let on = self.state.is_panel_open(panel);
            let press = Press::new(format!("panel-{panel:?}"), i18n::t(msg)).on(on);
            self.icon_button(press, sign, on, cx, move |v, _, cx| {
                v.toggle_panel(panel, cx)
            })
        };
        let [search, bell, pins, ..] = BESIDE;
        let more = self.shell.overlay == Some(menu::Overlay::More);
        let narrow = window.viewport_size().width < px(NARROW);
        let waiting = self.state.inbox.mentions as usize;
        let shown = self.sidebar_shown(window);
        let toggle = Press::new("sidebar-toggle", i18n::t(Msg::SidebarToggle)).on(shown);
        let toggle = self.icon_button(toggle, Icon::Sidebar, false, cx, |v, w, cx| {
            v.toggle_sidebar(w, cx)
        });
        let buttons = div()
            .flex()
            .flex_none()
            .items_center()
            .gap_0p5()
            .children(self.call_buttons(cx))
            .when(!narrow, |d| d.child(beside(pins)))
            .child(div().relative().child(beside(bell)).when(waiting > 0, |d| {
                let count = kit::count(waiting, theme::BADGE, theme::ON_BADGE);
                d.child(div().absolute().right(px(-2.)).top(px(-2.)).child(count))
            }))
            .child(beside(search))
            .child(self.icon_button(
                Press::new("more", i18n::t(Msg::MoreActions)).on(more),
                Icon::More,
                more,
                cx,
                |v, w, cx| v.open_menu(menu::Overlay::More, w, cx),
            ));
        div()
            .h(px(HEADER))
            .flex_none()
            .flex()
            .items_center()
            .gap_2()
            .px_3()
            .border_b_1()
            .border_color(theme::rgb(theme::LINE))
            .child(toggle)
            .child(icon(sign, 20., theme::rgb(theme::MUTED)))
            .child(
                div()
                    .min_w(px(40.))
                    .truncate()
                    .text_size(kit::text(kit::TITLE))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(theme::rgb(theme::STRONG))
                    .child(title),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(kit::text(13.))
                    .text_color(theme::rgb(theme::MUTED))
                    .when(!narrow, |d| d.child(about)),
            )
            .child(buttons)
    }

    /// What is wrong with the connection, while something is.
    pub(super) fn trouble(&self) -> Option<gpui::Div> {
        let error = self.state.last_error.as_ref();
        let (words, ground, color) = match self.state.conn {
            Some(ConnState::Reconnecting) => (Msg::ConnReconnecting, theme::WARN_BACK, theme::WARN),
            Some(ConnState::Offline) => (Msg::ConnOffline, theme::BAD_BACK, theme::BAD),
            _ if error.is_some() => (Msg::ConnOnline, theme::WARN_BACK, theme::WARN),
            _ => return None,
        };
        let words = match error {
            Some(e) => i18n::tf(
                Msg::StatusWithError,
                &[("status", i18n::t(words)), ("error", e)],
            ),
            None => i18n::t(words).to_string(),
        };
        Some(
            div()
                .flex_none()
                .flex()
                .items_center()
                .gap_2()
                .px_4()
                .py_1()
                .bg(theme::rgb(ground))
                .text_size(kit::text(kit::LABEL))
                .child(icon(Icon::Warning, 15., theme::rgb(color)))
                .child(div().min_w_0().child(words)),
        )
    }

    // ── panels ──

    fn panel_view(
        &mut self,
        panel: Panel,
        window: &Window,
        cx: &Context<Self>,
    ) -> Option<AnyElement> {
        match panel {
            Panel::None => None,
            Panel::Search => self.search_panel(window, cx),
            Panel::Notifications => self.notifications_panel(window, cx),
            Panel::NotificationPrefs => self.notification_prefs_panel(window, cx),
            Panel::Moderation => self.moderation_panel(window, cx),
            Panel::Roles => self.roles_panel(window, cx),
            Panel::AutoMod => self.automod_panel(window, cx),
            Panel::Community => self.community_panel(window, cx),
            Panel::Portability => self.portability_panel(window, cx),
            Panel::Friends => Some(self.friends_panel(cx)),
            Panel::Pins => Some(self.pins_panel(cx)),
            Panel::Saved => Some(self.saved_panel(cx)),
            Panel::Polls => Some(self.polls_panel(cx)),
            Panel::Later => Some(self.later_panel(cx)),
            Panel::Profile => Some(self.profile_panel(cx)),
            Panel::Appearance => Some(self.appearance_panel(cx)),
            Panel::Events => Some(self.events_panel(cx)),
            Panel::Groups => Some(self.groups_panel(cx)),
            Panel::Stickers => Some(self.stickers_panel(cx)),
            Panel::Bots => Some(self.bots_panel(cx)),
            Panel::Security => Some(self.security_panel(cx)),
            Panel::Sounds => Some(self.sounds_panel(cx)),
            Panel::Servers => Some(self.servers_panel(cx)),
        }
    }

    fn panel_head(&self, panel: Panel, cx: &Context<Self>) -> gpui::Div {
        let entry = panels().find(|(p, ..)| *p == panel);
        let (sign, title) = entry.map_or((Icon::Info, ""), |(_, s, m)| (s, i18n::t(m)));
        let close = Press::new("panel-close", i18n::t(Msg::Close));
        let close = self.icon_button(close, Icon::Close, false, cx, |v, w, cx| {
            v.close_panel(w, cx)
        });
        div()
            .h(px(HEADER))
            .flex_none()
            .flex()
            .items_center()
            .gap_2()
            .px_3()
            .child(icon(sign, 18., theme::rgb(theme::MUTED)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(kit::text(kit::TITLE))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(theme::rgb(theme::STRONG))
                    .child(title),
            )
            .child(close)
    }

    /// The panel that stands beside the conversation.
    pub(super) fn aside(
        &mut self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<gpui::Stateful<gpui::Div>> {
        let panel = self.state.active_panel.filter(|p| !in_settings(*p))?;
        let content = self.panel_view(panel, window, cx);
        let head = self
            .panel_head(panel, cx)
            .border_b_1()
            .border_color(theme::rgb(theme::LINE));
        let room = window.viewport_size().width;
        let over = room < px(MEDIUM);
        let width = px(self.state.layout.aside).min(room - px(RAIL));
        Some(
            div()
                .id("aside")
                .occlude()
                .relative()
                .w(width)
                .h_full()
                .flex_none()
                .flex()
                .flex_col()
                .border_l_1()
                .border_color(theme::rgb(theme::LINE))
                .bg(theme::rgb(theme::PANEL))
                .when(over, |d| d.absolute().top_0().right_0().shadow_lg())
                .child(head)
                .child(div().flex_1().min_h_0().children(content))
                .child(self.edge(Edge::Aside, cx)),
        )
    }

    pub(super) fn close_panel(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(panel) = self.state.active_panel {
            self.state.toggle_panel(panel);
        }
        window.focus(&self.composer.read(cx).focus_handle(cx));
        cx.notify();
    }

    /// The window of the settings, over everything else.
    pub(super) fn settings(
        &mut self,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let panel = self.state.active_panel.filter(|p| in_settings(*p))?;
        let content = self.panel_view(panel, window, cx);
        let room = window.viewport_size();
        let narrow = room.width < px(NARROW);
        let entry = |(target, sign, msg): Entry| {
            let on = target == panel;
            let name = i18n::t(msg);
            let look = div()
                .flex()
                .items_center()
                .gap_2()
                .h(px(34.))
                .px_2()
                .rounded(px(kit::SMALL))
                .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
                .when(!on, |d| d.hover(|d| d.bg(theme::rgb(theme::HERE))))
                .text_size(kit::text(13.))
                .text_color(theme::rgb(if on { theme::STRONG } else { theme::TEXT }))
                .child(icon(sign, 17., theme::rgb(theme::MUTED)))
                .when(!narrow, |d| {
                    d.child(div().flex_1().min_w_0().truncate().child(name))
                });
            let press = Press::new(format!("settings-{target:?}"), name).on(on);
            self.press(look, press, cx, move |v, _, cx| {
                if !v.state.is_panel_open(target) {
                    v.toggle_panel(target, cx);
                }
            })
        };
        let group = |msg| (!narrow).then(|| kit::overline(i18n::t(msg)).px_2().pt_3().pb_1());
        // Without a server there is one thing to do: get one.
        let some = match self.state.selected_server {
            Some(_) => SERVER.len(),
            None => 1,
        };
        let nav = div()
            .id("settings-nav")
            .w(px(if narrow { 52. } else { 216. }))
            .flex_none()
            .h_full()
            .overflow_y_scroll()
            .p_2()
            .flex()
            .flex_col()
            .gap(px(2.))
            .bg(theme::rgb(theme::ASIDE))
            .children(group(Msg::SettingsAccount))
            .children(ACCOUNT.into_iter().map(entry))
            .children(group(Msg::SettingsServer))
            .children(SERVER.into_iter().take(some).map(entry));
        let body = div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .flex_col()
            .child(self.panel_head(panel, cx).h(px(56.)))
            .child(div().flex_1().min_h_0().px_1().pb_3().children(content));
        let sheet = kit::raised()
            .w(px(920.).min(room.width - px(24.)))
            .h(px(680.).min(room.height - px(24.)))
            .overflow_hidden()
            .rounded(px(kit::CARD))
            .flex()
            .child(nav)
            .child(body);
        let sheet = div()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(kit::appear(sheet, "settings", self.state.layout.calm));
        let shade = shade().on_mouse_down(
            MouseButton::Left,
            cx.listener(|v, _, w, cx| v.close_panel(w, cx)),
        );
        let over = deferred(shade.child(sheet)).with_priority(1);
        Some(over.into_any_element())
    }

    /// A question that has to be answered first: a confirmation, or the password once more.
    pub(super) fn question(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let confirm = self.moderation_confirm_panel(cx);
        let again = self.step_up_panel(cx).map(|p| p.into_any_element());
        let what = confirm.or(again)?;
        let card = kit::raised()
            .w(px(420.))
            .max_w(relative(0.94))
            .p_2()
            .rounded(px(kit::CARD))
            .child(what);
        let over = deferred(shade().child(card)).with_priority(2);
        Some(over.into_any_element())
    }

    /// The looks of the program: theme, accent, size of text, motion.
    fn appearance_panel(&self, cx: &Context<Self>) -> AnyElement {
        use crate::theme::{Accent, Theme};
        let title = |msg| kit::overline(i18n::t(msg)).pt_4().pb_1();
        let line = || div().flex().flex_wrap().gap_2();
        let themes = [(None, "system", Msg::ThemeSystem)]
            .into_iter()
            .chain(Theme::ALL.map(|(theme, key, label)| (Some(theme), key, label)));
        let mut colours = line();
        for (theme, key, label) in themes {
            let on = theme::choice() == theme;
            // A small picture of the window in that theme.
            let of = theme.unwrap_or_else(theme::current);
            let part = |paint: theme::Paint| gpui::rgb(paint.in_theme(of));
            let bar = |width: f32, height: f32, paint| {
                div()
                    .w(px(width))
                    .h(px(height))
                    .rounded_sm()
                    .bg(part(paint))
            };
            let picture = div()
                .w(px(116.))
                .h(px(64.))
                .flex()
                .rounded(px(kit::SMALL))
                .overflow_hidden()
                .bg(part(theme::GROUND))
                .child(div().w(px(14.)).h_full().bg(part(theme::ASIDE)))
                .child(div().w(px(32.)).h_full().bg(part(theme::PANEL)))
                .child(
                    div()
                        .p_2()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(bar(40., 5., theme::TEXT))
                        .child(bar(28., 5., theme::MUTED))
                        .child(bar(34., 9., theme::CHOSEN_EDGE)),
                );
            let look = div()
                .p_1()
                .rounded(px(kit::ROUND))
                .bg(theme::rgb(if on { theme::CHOSEN } else { theme::RAISED }))
                .hover(|d| d.bg(theme::rgb(theme::CHOSEN)))
                .flex()
                .flex_col()
                .gap_1()
                .child(picture)
                .child(
                    div()
                        .px_1()
                        .text_size(kit::text(kit::LABEL))
                        .child(i18n::t(label)),
                );
            let name = format!("{}: {}", i18n::t(Msg::Theme), i18n::t(label));
            let press = Press::new(format!("theme-{key}"), name).on(on);
            colours = colours.child(self.press(look, press, cx, move |v, _, cx| {
                v.state.choose_theme(theme);
                theme::apply(cx);
            }));
        }
        let mut accents = line();
        for (accent, key, label) in Accent::ALL {
            let on = theme::accent_choice() == accent;
            let sample = div().size(px(12.)).rounded(px(6.));
            let look = kit::chip(i18n::t(label), on)
                .gap_2()
                .child(sample.bg(theme::sample(accent)));
            let name = format!("{}: {}", i18n::t(Msg::AccentColour), i18n::t(label));
            let press = Press::new(format!("accent-{key}"), name).on(on);
            accents = accents.child(self.press(look, press, cx, move |v, _, cx| {
                v.state.choose_accent(accent);
                theme::apply(cx);
            }));
        }
        let mut sizes = line();
        for size in kit::TEXT_SCALES {
            let on = self.state.layout.text == size;
            let label = format!("{size} %");
            let name = format!("{}: {label}", i18n::t(Msg::TextSize));
            let press = Press::new(format!("text-{size}"), name).on(on);
            let look = kit::chip(label, on);
            sizes = sizes.child(self.press(look, press, cx, move |v, _, cx| {
                v.state.arrange(|l| l.text = size);
                v.measure_again();
                cx.notify();
            }));
        }
        let calm = self.state.layout.calm;
        let name = i18n::t(Msg::ReduceMotion);
        let press = Press::new("reduce-motion", name).on(calm);
        let calm = self.press(kit::chip(name, calm), press, cx, |v, _, cx| {
            v.state.arrange(|l| l.calm = !l.calm);
            cx.notify();
        });
        div()
            .id("appearance-panel")
            .size_full()
            .overflow_y_scroll()
            .px_3()
            .child(title(Msg::Theme).pt_0())
            .child(colours)
            .child(title(Msg::AccentColour))
            .child(accents)
            .child(title(Msg::TextSize))
            .child(sizes)
            .child(div().pt_4().flex().child(calm))
            .into_any_element()
    }

    /// Text changed its size, so nothing is as high as it was.
    fn measure_again(&mut self) {
        for list in [&self.main_list, &self.thread_list, &self.channel_list] {
            let n = list.state.item_count();
            list.state.splice(0..n, n);
        }
    }

    /// What stands in the place of messages while there are none.
    pub(super) fn empty_conversation(&self) -> Option<gpui::Div> {
        let place = self.state.inbox.selected.is_some() || self.state.selected_channel.is_some();
        let log = self.state.current_log();
        if log.is_some_and(|l| !l.rows.is_empty()) {
            return None;
        }
        let (sign, title, hint) = if !place {
            (Icon::Message, Msg::NothingOpen, "")
        } else if log.is_none_or(|l| !l.loaded) {
            (Icon::Clock, Msg::Loading, "")
        } else {
            let hint = i18n::t(Msg::NoMessagesHint);
            (Icon::Message, Msg::NoMessagesYet, hint)
        };
        let nothing = kit::nothing(sign, i18n::t(title), hint);
        Some(nothing.absolute().inset_0())
    }
}

/// Darkens the window behind what has to be looked at.
fn shade() -> gpui::Div {
    div()
        .absolute()
        .inset_0()
        .occlude()
        .flex()
        .items_center()
        .justify_center()
        .bg(gpui::rgba(0x0000008c))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn names(s: &AppState) -> Vec<(Option<String>, Option<SideItem>)> {
        let rows = side_rows(s, "s").into_iter();
        rows.map(|r| (r.heading.map(|h| h.name), r.item)).collect()
    }

    #[test]
    fn channels_stand_under_their_category_and_fold_away() {
        let channel = |id: &str, kind: &str, section: &str| json!({"_id": id, "serverId": "s", "name": id, "type": kind, "category": section});
        let channels = json!([
            channel("a", "text", "One"),
            channel("b", "text", "One"),
            channel("v", "voice", "One"),
            channel("c", "text", "Two"),
        ]);
        let mut s = AppState::default();
        let channels = serde_json::from_value(channels).unwrap();
        s.channels.insert("s".into(), channels);
        let (one, two) = (Some("One".to_string()), Some("Two".to_string()));
        assert_eq!(
            names(&s),
            [
                (one.clone(), Some(SideItem::Text(0))),
                (None, Some(SideItem::Text(1))),
                (None, Some(SideItem::Voice(0))),
                (two.clone(), Some(SideItem::Text(2))),
            ]
        );
        let key = side_rows(&s, "s")[0].heading.clone().unwrap().key;
        s.layout.folded.insert(key);
        assert_eq!(
            names(&s),
            [(one.clone(), None), (two, Some(SideItem::Text(2)))]
        );
        // What is new or open is not hidden.
        s.channel_unread.insert("b".into(), 2);
        assert_eq!(names(&s)[0], (one, Some(SideItem::Text(1))));
    }

    #[test]
    fn every_panel_has_one_place() {
        let all: Vec<Panel> = panels().map(|(p, ..)| p).collect();
        for (i, panel) in all.iter().enumerate() {
            assert!(!all[..i].contains(panel), "{panel:?}");
        }
        assert_eq!(all.len(), 22);
    }
}
