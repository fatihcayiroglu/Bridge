#![windows_subsystem = "windows"]
#[path = "../../native-common/bench.rs"]
mod bench;

use iced::widget::{column, container, row, scrollable, space, text};
use iced::{Color, Element, Length, Subscription, Task};
use std::time::Duration;

#[derive(Debug, Clone)]
enum Event {
    Frame,
    Tick,
}

struct App {
    messages: Vec<bench::Message>,
    driver: bench::Driver,
    offset: f32,
}

const LIST: &str = "messages";

fn update(app: &mut App, event: Event) -> Task<Event> {
    match event {
        Event::Frame => match app.driver.frame() {
            Some(offset) => {
                app.offset = offset;
                iced::widget::operation::scroll_to(LIST, scrollable::AbsoluteOffset { x: 0.0, y: offset })
            }
            None => Task::none(),
        },
        Event::Tick => {
            if app.driver.tick() {
                iced::exit()
            } else {
                Task::none()
            }
        }
    }
}

fn color(hex: &str) -> Color {
    let (r, g, b) = bench::rgb(hex);
    Color::from_rgb8(r, g, b)
}

fn message(m: &bench::Message) -> Element<'_, Event> {
    let tint = color(&m.c);
    let avatar = container(space().width(36).height(36)).style(move |_| container::Style {
        background: Some(tint.into()),
        border: iced::border::rounded(18),
        ..Default::default()
    });
    let head = row![
        text(&m.a).size(14).font(iced::Font { weight: iced::font::Weight::Bold, ..Default::default() }),
        text(&m.t).size(12).color(Color::from_rgb8(0x94, 0x9b, 0xa4)),
    ]
    .spacing(8);
    let mut body = row![text(&m.x).size(14).wrapping(text::Wrapping::None)].spacing(8);
    if m.f {
        body = body.push(container(text("attachment").size(12)).padding([2, 8]).style(|_| container::Style {
            background: Some(Color::from_rgb8(0x2b, 0x2d, 0x31).into()),
            border: iced::border::rounded(4),
            ..Default::default()
        }));
    }
    container(row![avatar, column![head, body]].spacing(12).align_y(iced::Center))
        .padding([0, 16])
        .width(Length::Fill)
        .height(bench::ROW)
        .align_y(iced::Center)
        .clip(true)
        .into()
}

// Virtualised by hand: spacers stand in for the rows outside the viewport.
fn view(app: &App) -> Element<'_, Event> {
    let first = ((app.offset / bench::ROW) as usize).saturating_sub(2);
    let visible = (bench::HEIGHT / bench::ROW).ceil() as usize + 5;
    let last = (first + visible).min(app.messages.len());
    let mut list = column![space().height(first as f32 * bench::ROW)].width(Length::Fill);
    for m in &app.messages[first..last] {
        list = list.push(message(m));
    }
    list = list.push(space().height((app.messages.len() - last) as f32 * bench::ROW));
    scrollable(list).id(LIST).width(Length::Fill).height(Length::Fill).into()
}

fn subscription(app: &App) -> Subscription<Event> {
    let tick = iced::time::every(Duration::from_millis(250)).map(|_| Event::Tick);
    // Frames are requested continuously only while they are being measured.
    match app.driver.phase {
        bench::Phase::Waiting | bench::Phase::Scrolling => {
            Subscription::batch([tick, iced::window::frames().map(|_| Event::Frame)])
        }
        _ => tick,
    }
}

fn main() -> iced::Result {
    iced::application(
        || {
            let messages = bench::load();
            let driver = bench::Driver::new(messages.len());
            App { messages, driver, offset: 0.0 }
        },
        update,
        view,
    )
    .title("Bridge bench")
    .theme(iced::Theme::Dark)
    .subscription(subscription)
    .window_size((bench::WIDTH, bench::HEIGHT))
    .run()
}
