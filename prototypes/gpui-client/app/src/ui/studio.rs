//! The Appearance Studio. It stands beside the conversation, so the window itself shows what every
//! change does. Nothing is kept until it is applied, and the bar that says so is there until then.
//!
//! Whatever is dragged here has buttons that do the same.

use std::path::{Path, PathBuf};

use gpui::{
    AnyElement, Background, PathPromptOptions, Point, RenderImage, linear_color_stop,
    linear_gradient, relative,
};

use bridge_shell::battery;
use bridge_shell::load::{Load, Meter, Strain};

use super::*;
use crate::appearance::{self, Dial, FONTS, HEADER, LAYOUTS, Look, Page, Pick, Rule, When};
use crate::forms;
use crate::icons::{Icon, icon};
use crate::kit;
use crate::pictures;
use crate::storage::Storage;
use crate::theme::{Accent, Paint, Theme, Tint};

/// Where the picture of the arrangement is; not a node of the accessibility tree.
const MAP: u64 = 9_000_293;
/// Where the plane of colours is.
const PLANE: u64 = 9_000_294;
/// A picture file larger than this is not opened.
const PICTURE_BYTES: u64 = 40 * 1024 * 1024;
const PICTURE_WIDTH: u32 = 1920;
/// The look was drawn this long without harm.
const PROVEN: std::time::Duration = std::time::Duration::from_secs(10);
const LOOK_AROUND: std::time::Duration = std::time::Duration::from_secs(10);
/// The battery is asked every so many times.
const BATTERY_EVERY: u32 = 3;

/// The numbers a colour is made of: red, green, blue, then hue, saturation, lightness.
const CHANNELS: [(&str, Msg, f32); 6] = [
    ("red", Msg::ColourRed, 255.),
    ("green", Msg::ColourGreen, 255.),
    ("blue", Msg::ColourBlue, 255.),
    ("hue", Msg::ColourHue, 360.),
    ("saturation", Msg::ColourSaturation, 100.),
    ("lightness", Msg::ColourLightness, 100.),
];

/// What the mouse holds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Grab {
    Dial(Dial),
    Channel(usize),
    Plane,
    /// A part of the window, by the place it is about.
    Part(Pick),
    /// A button of the header.
    Button(Panel),
}

pub(crate) struct Studio {
    /// The computer runs on its battery, or draws without a graphics card.
    sparing: bool,
    load: Option<Load>,
    strain: Strain,
    /// What is kept on this computer, as last seen by the control center.
    pub(super) stored: Option<Storage>,
    pub(super) fault: Option<crate::kept::Fault>,
    pub colour: Entity<TextField>,
    pub font: Entity<TextField>,
    pub name: Entity<TextField>,
    pub from: Entity<TextField>,
    pub to: Entity<TextField>,
    grab: Option<Grab>,
    /// Grey has no hue and black no saturation: what was chosen last is remembered.
    hsl: (f32, f32, f32),
    fonts: Vec<String>,
    /// Pictures are kept here.
    dir: Option<PathBuf>,
    picture: Option<Arc<RenderImage>>,
    /// The picture that is shown or on its way: its name and how blurred it is.
    wanted: Option<(String, u32)>,
}

impl Studio {
    /// The folder of everything that is kept on this computer.
    pub(super) fn data_dir(&self) -> Option<PathBuf> {
        Some(self.dir.as_ref()?.parent()?.to_path_buf())
    }

    pub(super) fn new(cx: &mut Context<ClientView>) -> Self {
        let field = |cx: &mut Context<ClientView>, most| {
            cx.new(|cx| {
                let mut f = TextField::new(cx);
                f.multiline = false;
                f.placeholder = "".into();
                f.model.max_chars = Some(most);
                f.defer_submit_clear = true;
                f
            })
        };
        let colour = field(cx, 9);
        cx.subscribe(&colour, |v, _, event: &TextFieldEvent, cx| {
            if let TextFieldEvent::Changed = event {
                v.colour_written(cx);
            }
        })
        .detach();
        let font = field(cx, appearance::LONGEST_NAME);
        cx.subscribe(&font, |_, _, event: &TextFieldEvent, cx| {
            if let TextFieldEvent::Changed = event {
                cx.notify();
            }
        })
        .detach();
        let name = field(cx, appearance::LONGEST_NAME);
        cx.subscribe(&name, |v, _, event: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(_) = event {
                v.rename_profile(cx);
            }
        })
        .detach();
        let (from, to) = (field(cx, 5), field(cx, 5));
        for time in [&from, &to] {
            cx.subscribe(time, |v, _, event: &TextFieldEvent, cx| {
                if let TextFieldEvent::Submitted(_) = event {
                    v.add_hours(cx);
                }
            })
            .detach();
        }
        Studio {
            sparing: false,
            load: None,
            strain: Strain::default(),
            stored: None,
            fault: None,
            colour,
            font,
            name,
            from,
            to,
            grab: None,
            hsl: (0., 0., 0.),
            fonts: vec![],
            dir: None,
            picture: None,
            wanted: None,
        }
    }
}

fn overline(msg: Msg) -> gpui::Div {
    kit::overline(i18n::t(msg)).pt_4().pb_1()
}

fn line() -> gpui::Div {
    div().flex().flex_wrap().items_center().gap_1p5()
}

fn note(words: impl Into<SharedString>, color: Paint) -> gpui::Div {
    div()
        .py_1()
        .text_size(kit::text(kit::LABEL))
        .text_color(theme::rgb(color))
        .child(words.into())
}

/// `value` without a fraction where it has none.
fn words(value: f32, unit: &str) -> String {
    let value = (value * 10.).round() / 10.;
    let digits = usize::from(value.fract() != 0.);
    match unit.trim() {
        "%" => i18n::percent(value, digits),
        _ => format!("{}{unit}", i18n::number(value, digits)),
    }
}

/// Takes a picture in: smaller, without anything else that was in the file. Its name is made of what
/// is in it.
fn take_picture(from: &Path, dir: &Path) -> Option<String> {
    use std::hash::{Hash, Hasher};
    if std::fs::metadata(from).ok()?.len() > PICTURE_BYTES {
        return None;
    }
    let mut reader = image::ImageReader::open(from).ok()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_000);
    limits.max_image_height = Some(16_000);
    limits.max_alloc = Some(320 * 1024 * 1024);
    reader.limits(limits);
    let picture = reader.with_guessed_format().ok()?.decode().ok()?;
    let picture = if picture.width() > PICTURE_WIDTH || picture.height() > PICTURE_WIDTH {
        picture.thumbnail(PICTURE_WIDTH, PICTURE_WIDTH)
    } else {
        picture
    };
    let picture = image::DynamicImage::ImageRgb8(picture.to_rgb8());
    let mut hash = std::hash::DefaultHasher::new();
    picture.as_bytes().hash(&mut hash);
    let name = format!("{:016x}", hash.finish());
    let mut file = std::io::Cursor::new(vec![]);
    picture.write_to(&mut file, image::ImageFormat::Png).ok()?;
    std::fs::create_dir_all(dir).ok()?;
    let path = dir.join(format!("{name}.png"));
    bridge_shell::fsutil::write_atomic(&path, &file.into_inner()).ok()?;
    Some(name)
}

fn show_picture(dir: &Path, name: &str, blur: u32) -> Option<RenderImage> {
    let mut picture = image::open(dir.join(format!("{name}.png")))
        .ok()?
        .to_rgba8();
    if blur > 0 {
        // What is blurred needs no detail, and a small picture is blurred quickly.
        let small = image::DynamicImage::ImageRgba8(picture).thumbnail(640, 640);
        picture = image::imageops::fast_blur(&small.to_rgba8(), blur as f32 / 3.);
    }
    // GPUI wants blue first.
    picture.pixels_mut().for_each(|p| p.0.swap(0, 2));
    Some(RenderImage::new([image::Frame::new(picture)]))
}

/// Without a graphics card every picture costs the processor.
fn drawn_by_the_processor(cx: &mut App) -> bool {
    cx.windows().into_iter().any(|window| {
        let specs = window.update(cx, |_, window, _| window.gpu_specs());
        specs.is_ok_and(|specs| specs.is_some_and(|specs| specs.is_software_emulated))
    })
}

impl ClientView {
    // ── the looks and the window ──

    /// Take the looks kept in `dir`, and watch the clock for the rules.
    pub fn keep_looks_in(&mut self, dir: &Path, cx: &mut Context<Self>) {
        self.studio.dir = Some(dir.join("looks"));
        let said = self.state.keep_looks_in(dir.join("appearance.json"));
        if let Some(said) = said {
            self.state.inbox.notice = Some(i18n::t(said).into());
        }
        cx.on_app_quit(|v, _| {
            v.state.looks_are_good();
            async {}
        })
        .detach();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(PROVEN).await;
            let _ = this.update(cx, |v, _| v.state.looks_are_good());
            let (mut meter, mut on_battery) = (Meter::default(), false);
            for turn in 0u32.. {
                if this.update(cx, |v, cx| v.follow_rules(cx)).is_err() {
                    return;
                }
                let look = cx.background_executor().spawn(async move {
                    if turn.is_multiple_of(BATTERY_EVERY) {
                        on_battery = battery::on_battery().unwrap_or(false);
                    }
                    let load = meter.read();
                    (on_battery, load, meter)
                });
                let load;
                (on_battery, load, meter) = look.await;
                let _ = this.update(cx, |v, cx| {
                    v.studio.sparing = on_battery || drawn_by_the_processor(cx);
                    v.feel(load, cx);
                });
                cx.background_executor().timer(LOOK_AROUND).await;
            }
        })
        .detach();
        self.look_changed(cx);
    }

    /// Everything is drawn again in the look of now.
    fn look_changed(&mut self, cx: &mut Context<Self>) {
        theme::apply(cx);
        self.set_pace();
        self.measure_again();
        self.fetch_picture(cx);
        let due = self.state.look_due();
        self.dispatch(due, cx);
        cx.notify();
    }

    /// Do with less while the computer is short of something.
    pub(crate) fn feel(&mut self, load: Option<Load>, cx: &mut Context<Self>) {
        let before = self.studio.strain;
        let strain = load.map_or(Strain::default(), |load| before.after(&load));
        self.studio.load = load;
        self.studio.strain = strain;
        appearance::set_strained(strain.processor);
        self.set_pace();
        if let Some(load) = load {
            self.images.budget = pictures::budget(load.memory, strain.memory);
            self.fit_pictures(cx);
        }
        if strain.memory && !before.memory {
            self.state.forget_quiet_channels();
        }
        let changed = (strain.memory, strain.processor) != (before.memory, before.processor);
        let shown = [Panel::Appearance, Panel::Center];
        if changed || shown.map(|p| self.state.is_panel_open(p)).contains(&true) {
            cx.notify();
        }
    }

    fn set_pace(&self) {
        let sparing = self.studio.sparing || self.studio.strain.processor;
        let (rate, hold) = appearance::worn().pace(sparing);
        gpui::set_frame_pace(rate, hold);
    }

    pub(super) fn follow_rules(&mut self, cx: &mut Context<Self>) {
        use chrono::Timelike;
        let now = chrono::Local::now();
        let minute = (now.hour() * 60 + now.minute()) as u16;
        if self.state.follow_rules(minute) {
            self.look_changed(cx);
        }
    }

    /// Change the look and keep it.
    pub(super) fn change_look(&mut self, change: impl Fn(&mut Look), cx: &mut Context<Self>) {
        self.state.change_look(change);
        self.look_changed(cx);
    }

    /// Change the look on trial; the same `name` again goes on with the same step.
    pub(super) fn try_look(
        &mut self,
        name: &str,
        change: impl FnOnce(&mut Look),
        cx: &mut Context<Self>,
    ) {
        self.state.studio.error = None;
        self.state.try_look(name, change);
        self.look_changed(cx);
    }

    /// One of the steps that have no parameter: undo, apply, …
    fn look_step(&mut self, step: fn(&mut AppState), cx: &mut Context<Self>) {
        step(&mut self.state);
        self.fill_studio(cx);
        self.look_changed(cx);
    }

    pub(super) fn wear_profile(&mut self, at: usize, cx: &mut Context<Self>) {
        self.state.wear_profile(at);
        self.look_came(cx);
    }

    /// Another profile is worn than the studio was about.
    pub(super) fn look_came(&mut self, cx: &mut Context<Self>) {
        self.state.studio.offered = None;
        self.state.studio.deleting = false;
        self.fill_studio(cx);
        self.look_changed(cx);
    }

    /// The way out of a look nobody can read.
    pub fn safe_look(&mut self, cx: &mut Context<Self>) {
        self.state.studio.offered = None;
        self.look_step(AppState::safe_look, cx);
    }

    /// What is behind the window.
    pub(super) fn backdrop(&self) -> Option<AnyElement> {
        let worn = appearance::worn();
        let behind = div().absolute().inset_0();
        match worn.pick(Pick::GROUND) {
            "gradient" => {
                let stop = |paint, at| linear_color_stop(theme::rgb(paint), at);
                let from = stop(theme::MARKED, 0.);
                let ground = linear_gradient(worn.dial(Dial::ANGLE), from, stop(theme::GROUND, 1.));
                Some(behind.bg(ground).into_any_element())
            }
            "picture" => {
                let fit = match worn.pick(Pick::FIT) {
                    "whole" => gpui::ObjectFit::Contain,
                    _ => gpui::ObjectFit::Cover,
                };
                let picture = img(self.studio.picture.clone()?)
                    .size_full()
                    .object_fit(fit);
                let behind = behind.opacity(worn.dial(Dial::PICTURE) / 100.);
                Some(behind.child(picture).into_any_element())
            }
            _ => None,
        }
    }

    /// Get the picture the look wants, away from the thread that draws.
    fn fetch_picture(&mut self, cx: &mut Context<Self>) {
        let worn = appearance::worn();
        let wanted = (worn.picture.clone())
            .filter(|_| worn.pick(Pick::GROUND) == "picture")
            .map(|name| (name, worn.dial(Dial::BLUR) as u32));
        if self.studio.wanted == wanted {
            return;
        }
        self.studio.wanted = wanted.clone();
        let (Some(dir), Some(wanted)) = (self.studio.dir.clone(), wanted) else {
            return self.put_picture(None, cx);
        };
        let (name, blur) = wanted.clone();
        let found = cx.background_spawn(async move { show_picture(&dir, &name, blur) });
        cx.spawn(async move |this, cx| {
            let found = found.await.map(Arc::new);
            let _ = this.update(cx, |v, cx| {
                if v.studio.wanted.as_ref() == Some(&wanted) {
                    v.put_picture(found, cx);
                }
            });
        })
        .detach();
    }

    fn put_picture(&mut self, picture: Option<Arc<RenderImage>>, cx: &mut Context<Self>) {
        if let Some(old) = std::mem::replace(&mut self.studio.picture, picture) {
            cx.drop_image(old, None);
        }
        cx.notify();
    }

    // ── colours ──

    /// The colour that is mixed now.
    fn colour(&self) -> u32 {
        let look = self.state.looks.edited();
        match self.state.studio.paint {
            None => match look.tint {
                Tint::Own(color) => color,
                Tint::Named(accent) => accent.shown(),
            },
            Some(paint) => {
                let mixed = look.mixed.get(&paint).copied();
                mixed.unwrap_or_else(|| paint.hex())
            }
        }
    }

    fn set_colour(&mut self, color: u32, cx: &mut Context<Self>) {
        let paint = self.state.studio.paint;
        let name = paint.map_or("accent", Paint::name);
        self.try_look(
            name,
            |look| match paint {
                None => look.tint = Tint::Own(color),
                Some(paint) => {
                    look.mixed.insert(paint, color);
                }
            },
            cx,
        );
    }

    /// Hue, saturation and lightness of the colour, as the person left them.
    fn hsl(&self) -> (f32, f32, f32) {
        let (h, s, l) = self.studio.hsl;
        let color = self.colour();
        if theme::from_hsl(h, s, l) == color {
            (h, s, l)
        } else {
            theme::to_hsl(color)
        }
    }

    fn channel(&self, at: usize) -> f32 {
        let (h, s, l) = self.hsl();
        match at {
            0..3 => ((self.colour() >> (16 - 8 * at)) & 0xff) as f32,
            3 => h,
            4 => s * 100.,
            _ => l * 100.,
        }
    }

    fn set_channel(&mut self, at: usize, value: f32, cx: &mut Context<Self>) {
        let value = value.clamp(0., CHANNELS[at].2);
        if at < 3 {
            let shift = 16 - 8 * at;
            let rest = self.colour() & !(0xff << shift);
            return self.put_colour(rest | (value.round() as u32) << shift, cx);
        }
        let (mut h, mut s, mut l) = self.hsl();
        match at {
            3 => h = value,
            4 => s = value / 100.,
            _ => l = value / 100.,
        }
        self.put_hsl(h, s, l, cx);
    }

    fn put_hsl(&mut self, h: f32, s: f32, l: f32, cx: &mut Context<Self>) {
        self.studio.hsl = (h.min(359.9), s, l);
        let (h, s, l) = self.studio.hsl;
        self.put_colour(theme::from_hsl(h, s, l), cx);
    }

    /// A colour that was not typed: the field follows.
    fn put_colour(&mut self, color: u32, cx: &mut Context<Self>) {
        self.set_colour(color, cx);
        self.fill_colour(cx);
    }

    fn fill_colour(&mut self, cx: &mut Context<Self>) {
        let text = theme::write_hex(self.colour());
        self.studio.colour.update(cx, |f, cx| f.set_text(&text, cx));
    }

    fn colour_written(&mut self, cx: &mut Context<Self>) {
        let color = theme::parse_hex(self.studio.colour.read(cx).text());
        if let Some(color) = color.filter(|color| *color != self.colour()) {
            self.set_colour(color, cx);
        }
    }

    fn mix_paint(&mut self, paint: Option<Paint>, cx: &mut Context<Self>) {
        self.state.studio.paint = paint;
        self.fill_colour(cx);
        cx.notify();
    }

    /// The fields say what the look says.
    fn fill_studio(&mut self, cx: &mut Context<Self>) {
        self.fill_colour(cx);
        let name = self.state.looks.kept().name.clone();
        self.studio.name.update(cx, |f, cx| f.set_text(&name, cx));
    }

    fn go_to(&mut self, page: Page, cx: &mut Context<Self>) {
        let studio = &mut self.state.studio;
        (studio.page, studio.deleting, studio.error) = (page, false, None);
        self.fill_studio(cx);
        cx.notify();
    }

    // ── dragging ──

    fn grab(&mut self, grab: Grab, at: Point<Pixels>, cx: &mut Context<Self>) {
        self.studio.grab = Some(grab);
        self.drag_dial(at, true, cx);
    }

    /// The mouse moved; while it holds something, that follows.
    pub(super) fn drag_dial(&mut self, to: Point<Pixels>, held: bool, cx: &mut Context<Self>) {
        let Some(grab) = self.studio.grab else {
            return;
        };
        if !held {
            self.studio.grab = None;
            return;
        }
        // From 0 to 1 across what was drawn last.
        let within = |bounds: gpui::Bounds<Pixels>| {
            let x = (to.x - bounds.left()) / bounds.size.width.max(px(1.));
            let y = (to.y - bounds.top()) / bounds.size.height.max(px(1.));
            (x.clamp(0., 1.), y.clamp(0., 1.))
        };
        let of_id = |id: u64| self.bounds.borrow().get(&id).copied().map(within);
        let of_key = |key: &str| self.press_bounds(key).map(within);
        match grab {
            Grab::Dial(dial) => {
                let Some((x, _)) = of_key(&format!("dial-{}", dial.key())) else {
                    return;
                };
                let info = dial.info();
                let value = info.least + x * (info.most - info.least);
                self.try_look(dial.key(), |l| l.turn(dial, value), cx);
            }
            Grab::Channel(at) => {
                if let Some((x, _)) = of_key(&format!("channel-{}", CHANNELS[at].0)) {
                    self.set_channel(at, x * CHANNELS[at].2, cx);
                }
            }
            Grab::Plane => {
                if let Some((x, y)) = of_id(PLANE) {
                    let (h, ..) = self.hsl();
                    let (s, l) = plane_to_sl(x, y);
                    self.put_hsl(h, s, l, cx);
                }
            }
            Grab::Part(pick) => {
                let Some((x, y)) = of_id(MAP) else {
                    return;
                };
                let side = nearest(pick, x, y);
                self.try_look(pick.key(), |l| l.choose(pick, side), cx);
            }
            Grab::Button(panel) => {
                let look = self.state.looks.edited();
                let over = look.header.iter().position(|other| {
                    let bounds = self.press_bounds(&format!("header-{other:?}"));
                    bounds.is_some_and(|b| b.contains(&to))
                });
                let here = look.header.iter().position(|other| *other == panel);
                if let (Some(over), Some(here)) = (over, here)
                    && over != here
                {
                    self.move_header(panel, over as isize - here as isize, cx);
                }
            }
        }
    }

    fn move_header(&mut self, panel: Panel, by: isize, cx: &mut Context<Self>) {
        let change = |look: &mut Look| {
            let Some(at) = look.header.iter().position(|p| *p == panel) else {
                return;
            };
            let to = at.saturating_add_signed(by).min(look.header.len() - 1);
            let panel = look.header.remove(at);
            look.header.insert(to, panel);
        };
        self.try_look("header", change, cx);
    }

    // ── profiles ──

    pub(crate) fn rename_profile(&mut self, cx: &mut Context<Self>) {
        let name = self.studio.name.read(cx).text().to_string();
        let at = self.state.looks.active();
        self.state.rename_profile(at, &name);
        self.fill_studio(cx);
        cx.notify();
    }

    pub(crate) fn add_hours(&mut self, cx: &mut Context<Self>) {
        let at = |field: &Entity<TextField>| appearance::parse_clock(field.read(cx).text());
        match (at(&self.studio.from), at(&self.studio.to)) {
            (Some(from), Some(to)) if from != to => {
                self.add_rule(When::Between(from, to), cx);
                for field in [self.studio.from.clone(), self.studio.to.clone()] {
                    field.update(cx, |f, cx| f.set_text("", cx));
                }
            }
            _ => {
                self.state.studio.error = Some(i18n::t(Msg::RuleBadTime).into());
                cx.notify();
            }
        }
    }

    fn add_rule(&mut self, when: When, cx: &mut Context<Self>) {
        let profile = self.state.looks.kept().name.clone();
        let mut rules = self.state.looks.rules.clone();
        // One profile for one time.
        rules.retain(|rule| rule.when != when);
        rules.push(Rule { when, profile });
        self.state.studio.error = None;
        self.state.set_look_rules(rules);
        self.follow_rules(cx);
        cx.notify();
    }

    /// Asks for a file, and goes on with it when there is one.
    fn with_file(
        &self,
        cx: &mut Context<Self>,
        run: impl FnOnce(&mut Self, PathBuf, &mut Context<Self>) + 'static,
    ) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: None,
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(mut paths))) = paths.await
                && let Some(path) = paths.pop()
            {
                let _ = this.update(cx, |v, cx| run(v, path, cx));
            }
        })
        .detach();
    }

    fn export_look(&self, cx: &mut Context<Self>) {
        let look = self.state.looks.edited();
        let safe = |c: char| if c.is_alphanumeric() { c } else { '-' };
        let name: String = look.name.chars().map(safe).collect();
        let (text, name) = (look.export(), format!("{name}.bridge-look.json"));
        let dir = dirs::document_dir()
            .or_else(dirs::home_dir)
            .unwrap_or_default();
        let path = cx.prompt_for_new_path(&dir, Some(&name));
        cx.spawn(async move |this, cx| {
            let Ok(Ok(Some(path))) = path.await else {
                return;
            };
            let write = move || bridge_shell::fsutil::write_atomic(&path, text.as_bytes());
            let written = cx.background_spawn(async move { write() }).await;
            if written.is_err() {
                let _ = this.update(cx, |v, cx| {
                    v.state.studio.error = Some(i18n::t(Msg::ActionFailed).into());
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Show the look in a file, without keeping it.
    pub fn offer_look(&mut self, text: &[u8], cx: &mut Context<Self>) {
        match Look::read(text) {
            Ok((mut look, unknown)) => {
                self.state.cancel_look();
                look.pace_like(self.state.looks.edited());
                self.try_look("", |on_trial| *on_trial = look, cx);
                self.state.studio.offered = Some(unknown);
            }
            Err(why) => self.state.studio.error = Some(why.words().into()),
        }
        cx.notify();
    }

    fn import_look(&mut self, cx: &mut Context<Self>) {
        self.with_file(cx, |v, path, cx| {
            use std::io::Read;
            // Not more than is needed to see that it is too much.
            let mut text = vec![];
            let most = appearance::LARGEST as u64 + 1;
            let read =
                std::fs::File::open(path).and_then(|file| file.take(most).read_to_end(&mut text));
            match read {
                Ok(_) => v.offer_look(&text, cx),
                Err(_) => {
                    v.state.studio.error = Some(i18n::t(Msg::ActionFailed).into());
                    cx.notify();
                }
            }
        });
    }

    /// Keep the look of a file as a profile of one's own.
    fn take_offered(&mut self, cx: &mut Context<Self>) {
        let look = self.state.looks.edited().clone();
        self.state.studio.offered = None;
        self.state.cancel_look();
        if !self.state.add_profile(look) {
            self.state.studio.error = Some(i18n::t(Msg::ActionFailed).into());
        }
        self.fill_studio(cx);
        self.look_changed(cx);
    }

    fn choose_picture(&mut self, cx: &mut Context<Self>) {
        let Some(dir) = self.studio.dir.clone() else {
            return;
        };
        self.with_file(cx, |_, path, cx| {
            let taken = cx.background_spawn(async move { take_picture(&path, &dir) });
            cx.spawn(async move |this, cx| {
                let taken = taken.await;
                let _ = this.update(cx, |v, cx| match taken {
                    Some(name) => v.try_look(
                        "",
                        |l| {
                            l.picture = Some(name);
                            l.choose(Pick::GROUND, "picture");
                            if l.dial(Dial::PANELS) > 90. {
                                l.turn(Dial::PANELS, 75.);
                            }
                        },
                        cx,
                    ),
                    None => {
                        v.state.studio.error = Some(i18n::t(Msg::PictureBad).into());
                        cx.notify();
                    }
                });
            })
            .detach();
        });
    }

    // ── what it looks like ──

    /// Says that what is seen is not kept yet, wherever one is in the window.
    pub(super) fn trial_bar(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let looks = &self.state.looks;
        let offered = self.state.studio.offered.as_ref();
        let trial = looks.trial()?;
        // What was undone can still be brought back.
        if !self.state.look_unkept() && offered.is_none() && !trial.can_redo() {
            return None;
        }
        let button = |key: &'static str, msg, look, run: fn(&mut Self, &mut Context<Self>)| {
            let name = i18n::t(msg);
            let press = Press::new(key, name);
            self.press(kit::button(name, look), press, cx, move |v, _, cx| {
                run(v, cx)
            })
        };
        let words = match offered {
            Some(_) => i18n::tf(Msg::LookOffered, &[("name", &looks.edited().name)]),
            None => i18n::t(Msg::LookUnkept).to_string(),
        };
        let keep = match offered {
            Some(_) => button(
                "look-add",
                Msg::LookAdd,
                kit::Look::Primary,
                Self::take_offered,
            ),
            None => button("look-keep", Msg::LookKeep, kit::Look::Primary, |v, cx| {
                v.look_step(AppState::apply_look, cx)
            }),
        };
        let name = i18n::t(Msg::LookCompare);
        let compare = Press::new("look-compare", name).on(trial.compare);
        let compare = self.press(kit::chip(name, trial.compare), compare, cx, |v, _, cx| {
            v.look_step(AppState::compare_look, cx)
        });
        Some(
            div()
                .flex_none()
                .flex()
                .flex_wrap()
                .items_center()
                .gap_2()
                .px_3()
                .py_1()
                .bg(theme::rgb(theme::WARN_BACK))
                .text_size(kit::text(kit::NOTE))
                .child(icon(Icon::Palette, 16., theme::rgb(theme::WARN)))
                .child(div().flex_1().min_w(px(120.)).child(words))
                .when(trial.can_undo(), |d| {
                    d.child(button(
                        "look-undo",
                        Msg::LookUndo,
                        kit::Look::Soft,
                        |v, cx| v.look_step(AppState::undo_look, cx),
                    ))
                })
                .when(trial.can_redo(), |d| {
                    d.child(button(
                        "look-redo",
                        Msg::LookRedo,
                        kit::Look::Soft,
                        |v, cx| v.look_step(AppState::redo_look, cx),
                    ))
                })
                .child(compare)
                .child(button(
                    "look-drop",
                    Msg::LookDrop,
                    kit::Look::Soft,
                    |v, cx| {
                        v.state.studio.offered = None;
                        v.look_step(AppState::cancel_look, cx)
                    },
                ))
                .child(keep),
        )
    }

    pub(super) fn studio_panel(&self, cx: &Context<Self>) -> AnyElement {
        let studio = &self.state.studio;
        let modes = [(false, Msg::StudioBasic), (true, Msg::StudioAdvanced)];
        let modes = modes.map(|(advanced, msg)| {
            let (name, on) = (i18n::t(msg), studio.advanced == advanced);
            let press = Press::new(format!("studio-{advanced}"), name).on(on);
            self.press(kit::chip(name, on), press, cx, move |v, _, cx| {
                v.state.studio.advanced = advanced;
                v.go_to(Page::Themes, cx);
            })
        });
        let pages = Page::ALL.map(|(page, key, msg)| {
            let (name, on) = (i18n::t(msg), studio.page == page);
            let press = Press::new(format!("studio-{key}"), name).on(on);
            self.press(kit::chip(name, on), press, cx, move |v, _, cx| {
                v.go_to(page, cx)
            })
        });
        let error = studio.error.clone().map(|e| note(e, theme::BAD));
        let body = if !studio.advanced {
            self.basic_page(cx)
        } else {
            match studio.page {
                Page::Themes => self.themes_page(cx),
                Page::Colours => self.colours_page(cx),
                Page::Layout => self.layout_page(cx),
                Page::Text => self.text_page(cx),
                Page::Surfaces => self.surfaces_page(cx),
                Page::Profiles => self.profiles_page(cx),
            }
        };
        div()
            .id("studio")
            .size_full()
            .overflow_y_scroll()
            .px_3()
            .pb_4()
            .text_size(kit::text(kit::NOTE))
            .child(line().pt_3().children(modes))
            .when(studio.advanced, |d| d.child(line().pt_2().children(pages)))
            .children(error)
            .child(body)
            .into_any_element()
    }

    /// What most people want to change.
    fn basic_page(&self, cx: &Context<Self>) -> gpui::Div {
        self.themes_page(cx)
            .child(self.layouts(cx))
            .child(self.pick_view(Pick::STYLE, cx))
            .child(self.dial_view(Dial::TEXT, cx))
            .child(self.pick_view(Pick::MOTION, cx))
            .child(self.pace_view(cx))
            .child(overline(Msg::Language))
            .child(self.languages(cx))
            .child(note(i18n::t(Msg::SafeLookHint), theme::MUTED).pt_4())
    }

    fn themes_page(&self, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let themes = [(None, "system", Msg::ThemeSystem)]
            .into_iter()
            .chain(Theme::ALL.map(|(theme, key, label)| (Some(theme), key, label)));
        let themes = themes.map(|(theme, key, label)| {
            let on = look.theme == theme;
            // A small picture of the window in that theme.
            let of = theme::of(theme);
            let part = |paint: Paint| gpui::rgb(paint.in_theme(of));
            let bar = |width: f32, height: f32, paint| {
                let bar = div().w(px(width)).h(px(height));
                bar.rounded_sm().bg(part(paint))
            };
            let picture = div()
                .w(px(92.))
                .h(px(52.))
                .flex()
                .rounded(kit::corner(kit::SMALL))
                .overflow_hidden()
                .bg(part(theme::GROUND))
                .child(div().w(px(11.)).h_full().bg(part(theme::ASIDE)))
                .child(div().w(px(24.)).h_full().bg(part(theme::PANEL)))
                .child(
                    div()
                        .p_1p5()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .child(bar(34., 4., theme::TEXT))
                        .child(bar(22., 4., theme::MUTED))
                        .child(bar(28., 8., theme::CHOSEN_EDGE)),
                );
            let label = i18n::t(label);
            let look = div()
                .p_0p5()
                .rounded(kit::corner(kit::ROUND))
                .bg(theme::rgb(if on { theme::CHOSEN } else { theme::RAISED }))
                .hover(|d| d.bg(theme::rgb(theme::CHOSEN)))
                .child(picture)
                .child(
                    div()
                        .w(px(92.))
                        .px_1()
                        .truncate()
                        .text_size(kit::text(kit::CAPTION))
                        .child(label),
                );
            let name = format!("{}: {label}", i18n::t(Msg::Theme));
            let press = Press::new(format!("theme-{key}"), name).on(on);
            self.press(look, press, cx, move |v, _, cx| {
                v.try_look("", |l| l.dress(theme), cx)
            })
        });
        let themes = line().children(themes.collect::<Vec<_>>());
        let accents = Accent::ALL.map(|(accent, key, label)| {
            let on = look.tint == Tint::Named(accent);
            let sample = div().size(px(12.)).rounded(px(6.));
            let chip = kit::chip(i18n::t(label), on)
                .gap_2()
                .child(sample.bg(theme::sample(accent)));
            let name = format!("{}: {}", i18n::t(Msg::AccentColour), i18n::t(label));
            let press = Press::new(format!("accent-{key}"), name).on(on);
            self.press(chip, press, cx, move |v, _, cx| {
                v.try_look("", |l| l.tint = Tint::Named(accent), cx)
            })
        });
        let own = matches!(look.tint, Tint::Own(_));
        let name = i18n::t(Msg::AccentOwn);
        let press = Press::new("accent-own", name).on(own);
        let own = self.press(
            kit::chip(format!("{name}…"), own),
            press,
            cx,
            |v, _, cx| {
                v.state.studio.advanced = true;
                v.go_to(Page::Colours, cx);
                v.mix_paint(None, cx);
            },
        );
        div()
            .child(overline(Msg::Theme))
            .child(themes)
            .child(overline(Msg::AccentColour))
            .child(line().children(accents).child(own))
    }

    fn layouts(&self, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let layouts = LAYOUTS.map(|(key, msg, ..)| {
            let mut like = look.clone();
            like.arrange_like(key);
            let (name, on) = (i18n::t(msg), like == *look);
            let press = Press::new(format!("layout-{key}"), name).on(on);
            self.press(kit::chip(name, on), press, cx, move |v, _, cx| {
                v.try_look("", |l| l.arrange_like(key), cx)
            })
        });
        div()
            .child(overline(Msg::LayoutPresets))
            .child(line().children(layouts))
    }

    /// Something that slides: with the mouse, the arrow keys, or assistive technology.
    fn slider(
        &self,
        press: Press,
        share: f32,
        track: Background,
        grab: Grab,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let knob = div()
            .absolute()
            .left(relative(share))
            .top(px(2.))
            .ml(px(-7.))
            .size(px(14.))
            .rounded(px(7.))
            .border_2()
            .border_color(theme::rgb(theme::STRONG))
            .bg(theme::rgb(theme::CHOSEN_EDGE));
        let track = div()
            .absolute()
            .left_0()
            .right_0()
            .top(px(7.))
            .h(px(4.))
            .rounded(px(2.))
            .bg(track);
        let look = div().h(px(20.)).rounded(px(4.)).child(track).child(knob);
        self.press(look, press, cx, |_, _, _| {}).on_mouse_down(
            MouseButton::Left,
            cx.listener(move |v, e: &gpui::MouseDownEvent, _, cx| v.grab(grab, e.position, cx)),
        )
    }

    fn dial_view(&self, dial: Dial, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let (info, value) = (dial.info(), look.dial(dial));
        let share = (value - info.least) / (info.most - info.least);
        let name = i18n::t(info.label);
        let range = [value, info.least, info.most, info.step];
        let press = Press::new(format!("dial-{}", dial.key()), name).slides(
            range,
            words(value, info.unit),
            move |v, step, cx| {
                let value = v.state.looks.edited().dial(dial) + step as f32 * dial.info().step;
                v.try_look(dial.key(), |l| l.turn(dial, value), cx)
            },
        );
        let reset = (value != info.usual).then(|| {
            let about = format!("{}: {name}", i18n::t(Msg::ResetThis));
            let press = Press::new(format!("reset-{}", dial.key()), about);
            self.icon_button(press, Icon::Retry, false, cx, move |v, _, cx| {
                v.try_look("", |l| l.turn(dial, dial.info().usual), cx)
            })
            .size(px(22.))
        });
        let head = div()
            .flex()
            .items_center()
            .gap_1()
            .min_h(px(24.))
            .child(div().flex_1().min_w_0().child(name))
            .child(
                div()
                    .text_color(theme::rgb(theme::MUTED))
                    .child(words(value, info.unit)),
            )
            .children(reset);
        let track = theme::rgb(theme::EDGE).into();
        div()
            .pt_2()
            .child(head)
            .child(self.slider(press, share, track, Grab::Dial(dial), cx))
    }

    fn pick_view(&self, pick: Pick, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let info = pick.info();
        let options = info.options.iter().map(|(option, msg)| {
            let on = look.pick(pick) == *option;
            let label = i18n::t(*msg);
            let name = format!("{}: {label}", i18n::t(info.label));
            let press = Press::new(format!("{}-{option}", pick.key()), name).on(on);
            self.press(kit::chip(label, on), press, cx, move |v, _, cx| {
                v.try_look("", |l| l.choose(pick, option), cx)
            })
        });
        div()
            .child(overline(info.label))
            .child(line().children(options.collect::<Vec<_>>()))
    }

    fn colours_page(&self, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let chosen = self.state.studio.paint;
        let choices = [(None, Msg::AccentColour)]
            .into_iter()
            .chain(theme::OWN.map(|(paint, msg)| (Some(paint), msg)));
        let choices = choices.map(|(paint, msg)| {
            let own = match paint {
                None => matches!(look.tint, Tint::Own(_)),
                Some(paint) => look.mixed.contains_key(&paint),
            };
            let sample = paint.unwrap_or(theme::CHOSEN_EDGE);
            let sample = div()
                .size(px(14.))
                .rounded(px(4.))
                .border_1()
                .border_color(theme::rgb(theme::EDGE))
                .bg(theme::rgb(sample));
            let (name, on) = (i18n::t(msg), chosen == paint);
            // What was mixed is marked.
            let chip = kit::chip(sample_name(name, own), on).gap_2().child(sample);
            let key = paint.map_or("accent", Paint::name);
            let press = Press::new(format!("paint-{key}"), name).on(on);
            self.press(chip, press, cx, move |v, _, cx| v.mix_paint(paint, cx))
        });
        let choices = choices.collect::<Vec<_>>();
        let form = forms::look(i18n::locale(), &self.state).map(|f| self.form_view(&f, cx));
        let channels = CHANNELS.iter().enumerate().map(|(at, (key, msg, most))| {
            let value = self.channel(at);
            let name = i18n::t(*msg);
            let shown = words(value.round(), "");
            let press = Press::new(format!("channel-{key}"), name).slides(
                [value, 0., *most, 1.],
                shown.clone(),
                move |v, step, cx| v.set_channel(at, v.channel(at) + step as f32, cx),
            );
            let (h, s, l) = self.hsl();
            let color = self.colour();
            let ends = match at {
                0..3 => {
                    let part = 0xff << (16 - 8 * at);
                    [color & !part, color | part]
                }
                3 => [0xff0000, 0xff00ff],
                4 => [theme::from_hsl(h, 0., l), theme::from_hsl(h, 1., l)],
                _ => [theme::from_hsl(h, s, 0.), theme::from_hsl(h, s, 1.)],
            };
            let stop = |color, at| linear_color_stop(gpui::rgb(color), at);
            let track = linear_gradient(90., stop(ends[0], 0.), stop(ends[1], 1.));
            let grab = Grab::Channel(at);
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(div().w(px(84.)).flex_none().truncate().child(name))
                .child(
                    div()
                        .flex_1()
                        .child(self.slider(press, value / most, track, grab, cx)),
                )
                .child(div().w(px(28.)).flex_none().text_right().child(shown))
        });
        let channels = channels.collect::<Vec<_>>();
        let reset = Press::new("paint-reset", i18n::t(Msg::ResetThis));
        let look_of = kit::button(i18n::t(Msg::ResetThis), kit::Look::Soft);
        let reset = self.press(look_of, reset, cx, move |v, _, cx| {
            let change = |l: &mut Look| match chosen {
                None => l.tint = Tint::default(),
                Some(paint) => {
                    l.mixed.remove(&paint);
                }
            };
            v.try_look("", change, cx);
            v.fill_colour(cx);
        });
        let make = i18n::t(Msg::PaletteMake);
        let look_of = kit::button(make, kit::Look::Soft);
        let make = self.press(look_of, Press::new("palette-make", make), cx, |v, _, cx| {
            let change = |l: &mut Look| {
                let seed = match l.tint {
                    Tint::Own(color) => color,
                    Tint::Named(accent) => accent.shown(),
                };
                l.mixed = theme::compose(theme::of(l.theme), seed);
            };
            v.try_look("", change, cx);
            v.fill_colour(cx);
        });
        let (warnings, refused) = appearance::warnings(look);
        let label = |paint: &Paint| {
            let own = theme::OWN.iter().find(|(p, _)| p == paint);
            own.map_or(paint.name(), |(_, msg)| i18n::t(*msg))
        };
        let names: Vec<&str> = refused.iter().map(label).collect();
        let refused = (!names.is_empty())
            .then(|| i18n::tf(Msg::ColourRefused, &[("names", &names.join(", "))]));
        div()
            .child(line().pt_4().children(choices))
            .child(div().pt_3().children(form))
            .child(self.colour_plane(cx))
            .children(channels)
            .child(line().pt_3().child(reset).child(make))
            .children(refused.map(|words| note(words, theme::BAD)))
            .children(warnings.into_iter().map(|words| note(words, theme::WARN)))
    }

    /// Every colour of one hue: vivid to the right, bright above. The sliders do the same.
    fn colour_plane(&self, cx: &Context<Self>) -> gpui::Div {
        let (h, s, l) = self.hsl();
        let clear = |color: u32| gpui::rgba(color << 8);
        let full = |color: u32| gpui::rgba(color << 8 | 0xff);
        let across = linear_gradient(
            90.,
            linear_color_stop(full(0xffffff), 0.),
            linear_color_stop(full(theme::from_hsl(h, 1., 0.5)), 1.),
        );
        let down = linear_gradient(
            180.,
            linear_color_stop(clear(0), 0.),
            linear_color_stop(full(0), 1.),
        );
        let (x, y) = sl_to_plane(s, l);
        let knob = div()
            .absolute()
            .left(relative(x))
            .top(relative(y))
            .ml(px(-7.))
            .mt(px(-7.))
            .size(px(14.))
            .rounded(px(7.))
            .border_2()
            .border_color(theme::on(self.colour()))
            .bg(gpui::rgb(self.colour()));
        div().py_2().child(
            div()
                .relative()
                .h(px(110.))
                .cursor(gpui::CursorStyle::Crosshair)
                .child(div().absolute().inset_0().bg(across))
                .child(div().absolute().inset_0().bg(down))
                .child(knob)
                .child(a11y::track(PLANE, &self.bounds))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|v, e: &gpui::MouseDownEvent, _, cx| {
                        v.grab(Grab::Plane, e.position, cx)
                    }),
                ),
        )
    }

    fn layout_page(&self, cx: &Context<Self>) -> gpui::Div {
        let places = [
            Pick::RAIL,
            Pick::FRAME,
            Pick::SIDEBAR,
            Pick::ASIDE,
            Pick::OWN_BAR,
            Pick::COMPOSER,
        ];
        let media = overline(Msg::PageMedia);
        let media = div()
            .child(media)
            .child(self.pick_view(Pick::WATCH, cx))
            .child(self.pick_view(Pick::VIDEO_NAMES, cx))
            .child(self.pick_view(Pick::RING, cx))
            .child(self.pick_view(Pick::VIDEO_GROUND, cx))
            .child(self.dial_view(Dial::VIDEO_ROOM, cx))
            .child(self.dial_view(Dial::VIDEO_GAP, cx))
            .child(self.dial_view(Dial::VIDEO_CORNER, cx));
        let mut page = self
            .layouts(cx)
            .child(note(i18n::t(Msg::LayoutDrag), theme::MUTED).pt_4())
            .child(self.layout_map(cx));
        for pick in places {
            page = page.child(self.pick_view(pick, cx));
        }
        page.child(overline(Msg::HeaderButtons))
            .child(self.header_editor(cx))
            .child(media)
    }
    /// A small picture of the window, whose parts can be dragged to another side.
    fn layout_map(&self, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let held = match self.studio.grab {
            Some(Grab::Part(pick)) => Some(pick),
            _ => None,
        };
        let part = |pick: Pick, msg, ground| {
            div()
                .flex()
                .items_center()
                .justify_center()
                .p_1()
                .overflow_hidden()
                .rounded(px(4.))
                .border_1()
                .border_color(theme::rgb(match held == Some(pick) {
                    true => theme::CHOSEN_EDGE,
                    false => theme::EDGE,
                }))
                .bg(theme::rgb(ground))
                .text_size(kit::text(kit::TINY))
                .cursor_grab()
                .child(i18n::t(msg))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |v, e: &gpui::MouseDownEvent, _, cx| {
                        v.grab(Grab::Part(pick), e.position, cx)
                    }),
                )
        };
        let rail = |side: &str| {
            let across = side == "top" || side == "bottom";
            (look.pick(Pick::RAIL) == side).then(|| {
                let rail = part(Pick::RAIL, Msg::MapServers, theme::ASIDE);
                if across {
                    rail.h(px(22.))
                } else {
                    rail.w(px(52.))
                }
            })
        };
        let sidebar = |side: &str| {
            (look.pick(Pick::SIDEBAR) == side)
                .then(|| part(Pick::SIDEBAR, Msg::MapChannels, theme::PANEL).w(px(64.)))
        };
        let aside = |side: &str| {
            let floats = side == "float";
            (look.pick(Pick::ASIDE) == side).then(|| {
                let aside = part(Pick::ASIDE, Msg::MapPanel, theme::PANEL).w(px(60.));
                aside.when(floats, |d| {
                    d.absolute().right_2().top_2().bottom_2().shadow_md()
                })
            })
        };
        let talk = div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .justify_center()
            .overflow_hidden()
            .text_size(kit::text(kit::TINY))
            .text_color(theme::rgb(theme::MUTED))
            .child(i18n::t(Msg::LayoutTalk));
        let middle = div()
            .relative()
            .flex_1()
            .min_h_0()
            .flex()
            .gap_1()
            .children(rail("left"))
            .children(sidebar("left"))
            .children(aside("left"))
            .child(talk)
            .children(aside("right"))
            .children(aside("float"))
            .children(sidebar("right"))
            .children(rail("right"));
        div()
            .relative()
            .h(px(150.))
            .p_1()
            .flex()
            .flex_col()
            .gap_1()
            .rounded(px(6.))
            .bg(theme::rgb(theme::GROUND))
            .border_1()
            .border_color(theme::rgb(theme::EDGE))
            .children(rail("top"))
            .child(middle)
            .children(rail("bottom"))
            .child(a11y::track(MAP, &self.bounds))
    }

    /// The buttons above the conversation: which, and in which order.
    fn header_editor(&self, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let name_of = |panel: Panel| {
            let entry = shell::BESIDE.into_iter().find(|(p, ..)| *p == panel);
            entry.map_or((Icon::Info, ""), |(_, sign, msg)| (sign, i18n::t(msg)))
        };
        let last = look.header.len().saturating_sub(1);
        let chosen = look.header.iter().enumerate().map(|(at, panel)| {
            let panel = *panel;
            let (sign, name) = name_of(panel);
            let step = |key: &str, msg, sign, by: isize| {
                let about = i18n::tf(msg, &[("name", name)]);
                let press = Press::new(format!("header-{key}-{panel:?}"), about);
                self.icon_button(press, sign, false, cx, move |v, _, cx| {
                    v.move_header(panel, by, cx)
                })
                .size(px(24.))
            };
            let press = Press::new(format!("header-{panel:?}"), name).on(true);
            let chip =
                kit::chip(name, true)
                    .gap_1()
                    .child(icon(sign, 14., theme::rgb(theme::TEXT)));
            let chip = self
                .press(chip, press, cx, move |v, _, cx| {
                    v.try_look("", |l| l.header.retain(|p| *p != panel), cx)
                })
                .on_mouse_move(cx.listener(move |v, e: &gpui::MouseMoveEvent, _, _| {
                    // A click takes the button away, a drag moves it.
                    if e.pressed_button == Some(MouseButton::Left) && v.studio.grab.is_none() {
                        v.studio.grab = Some(Grab::Button(panel));
                    }
                }));
            div()
                .flex()
                .items_center()
                .when(at > 0, |d| {
                    d.child(step("earlier", Msg::MoveEarlier, Icon::Left, -1))
                })
                .child(chip)
                .when(at < last, |d| {
                    d.child(step("later", Msg::MoveLater, Icon::Right, 1))
                })
        });
        let chosen = chosen.collect::<Vec<_>>();
        let others = HEADER.iter().filter(|(_, p)| !look.header.contains(p));
        let others = others.map(|(_, panel)| {
            let panel = *panel;
            let (_, name) = name_of(panel);
            let press = Press::new(format!("header-{panel:?}"), name).on(false);
            self.press(kit::chip(name, false), press, cx, move |v, _, cx| {
                v.try_look("", |l| l.header.push(panel), cx)
            })
        });
        let others = others.collect::<Vec<_>>();
        div()
            .child(line().children(chosen))
            .child(line().pt_2().children(others))
    }

    fn text_page(&self, cx: &Context<Self>) -> gpui::Div {
        let mut page = div();
        for dial in [Dial::TEXT, Dial::LINES, Dial::WEIGHT, Dial::TIME] {
            page = page.child(self.dial_view(dial, cx));
        }
        page = page.child(self.fonts_view(cx));
        let picks = [
            Pick::STYLE,
            Pick::DIRECT,
            Pick::GROUPS,
            Pick::SHAPE,
            Pick::TIMES,
            Pick::TOOLS,
        ];
        for pick in picks {
            page = page.child(self.pick_view(pick, cx));
        }
        for dial in [Dial::AVATAR, Dial::GAP, Dial::BUBBLE] {
            page = page.child(self.dial_view(dial, cx));
        }
        page
    }

    fn fonts_view(&self, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let at = self.state.studio.font.min(FONTS.len() - 1);
        let roles = FONTS.iter().enumerate().map(|(i, (key, msg))| {
            let font = look.fonts[i].as_deref();
            let label = i18n::t(*msg);
            let name = format!("{label}: {}", font.unwrap_or(i18n::t(Msg::FontUsual)));
            let press = Press::new(format!("font-of-{key}"), name.clone()).on(i == at);
            self.press(kit::chip(name, i == at), press, cx, move |v, _, cx| {
                v.state.studio.font = i;
                cx.notify();
            })
        });
        let roles = roles.collect::<Vec<_>>();
        let filter = self.studio.font.read(cx).text().to_lowercase();
        let found = self.studio.fonts.iter();
        let found = found.filter(|f| f.to_lowercase().contains(filter.trim()));
        let choices = std::iter::once(None).chain(found.take(24).map(Some));
        let choices = choices.enumerate().map(|(i, font)| {
            let on = look.fonts[at].as_ref() == font;
            let label = font.map_or(i18n::t(Msg::FontUsual), String::as_str);
            let press = Press::new(format!("font-{i}"), label).on(on);
            let own = font.cloned();
            let chip = kit::chip(label.to_string(), on);
            // Each one shows itself.
            let chip = match font {
                Some(font) => chip.font_family(font.clone()),
                None => chip,
            };
            self.press(chip, press, cx, move |v, _, cx| {
                let own = own.clone();
                v.try_look("", |l| l.fonts[at] = own, cx)
            })
        });
        let choices = choices.collect::<Vec<_>>();
        let form = forms::look(i18n::locale(), &self.state).map(|f| self.form_view(&f, cx));
        div()
            .child(line().pt_4().children(roles))
            .child(div().py_2().children(form))
            .child(line().children(choices))
    }

    /// The names of the fonts, asked for once when they are needed.
    pub(super) fn list_fonts(&mut self, cx: &mut Context<Self>) {
        let studio = &self.state.studio;
        let needed = studio.advanced && studio.page == Page::Text;
        if needed && self.studio.fonts.is_empty() {
            let mut fonts = cx.text_system().all_font_names();
            fonts.retain(|f| !f.starts_with('.') && f.len() <= appearance::LONGEST_NAME);
            fonts.sort_by_key(|f| f.to_lowercase());
            fonts.dedup();
            self.studio.fonts = fonts;
        }
    }

    fn surfaces_page(&self, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let mut page = self.pick_view(Pick::GROUND, cx);
        let ground = look.pick(Pick::GROUND);
        if ground == "gradient" {
            page = page.child(self.dial_view(Dial::ANGLE, cx));
        }
        if ground == "picture" {
            let name = i18n::t(Msg::PictureChoose);
            let choose = kit::button(name, kit::Look::Soft);
            let press = Press::new("picture-choose", name);
            let choose = self.press(choose, press, cx, |v, _, cx| v.choose_picture(cx));
            page = page
                .child(line().pt_2().child(choose))
                .child(note(i18n::t(Msg::PictureStays), theme::MUTED));
            if look.picture.is_some() {
                page = page
                    .child(self.pick_view(Pick::FIT, cx))
                    .child(self.dial_view(Dial::PICTURE, cx))
                    .child(self.dial_view(Dial::BLUR, cx));
            }
        }
        if ground != "solid" {
            page = page.child(self.dial_view(Dial::PANELS, cx));
        }
        for dial in [Dial::CORNER, Dial::BORDER, Dial::SHADOW] {
            page = page.child(self.dial_view(dial, cx));
        }
        page.child(self.pick_view(Pick::ICONS, cx))
            .child(self.dial_view(Dial::ICON, cx))
            .child(self.dial_view(Dial::STROKE, cx))
            .child(self.pick_view(Pick::MOTION, cx))
            .when(!look.calm(), |d| d.child(self.dial_view(Dial::SPEED, cx)))
            .child(self.pace_view(cx))
            // Nobody is asked about a world their server does not have.
            .when(self.state.features.social_world, |d| {
                d.child(self.pick_view(Pick::DETAIL, cx))
            })
    }

    /// How often the window is drawn, and what that means.
    fn pace_view(&self, cx: &Context<Self>) -> gpui::Div {
        let look = self.state.looks.edited();
        let hint = match look.pick(Pick::PACE) {
            "performance" => Some(Msg::PacePerformanceHint),
            "balanced" => Some(Msg::PaceBalancedHint),
            "saver" => Some(Msg::PaceSaverHint),
            "custom" => None,
            _ => Some(Msg::PaceAutoHint),
        };
        self.pick_view(Pick::PACE, cx)
            .children(hint.map(|hint| note(i18n::t(hint), theme::MUTED)))
            .when(hint.is_none(), |d| d.child(self.dial_view(Dial::RATE, cx)))
            .children(self.load_view())
    }

    /// How fast the window draws, in words.
    pub(super) fn pace_words(&self) -> String {
        let info = Pick::PACE.info();
        let now = appearance::picked(Pick::PACE);
        let chosen = info.options.iter().find(|(option, _)| *option == now);
        let chosen = chosen.map_or("", |(_, msg)| i18n::t(*msg));
        format!("{}: {chosen}", i18n::t(info.label))
    }

    /// How busy the computer is, and what Bridge does about it.
    pub(super) fn load_view(&self) -> Option<gpui::Div> {
        let load = self.studio.load?;
        let gb = |bytes: u64| i18n::number(bytes as f64 / f64::from(1 << 30), 1);
        let mb = |bytes: u64| (bytes >> 20).to_string();
        let (free, all) = (gb(load.memory_free), gb(load.memory));
        let (own, pictures) = (mb(load.own_memory), mb(self.images.bytes() as u64));
        let percent = i18n::percent(load.processor, 0);
        let memory = i18n::tf(Msg::LoadMemory, &[("free", &free), ("all", &all)]);
        let processor = i18n::tf(Msg::LoadProcessor, &[("percent", &percent)]);
        let own = i18n::tf(Msg::LoadOwn, &[("own", &own), ("pictures", &pictures)]);
        let strain = self.studio.strain;
        let busy = appearance::strained().then_some(Msg::StrainProcessor);
        let short = strain.memory.then_some(Msg::StrainMemory);
        let light = [busy, short].into_iter().flatten();
        let lines = [memory, processor, own];
        Some(
            div()
                .child(overline(Msg::ThisComputer))
                .children(lines.map(|line| note(line, theme::MUTED)))
                .children(light.map(|why| note(i18n::t(why), theme::TEXT))),
        )
    }

    /// The choice to have one look on every device.
    fn shared_look_view(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        self.state.me.as_ref()?;
        let on = self.state.look_is_shared();
        let label = i18n::t(Msg::LookShare);
        let press = Press::new("look-share", label).on(on);
        let tick = self.press(kit::tick(label, on), press, cx, move |v, _, cx| {
            v.act(|s| s.share_look(!on), cx)
        });
        let about = match on && self.state.look_waits() {
            true => Msg::LookShareWaits,
            false => Msg::LookShareAbout,
        };
        let about = note(i18n::t(about), theme::MUTED);
        Some(div().pt_4().child(tick).child(about))
    }

    fn profiles_page(&self, cx: &Context<Self>) -> gpui::Div {
        let looks = &self.state.looks;
        let kept = &looks.kept().name;
        let profiles = looks.profiles().iter().enumerate().map(|(i, look)| {
            let on = i == looks.active();
            let press = Press::new(format!("profile-{i}"), look.name.clone()).on(on);
            self.press(
                kit::chip(look.name.clone(), on),
                press,
                cx,
                move |v, _, cx| v.wear_profile(i, cx),
            )
        });
        let profiles = profiles.collect::<Vec<_>>();
        let button = |key: &'static str, msg, look, run: fn(&mut Self, &mut Context<Self>)| {
            let name = i18n::t(msg);
            let press = Press::new(key, name);
            self.press(kit::button(name, look), press, cx, move |v, _, cx| {
                run(v, cx)
            })
        };
        let soft = kit::Look::Soft;
        let copy = button("profile-copy", Msg::ProfileCopy, soft, |v, cx| {
            let look = v.state.looks.edited().clone();
            if !v.state.add_profile(look) {
                v.state.studio.error = Some(i18n::t(Msg::ActionFailed).into());
            }
            v.fill_studio(cx);
            v.look_changed(cx);
        });
        let export = button("look-export", Msg::LookExport, soft, |v, cx| {
            v.export_look(cx)
        });
        let import = button("look-import", Msg::LookImport, soft, Self::import_look);
        let deleting = self.state.studio.deleting;
        let delete = (looks.profiles().len() > 1).then(|| {
            if !deleting {
                let delete = button("profile-delete", Msg::ProfileDelete, soft, |v, cx| {
                    v.state.studio.deleting = true;
                    cx.notify();
                });
                return line().child(delete);
            }
            let sure = i18n::tf(Msg::ProfileDeleteSure, &[("name", kept)]);
            let danger = kit::Look::Danger;
            line()
                .child(sure)
                .child(button(
                    "profile-delete-yes",
                    Msg::Delete,
                    danger,
                    |v, cx| {
                        v.state.studio.deleting = false;
                        let at = v.state.looks.active();
                        v.state.remove_profile(at);
                        v.fill_studio(cx);
                        v.look_changed(cx);
                    },
                ))
                .child(button(
                    "profile-delete-no",
                    Msg::ModerationCancel,
                    soft,
                    |v, cx| {
                        v.state.studio.deleting = false;
                        cx.notify();
                    },
                ))
        });
        let unknown = self.state.studio.offered.as_ref();
        let unknown = unknown.filter(|names| !names.is_empty()).map(|names| {
            let words = i18n::tf(Msg::LookUnknown, &[("names", &names.join(", "))]);
            note(words, theme::WARN)
        });
        let rules = looks.rules.iter().enumerate().map(|(i, rule)| {
            let when = match rule.when {
                When::Between(from, to) => {
                    format!("{} – {}", appearance::clock(from), appearance::clock(to))
                }
                When::SystemLight => i18n::t(Msg::RuleLight).into(),
                When::SystemDark => i18n::t(Msg::RuleDark).into(),
            };
            let words = format!("{when}: {}", rule.profile);
            let about = i18n::tf(Msg::RuleRemove, &[("name", &words)]);
            let press = Press::new(format!("rule-remove-{i}"), about);
            let remove = self.icon_button(press, Icon::Close, false, cx, move |v, _, cx| {
                let mut rules = v.state.looks.rules.clone();
                rules.remove(i);
                v.state.set_look_rules(rules);
                cx.notify();
            });
            let words = div().flex_1().min_w_0().child(words);
            div()
                .flex()
                .items_center()
                .child(words)
                .child(remove.size(px(24.)))
        });
        let rules = rules.collect::<Vec<_>>();
        let light = button("rule-light", Msg::RuleLight, soft, |v, cx| {
            v.add_rule(When::SystemLight, cx)
        });
        let dark = button("rule-dark", Msg::RuleDark, soft, |v, cx| {
            v.add_rule(When::SystemDark, cx)
        });
        let reset = button("look-reset", Msg::ResetLook, soft, |v, cx| {
            let change = |l: &mut Look| {
                let name = std::mem::take(&mut l.name);
                *l = Look::default();
                l.name = name;
            };
            v.try_look("", change, cx);
            v.fill_colour(cx);
        });
        let form = forms::look(i18n::locale(), &self.state).map(|f| self.form_view(&f, cx));
        div()
            .child(line().pt_4().children(profiles))
            .child(line().pt_3().child(copy).child(export).child(import))
            .children(unknown)
            .children(delete.map(|d| d.pt_2()))
            .children(self.shared_look_view(cx))
            .children(rules.is_empty().then(|| div().pt_4()))
            .children((!rules.is_empty()).then(|| div().pt_4().children(rules)))
            .child(note(
                i18n::tf(Msg::RuleTitle, &[("name", kept)]),
                theme::MUTED,
            ))
            .child(line().child(light).child(dark))
            .child(div().pt_4().children(form))
            .child(line().pt_4().child(reset))
            .child(note(i18n::t(Msg::SafeLookHint), theme::MUTED).pt_4())
    }
}

fn sample_name(name: &str, own: bool) -> String {
    format!("{name}{}", if own { " •" } else { "" })
}

/// Where a part belongs that is dropped at `x`, `y` (0 to 1): every place there is, is a valid one.
fn nearest(pick: Pick, x: f32, y: f32) -> &'static str {
    let side = if x < 0.5 { "left" } else { "right" };
    if pick == Pick::ASIDE && (0.38..0.62).contains(&x) {
        return "float";
    }
    if pick != Pick::RAIL {
        return side;
    }
    let (across, down) = (x.min(1. - x), y.min(1. - y));
    match (across <= down, y < 0.5) {
        (true, _) => side,
        (_, true) => "top",
        _ => "bottom",
    }
}

/// The plane shows saturation and value; the sliders speak of saturation and lightness.
fn plane_to_sl(x: f32, y: f32) -> (f32, f32) {
    let value = 1. - y;
    let l = value * (1. - x / 2.);
    let s = match l.min(1. - l) {
        0. => 0.,
        room => (value - l) / room,
    };
    (s.clamp(0., 1.), l)
}

fn sl_to_plane(s: f32, l: f32) -> (f32, f32) {
    let value = l + s * l.min(1. - l);
    let x = if value > 0. {
        2. * (1. - l / value)
    } else {
        0.
    };
    (x.clamp(0., 1.), 1. - value)
}

#[cfg(test)]
mod tests {
    use super::*;

    use gpui::{Modifiers, TestAppContext, VisualTestContext, point};

    fn open(
        cx: &mut TestAppContext,
    ) -> (
        Entity<ClientView>,
        crate::backend::BackendPeer,
        &mut VisualTestContext,
    ) {
        cx.update(bind_keys);
        let (ui_link, peer) = crate::backend::link();
        let commands = ui_link.commands.clone();
        let (view, cx) = cx.add_window_view(move |window, cx| {
            let mut v = ClientView::new(commands, window, cx);
            let me = serde_json::json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
            v.state.apply(crate::state::NetEvent::LoggedIn {
                user: serde_json::from_value(me).unwrap(),
            });
            v.state.show_panel(Panel::Appearance);
            v.state.studio.advanced = true;
            v
        });
        cx.simulate_resize(gpui::size(px(1300.), px(1000.)));
        cx.run_until_parked();
        (view, peer, cx)
    }

    fn press(view: &Entity<ClientView>, cx: &mut VisualTestContext, key: &str) {
        view.update_in(cx, |v, window, cx| {
            assert!(v.press_named(key, window, cx), "{key} is not on screen");
        });
        cx.run_until_parked();
    }

    fn look(view: &Entity<ClientView>, cx: &mut VisualTestContext) -> Look {
        view.read_with(cx, |v, _| v.state.looks.edited().clone())
    }

    fn page(view: &Entity<ClientView>, cx: &mut VisualTestContext, page: Page) {
        view.update(cx, |v, cx| v.go_to(page, cx));
        cx.run_until_parked();
    }

    #[gpui::test]
    fn a_busy_computer_is_given_less_to_do(cx: &mut TestAppContext) {
        const GIB: u64 = 1 << 30;
        let (view, _peer, cx) = open(cx);
        view.update(cx, |v, _| v.state.studio.advanced = false);
        let read = |cx: &mut VisualTestContext, free: u64, processor: f32| {
            let load = Load {
                memory: 8 * GIB,
                memory_free: free,
                own_memory: GIB / 8,
                own_processor: 0.,
                processor,
            };
            view.update(cx, |v, cx| v.feel(Some(load), cx));
            cx.run_until_parked();
            view.read_with(cx, |v, _| {
                (
                    appearance::strained(),
                    v.studio.strain.memory,
                    v.images.budget,
                )
            })
        };
        let mib = 1 << 20;
        assert_eq!(read(cx, 4 * GIB, 99.), (false, false, 128 * mib));
        assert_eq!(read(cx, 4 * GIB, 99.), (true, false, 128 * mib));
        assert_eq!(read(cx, GIB / 4, 99.), (true, true, 16 * mib));
        // Whoever asked for speed has it.
        press(&view, cx, "pace-performance");
        assert!(!appearance::strained());
        press(&view, cx, "pace-auto");
        assert!(appearance::strained());
        // The system no longer says: nothing is held back for it.
        view.update(cx, |v, cx| v.feel(None, cx));
        assert!(!appearance::strained());
    }

    #[gpui::test]
    fn nothing_is_kept_before_it_is_applied(cx: &mut TestAppContext) {
        let (view, _peer, cx) = open(cx);
        let kept = |cx: &mut VisualTestContext| {
            view.read_with(cx, |v, _| {
                (v.state.looks.kept().theme, v.state.look_unkept())
            })
        };
        let before = kept(cx);
        press(&view, cx, "theme-midnight");
        assert_eq!(look(&view, cx).theme, Some(Theme::Midnight));
        assert_eq!(theme::current(), Theme::Midnight);
        assert_eq!(kept(cx), (before.0, true));
        press(&view, cx, "look-undo");
        assert_eq!(look(&view, cx).theme, before.0);
        press(&view, cx, "look-redo");
        press(&view, cx, "look-drop");
        assert_eq!(kept(cx), before);
        press(&view, cx, "theme-midnight");
        press(&view, cx, "look-keep");
        assert_eq!(kept(cx), (Some(Theme::Midnight), false));
    }

    #[gpui::test]
    fn a_part_is_dragged_and_a_slider_is_slid(cx: &mut TestAppContext) {
        let (view, _peer, cx) = open(cx);
        page(&view, cx, Page::Layout);
        let map = view.read_with(cx, |v, _| v.bounds.borrow()[&MAP]);
        let none = Modifiers::default();
        // The bar of the servers, from the left edge to the lower one.
        cx.simulate_mouse_down(
            map.origin + point(px(20.), px(70.)),
            MouseButton::Left,
            none,
        );
        view.read_with(cx, |v, _| {
            assert_eq!(v.studio.grab, Some(Grab::Part(Pick::RAIL)), "{map:?}");
        });
        let low = point(map.center().x, map.bottom() - px(6.));
        cx.simulate_mouse_move(low, MouseButton::Left, none);
        cx.simulate_mouse_up(low, MouseButton::Left, none);
        assert_eq!(look(&view, cx).pick(Pick::RAIL), "bottom");
        cx.simulate_mouse_move(map.origin, None, none);
        assert_eq!(look(&view, cx).pick(Pick::RAIL), "bottom");

        page(&view, cx, Page::Text);
        let dial = view.read_with(cx, |v, _| v.press_bounds("dial-textSize").unwrap());
        let end = point(dial.right() - px(1.), dial.center().y);
        cx.simulate_mouse_down(end, MouseButton::Left, none);
        cx.simulate_mouse_up(end, MouseButton::Left, none);
        let info = Dial::TEXT.info();
        assert_eq!(look(&view, cx).dial(Dial::TEXT), info.most);
        // The key goes to what was clicked.
        cx.simulate_keystrokes("left");
        assert_eq!(look(&view, cx).dial(Dial::TEXT), info.most - info.step);
    }

    #[gpui::test]
    fn a_typed_colour_and_the_sliders_are_one(cx: &mut TestAppContext) {
        let (view, _peer, cx) = open(cx);
        page(&view, cx, Page::Colours);
        view.update(cx, |v, cx| {
            let field = v.studio.colour.clone();
            field.update(cx, |f, cx| f.set_text("#336699", cx));
            v.colour_written(cx);
            assert_eq!(v.channel(1), 102.);
            v.set_channel(0, 255., cx);
            assert_eq!(v.studio.colour.read(cx).text(), "#ff6699");
            assert_eq!(v.state.looks.edited().tint, Tint::Own(0xff6699));
            // Half a colour changes nothing.
            field.update(cx, |f, cx| f.set_text("#ff", cx));
            v.colour_written(cx);
            assert_eq!(v.state.looks.edited().tint, Tint::Own(0xff6699));
        });
        cx.run_until_parked();
        press(&view, cx, "palette-make");
        assert!(!look(&view, cx).mixed.is_empty());
    }

    #[gpui::test]
    fn a_look_from_a_file_is_seen_before_it_is_taken(cx: &mut TestAppContext) {
        let (view, _peer, cx) = open(cx);
        let mut other = Look::default();
        other.name = "Deniz".into();
        other.arrange_like("gaming");
        other.choose(Pick::PACE, "saver");
        other.choose(Pick::DETAIL, "plain");
        view.update(cx, |v, cx| v.offer_look(other.export().as_bytes(), cx));
        cx.run_until_parked();
        let count =
            |cx: &mut VisualTestContext| view.read_with(cx, |v, _| v.state.looks.profiles().len());
        assert_eq!(count(cx), 1);
        assert_eq!(look(&view, cx).name, "Deniz");
        assert_eq!(look(&view, cx).pick(Pick::PACE), "auto");
        assert_eq!(look(&view, cx).pick(Pick::DETAIL), "auto");
        press(&view, cx, "look-add");
        assert_eq!(count(cx), 2);
        view.update(cx, |v, cx| {
            v.offer_look(b"{\"run\": \"calc.exe\"}", cx);
            assert!(v.state.studio.error.is_some() && v.state.studio.offered.is_none());
        });
        assert_eq!(count(cx), 2);
    }

    #[gpui::test]
    fn a_theme_of_the_marketplace_colours_the_fields_too(cx: &mut TestAppContext) {
        let (view, _peer, cx) = open(cx);
        let mut look = Look::default();
        look.dress(Some(theme::Theme::Amoled));
        let ground = |cx: &mut VisualTestContext| {
            cx.update(|_, cx| cx.global::<bridge_text_field::FieldColors>().ground)
        };
        let before = ground(cx);
        view.update(cx, |v, cx| {
            let event = crate::social::Event::Packages {
                generation: 0,
                change: None,
                made: Ok(crate::social::PackageDone::Worn {
                    id: "ada.sea".into(),
                    look: Box::new(look),
                }),
                offset: 0,
                result: Ok(Default::default()),
            };
            v.on_net_event(crate::state::NetEvent::Social(event), cx);
        });
        let worn = ground(cx);
        assert_eq!(worn, theme::rgb(theme::FIELD).into());
        assert_ne!(worn, before);
    }

    #[gpui::test]
    fn no_layout_hides_the_way_back(cx: &mut TestAppContext) {
        let (view, _peer, cx) = open(cx);
        let window = gpui::Bounds::new(Point::default(), gpui::size(px(1300.), px(1000.)));
        for (key, ..) in LAYOUTS {
            view.update(cx, |v, cx| {
                v.state.show_panel(Panel::Appearance);
                v.try_look("", |l| l.arrange_like(key), cx)
            });
            cx.run_until_parked();
            view.read_with(cx, |v, _| {
                // The first layout is the usual one: there is nothing to keep.
                let bar: &[&str] = match v.state.look_unkept() {
                    true => &["look-drop", "look-keep"],
                    false => &[],
                };
                for needed in std::iter::once(&"settings").chain(bar) {
                    let bounds = v.press_bounds(needed);
                    let bounds = bounds.unwrap_or_else(|| panic!("{key}: no {needed}"));
                    assert!(window.contains(&bounds.center()), "{key}: {needed}");
                }
            });
        }
        // And if nothing can be read any more, the keys still work.
        view.update(cx, |v, cx| v.try_look("", |l| l.turn(Dial::TEXT, 999.), cx));
        cx.simulate_keystrokes("secondary-shift-f9");
        assert_eq!(look(&view, cx).dial(Dial::TEXT), Dial::TEXT.info().usual);
        assert_eq!(look(&view, cx).pick(Pick::RAIL), "left");
    }

    #[test]
    fn a_part_snaps_to_the_nearest_side() {
        let rail = |x, y| nearest(Pick::RAIL, x, y);
        assert_eq!(
            [
                rail(0.1, 0.5),
                rail(0.9, 0.5),
                rail(0.5, 0.1),
                rail(0.5, 0.9)
            ],
            ["left", "right", "top", "bottom"]
        );
        assert_eq!(nearest(Pick::SIDEBAR, 0.7, 0.1), "right");
        assert_eq!(nearest(Pick::ASIDE, 0.5, 0.5), "float");
        // Wherever it is dropped, the place exists.
        for pick in [Pick::RAIL, Pick::SIDEBAR, Pick::ASIDE] {
            for (x, y) in [(0., 0.), (1., 1.), (0.5, 0.5), (0.3, 0.9)] {
                let side = nearest(pick, x, y);
                assert!(pick.info().options.iter().any(|o| o.0 == side));
            }
        }
    }

    #[test]
    fn the_plane_and_the_sliders_agree() {
        for (x, y) in [(0.2, 0.3), (0.9, 0.1), (0.5, 0.8), (1., 0.)] {
            let (s, l) = plane_to_sl(x, y);
            let (x2, y2) = sl_to_plane(s, l);
            assert!((x - x2).abs() < 0.01 && (y - y2).abs() < 0.01, "{x} {y}");
        }
        assert_eq!(plane_to_sl(0., 0.), (0., 1.));
        assert_eq!(plane_to_sl(0.4, 1.).1, 0.);
    }

    #[test]
    fn a_picture_is_made_smaller_and_what_is_none_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let (file, store) = (dir.path().join("in.png"), dir.path().join("looks"));
        image::RgbImage::from_pixel(2400, 1200, image::Rgb([10, 200, 30]))
            .save(&file)
            .unwrap();
        let name = take_picture(&file, &store).unwrap();
        assert_eq!(name.len(), 16);
        let shown = show_picture(&store, &name, 0).unwrap();
        let size = shown.size(0);
        assert_eq!((size.width.0, size.height.0), (1920, 960));
        assert_eq!(&shown.as_bytes(0).unwrap()[..4], [30, 200, 10, 255]);
        assert!(show_picture(&store, &name, 12).unwrap().size(0).width.0 <= 640);
        std::fs::write(&file, b"<svg onload=run()>").unwrap();
        assert_eq!(take_picture(&file, &store), None);
        assert!(show_picture(&store, "0000000000000000", 0).is_none());
    }
}
