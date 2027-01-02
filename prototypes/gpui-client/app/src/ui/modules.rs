//! The parts of Bridge by name, whatever they are made of: one place to find them, the ones a
//! person likes on the rail, and the panels of a part side by side.
//!
//! A module is a way to panels that exist. It owns nothing, asks for nothing and draws nothing
//! until it is opened.

use gpui::{AnyElement, Corner, anchored, deferred, point};

use super::*;
use crate::appearance;
use crate::icons::Icon;
use crate::kit;

/// How many modules have a key of their own: the command key with 1 to 8.
pub(crate) const NUMBERED: usize = 8;

/// How many are remembered as used, and how many have room on the rail.
const RECENT: usize = 3;
pub(crate) const LIKED: usize = 8;

macro_rules! modules {
    ($($name:ident $key:literal $sign:ident $msg:ident [$($panel:ident),*];)*) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum Module { $($name,)* }

        impl Module {
            pub const ALL: &'static [Module] = &[$(Module::$name,)*];

            /// Its name in files. It never changes.
            pub fn key(self) -> &'static str {
                match self { $(Module::$name => $key,)* }
            }

            pub(crate) fn sign(self) -> Icon {
                match self { $(Module::$name => Icon::$sign,)* }
            }

            pub(crate) fn title(self) -> Msg {
                match self { $(Module::$name => Msg::$msg,)* }
            }

            /// The panels it is made of. The first is where it begins.
            pub(super) fn panels(self) -> &'static [Panel] {
                match self { $(Module::$name => &[$(Panel::$panel,)*],)* }
            }
        }
    };
}

modules! {
    Messages "messages" Message DirectMessages [Friends, Groups];
    Discover "discover" Globe ModuleDiscover [Servers, Community, Marketplace];
    Play "play" Gamepad ModulePlay [];
    World "world" Cube WorldTitle [Games];
    Workspace "workspace" Calendar ModuleWorkspace [Events, Polls, Later];
    Knowledge "knowledge" Bookmark ModuleKnowledge [Pages, Saved, Pins, Search];
    Media "media" Sound ModuleMedia [Sounds, Stickers];
    Automation "automation" Bot ModuleAutomation [Bots, AutoMod];
    Safety "safety" Shield Moderation [Moderation, Roles, Appeals];
    Identity "identity" User ModuleIdentity [Profile, Security];
    Connect "connect" Box Portability [Portability];
    Studio "studio" Palette Appearance [Appearance];
    Center "center" ShieldCheck ControlCenter [Center];
}

impl Module {
    pub fn named(key: &str) -> Option<Self> {
        Self::ALL.iter().copied().find(|m| m.key() == key)
    }

    pub(crate) fn of(panel: Panel) -> Option<Self> {
        (Self::ALL.iter().copied()).find(|m| m.panels().contains(&panel))
    }

    /// It lives in a voice channel.
    pub(super) fn needs_voice(self) -> bool {
        matches!(self, Module::Play | Module::World)
    }

    pub(super) fn needs_community(self) -> bool {
        matches!(
            self,
            Module::Automation | Module::Safety | Module::Workspace
        )
    }
}

/// Why an entry stands where it stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Group {
    Liked,
    Recent,
    Others,
}

/// All of them once: the liked ones in the person's order, the ones used last, the others.
fn ordered(liked: &[Module], recent: &[Module]) -> Vec<(Group, Module)> {
    let recent = recent.iter().filter(|m| !liked.contains(m)).take(RECENT);
    let recent: Vec<Module> = recent.copied().collect();
    let others = Module::ALL.iter().copied();
    let others = others.filter(|m| !liked.contains(m) && !recent.contains(m));
    let liked = liked.iter().map(|m| (Group::Liked, *m));
    let both = liked.chain(recent.iter().map(|m| (Group::Recent, *m)));
    both.chain(others.map(|m| (Group::Others, m))).collect()
}

impl ClientView {
    /// What is offered here: without a community there is nothing to moderate or to plan.
    fn module_offered(&self, module: Module) -> bool {
        if !self.state.part_on(module) {
            return false;
        }
        match module {
            _ if module.needs_community() => self.state.selected_server.is_some(),
            // Switched off on a server, or not said yet.
            Module::World => self.state.world_shown() || !self.state.in_voice_room(),
            _ => true,
        }
    }

    /// The modules offered here, in the order of their list.
    fn offered_modules(&self, recent: &[Module]) -> Vec<Module> {
        let worn = appearance::worn();
        let all = ordered(&worn.modules, recent);
        let offered = all.into_iter().filter(|(_, m)| self.module_offered(*m));
        offered.map(|(_, m)| m).collect()
    }

    /// Which have a number, in an order that using them does not change: the liked ones as the person put them,
    /// then the others as they always stand.
    fn numbered_modules(&self) -> Vec<Module> {
        let mut all = self.offered_modules(&[]);
        all.truncate(NUMBERED);
        all
    }

    pub(super) fn module_items(&self) -> Vec<menu::Item> {
        let numbered = self.numbered_modules();
        // The key that opens it from anywhere, beside what it is made of.
        let offered = self.offered_modules(&self.shell.recent).into_iter();
        offered
            .map(|m| {
                let item = self.module_item(m);
                let Some(at) = numbered.iter().position(|n| *n == m) else {
                    return item;
                };
                let key = menu::keys(&(at + 1).to_string());
                let detail = match item.detail.is_empty() {
                    true => key,
                    false => format!("{} · {key}", item.detail),
                };
                item.detail(detail)
            })
            .collect()
    }

    /// The command key with a number opens the module that has it; the list is not opened.
    pub(super) fn open_nth_module(&mut self, at: usize, cx: &mut Context<Self>) {
        if let Some(module) = self.numbered_modules().get(at).copied() {
            self.open_module(module, cx);
        }
    }

    /// The entry that opens it, also for the palette.
    pub(super) fn module_item(&self, module: Module) -> menu::Item {
        let panels = module.panels().iter();
        let parts = panels.filter_map(|p| shell::panel_title(*p));
        let parts: Vec<&str> = parts.map(i18n::t).collect();
        let voice = module.needs_voice() && !self.state.in_voice_room();
        let detail = match (voice, parts.len()) {
            (true, _) => i18n::t(Msg::ModuleInVoice).to_string(),
            (_, 0 | 1) => String::new(),
            _ => parts.join(" · "),
        };
        let key = format!("module-{}", module.key());
        let name = i18n::t(module.title());
        let open = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
            v.open_module(module, cx);
        };
        menu::Item::new(key, module.sign(), name, open).detail(detail)
    }

    pub(super) fn open_module(&mut self, module: Module, cx: &mut Context<Self>) {
        self.used(module);
        match module {
            Module::Messages => self.shell.home = true,
            // Whoever is in no room looks for others to play with first.
            Module::World if !self.state.in_voice_room() && self.state.games_offered() => {
                if !self.state.is_panel_open(Panel::Games) {
                    self.toggle_panel(Panel::Games, cx);
                }
            }
            _ if module.needs_voice() => {
                if !self.state.in_voice_room() {
                    self.state.inbox.notice = Some(i18n::t(Msg::JoinVoiceFirst).into());
                } else if self.room_part != Some(room::Part::Activities) {
                    self.show_part(room::Part::Activities, cx);
                }
            }
            _ => {
                let first = module.panels()[0];
                if !self.state.is_panel_open(first) {
                    self.toggle_panel(first, cx);
                }
            }
        }
        cx.notify();
    }

    /// Only while Bridge runs: what somebody opens is written nowhere.
    pub(super) fn used(&mut self, module: Module) {
        self.shell.recent.retain(|m| *m != module);
        self.shell.recent.insert(0, module);
        self.shell.recent.truncate(RECENT + LIKED);
    }

    fn like_module(&mut self, module: Module, cx: &mut Context<Self>) {
        let change = move |look: &mut appearance::Look| {
            if look.modules.contains(&module) {
                look.modules.retain(|m| *m != module);
            } else if look.modules.len() < LIKED {
                look.modules.push(module);
            }
        };
        self.change_look(change, cx);
    }

    fn move_module(&mut self, module: Module, cx: &mut Context<Self>) {
        let change = move |look: &mut appearance::Look| {
            let at = look.modules.iter().position(|m| *m == module);
            if let Some(at) = at.filter(|at| at + 1 < look.modules.len()) {
                look.modules.swap(at, at + 1);
            }
        };
        self.change_look(change, cx);
    }

    /// The part of Bridge on the screen.
    pub(super) fn module_here(&self) -> Option<Module> {
        self.state.active_panel.and_then(Module::of)
    }

    /// The panels of the same module, above the one that is open.
    pub(super) fn module_tabs(&self, panel: Panel, cx: &Context<Self>) -> Option<gpui::Div> {
        let module = Module::of(panel)?;
        let beside = module.panels().iter().copied();
        let beside: Vec<Panel> = beside.filter(|p| !shell::in_settings(*p)).collect();
        if beside.len() < 2 || kit::original() {
            return None;
        }
        let tabs = beside.into_iter().map(|target| {
            let on = target == panel;
            let name = shell::panel_title(target).map_or("", i18n::t);
            let look = div()
                // As wide as its words. What does not fit beside the others goes below them.
                .flex_auto()
                .min_w_0()
                .max_w_full()
                .min_h(px(28.))
                .px_2()
                .flex()
                .items_center()
                .justify_center()
                .rounded(kit::corner(kit::SMALL))
                .when(on, |d| d.bg(theme::rgb(theme::CHAT)))
                .when(!on, |d| d.hover(|d| d.bg(theme::rgb(theme::HERE))))
                .text_size(kit::text(kit::LABEL))
                .text_color(theme::rgb(if on { theme::STRONG } else { theme::MUTED }))
                .when(on, |d| d.font_weight(FontWeight::SEMIBOLD))
                .child(div().min_w_0().truncate().child(name));
            let press = Press::new(format!("tab-{target:?}"), name).on(on);
            self.press(look, press, cx, move |v, _, cx| {
                if !v.state.is_panel_open(target) {
                    v.toggle_panel(target, cx);
                }
            })
        });
        Some(
            div()
                .flex()
                .flex_wrap()
                .flex_none()
                .mx_2()
                .mt_2()
                .p(px(3.))
                .gap(px(2.))
                .rounded(kit::corner(kit::ROUND))
                .bg(theme::rgb(theme::RAISED))
                .children(tabs),
        )
    }

    pub(super) fn modules_view(
        &self,
        items: &[menu::Item],
        window: &Window,
        cx: &Context<Self>,
    ) -> AnyElement {
        let worn = appearance::worn();
        let all = ordered(&worn.modules, &self.shell.recent);
        let all = all.into_iter().filter(|(_, m)| self.module_offered(*m));
        let mut lines: Vec<AnyElement> = vec![];
        let mut above = None;
        for (at, ((group, module), item)) in all.zip(items).enumerate() {
            if above != Some(group) {
                let title = match group {
                    Group::Liked => Msg::ModulesLiked,
                    Group::Recent => Msg::ModulesRecent,
                    Group::Others => Msg::ModulesOthers,
                };
                let title = kit::overline(i18n::t(title)).px_2().pt_2().pb_1();
                lines.push(title.into_any_element());
                above = Some(group);
            }
            let liked = group == Group::Liked;
            let name = i18n::t(module.title());
            let said = if liked {
                Msg::ModuleUnlike
            } else {
                Msg::ModuleLike
            };
            let press = |key: &str, msg| {
                let key = format!("module-{key}-{}", module.key());
                Press::new(key, i18n::tf(msg, &[("name", name)]))
            };
            let pin = self
                .icon_button(press("like", said).on(liked), Icon::Pin, liked, cx, {
                    move |v, _, cx| v.like_module(module, cx)
                })
                .size(px(26.));
            let below = liked && worn.modules.last() != Some(&module);
            let later = below.then(|| {
                self.icon_button(press("later", Msg::MoveLater), Icon::Down, false, cx, {
                    move |v, _, cx| v.move_module(module, cx)
                })
                .size(px(26.))
            });
            let line = div().flex_1().min_w_0();
            let line = div()
                .flex()
                .items_center()
                .gap_0p5()
                .child(line.child(self.overlay_line(at, item, 38., cx)))
                .children(later)
                .child(pin);
            lines.push(line.into_any_element());
        }
        let room = window.viewport_size();
        let body = kit::raised()
            .id("modules")
            .p_1p5()
            .w(px(430.).min(room.width - px(24.)))
            .max_h(room.height - px(24.))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .children(lines);
        let holder = self
            .overlay_keys(div().id("menu").track_focus(&self.shell.menu_focus), cx)
            .occlude()
            .child(kit::appear(div().child(body), "modules"));
        let from = self.shell.overlay_from;
        let (corner, at) = match appearance::picked(appearance::Pick::RAIL) {
            "right" => (Corner::TopRight, point(from.left() - px(8.), from.top())),
            "top" => (Corner::TopLeft, point(from.left(), from.bottom() + px(8.))),
            "bottom" => (Corner::BottomLeft, point(from.left(), from.top() - px(8.))),
            _ => (Corner::TopLeft, point(from.right() + px(8.), from.top())),
        };
        let place = anchored()
            .anchor(corner)
            .position(at)
            .snap_to_window_with_margin(px(8.))
            .child(holder);
        deferred(place).with_priority(3).into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_panel_that_stands_for_itself_belongs_to_one_module() {
        // These say something about the place one is in, or change how Bridge tells.
        let apart = [
            Panel::Notifications,
            Panel::NotificationPrefs,
            Panel::Members,
            Panel::Sealed,
        ];
        for (panel, ..) in shell::panels() {
            let owners = Module::ALL.iter().filter(|m| m.panels().contains(&panel));
            let wanted = usize::from(!apart.contains(&panel));
            assert_eq!(owners.count(), wanted, "{panel:?}");
        }
    }

    /// D12-04-04: what was opened last stands first among the recent ones, once, and a few are kept.
    #[gpui::test]
    fn the_modules_used_last_come_first(cx: &mut gpui::TestAppContext) {
        cx.update(crate::ui::bind_keys);
        let (ui_link, _peer) = crate::backend::link();
        let commands = ui_link.commands.clone();
        let (view, cx) =
            cx.add_window_view(move |window, cx| ClientView::new(commands, window, cx));
        view.update(cx, |v, cx| {
            assert!(
                v.shell.recent.is_empty(),
                "nothing is remembered from before"
            );
            for module in [Module::Center, Module::Media, Module::Center] {
                v.open_module(module, cx);
            }
            let all = ordered(&[], &v.shell.recent);
            assert_eq!(
                all[..3],
                [
                    (Group::Recent, Module::Center),
                    (Group::Recent, Module::Media),
                    (Group::Others, all[2].1)
                ]
            );
            for module in Module::ALL {
                v.used(*module);
            }
            assert_eq!(v.shell.recent.len(), RECENT + LIKED);
            let recent = ordered(&[], &v.shell.recent);
            assert_eq!(
                recent.iter().filter(|(g, _)| *g == Group::Recent).count(),
                RECENT
            );
            assert_eq!(recent[0], (Group::Recent, *Module::ALL.last().unwrap()));
        });
    }

    /// D12-04-07: the command key with a number opens a module from anywhere, and using one does not move the others.
    #[gpui::test]
    fn the_command_key_with_a_number_opens_the_module_that_has_it(cx: &mut gpui::TestAppContext) {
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
            v
        });
        cx.simulate_resize(gpui::size(px(1300.), px(900.)));
        cx.run_until_parked();
        let numbered = view.read_with(cx, |v, _| v.numbered_modules());
        assert!(
            numbered.len() >= 3 && numbered.len() <= NUMBERED,
            "{numbered:?}"
        );
        cx.simulate_keystrokes("secondary-3");
        cx.run_until_parked();
        view.read_with(cx, |v, _| {
            assert_eq!(v.shell.recent.first(), Some(&numbered[2]));
            assert_eq!(v.numbered_modules(), numbered, "using one moves no number");
        });
        cx.simulate_keystrokes("secondary-1");
        cx.run_until_parked();
        view.read_with(cx, |v, _| {
            assert_eq!(v.shell.recent.first(), Some(&numbered[0]))
        });
        // The list says each one's key.
        let items = view.read_with(cx, |v, _| v.module_items());
        let first = items
            .iter()
            .find(|i| i.key == format!("module-{}", numbered[0].key()))
            .unwrap();
        assert!(first.detail.ends_with(&menu::keys("1")), "{}", first.detail);
    }

    /// D12-04-08: the rail folds away and comes back, by its key and by the palette; the modules still open by theirs.
    #[gpui::test]
    fn the_rail_folds_away_and_comes_back(cx: &mut gpui::TestAppContext) {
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
            v
        });
        cx.simulate_resize(gpui::size(px(1300.), px(900.)));
        cx.run_until_parked();
        let rail = |view: &gpui::Entity<ClientView>, cx: &mut gpui::VisualTestContext| {
            cx.run_until_parked();
            view.read_with(cx, |v, _| v.press_bounds("home").is_some())
        };
        assert!(rail(&view, cx));
        cx.simulate_keystrokes("secondary-shift-b");
        assert!(!rail(&view, cx));
        view.read_with(cx, |v, _| assert!(v.state.layout.rail_hidden));
        // Folded, a module still opens by its key.
        cx.simulate_keystrokes("secondary-1");
        cx.run_until_parked();
        view.read_with(cx, |v, _| assert!(!v.shell.recent.is_empty()));
        // The palette offers to bring it back.
        let offered = view.read_with(cx, |v, _| v.palette_items(i18n::t(Msg::RailToggle)));
        assert!(offered.iter().any(|item| item.key == "do-rail"));
        cx.simulate_keystrokes("secondary-shift-b");
        assert!(rail(&view, cx));
    }

    #[test]
    fn a_module_stands_once_and_the_liked_ones_first() {
        let liked = [Module::Studio, Module::Messages];
        let recent = [Module::Messages, Module::Media, Module::Center];
        let all = ordered(&liked, &recent);
        assert_eq!(all.len(), Module::ALL.len());
        let wanted = [
            (Group::Liked, Module::Studio),
            (Group::Liked, Module::Messages),
            (Group::Recent, Module::Media),
            (Group::Recent, Module::Center),
            (Group::Others, Module::Discover),
        ];
        assert_eq!(all[..5], wanted);
        for module in Module::ALL {
            assert_eq!(all.iter().filter(|(_, m)| m == module).count(), 1);
            assert_eq!(Module::named(module.key()), Some(*module));
        }
    }
}
