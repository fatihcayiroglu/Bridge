//! The panel of the 3D social world: the picture, walking, the avatar editor and what can be done
//! about other people.
//!
//! As with Controller Pass, the panel and the accessibility tree are built from the same [`items`]
//! and [`lines`].

use std::{path::PathBuf, sync::Arc, time::Duration};

use bridge_game_core::{
    avatar::{Appearance, Emote, Part},
    kit::Vec2,
    world::District,
};
use gpui::{
    Context, Div, KeyDownEvent, KeyUpEvent, ObjectFit, RenderImage, Rgba, Task, Window, div, img,
    prelude::*, px, relative, rgb,
};

use crate::{
    a11y,
    control::Person,
    control_ui::{Tone, who},
    i18n::{self, Locale, Msg},
    state::AppState,
    ui::ClientView,
    world::{
        AvatarState, Reason, WorldCommand, WorldNotice, look_from_json, look_json,
        render::{Frame, HEIGHT, Renderer, WIDTH},
    },
};

/// Key context of the picture: letters walk instead of triggering shortcuts.
pub const CTX_WORLD: &str = "World";
const LEAVE_KEY: &str = "Tab";
const FRAME_EVERY: Duration = Duration::from_millis(33);

#[derive(Debug, Clone, PartialEq)]
pub enum Act {
    Enter,
    Leave,
    Send(WorldCommand),
    Edit,
    Change(Part),
    Select(String),
    /// Hides or shows this person, on this computer only.
    Hide(String),
}

/// One button. `slot` names its focus handle and accessibility node.
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub slot: usize,
    pub label: String,
    pub act: Act,
    pub tone: Tone,
}

const DOOR: usize = 0;
const EMOTE: usize = 1;
const EDIT: usize = 5;
const PART: usize = 6;
const PERSON: usize = PART + Part::ALL.len();
/// A world holds 16 people, this one included.
const MAX_OTHERS: usize = 15;
const ABOUT: usize = PERSON + MAX_OTHERS;
/// Focus handles needed.
pub const SLOTS: usize = ABOUT + 2 + Reason::ALL.len();

fn whose(avatar: &AvatarState) -> String {
    who(&Person {
        id: avatar.user_id.clone(),
        name: avatar.name.clone(),
    })
}

pub fn items(l: Locale, state: &AppState) -> Vec<Item> {
    let tx = |msg| i18n::text(l, msg).to_owned();
    let mut items = Vec::new();
    let mut add = |slot, label, act, tone| {
        items.push(Item {
            slot,
            label,
            act,
            tone,
        });
    };
    let Some(world) = &state.world else {
        if state.world_offered() && !state.world_joining {
            add(DOOR, tx(Msg::WorldEnter), Act::Enter, Tone::Plain);
        }
        return items;
    };
    add(DOOR, tx(Msg::WorldLeave), Act::Leave, Tone::Plain);

    let sitting = world.own().is_some_and(|me| me.emote == Emote::Sit);
    let sit = if sitting {
        (Msg::WorldStand, Emote::None)
    } else {
        (Msg::WorldSit, Emote::Sit)
    };
    let emotes = [
        (Msg::WorldWave, Emote::Wave),
        (Msg::WorldCheer, Emote::Cheer),
        (Msg::WorldDance, Emote::Dance),
        sit,
    ];
    for (i, (msg, emote)) in emotes.into_iter().enumerate() {
        let act = Act::Send(WorldCommand::Emote(emote));
        add(EMOTE + i, tx(msg), act, Tone::Plain);
    }

    if world.editing {
        add(EDIT, tx(Msg::WorldLookDone), Act::Edit, Tone::Chosen);
        for (i, part) in Part::ALL.into_iter().enumerate() {
            let msg = match part {
                Part::Skin => Msg::WorldPartSkin,
                Part::Hair => Msg::WorldPartHair,
                Part::HairColor => Msg::WorldPartHairColor,
                Part::Top => Msg::WorldPartTop,
                Part::Bottom => Msg::WorldPartBottom,
                Part::Hat => Msg::WorldPartHat,
            };
            let n = (state.world_look.get(part) + 1).to_string();
            let max = part.choices().to_string();
            let label = i18n::textf(l, msg, &[("n", &n), ("max", &max)]);
            add(PART + i, label, Act::Change(part), Tone::Plain);
        }
    } else {
        add(EDIT, tx(Msg::WorldLook), Act::Edit, Tone::Plain);
    }

    for (i, avatar) in world.others().take(MAX_OTHERS).enumerate() {
        let id = &avatar.user_id;
        let chosen = world.selected.as_ref() == Some(id);
        let tone = if chosen { Tone::Chosen } else { Tone::Plain };
        let select = Act::Select(id.clone());
        add(PERSON + i, whose(avatar), select, tone);
        if !chosen {
            continue;
        }
        let name = |msg| i18n::textf(l, msg, &[("name", &whose(avatar))]);
        let hide = if state.world_hidden.contains(id) {
            Msg::WorldShow
        } else {
            Msg::WorldHide
        };
        add(ABOUT, name(hide), Act::Hide(id.clone()), Tone::Plain);
        if world.can_remove {
            let user_id = id.clone();
            let remove = Act::Send(WorldCommand::Remove { user_id });
            add(ABOUT + 1, name(Msg::WorldRemove), remove, Tone::Danger);
        }
        for (i, reason) in Reason::ALL.into_iter().enumerate() {
            let msg = match reason {
                Reason::Harassment => Msg::WorldReportHarassment,
                Reason::Name => Msg::WorldReportName,
                Reason::Disruption => Msg::WorldReportDisruption,
                Reason::Other => Msg::WorldReportOther,
            };
            let user_id = id.clone();
            let report = Act::Send(WorldCommand::Report { user_id, reason });
            add(ABOUT + 2 + i, tx(msg), report, Tone::Plain);
        }
    }
    items.sort_by_key(|i| i.slot);
    items
}

/// What the panel says: where this person is, how many are here, and what happened last.
pub fn lines(l: Locale, state: &AppState) -> Vec<String> {
    let tx = |msg| i18n::text(l, msg).to_owned();
    let mut lines = Vec::new();
    if let Some(world) = &state.world {
        lines.push(tx(match world.district() {
            District::Plaza => Msg::WorldPlaza,
            District::Park => Msg::WorldPark,
            District::Arcade => Msg::WorldArcade,
            District::Festival => Msg::WorldFestival,
        }));
        let n = world.count().to_string();
        lines.push(i18n::textf(l, Msg::WorldPeople, &[("n", &n)]));
    } else if state.world_joining {
        lines.push(tx(Msg::WorldEntering));
    }
    let notice = state.world.as_ref().and_then(|w| w.notice);
    if let Some(notice) = notice.or(state.world_notice) {
        lines.push(tx(match notice {
            WorldNotice::Full => Msg::WorldErrFull,
            WorldNotice::Removed => Msg::WorldErrRemoved,
            WorldNotice::Forbidden => Msg::WorldErrForbidden,
            WorldNotice::Replaced => Msg::WorldErrReplaced,
            WorldNotice::Lost => Msg::WorldErrLost,
            WorldNotice::Failed => Msg::WorldErrFailed,
            WorldNotice::Reported => Msg::WorldReported,
            WorldNotice::ReportFailed => Msg::WorldErrReport,
        }));
    }
    lines
}

pub fn walk_label(l: Locale, focused: bool) -> String {
    if focused {
        i18n::textf(l, Msg::WorldWalkActive, &[("key", LEAVE_KEY)])
    } else {
        i18n::text(l, Msg::WorldWalkStart).into()
    }
}

/// Direction keys, by what they do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Way {
    Up,
    Down,
    Left,
    Right,
}

fn way(key: &str) -> Option<Way> {
    Some(match key.to_lowercase().as_str() {
        "w" | "up" => Way::Up,
        "s" | "down" => Way::Down,
        "a" | "left" => Way::Left,
        "d" | "right" => Way::Right,
        _ => return None,
    })
}

/// What drawing the world needs while this person is in it.
#[derive(Default)]
pub struct WorldView {
    /// The keys held on the picture, as pressed: two keys can mean the same direction.
    keys: Vec<String>,
    /// Runs while the world is open.
    running: Option<Task<()>>,
    renderer: Option<Renderer>,
    drawn: Option<bridge_game_core::scene::Scene>,
    picture: Option<Frame>,
    /// Pictures that were on screen; their textures are freed on the next draw.
    old: Vec<Arc<RenderImage>>,
    /// Where the avatar is kept between runs.
    look_file: Option<PathBuf>,
}

impl WorldView {
    fn direction(&self) -> Vec2 {
        let held = |w| f64::from(u8::from(self.keys.iter().any(|k| way(k) == Some(w))));
        // The camera looks towards -z.
        Vec2::new(
            held(Way::Right) - held(Way::Left),
            held(Way::Down) - held(Way::Up),
        )
    }
}

impl ClientView {
    /// Reads the saved avatar and saves later changes there.
    pub fn set_avatar_file(&mut self, path: PathBuf) {
        let saved = std::fs::read(&path).ok();
        let look = saved.and_then(|bytes| serde_json::from_slice(&bytes).ok());
        if let Some(look) = look.as_ref().and_then(look_from_json) {
            self.state.world_look = look;
        }
        self.world_view.look_file = Some(path);
    }

    fn save_look(&self, look: &Appearance) {
        if let Some(path) = &self.world_view.look_file
            && let Err(e) = std::fs::write(path, look_json(look).to_string())
        {
            eprintln!("the avatar could not be saved: {e}");
        }
    }

    /// Runs the button in `slot`, if it is still offered.
    pub(crate) fn activate_world(&mut self, slot: usize, cx: &mut Context<Self>) {
        let mut items = items(i18n::locale(), &self.state).into_iter();
        let Some(item) = items.find(|i| i.slot == slot) else {
            return;
        };
        let commands = match item.act {
            Act::Enter => self.state.enter_world(),
            Act::Leave => self.state.leave_world(),
            Act::Send(command) => self.state.world_command(command),
            Act::Change(part) => {
                self.state.world_look.cycle(part, true);
                let look = self.state.world_look;
                self.save_look(&look);
                self.state.world_command(WorldCommand::Look(look))
            }
            Act::Hide(id) => {
                if !self.state.world_hidden.remove(&id) {
                    self.state.world_hidden.insert(id);
                }
                vec![]
            }
            Act::Edit => {
                if let Some(world) = &mut self.state.world {
                    world.editing = !world.editing;
                }
                vec![]
            }
            Act::Select(id) => {
                if let Some(world) = &mut self.state.world {
                    world.selected = (world.selected.as_ref() != Some(&id)).then_some(id);
                }
                vec![]
            }
        };
        self.dispatch(commands, cx);
        self.sync_world(cx);
    }

    /// The picture lost the keyboard: stop walking.
    pub(crate) fn stop_walking(&mut self) {
        self.world_view.keys.clear();
    }

    /// The app is closing: the graphics driver must be idle before the process ends.
    pub(crate) fn stop_drawing(&mut self) {
        self.world_view.running = None;
        self.world_view.renderer = None;
    }

    /// Starts or stops drawing, depending on whether the world is open.
    pub(crate) fn sync_world(&mut self, cx: &mut Context<Self>) {
        if self.state.world.is_none() {
            let view = &mut self.world_view;
            view.keys.clear();
            view.running = None;
            view.renderer = None;
            view.drawn = None;
            view.old.extend(view.picture.take().map(|p| p.image));
            return;
        }
        if self.world_view.running.is_some() {
            return;
        }
        self.world_view.renderer = Renderer::start();
        self.world_view.running = Some(cx.spawn(async move |view, cx| {
            let start = cx.background_executor().now();
            loop {
                cx.background_executor().timer(FRAME_EVERY).await;
                let now = 1.0 + (cx.background_executor().now() - start).as_secs_f64();
                if view.update(cx, |v, cx| v.world_frame(now, cx)).is_err() {
                    return;
                }
            }
        }));
    }

    fn world_frame(&mut self, now: f64, cx: &mut Context<Self>) {
        let direction = self.world_view.direction();
        let Some(world) = &mut self.state.world else {
            return;
        };
        let before = world.district();
        let step = world.tick(now, direction);
        let mut changed = world.district() != before;
        let view = &mut self.world_view;
        if let Some(renderer) = &mut view.renderer {
            match renderer.frame() {
                Ok(Some(frame)) => {
                    let old = view.picture.replace(frame);
                    view.old.extend(old.map(|p| p.image));
                    changed = true;
                }
                Ok(None) => {}
                Err(()) => view.renderer = None,
            }
        }
        if let Some(renderer) = &mut view.renderer {
            let scene = world.scene(&self.state.world_hidden);
            // Nobody moved: the picture on screen is still right.
            if view.drawn.as_ref() != Some(&scene)
                && renderer.draw(&scene, world.labels(&self.state.world_hidden))
            {
                view.drawn = Some(scene);
            }
        }
        if let Some(step) = step {
            let commands = self.state.world_command(step);
            self.dispatch(commands, cx);
        } else if changed {
            cx.notify();
        }
    }

    fn world_button(&self, item: &Item, cx: &Context<Self>) -> gpui::AnyElement {
        let slot = item.slot;
        let chosen = item.tone == Tone::Chosen;
        div()
            .id(("world", slot))
            .relative()
            .flex()
            .items_center()
            .gap_1()
            .px_2()
            .py_1()
            .rounded(px(4.))
            .border_1()
            .border_color(rgb(if chosen { 0x5865f2 } else { 0x404249 }))
            .bg(rgb(match item.tone {
                Tone::Danger => 0xa12d2f,
                _ => 0x404249,
            }))
            .track_focus(&self.world_focus[slot])
            .focus(|d| d.border_color(rgb(0xffffff)))
            .children(self.swatch(&item.act))
            .child(if chosen {
                format!("✓ {}", item.label)
            } else {
                item.label.clone()
            })
            .child(a11y::track(a11y::world_id(slot).0, &self.bounds))
            .on_click(cx.listener(move |v, _, window, cx| {
                window.focus(&v.world_focus[slot]);
                v.activate_world(slot, cx);
            }))
            .into_any_element()
    }

    /// The colour a part of the avatar has now.
    fn swatch(&self, act: &Act) -> Option<Div> {
        let Act::Change(part) = act else { return None };
        let [r, g, b] = part.color(self.state.world_look.get(*part))?;
        let color = Rgba { r, g, b, a: 1.0 };
        Some(div().size(px(12.)).rounded(px(2.)).bg(color))
    }

    fn world_picture(&self, window: &Window, cx: &Context<Self>) -> gpui::AnyElement {
        const LABEL: f32 = 160.;
        let focused = self.world_walk_focus.is_focused(window);
        let picture = self.world_view.picture.as_ref();
        let labels = picture.map(|p| p.labels.as_slice()).unwrap_or_default();
        div()
            .id("world-picture")
            .key_context(CTX_WORLD)
            .track_focus(&self.world_walk_focus)
            .relative()
            .flex_none()
            .w(px(WIDTH as f32 * 0.8))
            .max_w_full()
            .h(px(HEIGHT as f32 * 0.8))
            .overflow_hidden()
            .rounded(px(4.))
            .bg(rgb(0x1e1f22))
            .border_2()
            .border_color(rgb(if focused { 0x23a55a } else { 0x404249 }))
            .children(picture.map(|p| img(p.image.clone()).size_full().object_fit(ObjectFit::Fill)))
            .children(labels.iter().map(|(name, [x, y])| {
                div()
                    .absolute()
                    .left(relative(*x))
                    .top(relative(*y))
                    .ml(px(-LABEL / 2.))
                    .mt(px(-10.))
                    .w(px(LABEL))
                    .flex()
                    .justify_center()
                    .child(
                        div()
                            .px_1()
                            .rounded(px(3.))
                            .bg(gpui::rgba(0x1e1f22cc))
                            .text_size(px(12.))
                            .truncate()
                            .child(name.clone()),
                    )
            }))
            .child(a11y::track(a11y::WORLD_WALK.0, &self.bounds))
            .on_click(cx.listener(|v, _, window, cx| {
                window.focus(&v.world_walk_focus);
                cx.notify();
            }))
            .on_key_down(cx.listener(|v, e: &KeyDownEvent, _, _| {
                let (key, m) = (&e.keystroke.key, &e.keystroke.modifiers);
                let shortcut = m.control || m.alt || m.platform;
                let keys = &mut v.world_view.keys;
                if !shortcut && way(key).is_some() && !keys.contains(key) {
                    keys.push(key.clone());
                }
            }))
            .on_key_up(cx.listener(|v, e: &KeyUpEvent, _, _| {
                let key = &e.keystroke.key;
                v.world_view.keys.retain(|k| !k.eq_ignore_ascii_case(key));
            }))
            .into_any_element()
    }

    /// Nothing while the server does not offer the world here and there is nothing to say.
    pub(crate) fn world_panel(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<gpui::AnyElement> {
        for image in std::mem::take(&mut self.world_view.old) {
            let _ = window.drop_image(image);
        }
        let l = i18n::locale();
        if !self.state.world_shown() {
            return None;
        }
        let items = items(l, &self.state);
        let row = |range: std::ops::Range<usize>| {
            let mut row = div().flex().flex_wrap().gap_1();
            for item in items.iter().filter(|i| range.contains(&i.slot)) {
                row = row.child(self.world_button(item, cx));
            }
            row
        };
        let status = div()
            .relative()
            .child(lines(l, &self.state).join(" · "))
            .child(a11y::track(a11y::WORLD_STATUS.0, &self.bounds));
        let mut panel = div()
            .id("world-panel")
            .flex()
            .flex_col()
            .gap_1()
            .mx_4()
            .my_1()
            .p_2()
            .rounded(px(4.))
            .bg(rgb(0x2b2d31))
            .border_1()
            .border_color(rgb(0x404249))
            .child(i18n::text(l, Msg::WorldTitle))
            .child(status);
        if self.state.world.is_some() {
            let focused = self.world_walk_focus.is_focused(window);
            panel = panel
                .child(self.world_picture(window, cx))
                .child(div().text_size(px(12.)).child(walk_label(l, focused)));
        }
        Some(
            panel
                .child(row(DOOR..PART))
                .child(row(PART..PERSON))
                .child(row(PERSON..ABOUT))
                .child(row(ABOUT..SLOTS))
                .into_any_element(),
        )
    }
}
