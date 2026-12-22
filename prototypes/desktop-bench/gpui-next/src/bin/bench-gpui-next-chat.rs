#![windows_subsystem = "windows"]
// Chat workload for GPUI, equivalent to web/chat-app.js: two channels of rich messages (bold/italic runs,
// emoji, an animated GIF every tenth message), channel switches, an incoming stream at 20 messages per
// second with stick-to-bottom scrolling, then typing driven by real OS key events. Every timing is taken
// in the next-frame callback after the state change, like requestAnimationFrame on the web side.
// The composer is a minimal key-append field: GPUI ships no text input widget (no IME, no selection).
use gpui::*;
use std::io::Write as _;
use std::rc::Rc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(serde::Deserialize, Clone)]
struct Span {
    t: String,
    b: bool,
    i: bool,
}
#[derive(serde::Deserialize, Clone)]
struct Msg {
    a: String,
    c: String,
    t: String,
    s: Vec<Span>,
    g: bool,
}
#[derive(serde::Deserialize)]
struct Channel {
    messages: Vec<Msg>,
}
#[derive(serde::Deserialize)]
struct ChatData {
    channels: Vec<Channel>,
    incoming: Vec<Msg>,
}

fn now() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}
fn report(line: &str) {
    let path = std::env::var("BENCH_OUT").expect("BENCH_OUT");
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).expect("out");
    writeln!(file, "{line}").expect("write");
}
fn rgb_hex(hex: &str) -> Rgba {
    rgb(u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0x2d9cdb))
}
fn join(values: &[u128]) -> String {
    values.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(",")
}

struct Chat {
    data: Rc<ChatData>,
    channel: usize,
    messages: Vec<Msg>,
    state: ListState,
    gif: std::sync::Arc<std::path::Path>,
    focus: FocusHandle,
    composer: String,
    streaming: bool,
    previous_frame: Option<std::time::Instant>,
    intervals: Vec<f64>,
    delivered: Vec<u128>,
    keys: Vec<u128>,
}

impl Chat {
    fn show(&mut self, index: usize) {
        self.channel = index;
        self.messages = self.data.channels[index].messages.clone();
        self.state.reset(self.messages.len());
        self.state.scroll_to_reveal_item(self.messages.len().saturating_sub(1));
    }

    fn row(&self, ix: usize) -> AnyElement {
        let m = &self.messages[ix];
        let mut text = String::new();
        let mut runs = Vec::new();
        for span in &m.s {
            let start = text.len();
            text.push_str(&span.t);
            if span.b || span.i {
                runs.push((
                    start..text.len(),
                    HighlightStyle {
                        font_weight: span.b.then_some(FontWeight::BOLD),
                        font_style: span.i.then_some(FontStyle::Italic),
                        ..Default::default()
                    },
                ));
            }
        }
        let mut body = div()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(div().font_weight(FontWeight::BOLD).child(m.a.clone()))
                    .child(div().text_size(px(12.)).text_color(rgb(0x949ba4)).child(m.t.clone())),
            )
            .child(StyledText::new(text).with_highlights(runs));
        if m.g {
            body = body.child(img(self.gif.clone()).size(px(48.)));
        }
        div()
            .flex()
            .gap_3()
            .px_4()
            .py_1p5()
            .child(div().flex_none().size(px(36.)).rounded(px(18.)).bg(rgb_hex(&m.c)))
            .child(body)
            .into_any_element()
    }

    // While streaming, redraw every frame and record frame intervals (the rAF loop on the web side).
    fn tick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let now = std::time::Instant::now();
        if let Some(previous) = self.previous_frame {
            self.intervals.push(now.duration_since(previous).as_secs_f64() * 1000.0);
        }
        self.previous_frame = Some(now);
        if self.streaming {
            cx.on_next_frame(window, Self::tick);
            cx.notify();
        }
    }
}

impl Render for Chat {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tab = |label: &'static str, on: bool| {
            let t = div().px_2().rounded(px(4.)).child(label);
            if on { t.bg(rgb(0x404249)) } else { t }
        };
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(0x1e1f22))
            .text_color(rgb(0xdbdee1))
            .text_size(px(14.))
            .track_focus(&self.focus)
            // A click anywhere keeps keyboard focus on the view (the web page takes keys anywhere too).
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _: &MouseDownEvent, window, _| window.focus(&this.focus)))
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if let Some(ch) = event.keystroke.key_char.clone() {
                    this.composer.push_str(&ch);
                    cx.on_next_frame(window, |this: &mut Chat, _, _| this.keys.push(now()));
                    cx.notify();
                }
            }))
            .child(
                div()
                    .flex()
                    .gap_2()
                    .px_4()
                    .py_2()
                    .bg(rgb(0x2b2d31))
                    .child(tab("# general", self.channel == 0))
                    .child(tab("# gaming", self.channel == 1)),
            )
            .child(
                list(self.state.clone(), cx.processor(|this, ix: usize, _, _| this.row(ix)))
                    .flex_1()
                    .w_full(),
            )
            .child(
                div()
                    .mx_4()
                    .mb_3()
                    .mt_2()
                    .p_2p5()
                    .rounded(px(8.))
                    .bg(rgb(0x383a40))
                    .min_h(px(20.))
                    .child(self.composer.clone()),
            )
    }
}

fn main() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("blade_graphics=info")).init();
    let dir = std::env::var("BENCH_FIXTURE_DIR").expect("BENCH_FIXTURE_DIR");
    let data: Rc<ChatData> = Rc::new(serde_json::from_str(&std::fs::read_to_string(format!("{dir}/chat.json")).expect("chat.json")).expect("json"));
    let gif: std::sync::Arc<std::path::Path> = std::path::PathBuf::from(format!("{dir}/anim.gif")).into();
    Application::new().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(1200.), px(800.)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions { title: Some("Bridge bench".into()), ..Default::default() }),
            ..Default::default()
        };
        cx.open_window(options, |window, cx| {
            cx.new(|cx| {
                let focus = cx.focus_handle();
                let mut chat = Chat {
                    data: data.clone(), channel: 0, messages: Vec::new(),
                    state: ListState::new(0, ListAlignment::Bottom, px(600.)),
                    gif: gif.clone(), focus, composer: String::new(), streaming: false,
                    previous_frame: None, intervals: Vec::new(), delivered: Vec::new(), keys: Vec::new(),
                };
                chat.show(0);
                cx.on_next_frame(window, |_: &mut Chat, _, _| report(&format!("first_frame {}", now())));
                cx.spawn_in(window, async move |this, cx| {
                    let executor = cx.background_executor().clone();
                    let wait = move |ms: u64| executor.timer(Duration::from_millis(ms));
                    wait(3000).await;
                    // Channel switches: request to the next presented frame.
                    let mut switches = Vec::new();
                    for i in 1..=4 {
                        let (tx, rx) = futures::channel::oneshot::channel::<u128>();
                        let asked = now();
                        let mut tx = Some(tx);
                        let _ = this.update_in(cx, |this: &mut Chat, window, cx| {
                            this.show(i % 2);
                            cx.on_next_frame(window, move |_, _, _| { if let Some(tx) = tx.take() { let _ = tx.send(now()); } });
                            cx.notify();
                        });
                        if let Ok(shown) = rx.await { switches.push(shown - asked); }
                        wait(700).await;
                    }
                    report(&format!("switch {}", join(&switches)));
                    wait(1000).await;
                    // Incoming stream: 20 messages per second for BENCH_STREAM_S (default 10) seconds. BENCH_CAP keeps
                    // at most that many messages (oldest removed), as on the web side.
                    let stream_s: u64 = std::env::var("BENCH_STREAM_S").ok().and_then(|v| v.parse().ok()).unwrap_or(10);
                    let cap: usize = std::env::var("BENCH_CAP").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
                    report(&format!("stream_start {}", now()));
                    let _ = this.update_in(cx, |this: &mut Chat, window, cx| {
                        this.streaming = true;
                        this.previous_frame = None;
                        cx.on_next_frame(window, Chat::tick);
                        cx.notify();
                    });
                    let start = std::time::Instant::now();
                    let mut sent = 0usize;
                    while start.elapsed() < Duration::from_secs(stream_s) {
                        let arrival = now();
                        let _ = this.update_in(cx, |this: &mut Chat, window, cx| {
                            let m = this.data.incoming[sent % this.data.incoming.len()].clone();
                            let len = this.messages.len();
                            this.messages.push(m);
                            this.state.splice(len..len, 1);
                            if cap > 0 && this.messages.len() > cap {
                                this.messages.remove(0);
                                this.state.splice(0..1, 0);
                            }
                            let len = this.messages.len() - 1;
                            this.state.scroll_to_reveal_item(len);
                            cx.on_next_frame(window, move |this: &mut Chat, _, _| this.delivered.push(now() - arrival));
                            cx.notify();
                        });
                        sent += 1;
                        wait(50).await;
                    }
                    let _ = this.update(cx, |this: &mut Chat, _| this.streaming = false);
                    wait(200).await;
                    report(&format!("stream_end {}", now()));
                    let _ = this.update(cx, |this: &mut Chat, _| {
                        report(&format!("deliver {}", join(&this.delivered)));
                        let list: Vec<String> = this.intervals.iter().map(|v| format!("{v:.2}")).collect();
                        report(&format!("frames {}", list.join(",")));
                    });
                    // Typing: focus the view; the runner injects real key events.
                    let _ = this.update_in(cx, |this: &mut Chat, window, _| window.focus(&this.focus));
                    wait(500).await;
                    report(&format!("typing_ready {}", now()));
                    let until = std::time::Instant::now() + Duration::from_secs(12);
                    loop {
                        let count = this.update(cx, |this: &mut Chat, _| this.keys.len()).unwrap_or(0);
                        if count >= 30 || std::time::Instant::now() > until { break; }
                        wait(50).await;
                    }
                    wait(300).await;
                    let _ = this.update(cx, |this: &mut Chat, _| report(&format!("keys {}", join(&this.keys))));
                    wait(1000).await;
                    report(&format!("done {}", now()));
                    let _ = this.update(cx, |_, cx| cx.quit());
                })
                .detach();
                chat
            })
        })
        .expect("window");
        cx.activate(true);
    });
}
