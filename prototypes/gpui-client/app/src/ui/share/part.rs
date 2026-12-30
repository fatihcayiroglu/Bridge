//! A part of a screen: drawn, moved, taken by its edges and corners, or set by the pixel.

use bridge_voice::video::VideoKind;
use gpui::{MouseButton, Point, relative};

use super::*;

/// Smaller than this a part of a screen is a click and no choice.
const LEAST_PART: u16 = PART / 25;
/// So near to a corner of the part, as a share of the picture, the corner is taken.
const CORNER: f32 = 0.05;
/// And so near to an edge, the edge.
const SIDE_NEAR: f32 = 0.03;
/// So many pixels a press on more or less moves an edge; an arrow key moves it by one.
const PIXELS: i32 = 10;

const HALF: u16 = PART / 2;
/// Its key, its name, and what it is.
type Known = (&'static str, Msg, Option<[u16; 4]>);
/// As they stand on the screen: the corners are quarters, the sides are halves, the middle is all.
const PLACES: [Known; 9] = [
    ("upper-left", Msg::PartUpperLeft, Some([0, 0, HALF, HALF])),
    ("upper", Msg::PartUpper, Some([0, 0, PART, HALF])),
    (
        "upper-right",
        Msg::PartUpperRight,
        Some([HALF, 0, HALF, HALF]),
    ),
    ("left", Msg::SharePartLeft, Some([0, 0, HALF, PART])),
    ("all", Msg::SharePartAll, None),
    ("right", Msg::SharePartRight, Some([HALF, 0, HALF, PART])),
    (
        "lower-left",
        Msg::PartLowerLeft,
        Some([0, HALF, HALF, HALF]),
    ),
    ("lower", Msg::PartLower, Some([0, HALF, PART, HALF])),
    (
        "lower-right",
        Msg::PartLowerRight,
        Some([HALF, HALF, HALF, HALF]),
    ),
];

/// The shape as people call it, or how many times as wide as high.
pub(super) fn shape((wide, high): (u32, u32)) -> String {
    let known = [(16, 9), (16, 10), (3, 2), (4, 3), (1, 1), (21, 9), (32, 9)];
    let is = f64::from(wide.max(1)) / f64::from(high.max(1));
    // Wide screens are called 21:9 and are a little wider.
    let near = |a: f64| {
        (is / a - 1.).abs()
            < if (2.3..2.4).contains(&is) {
                0.03
            } else {
                0.015
            }
    };
    let mut both = known.into_iter().flat_map(|(a, b)| [(a, b), (b, a)]);
    match both.find(|(a, b)| near(f64::from(*a) / f64::from(*b))) {
        Some((a, b)) => format!("{a}:{b}"),
        None => format!("{is:.2}:1"),
    }
}

/// How large a part of something this large is, as it is cut out.
pub(super) fn seen_of(part: Option<[u16; 4]>, whole: (u32, u32)) -> (u32, u32) {
    let of = |all: u32, part: u16| (all * u32::from(part) + u32::from(HALF)) / u32::from(PART);
    part.map_or(whole, |[_, _, w, h]| (of(whole.0, w), of(whole.1, h)))
}

/// What the mouse does with the part of a screen.
#[derive(Clone, Copy, Debug)]
pub(super) enum Take {
    /// Draws it, from here. A corner that is moved draws it from the opposite one.
    Draw(Point<f32>),
    /// Moves it, taken at this place of it.
    Move(Point<f32>),
    /// Moves one of its edges: left, top, right, bottom.
    Side(usize),
}

impl Take {
    pub(super) fn of(part: Option<[u16; 4]>, at: Point<f32>) -> Self {
        let Some(part) = part else {
            return Take::Draw(at);
        };
        let [x, y, w, h] = part.map(|n| f32::from(n) / f32::from(PART));
        for (corner, opposite) in [
            ((x, y), (x + w, y + h)),
            ((x + w, y), (x, y + h)),
            ((x, y + h), (x + w, y)),
            ((x + w, y + h), (x, y)),
        ] {
            if (at.x - corner.0).abs() < CORNER && (at.y - corner.1).abs() < CORNER {
                return Take::Draw(gpui::point(opposite.0, opposite.1));
            }
        }
        let (across, down) = (x..x + w, y..y + h);
        let sides = [
            ((at.x - x).abs() < SIDE_NEAR && down.contains(&at.y), 0),
            ((at.y - y).abs() < SIDE_NEAR && across.contains(&at.x), 1),
            ((at.x - x - w).abs() < SIDE_NEAR && down.contains(&at.y), 2),
            (
                (at.y - y - h).abs() < SIDE_NEAR && across.contains(&at.x),
                3,
            ),
        ];
        if let Some((_, side)) = sides.into_iter().find(|(near, _)| *near) {
            return Take::Side(side);
        }
        let inside = (x..x + w).contains(&at.x) && (y..y + h).contains(&at.y);
        // All of it cannot be moved anywhere.
        match inside && (w < 1. || h < 1.) {
            true => Take::Move(gpui::point(at.x - x, at.y - y)),
            false => Take::Draw(at),
        }
    }

    pub(super) fn part(self, now: Option<[u16; 4]>, to: Point<f32>) -> Option<[u16; 4]> {
        match (self, now) {
            (Take::Move(by), Some([_, _, w, h])) => {
                let near = |n: f32, most: u16| (n * f32::from(PART)).clamp(0., most.into()) as u16;
                Some([
                    near(to.x - by.x, PART - w),
                    near(to.y - by.y, PART - h),
                    w,
                    h,
                ])
            }
            (Take::Side(side), Some([x, y, w, h])) => {
                let mut ends = [x, y, x + w, y + h];
                let to = if side % 2 == 0 { to.x } else { to.y };
                let to = (to * f32::from(PART)).round().clamp(0., PART.into()) as u16;
                ends[side] = match side {
                    0 | 1 => to.min(ends[side + 2] - LEAST_PART),
                    _ => to.max(ends[side - 2] + LEAST_PART),
                };
                Some([ends[0], ends[1], ends[2] - ends[0], ends[3] - ends[1]])
            }
            (Take::Draw(from), _) => {
                let part = part_between(from, to);
                (part[2] >= LEAST_PART && part[3] >= LEAST_PART).then_some(part)
            }
            _ => now,
        }
    }
}

/// Moves one of the four numbers of a part by pixels of a screen this large. It stays inside.
fn nudged(part: [u16; 4], at: usize, by: i32, whole: (u32, u32)) -> [u16; 4] {
    let across = at.is_multiple_of(2);
    let pixels = f64::from(if across { whole.0 } else { whole.1 }.max(1));
    let now = (f64::from(part[at]) * pixels / f64::from(PART)).round() + f64::from(by);
    let next = (now * f64::from(PART) / pixels).round();
    let mut part = part;
    let (least, most) = match at {
        0 | 1 => (0, PART - part[at + 2]),
        _ => (LEAST_PART, PART - part[at - 2]),
    };
    part[at] = next.clamp(least.into(), most.into()) as u16;
    part
}

/// The shapes a part can be held to; `None`: any.
const SHAPES: [Option<(u32, u32)>; 6] = [
    None,
    Some((16, 9)),
    Some((16, 10)),
    Some((4, 3)),
    Some((1, 1)),
    Some((9, 16)),
];

/// The part in this shape, inside the screen. `lead`: the side that says how large, 0 across, 1 down;
/// otherwise the larger one does. `held`: the place of the part that stays where it is, from 0 to 1.
fn shaped(
    part: [u16; 4],
    shape: (u32, u32),
    whole: (u32, u32),
    lead: Option<usize>,
    held: (f64, f64),
) -> [u16; 4] {
    let all = f64::from(PART);
    let [x, y, w, h] = part.map(f64::from);
    // So much across for one down, both in parts of the screen.
    let slope = f64::from(shape.0) / f64::from(shape.1) * f64::from(whole.1.max(1))
        / f64::from(whole.0.max(1));
    let mut wide = match lead {
        Some(0) => w,
        Some(_) => h * slope,
        None => w.max(h * slope),
    };
    let (at_x, at_y) = (x + held.0 * w, y + held.1 * h);
    let room = |at: f64, held: f64| {
        let before = if held > 0. { at / held } else { all };
        let after = if held < 1. {
            (all - at) / (1. - held)
        } else {
            all
        };
        before.min(after)
    };
    wide = wide.min(room(at_x, held.0)).min(room(at_y, held.1) * slope);
    let high = wide / slope;
    let near = |n: f64| n.round().clamp(0., all) as u16;
    let (left, top) = (near(at_x - held.0 * wide), near(at_y - held.1 * high));
    [
        left,
        top,
        near(wide).min(PART - left),
        near(high).min(PART - top),
    ]
}

/// The rectangle between two points of the picture, inside it.
fn part_between(a: Point<f32>, b: Point<f32>) -> [u16; 4] {
    let near = |n: f32| (n * f32::from(PART)).round().clamp(0., PART.into()) as u16;
    let (left, right) = (near(a.x.min(b.x)), near(a.x.max(b.x)));
    let (top, bottom) = (near(a.y.min(b.y)), near(a.y.max(b.y)));
    [left, top, right - left, bottom - top]
}

impl ClientView {
    /// The mouse is held down on the picture, or has just been.
    fn draw_part(&mut self, at: Point<Pixels>, down: bool, cx: &mut Context<Self>) {
        let whole = self.chosen_size();
        let Some(picker) = &mut self.shell.picker else {
            return;
        };
        let place = picker.place.get();
        if place.size.width <= px(0.) || place.size.height <= px(0.) {
            return;
        }
        let at = gpui::point(
            (at.x - place.left()) / place.size.width,
            (at.y - place.top()) / place.size.height,
        );
        if down {
            picker.take = Some(Take::of(picker.part, at));
        }
        let Some(take) = picker.take else { return };
        let mut drawn = take.part(picker.part, at);
        if let (Some(part), Some(shape)) = (drawn, picker.shape) {
            // What is not taken hold of stays: the other corner, or the middle of the other side.
            let (lead, held) = match take {
                Take::Move(_) => (None, None),
                Take::Side(side) => {
                    let far = if side < 2 { 1. } else { 0. };
                    let held = if side % 2 == 0 {
                        (far, 0.5)
                    } else {
                        (0.5, far)
                    };
                    (Some(side % 2), Some(held))
                }
                Take::Draw(from) => {
                    let far = |from: f32, to: f32| if to < from { 1. } else { 0. };
                    (None, Some((far(from.x, at.x), far(from.y, at.y))))
                }
            };
            if let Some(held) = held {
                drawn = Some(shaped(part, shape, whole, lead, held));
            }
        }
        // A click alone takes nothing away.
        if drawn.is_some() || !down {
            picker.part = drawn;
        }
        cx.notify();
    }

    /// What lies over the large picture of a whole screen, and takes the mouse.
    pub(super) fn part_over(
        &self,
        front: gpui::Div,
        part: Option<[u16; 4]>,
        cx: &Context<Self>,
    ) -> gpui::Stateful<gpui::Div> {
        let (wide, high) = seen_of(part, self.chosen_size());
        let keys = i18n::tf(Msg::PartKeys, &[("size", &format!("{wide}×{high}"))]);
        let front = self
            .press(front, Press::new("share-region", keys), cx, |_, _, _| {})
            .on_key_down(cx.listener(|v, e: &gpui::KeyDownEvent, w, cx| {
                let (x, y) = match e.keystroke.key.as_str() {
                    "left" => (-1, 0),
                    "right" => (1, 0),
                    "up" => (0, -1),
                    "down" => (0, 1),
                    _ => return,
                };
                let held = &e.keystroke.modifiers;
                let by = if held.alt { PIXELS } else { 1 };
                if v.step_part((x * by, y * by), held.shift, w, cx) {
                    cx.stop_propagation();
                }
            }))
            .cursor_crosshair()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|v, e: &gpui::MouseDownEvent, _, cx| v.draw_part(e.position, true, cx)),
            )
            .on_mouse_move(cx.listener(|v, e: &gpui::MouseMoveEvent, _, cx| {
                if e.pressed_button == Some(MouseButton::Left) {
                    v.draw_part(e.position, false, cx)
                } else if let Some(picker) = &mut v.shell.picker {
                    picker.take = None;
                }
            }));
        let Some([x, y, w, h]) = part else {
            return front;
        };
        let of = |n: u16| relative(f32::from(n) / f32::from(PART));
        let edge = theme::rgb(theme::CHOSEN_EDGE);
        let grips = [
            (x, y),
            (x + w, y),
            (x, y + h),
            (x + w, y + h),
            (x + w / 2, y),
            (x + w / 2, y + h),
            (x, y + h / 2),
            (x + w, y + h / 2),
        ]
        .map(|(x, y)| {
            div()
                .absolute()
                .left(of(x))
                .top(of(y))
                .ml(px(-4.))
                .mt(px(-4.))
                .size(px(9.))
                .border_1()
                .border_color(theme::rgb(theme::STRONG))
                .bg(edge)
        });
        // What stays out is dark: above, below, and on both sides.
        let out = [
            (0, 0, PART, y),
            (0, y + h, PART, PART - y - h),
            (0, y, x, h),
            (x + w, y, PART - x - w, h),
        ]
        .map(|(x, y, w, h)| {
            div()
                .absolute()
                .left(of(x))
                .top(of(y))
                .w(of(w))
                .h(of(h))
                .bg(gpui::rgba(0x00000099))
        });
        let frame = div()
            .absolute()
            .left(of(x))
            .top(of(y))
            .w(of(w))
            .h(of(h))
            .border_2()
            .border_color(edge);
        front.children(out).child(frame).children(grips)
    }

    /// Nine places to press, each drawn as what it takes, and the exact place.
    pub(super) fn part_group(
        &self,
        part: Option<[u16; 4]>,
        whole: (u32, u32),
        cx: &Context<Self>,
    ) -> gpui::Div {
        let cell = |(key, msg, one): Known| {
            let on = part == one;
            let [x, y, w, h] = one.unwrap_or([0, 0, PART, PART]);
            let of = |n: u16| relative(f32::from(n) / f32::from(PART));
            let taken = if on { theme::STRONG } else { theme::TEXT };
            let small = div()
                .relative()
                .w(px(30.))
                .h(px(19.))
                .border_1()
                .border_color(theme::rgb(taken))
                .child(
                    div()
                        .absolute()
                        .left(of(x))
                        .top(of(y))
                        .w(of(w))
                        .h(of(h))
                        .bg(theme::rgb(taken)),
                );
            let look = div()
                .p_1()
                .rounded(kit::corner(kit::SMALL))
                .bg(theme::rgb(if on { theme::CHOSEN } else { theme::BUTTON }))
                .when(!on, |d| d.hover(|d| d.bg(theme::rgb(theme::EDGE))))
                .child(small);
            let press = Press::new(format!("share-part-{key}"), i18n::t(msg)).on(on);
            self.press(look, press, cx, move |v, _, cx| {
                if let Some(picker) = &mut v.shell.picker {
                    picker.part = one;
                }
                cx.notify();
            })
            .tooltip(move |_, cx| Hint::show(i18n::t(msg), cx))
        };
        let rows = PLACES.chunks(3);
        let rows = rows.map(|row| div().flex().gap_1().children(row.iter().copied().map(cell)));
        let known = PLACES.iter().find(|(_, _, one)| *one == part);
        let name = i18n::t(known.map_or(Msg::SharePartOwn, |(_, name, _)| *name));
        let (wide, high) = seen_of(part, whole);
        let size = format!("{wide}×{high} px · {}", shape((wide, high)));
        let small = |words: String| kit::quiet(words).text_size(kit::text(kit::CAPTION));
        let words = div()
            .flex_1()
            .min_w_0()
            .child(name)
            .child(small(size))
            .child(small(i18n::t(Msg::SharePartHint).into()));
        let grid = div().flex().flex_none().flex_col().gap_1();
        let grid = grid.children(rows.collect::<Vec<_>>());
        settings::group(Msg::SharePart, vec![])
            .child(div().flex().gap_3().child(grid).child(words))
            .children(part.map(|part| self.part_numbers(part, whole, cx)))
    }

    /// The shape it is held to, and the ways back to the middle and to all of it.
    pub(super) fn shape_row(
        &self,
        part: Option<[u16; 4]>,
        whole: (u32, u32),
        cx: &Context<Self>,
    ) -> gpui::Div {
        let held = self.shell.picker.as_ref().and_then(|p| p.shape);
        let shapes = SHAPES.map(|shape| {
            let words = match shape {
                Some((a, b)) => format!("{a}:{b}"),
                None => i18n::t(Msg::PartFree).to_string(),
            };
            let on = held == shape;
            let name = format!("{}: {words}", i18n::t(Msg::PartShape));
            let press = Press::new(format!("share-shape-{words}"), name).on(on);
            self.press(kit::chip(words, on), press, cx, move |v, _, cx| {
                let Some(picker) = &mut v.shell.picker else {
                    return;
                };
                picker.shape = shape;
                if let Some(shape) = shape {
                    let part = picker.part.unwrap_or([0, 0, PART, PART]);
                    // The largest inside of what is chosen now.
                    let slim = shaped(part, shape, whole, Some(0), (0.5, 0.5));
                    let low = shaped(part, shape, whole, Some(1), (0.5, 0.5));
                    picker.part = Some(if slim[3] <= part[3] { slim } else { low });
                }
                cx.notify();
            })
        });
        let button = |key: &'static str, msg: Msg, run: fn(&mut Picker)| {
            let press = Press::new(key, i18n::t(msg));
            let look = kit::button(i18n::t(msg), Look::Soft);
            self.press(look, press, cx, move |v, _, cx| {
                if let Some(picker) = &mut v.shell.picker {
                    run(picker);
                }
                cx.notify();
            })
        };
        let ways = part.map(|_| {
            [
                button("share-part-centre", Msg::PartCentre, |picker| {
                    picker.part = picker
                        .part
                        .map(|[_, _, w, h]| [(PART - w) / 2, (PART - h) / 2, w, h]);
                }),
                button("share-part-reset", Msg::PartReset, |picker| {
                    (picker.part, picker.shape) = (None, None);
                }),
            ]
        });
        let row = div().flex().flex_wrap().items_center().gap_1();
        row.children(shapes).children(ways.into_iter().flatten())
    }

    /// Where the part is, in pixels of the screen, to be set exactly.
    fn part_numbers(&self, part: [u16; 4], whole: (u32, u32), cx: &Context<Self>) -> gpui::Div {
        let names = [Msg::PartLeft, Msg::PartTop, Msg::PartWide, Msg::PartHigh];
        let numbers = names.into_iter().enumerate().map(|(at, msg)| {
            let most = if at % 2 == 0 { whole.0 } else { whole.1 };
            let now = f64::from(part[at]) * f64::from(most) / f64::from(PART);
            let row = self.number(
                Number::Part(at),
                msg,
                now.round() as u32,
                (0, most),
                PIXELS,
                cx,
            );
            row.w(relative(0.48))
        });
        div()
            .flex()
            .flex_wrap()
            .justify_between()
            .gap_y_1()
            .children(numbers.collect::<Vec<_>>())
    }

    /// Moves a number of the part by so many pixels.
    pub(super) fn nudge_part(&mut self, at: usize, by: i32) {
        let whole = self.chosen_size();
        if let Some(picker) = &mut self.shell.picker {
            let shape = picker.shape.filter(|_| at > 1);
            picker.part = picker.part.map(|part| {
                let part = nudged(part, at, by, whole);
                match shape {
                    Some(shape) => shaped(part, shape, whole, Some(at - 2), (0., 0.)),
                    None => part,
                }
            });
        }
    }

    /// The arrow keys on the picture. Whether the picture has the keyboard and there is a part.
    pub(in crate::ui) fn step_part(
        &mut self,
        by: (i32, i32),
        size: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let there = self.shell.picker.as_ref().is_some_and(|p| p.part.is_some());
        let focused = self.focused_press(window);
        if !there || focused.is_none() || focused != self.press_id("share-region") {
            return false;
        }
        let first = if size { 2 } else { 0 };
        for (at, by) in [(first, by.0), (first + 1, by.1)] {
            if by != 0 {
                self.nudge_part(at, by);
            }
        }
        cx.notify();
        true
    }

    /// How large the chosen one is, or what is usual where nobody says.
    pub(super) fn chosen_size(&self) -> (u32, u32) {
        let chosen = self.shell.picker.as_ref().and_then(|p| p.chosen.as_ref());
        let mut there = self.state.capture_targets.choices.iter();
        let choice = chosen.and_then(|t| there.find(|c| c.target == *t));
        let camera = chosen.is_some_and(|t| t.kind() == VideoKind::Camera);
        let usual = if camera { (1280, 720) } else { (1920, 1080) };
        choice.and_then(|c| c.size).unwrap_or(usual)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::point;

    #[test]
    fn a_part_is_the_same_whichever_corner_it_began_in_and_stays_inside() {
        let (a, b) = (point(0.2, 0.1), point(0.7, 0.9));
        assert_eq!(part_between(a, b), [2000, 1000, 5000, 8000]);
        assert_eq!(part_between(b, a), [2000, 1000, 5000, 8000]);
        let outside = part_between(point(-1., 0.5), point(3., 2.));
        assert_eq!(outside, [0, 5000, 10_000, 5000]);
    }

    #[test]
    fn a_part_is_moved_and_its_corners_are_taken() {
        let part = Some([2000, 2000, 4000, 4000]);
        let moved = Take::of(part, point(0.4, 0.4));
        assert_eq!(
            moved.part(part, point(0.5, 0.3)),
            Some([3000, 1000, 4000, 4000])
        );
        assert_eq!(
            moved.part(part, point(5., 5.)),
            Some([6000, 6000, 4000, 4000])
        );
        let corner = Take::of(part, point(0.61, 0.59));
        assert_eq!(
            corner.part(part, point(0.8, 0.5)),
            Some([2000, 2000, 6000, 3000])
        );
        let anew = Take::of(part, point(0.9, 0.9));
        assert_eq!(
            anew.part(part, point(0.7, 0.7)),
            Some([7000, 7000, 2000, 2000])
        );
        assert_eq!(
            anew.part(part, point(0.9, 0.9)),
            None,
            "a click takes it away"
        );
    }

    #[test]
    fn a_part_is_set_by_the_pixel_and_stays_on_the_screen() {
        let whole = (3420, 2224);
        let mut part = [0, 0, PART / 2, PART / 2];
        for _ in 0..7 {
            part = nudged(part, 0, 1, whole);
        }
        let pixels = |n: u16, of: u32| (f64::from(n) * f64::from(of) / 10_000.).round();
        assert_eq!(pixels(part[0], 3420), 7.);
        assert_eq!(nudged(part, 0, 9_999, whole)[0], PART / 2);
        assert_eq!(nudged(part, 3, -9_999, whole)[3], LEAST_PART);
        assert_eq!(nudged(part, 2, 9_999, whole)[2], PART - part[0]);
    }

    #[test]
    fn an_edge_is_moved_alone_and_never_past_the_other() {
        let part = Some([2000, 2000, 4000, 4000]);
        let right = Take::of(part, point(0.6, 0.4));
        assert_eq!(
            right.part(part, point(0.9, 0.1)),
            Some([2000, 2000, 7000, 4000])
        );
        assert_eq!(
            right.part(part, point(0., 0.)),
            Some([2000, 2000, LEAST_PART, 4000])
        );
        let top = Take::of(part, point(0.4, 0.21));
        assert_eq!(top.part(part, point(0.4, 0.)), Some([2000, 0, 4000, 6000]));
        assert_eq!(top.part(part, point(0.4, 2.)).unwrap()[3], LEAST_PART);
    }

    #[test]
    fn the_known_parts_are_inside_and_two_halves_are_all_of_it() {
        for (key, _, part) in PLACES {
            let [x, y, w, h] = part.unwrap_or([0, 0, PART, PART]);
            assert!(x + w <= PART && y + h <= PART, "{key}");
        }
        assert_eq!(seen_of(PLACES[3].2, (3420, 2224)), (1710, 2224));
        assert_eq!(seen_of(PLACES[8].2, (3840, 2160)), (1920, 1080));
        assert_eq!(seen_of(None, (7680, 4320)), (7680, 4320));
    }

    #[test]
    fn a_part_is_held_to_its_shape_to_the_pixel_and_stays_inside() {
        for whole in [(3420, 2224), (1920, 1080), (1080, 1920), (5120, 1440)] {
            for shape in SHAPES.into_iter().flatten() {
                for part in [
                    [0, 0, PART, PART],
                    [7000, 6000, 3000, 4000],
                    [100, 9000, 5000, 900],
                ] {
                    for held in [(0., 0.), (1., 1.), (0.5, 0.), (0.5, 0.5), (1., 0.)] {
                        for lead in [None, Some(0), Some(1)] {
                            let [x, y, w, h] = shaped(part, shape, whole, lead, held);
                            assert!(x + w <= PART && y + h <= PART);
                            let of = |n: u16, all: u32| f64::from(n) * f64::from(all) / 1e4;
                            let (w, h) = (of(w, whole.0), of(h, whole.1));
                            let wanted = h * f64::from(shape.0) / f64::from(shape.1);
                            assert!((w - wanted).abs() < 2.5, "{shape:?} {whole:?}: {w}x{h}");
                        }
                    }
                }
            }
        }
        // The corner opposite to the one that is taken does not move.
        let part = shaped(
            [2000, 2000, 3000, 1000],
            (1, 1),
            (1000, 1000),
            None,
            (1., 1.),
        );
        assert_eq!((part[0] + part[2], part[1] + part[3]), (5000, 3000));
    }

    #[test]
    fn shapes_have_the_names_people_know() {
        let sizes = [
            (3840, 2160),
            (3440, 1440),
            (1710, 1112),
            (1080, 1920),
            (1000, 370),
        ];
        let names = sizes.map(shape);
        assert_eq!(names, ["16:9", "21:9", "1.54:1", "9:16", "2.70:1"]);
    }
}
