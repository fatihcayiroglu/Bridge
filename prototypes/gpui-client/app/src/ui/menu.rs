//! What opens over the window for a moment: menus, the palette of commands, the emoji.
//!
//! Up and Down choose, Enter does it, Escape goes back to where the keyboard was. The entries are
//! buttons like all others, so assistive technology and Tab reach them too.

use std::rc::Rc;

use gpui::accessibility::accesskit::NodeId;
use gpui::{AnyElement, ClipboardItem, Corner, anchored, deferred, point};

use super::*;
use crate::icons::{Icon, icon};
use crate::kit;

/// What is open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Overlay {
    /// The panels of the server.
    Server,
    /// The panels that have no button in the header.
    More,
    /// What can be added to a message.
    Compose,
    Emoji,
    /// What can be done with a message.
    Row {
        in_thread: bool,
        id: String,
    },
    Palette,
    /// The parts of Bridge.
    Modules,
    /// The ways to look at the pictures of others.
    Watch,
    /// Somebody in the voice channel. `picture`: only that one of theirs.
    Person {
        /// The button it belongs to.
        from: String,
        user: String,
        picture: Option<String>,
    },
    /// Choosing a screen, a window or a camera to share.
    Share,
}

pub(super) type Run = Rc<dyn Fn(&mut ClientView, &mut Window, &mut Context<ClientView>)>;

/// One line of a menu, or of the palette.
#[derive(Clone)]
pub(super) struct Item {
    pub key: String,
    pub sign: Icon,
    pub label: String,
    /// The keys that do the same, or where it is.
    pub detail: String,
    /// Cannot be undone.
    pub bad: bool,
    pub run: Run,
}

impl Item {
    pub fn new(
        key: impl Into<String>,
        sign: Icon,
        label: impl Into<String>,
        run: impl Fn(&mut ClientView, &mut Window, &mut Context<ClientView>) + 'static,
    ) -> Self {
        Item {
            key: key.into(),
            sign,
            label: label.into(),
            detail: String::new(),
            bad: false,
            run: Rc::new(run),
        }
    }

    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = detail.into();
        self
    }

    pub fn bad(mut self) -> Self {
        self.bad = true;
        self
    }

    fn panel((panel, sign, msg): (Panel, Icon, Msg)) -> Self {
        let name = i18n::t(msg);
        Item::new(format!("open-{panel:?}"), sign, name, move |v, _, cx| {
            if !v.state.is_panel_open(panel) {
                v.toggle_panel(panel, cx)
            }
        })
        .detail(panel_key(panel))
    }
}

/// The letter that opens a panel while a list has the keyboard.
fn panel_key(panel: Panel) -> &'static str {
    match panel {
        Panel::Search => "F",
        Panel::Notifications => "N",
        Panel::Moderation => "M",
        Panel::NotificationPrefs => "P",
        Panel::Roles => "R",
        Panel::AutoMod => "O",
        Panel::Community => "V",
        Panel::Portability => "X",
        _ => "",
    }
}

/// How `key` with the key for commands is written on this system.
pub(super) fn keys(key: &str) -> String {
    match cfg!(target_os = "macos") {
        true => format!(
            "{}⌘{}",
            if key.starts_with("Shift+") { "⇧" } else { "" },
            key.trim_start_matches("Shift+")
        ),
        false => format!("Ctrl+{key}"),
    }
}

/// How many entries of the palette are shown.
const PALETTE_ROWS: usize = 9;
const EMOJI_COLUMNS: usize = 8;
const EMOJI: [&str; 48] = [
    "😀", "😄", "😂", "🤣", "😊", "😍", "😘", "😎", "🤩", "🥳", "🤔", "🤨", "😐", "😴", "😢", "😭",
    "😡", "😱", "🥺", "😅", "🙄", "😉", "😇", "🤗", "👍", "👎", "👏", "🙌", "🙏", "💪", "👋", "🤝",
    "✌️", "👌", "❤️", "💔", "🔥", "✨", "🎉", "💯", "✅", "❌", "⚠️", "👀", "🚀", "☕", "🎮", "🎵",
];

/// Letters that people mix up when they type quickly are the same here.
fn plain(text: &str) -> String {
    text.chars()
        .flat_map(|c| match c {
            'İ' | 'I' | 'ı' => vec!['i'],
            c => c.to_lowercase().collect(),
        })
        .collect()
}

/// How well `label` answers `query`; less is better.
pub(super) fn rank(label: &str, query: &str) -> Option<usize> {
    let (label, query) = (plain(label), plain(query));
    let query = query.trim();
    if query.is_empty() {
        return Some(0);
    }
    if label.starts_with(query) {
        return Some(0);
    }
    if label.split_whitespace().any(|word| word.starts_with(query)) {
        return Some(1);
    }
    let words = query.split_whitespace().all(|word| label.contains(word));
    words.then_some(2)
}

impl ClientView {
    pub(super) fn open_menu(&mut self, what: Overlay, window: &mut Window, cx: &mut Context<Self>) {
        if self.shell.overlay.as_ref() == Some(&what) {
            return self.close_overlay(window, cx);
        }
        if self.shell.overlay.is_none() {
            self.shell.back_to = window.focused(cx);
        }
        let opener = match &what {
            Overlay::Server => "server-menu".to_string(),
            Overlay::More => "more".into(),
            Overlay::Compose => "compose-add".into(),
            Overlay::Emoji => "compose-emoji".into(),
            Overlay::Row { id, .. } => format!("row-more-{id}"),
            Overlay::Palette => String::new(),
            Overlay::Modules => "modules".into(),
            Overlay::Watch => "watch-menu".into(),
            Overlay::Person { from, .. } => from.clone(),
            Overlay::Share => "room-pictures".into(),
        };
        // Where the button was drawn last: the next frame is not on screen yet.
        self.shell.overlay_from = self.press_bounds(&opener).unwrap_or_default();
        let field = self.shell.palette_field.read(cx).focus_handle(cx);
        let search = self.shell.share_field.read(cx).focus_handle(cx);
        let focus = match what {
            Overlay::Palette => &field,
            Overlay::Share => &search,
            _ => &self.shell.menu_focus,
        };
        window.focus(focus);
        self.shell.overlay = Some(what);
        self.shell.overlay_at = 0;
        cx.notify();
    }

    pub(super) fn open_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let field = self.shell.palette_field.clone();
        field.update(cx, |f, cx| f.set_text("", cx));
        self.open_menu(Overlay::Palette, window, cx);
    }

    /// Closes what is open and gives the keyboard back.
    pub(super) fn close_overlay(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.shell.overlay = None;
        let back = self.shell.back_to.take();
        window.focus(&back.unwrap_or_else(|| self.composer.read(cx).focus_handle(cx)));
        cx.notify();
    }

    /// An overlay whose subject or keyboard is gone goes too.
    pub(super) fn tidy_overlay(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let sharing = self.shell.overlay == Some(Overlay::Share);
        if sharing && !self.may_show() {
            self.close_overlay(window, cx);
        }
        if self.shell.overlay != Some(Overlay::Share) {
            self.end_picker(window);
        }
        let Some(overlay) = self.shell.overlay.clone() else {
            return;
        };
        if let Overlay::Row { in_thread, id } = &overlay
            && !self.rows(*in_thread).iter().any(|row| row.id == *id)
        {
            self.close_overlay(window, cx);
        }
    }

    pub(super) fn overlay_items(&self, cx: &gpui::App) -> Vec<Item> {
        match &self.shell.overlay {
            None => vec![],
            Some(Overlay::Server) => {
                let on = shell::SERVER.into_iter();
                let on = on.filter(|e| self.state.panel_on(e.0));
                on.map(Item::panel).collect()
            }
            Some(Overlay::More) => {
                let above = shell::header_buttons(&self.state);
                let fits = self.shell.header_fits.get();
                let above = &above[above.len().saturating_sub(fits)..];
                let items = shell::BESIDE.into_iter();
                let games = self.state.games_offered();
                let items = items.filter(|e| e.0 != Panel::Games || games);
                let items = items.filter(|e| self.state.panel_on(e.0));
                let items = items.filter(|e| !above.iter().any(|a| a.0 == e.0));
                let mut items: Vec<Item> = items.map(Item::panel).collect();
                items.push(
                    Item::new(
                        "all-modules",
                        Icon::Grid,
                        i18n::t(Msg::Modules),
                        |v, w, cx| v.open_menu(Overlay::Modules, w, cx),
                    )
                    .detail(keys("J")),
                );
                items.push(
                    Item::new(
                        "palette",
                        Icon::Keyboard,
                        i18n::t(Msg::PaletteTitle),
                        |v, w, cx| v.open_palette(w, cx),
                    )
                    .detail(keys("K")),
                );
                items
            }
            Some(Overlay::Modules) => self.module_items(),
            Some(Overlay::Watch) => self.watch_items(),
            Some(Overlay::Share) => self.share_items(cx),
            Some(Overlay::Person { user, picture, .. }) => {
                self.person_items(user, picture.as_deref())
            }
            Some(Overlay::Compose) => self.compose_items(),
            Some(Overlay::Emoji) => EMOJI
                .into_iter()
                .map(|emoji| {
                    let key = format!("emoji-{emoji}");
                    Item::new(key, Icon::Smile, emoji, move |v, _, cx| {
                        v.composer
                            .update(cx, |f, cx| f.replace_selection(emoji, cx));
                    })
                })
                .collect(),
            Some(Overlay::Row { in_thread, id }) => self.row_items(*in_thread, id),
            Some(Overlay::Palette) => {
                let query = self.shell.palette_field.read(cx).text().to_string();
                self.palette_items(&query)
            }
        }
    }

    /// What the composer can add besides text.
    pub(super) fn compose_items(&self) -> Vec<Item> {
        let mut items = vec![];
        let forum = self.state.forum_channel().is_some();
        // A thread takes words only; these would all go to the channel.
        if self.state.inbox.target == ComposerTarget::Thread {
            return items;
        }
        if self.state.channel_on_screen().is_some() && !forum {
            items.push(Item::new(
                "attach",
                Icon::Attach,
                i18n::t(Msg::AttachFile),
                |v, _, cx| v.pick_attachment(cx),
            ));
        }
        let panels = [Panel::Stickers, Panel::Polls, Panel::Later];
        let add = shell::BESIDE.into_iter();
        let add = add.filter(|(p, ..)| panels.contains(p) && self.state.panel_on(*p));
        items.extend(add.map(|entry| Item::panel(entry).detail("")));
        items
    }

    pub(super) fn palette_items(&self, query: &str) -> Vec<Item> {
        let mut found: Vec<(usize, Item)> = vec![];
        let mut offer = |item: Item| {
            if let Some(rank) = rank(&item.label, query) {
                found.push((rank, item));
            }
        };
        for (i, c) in self.state.inbox.convs.iter().enumerate() {
            let key = c.key.clone();
            let sign = match &c.key {
                ConvKey::Dm(_) => Icon::User,
                ConvKey::Group(_) => Icon::Group,
            };
            let go = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                v.select_conversation(key.clone(), cx)
            };
            let place = i18n::t(Msg::DirectMessages);
            offer(Item::new(format!("go-conv-{i}"), sign, &c.title, go).detail(place));
        }
        for (i, s) in self.state.servers.iter().enumerate() {
            for channel in self.state.text_channels(&s.id) {
                let (server, id) = (s.id.clone(), channel.id.clone());
                let sign = shell::channel_sign(&channel.kind);
                let key = format!("go-channel-{id}");
                let go = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                    v.shell.home = false;
                    v.select_server(&server, cx);
                    v.select_channel(&id, cx);
                    v.reveal_selected_channel();
                };
                offer(Item::new(key, sign, &channel.name, go).detail(&s.name));
            }
            let id = s.id.clone();
            let go = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                v.shell.home = false;
                v.select_server(&id, cx);
            };
            let place = i18n::t(Msg::SettingsServer);
            offer(Item::new(format!("go-server-{i}"), Icon::Globe, &s.name, go).detail(place));
        }
        // A module of one panel is that panel.
        for module in modules::Module::ALL {
            let whole = module.panels().len() != 1 || *module == modules::Module::World;
            if whole && self.state.part_on(*module) {
                offer(self.module_item(*module));
            }
        }
        let server = self.state.selected_server.is_some();
        for entry in shell::panels() {
            let of_server = shell::SERVER.iter().any(|(p, ..)| *p == entry.0);
            let off = entry.0 == Panel::Games && !self.state.games_offered();
            let off = off || !self.state.panel_on(entry.0);
            if !off && (server || !of_server || entry.0 == Panel::Servers) {
                offer(Item::panel(entry));
            }
        }
        for (i, s) in self.state.servers.iter().enumerate() {
            for channel in self.state.voice_channels(&s.id) {
                let (server, id) = (s.id.clone(), channel.id.clone());
                let sign = shell::channel_sign(&channel.kind);
                let go = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                    v.shell.home = false;
                    v.select_server(&server, cx);
                    v.act(|s| s.join_voice(&id), cx);
                };
                let name = crate::social::channel_name(channel);
                let key = format!("go-voice-{i}-{}", channel.id);
                offer(Item::new(key, sign, name, go).detail(&s.name));
            }
        }
        for item in self.room_items() {
            offer(item);
        }
        let prefs = &self.state.voice_prefs;
        let (mic, sign) = if prefs.muted {
            (Msg::Unmute, Icon::Mic)
        } else {
            (Msg::Mute, Icon::MicOff)
        };
        offer(
            Item::new("do-mute", sign, i18n::t(mic), |v, _, cx| {
                v.act(|s| s.toggle_mute(), cx)
            })
            .detail(keys("Shift+M")),
        );
        let ears = if prefs.deafened {
            Msg::Undeafen
        } else {
            Msg::Deafen
        };
        offer(
            Item::new("do-deafen", Icon::Headphones, i18n::t(ears), |v, _, cx| {
                v.act(|s| s.toggle_deafen(), cx)
            })
            .detail(keys("Shift+D")),
        );
        let sidebar = i18n::t(Msg::SidebarToggle);
        offer(
            Item::new("do-sidebar", Icon::Sidebar, sidebar, |v, w, cx| {
                v.toggle_sidebar(w, cx)
            })
            .detail(keys("B")),
        );
        let rail = i18n::t(Msg::RailToggle);
        offer(
            Item::new("do-rail", Icon::Sidebar, rail, |v, _, cx| v.toggle_rail(cx))
                .detail(keys("Shift+B")),
        );
        for (theme, key, label) in theme::Theme::ALL {
            let label = format!("{}: {}", i18n::t(Msg::Theme), i18n::t(label));
            let key = format!("do-theme-{key}");
            offer(Item::new(key, Icon::Palette, label, move |v, _, cx| {
                v.change_look(move |l| l.dress(Some(theme)), cx)
            }));
        }
        for (i, look) in self.state.looks.profiles().iter().enumerate() {
            let label = format!("{}: {}", i18n::t(Msg::StudioProfiles), look.name);
            let key = format!("do-profile-{i}");
            offer(Item::new(key, Icon::Palette, label, move |v, _, cx| {
                v.wear_profile(i, cx)
            }));
        }
        found.sort_by_key(|(rank, _)| *rank);
        found.truncate(60);
        found.into_iter().map(|(_, item)| item).collect()
    }

    /// The chosen entry moves, and begins again at the end.
    /// An arrow key goes to what has the keyboard: the part of a screen, a slider, or the entries.
    fn arrow(&mut self, by: (i32, i32), row: isize, window: &Window, cx: &mut Context<Self>) {
        if !self.step_part(by, false, window, cx) && !self.step_focused(by.0 - by.1, window, cx) {
            self.step_overlay(row, cx);
        }
    }

    pub(super) fn step_overlay(&mut self, by: isize, cx: &mut Context<Self>) {
        let n = self.overlay_items(cx).len();
        if n > 0 {
            let at = self.shell.overlay_at as isize + by;
            self.shell.overlay_at = at.rem_euclid(n as isize) as usize;
        }
        cx.notify();
    }

    pub(super) fn run_overlay(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        let items = self.overlay_items(cx);
        let Some(item) = items.get(at) else {
            return;
        };
        if self.shell.overlay != Some(Overlay::Share) {
            self.close_overlay(window, cx);
        }
        (item.run.clone())(self, window, cx);
        cx.notify();
    }

    pub(crate) fn palette_open(&self) -> bool {
        self.shell.overlay == Some(Overlay::Palette)
    }

    pub(crate) fn palette_text(&self, cx: &gpui::App) -> String {
        self.shell.palette_field.read(cx).text().to_string()
    }

    /// The entry that has the keyboard, for assistive technology.
    pub(crate) fn overlay_node(&self, window: &Window, cx: &gpui::App) -> Option<NodeId> {
        let items = self.overlay_items(cx);
        self.press_id(&items.get(self.overlay_choice(window, cx))?.key)
    }

    /// The chosen entry: the one Tab went to, or the one Up and Down went to.
    fn overlay_choice(&self, window: &Window, cx: &gpui::App) -> usize {
        let focused = self.focused_press(window);
        let has_it = |item: &Item| focused.is_some() && self.press_id(&item.key) == focused;
        let at = self.overlay_items(cx).iter().position(has_it);
        at.unwrap_or(self.shell.overlay_at)
    }

    pub(super) fn overlay_line(
        &self,
        at: usize,
        item: &Item,
        height: f32,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let on = at == self.shell.overlay_at;
        let words = if item.bad { theme::BAD } else { theme::TEXT };
        let sign = if item.bad { theme::BAD } else { theme::MUTED };
        let look = div()
            .flex()
            .items_center()
            .gap_2()
            .h(px(height))
            .px_2()
            .rounded(kit::corner(kit::SMALL))
            .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
            .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
            .text_size(kit::text(kit::NOTE))
            .text_color(theme::rgb(words))
            .child(icon(item.sign, 17., theme::rgb(sign)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(item.label.clone()),
            )
            .when(!item.detail.is_empty(), |d| {
                d.child(
                    div()
                        .max_w(gpui::relative(0.6))
                        .truncate()
                        .text_size(kit::text(kit::CAPTION))
                        .text_color(theme::rgb(theme::MUTED))
                        .child(item.detail.clone()),
                )
            });
        let press = Press::new(item.key.clone(), item.label.clone());
        self.press(look, press, cx, move |v, w, cx| v.run_overlay(at, w, cx))
    }

    /// What is open, where it belongs.
    pub(super) fn overlay_view(&self, window: &Window, cx: &Context<Self>) -> Option<AnyElement> {
        let overlay = self.shell.overlay.as_ref()?;
        let items = self.overlay_items(cx);
        if *overlay == Overlay::Palette {
            return Some(self.palette_view(&items, window, cx));
        }
        if *overlay == Overlay::Modules {
            return Some(self.modules_view(&items, window, cx));
        }
        if *overlay == Overlay::Share {
            return Some(self.share_view(&items, window, cx));
        }
        let corner = match overlay {
            Overlay::Server | Overlay::Person { .. } => Corner::TopLeft,
            Overlay::Compose => Corner::BottomLeft,
            Overlay::Emoji => Corner::BottomRight,
            Overlay::More
            | Overlay::Row { .. }
            | Overlay::Palette
            | Overlay::Modules
            | Overlay::Watch
            | Overlay::Share => Corner::TopRight,
        };
        let from = self.shell.overlay_from;
        let gap = px(6.);
        let at = match corner {
            Corner::TopLeft => point(from.left(), from.bottom() + gap),
            Corner::TopRight => point(from.right(), from.bottom() + gap),
            Corner::BottomLeft => point(from.left(), from.top() - gap),
            Corner::BottomRight => point(from.right(), from.top() - gap),
        };
        let body = if *overlay == Overlay::Emoji {
            let faces = items.iter().enumerate().map(|(i, item)| {
                let on = i == self.shell.overlay_at;
                let look = div()
                    .size(px(34.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(kit::corner(kit::SMALL))
                    .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
                    .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
                    .text_size(crate::kit::text(crate::kit::EMOJI))
                    .child(item.label.clone());
                let press = Press::new(item.key.clone(), item.label.clone());
                self.press(look, press, cx, move |v, w, cx| v.run_overlay(i, w, cx))
            });
            kit::raised()
                .p_1p5()
                .w(px(34. * EMOJI_COLUMNS as f32 + 14.))
                .flex()
                .flex_wrap()
                .children(faces)
        } else {
            let lines = items.iter().enumerate();
            let lines = lines.map(|(i, item)| self.overlay_line(i, item, 34., cx));
            kit::raised()
                .p_1()
                .w(px(250.))
                .flex()
                .flex_col()
                .children(lines)
        };
        let holder = self
            .overlay_keys(div().id("menu").track_focus(&self.shell.menu_focus), cx)
            .occlude()
            .child(kit::appear(body, "menu"));
        let place = anchored()
            .anchor(corner)
            .position(at)
            .snap_to_window_with_margin(px(8.))
            .child(holder);
        Some(deferred(place).with_priority(3).into_any_element())
    }

    pub(super) fn overlay_keys(
        &self,
        el: gpui::Stateful<gpui::Div>,
        cx: &Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let row = match self.shell.overlay {
            Some(Overlay::Emoji) => EMOJI_COLUMNS as isize,
            Some(Overlay::Share) => self.share_columns() as isize,
            _ => 1,
        };
        el.key_context(CTX_OVERLAY)
            .on_action(cx.listener(move |v, _: &ListUp, w, cx| v.arrow((0, -1), -row, w, cx)))
            .on_action(cx.listener(move |v, _: &ListDown, w, cx| v.arrow((0, 1), row, w, cx)))
            .on_action(cx.listener(|v, _: &RowLeft, w, cx| v.arrow((-1, 0), -1, w, cx)))
            .on_action(cx.listener(|v, _: &RowRight, w, cx| v.arrow((1, 0), 1, w, cx)))
            .on_action(cx.listener(|v, _: &ListActivate, w, cx| {
                if !v.typed_number(true, w, cx) {
                    v.run_overlay(v.overlay_choice(w, cx), w, cx)
                }
            }))
            .on_action(cx.listener(|v, _: &OverlayClose, w, cx| {
                if !v.share_step_back(w, cx) {
                    v.close_overlay(w, cx)
                }
            }))
            .on_mouse_down_out(cx.listener(|v, _, w, cx| v.close_overlay(w, cx)))
    }

    fn palette_view(&self, items: &[Item], window: &Window, cx: &Context<Self>) -> AnyElement {
        let at = self.shell.overlay_at;
        // The chosen one stays in sight.
        let first = (at + 1).saturating_sub(PALETTE_ROWS);
        let shown = items.iter().enumerate().skip(first).take(PALETTE_ROWS);
        let lines: Vec<_> = shown
            .map(|(i, item)| self.overlay_line(i, item, 40., cx).into_any_element())
            .collect();
        let field = div()
            .relative()
            .flex()
            .items_center()
            .gap_2()
            .px_3()
            .h(px(52.))
            .border_b(kit::line())
            .border_color(theme::rgb(theme::LINE))
            .child(icon(Icon::Search, 18., theme::rgb(theme::MUTED)))
            .child(div().flex_1().child(self.shell.palette_field.clone()))
            .child(a11y::track(a11y::PALETTE.0, &self.bounds));
        let nothing = items.is_empty().then(|| {
            div()
                .p_4()
                .text_color(theme::rgb(theme::MUTED))
                .child(i18n::t(Msg::PaletteNone))
        });
        let room = window.viewport_size();
        let body = kit::raised()
            .w(px(560.).min(room.width - px(24.)))
            .rounded(kit::corner(kit::CARD))
            .overflow_hidden()
            .child(field)
            .child(div().p_1().children(lines).children(nothing));
        let holder = self
            .overlay_keys(div().id("palette"), cx)
            .occlude()
            .child(kit::appear(body, "palette"));
        let shade = div()
            .absolute()
            .inset_0()
            .occlude()
            .flex()
            .justify_center()
            .items_start()
            .pt((room.height * 0.14).min(px(120.)))
            .bg(gpui::rgba(0x00000066))
            .child(holder);
        deferred(shade).with_priority(3).into_any_element()
    }

    pub(super) fn copy_row(&mut self, in_thread: bool, id: &str, cx: &mut Context<Self>) {
        if let Some(row) = self.rows(in_thread).iter().find(|row| row.id == id) {
            cx.write_to_clipboard(ClipboardItem::new_string(row.content.clone()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_palette_finds_words_whatever_the_case_or_the_dot() {
        assert_eq!(rank("İstatistik kanalı", "istat"), Some(0));
        assert_eq!(rank("ISPARTA", "ısp"), Some(0));
        assert_eq!(rank("Genel sohbet", "soh"), Some(1));
        assert_eq!(rank("Genel sohbet", "het"), None);
        assert_eq!(rank("Genel sohbet", "bet gen"), Some(2));
        assert_eq!(rank("Genel sohbet", "  "), Some(0));
    }

    #[gpui::test]
    fn ctrl_k_opens_the_palette_which_finds_a_conversation_and_goes_there(
        cx: &mut gpui::TestAppContext,
    ) {
        use crate::messaging::{ConvKey, ConvSummary, Face};
        cx.update(crate::ui::bind_keys);
        cx.executor().allow_parking();
        let (ui_link, peer) = crate::backend::link();
        std::mem::forget(peer);
        let commands = ui_link.commands.clone();
        let (view, cx) = cx.add_window_view(move |window, cx| {
            let mut v = ClientView::new(commands, window, cx);
            let me = serde_json::json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
            v.state.apply(crate::state::NetEvent::LoggedIn {
                user: serde_json::from_value(me).unwrap(),
            });
            v.state.conn = Some(crate::state::ConnState::Online);
            let conv = |id: &str, title: &str| ConvSummary {
                key: ConvKey::Dm(id.into()),
                title: title.into(),
                face: Face::default(),
                peer_id: Some(id.into()),
                unread: 0,
                last_at: 0.,
                encrypted: false,
            };
            v.state.inbox.convs = vec![conv("d1", "Ayşe Yılmaz"), conv("d2", "Kerem")];
            v
        });
        cx.simulate_resize(gpui::size(px(1300.), px(900.)));
        cx.run_until_parked();
        // Ctrl+K (Cmd+K on a Mac) opens it, wherever the focus is.
        cx.simulate_keystrokes("secondary-k");
        cx.run_until_parked();
        view.read_with(cx, |v, _| {
            assert_eq!(v.shell.overlay, Some(Overlay::Palette))
        });
        // What is typed finds a conversation by its name, whatever the case.
        cx.simulate_input("AYŞE");
        cx.run_until_parked();
        let found = view.read_with(cx, |v, cx| {
            let typed = v.shell.palette_field.read(cx).text().to_string();
            v.palette_items(&typed)
                .into_iter()
                .map(|item| item.key)
                .collect::<Vec<_>>()
        });
        assert_eq!(
            found.first().map(String::as_str),
            Some("go-conv-0"),
            "{found:?}"
        );
        assert!(!found.iter().any(|key| key == "go-conv-1"), "{found:?}");
        // Enter goes there and closes the palette.
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        view.read_with(cx, |v, _| {
            assert_eq!(v.shell.overlay, None);
            assert_eq!(v.state.inbox.selected, Some(ConvKey::Dm("d1".into())));
        });
    }

    #[test]
    fn no_emoji_is_offered_twice() {
        for (i, emoji) in EMOJI.iter().enumerate() {
            assert!(!EMOJI[..i].contains(emoji), "{emoji}");
        }
    }
}
