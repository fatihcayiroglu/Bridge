#![windows_subsystem = "windows"]
#[path = "../../native-common/bench.rs"]
mod bench;

use gpui::*;
use std::time::Duration;

struct List {
    messages: std::rc::Rc<Vec<bench::Message>>,
    driver: bench::Driver,
    scroll: UniformListScrollHandle,
}

fn tint(hex: &str) -> Rgba {
    let (r, g, b) = bench::rgb(hex);
    rgb(u32::from(r) << 16 | u32::from(g) << 8 | u32::from(b))
}

fn message(m: &bench::Message) -> Div {
    let head = div()
        .flex()
        .gap_2()
        .child(div().font_weight(FontWeight::BOLD).child(m.a.clone()))
        .child(div().text_size(px(12.)).text_color(rgb(0x949ba4)).child(m.t.clone()));
    let mut body = div().flex().gap_2().whitespace_nowrap().child(m.x.clone());
    if m.f {
        body = body.child(div().px_2().rounded(px(4.)).bg(rgb(0x2b2d31)).text_size(px(12.)).child("attachment"));
    }
    div()
        .h(px(bench::ROW))
        .w_full()
        .flex()
        .items_center()
        .gap_3()
        .px_4()
        .overflow_hidden()
        .child(div().flex_none().size(px(36.)).rounded(px(18.)).bg(tint(&m.c)))
        .child(div().flex().flex_col().child(head).child(body))
}

impl List {
    // One call per presented frame while the driver is measuring.
    fn on_frame(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(offset) = self.driver.frame() {
            self.scroll.0.borrow().base_handle.set_offset(point(px(0.), px(-offset)));
            cx.notify();
        }
        if self.driver.phase == bench::Phase::Scrolling {
            cx.on_next_frame(window, Self::on_frame);
            cx.notify();
        }
    }
}

impl Render for List {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let messages = self.messages.clone();
        div()
            .size_full()
            .bg(rgb(0x1e1f22))
            .text_color(rgb(0xdbdee1))
            .text_size(px(14.))
            .child(
                uniform_list("messages", messages.len(), cx.processor(move |this, range: std::ops::Range<usize>, _, _| {
                    range.map(|i| message(&this.messages[i])).collect::<Vec<_>>()
                }))
                .track_scroll(self.scroll.clone())
                .size_full(),
            )
    }
}

fn main() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("blade_graphics=info")).init();
    let messages = std::rc::Rc::new(bench::load());
    Application::new().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(bench::WIDTH), px(bench::HEIGHT)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            ..Default::default()
        };
        cx.open_window(options, |window, cx| {
            cx.new(|cx| {
                let driver = bench::Driver::new(messages.len());
                // The first presented frame marks startup.
                cx.on_next_frame(window, List::on_frame);
                cx.spawn_in(window, async move |this, cx| loop {
                    cx.background_executor().timer(Duration::from_millis(250)).await;
                    let alive = this.update_in(cx, |this: &mut List, window, cx| {
                        let before = this.driver.phase;
                        if this.driver.tick() {
                            cx.quit();
                        } else if before != this.driver.phase && this.driver.phase == bench::Phase::Scrolling {
                            cx.on_next_frame(window, List::on_frame);
                            cx.notify();
                        }
                    });
                    if alive.is_err() {
                        break;
                    }
                })
                .detach();
                List { messages: messages.clone(), driver, scroll: UniformListScrollHandle::new() }
            })
        })
        .expect("window");
        cx.activate(true);
    });
}
