//! text-field-demo: Bridge composer spike.
//!
//!   text-field-demo                         interactive demo (manual IME script: MANUAL-TEST.md)
//!   text-field-demo --probe OUT.json        shape Turkish/emoji/RTL samples with the real platform
//!                                           text system, write caret-mapping facts, quit
//!   text-field-demo --dump OUT.json --exit-after SECS
//!                                           interactive, but quit after SECS and write the final
//!                                           composer state + IME call log (used by xdotool e2e)
//! Env: BRIDGE_TEXT_LOG=1 prints every platform input-handler call to stderr (call, ranges and text length; never the text).

use std::time::Duration;

use bridge_text_field::{TextField, TextFieldEvent, bind_keys};
use gpui::{
    App, Application, Bounds, Context, Entity, Focusable, FontWeight, SharedString, Window,
    WindowBounds, WindowOptions, div, prelude::*, px, rgb, size,
};
use serde_json::json;

struct Demo {
    composer: Entity<TextField>,
    messages: Vec<SharedString>,
}

impl Demo {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let composer = cx.new(TextField::new);
        cx.subscribe(&composer, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(text) = ev {
                this.messages.push(text.clone().into());
                println!("[submit] {text:?}");
            }
            cx.notify();
        })
        .detach();
        window.focus(&composer.read(cx).focus_handle(cx));
        Self {
            composer,
            messages: vec![],
        }
    }

    fn state_json(&self, cx: &App) -> serde_json::Value {
        let f = self.composer.read(cx);
        json!({
            "text": f.text(),
            "selection": [f.model.selection().start, f.model.selection().end],
            "marked": f.model.marked().map(|m| vec![m.start, m.end]),
            "messages": self.messages.iter().map(|m| m.to_string()).collect::<Vec<_>>(),
            "ime_log": f.ime_log,
            "keyboard_layout": cx.keyboard_layout().name().to_string(),
        })
    }
}

impl Render for Demo {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let f = self.composer.read(cx);
        let sel = f.model.selection();
        let status = format!(
            "imleç {} · seçim {}..{} (utf16 {}..{}) · marked {:?} · geri al {} · klavye {}",
            f.model.cursor(),
            sel.start,
            sel.end,
            f.model.to_utf16(sel.start),
            f.model.to_utf16(sel.end),
            f.model.marked(),
            if f.model.can_undo() { "var" } else { "yok" },
            cx.keyboard_layout().name(),
        );
        let last_ime: Vec<String> = f.ime_log.iter().rev().take(6).cloned().collect();
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(0x313338))
            .text_color(rgb(0xdbdee1))
            .text_size(px(15.))
            .child(
                div()
                    .px_4()
                    .py_2()
                    .font_weight(FontWeight::BOLD)
                    .child("Bridge composer spike — Enter gönderir, Shift+Enter yeni satır, Alt+U/Alt+L Türkçe büyük/küçük harf"),
            )
            .child(
                div()
                    .id("messages")
                    .flex_1()
                    .overflow_y_scroll()
                    .px_4()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .children(self.messages.iter().map(|m| div().child(m.clone()))),
            )
            .child(div().px_4().py_2().child(self.composer.clone()))
            .child(div().px_4().text_size(px(12.)).text_color(rgb(0x949ba4)).child(status))
            .child(
                div()
                    .px_4()
                    .pb_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .children(last_ime.into_iter().map(|l| div().child(l))),
            )
    }
}

const SAMPLES: &[(&str, &str)] = &[
    ("latin", "Merhaba dünya"),
    ("turkish", "ışğüöç İŞĞÜÖÇ ıi İI"),
    ("turkish_decomposed_I_dot", "I\u{307}zmir"),
    ("emoji_simple", "a😀b"),
    ("emoji_zwj_family", "a👨‍👩‍👧‍👦b"),
    ("emoji_flag_tr", "a🇹🇷b"),
    ("emoji_skin_tone", "a👍🏽b"),
    ("hebrew", "שלום עולם"),
    ("arabic", "مرحبا بالعالم"),
    ("mixed_ltr_rtl", "abc שלום def"),
];

fn probe(window: &mut Window, cx: &mut App) -> serde_json::Value {
    let style = window.text_style();
    let font_size = px(16.);
    let mut out = vec![];
    for (name, text) in SAMPLES {
        let run = gpui::TextRun {
            len: text.len(),
            font: style.font(),
            color: style.color,
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        let line =
            window
                .text_system()
                .shape_line(SharedString::from(*text), font_size, &[run], None);
        let boundaries: Vec<usize> = text
            .char_indices()
            .map(|(i, _)| i)
            .chain([text.len()])
            .collect();
        let xs: Vec<f32> = boundaries
            .iter()
            .map(|&i| f32::from(line.x_for_index(i)))
            .collect();
        let monotonic = xs.windows(2).all(|w| w[1] >= w[0]);
        let mut glyphs = 0;
        let mut notdef = 0;
        let mut emoji_glyphs = 0;
        let mut glyph_index_order = vec![];
        let mut fonts = vec![];
        for r in line.runs.iter() {
            let fname = cx
                .text_system()
                .get_font_for_id(r.font_id)
                .map(|f| f.family.to_string());
            fonts.push(fname);
            for g in r.glyphs.iter() {
                glyphs += 1;
                if format!("{:?}", g.id) == "GlyphId(0)" {
                    notdef += 1;
                }
                if g.is_emoji {
                    emoji_glyphs += 1;
                }
                glyph_index_order.push(g.index);
            }
        }
        let visual_order_reversed = glyph_index_order.windows(2).any(|w| w[1] < w[0]);
        // Round trip: hit-test each boundary's x back to an index.
        let roundtrip_ok = boundaries
            .iter()
            .zip(&xs)
            .filter(|(i, x)| line.closest_index_for_x(px(**x)) == **i)
            .count();
        out.push(json!({
            "name": name, "text": text, "width": f32::from(line.width),
            "char_boundaries": boundaries, "x_for_index": xs, "x_monotonic": monotonic,
            "glyphs": glyphs, "notdef_glyphs": notdef, "emoji_glyphs": emoji_glyphs,
            "glyph_source_indices": glyph_index_order, "glyphs_in_visual_rtl_order": visual_order_reversed,
            "hit_test_roundtrip": format!("{}/{}", roundtrip_ok, boundaries.len()),
            "fonts": fonts,
        }));
    }
    json!({ "platform": std::env::consts::OS, "samples": out })
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let arg = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };
    let probe_out = arg("--probe");
    let dump_out = arg("--dump");
    let exit_after: Option<u64> = arg("--exit-after").and_then(|s| s.parse().ok());

    Application::new().run(move |cx: &mut App| {
        bind_keys(cx);
        let bounds = Bounds::centered(None, size(px(760.), px(520.)), cx);
        let window = cx
            .open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    titlebar: Some(gpui::TitlebarOptions {
                        title: Some("Bridge composer spike".into()),
                        ..Default::default()
                    }),
                    app_id: Some("bridge-text-field-spike".into()),
                    ..Default::default()
                },
                |window, cx| cx.new(|cx| Demo::new(window, cx)),
            )
            .unwrap();
        cx.activate(true);

        if let Some(path) = probe_out.clone() {
            window
                .update(cx, |_, window, cx| {
                    let v = probe(window, cx);
                    std::fs::write(&path, serde_json::to_string_pretty(&v).unwrap()).unwrap();
                    println!("probe written to {path}");
                })
                .unwrap();
            // Quitting synchronously inside `run` is ignored on Linux; quit from the event loop.
            cx.spawn(async move |cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(200))
                    .await;
                cx.update(|cx| cx.quit()).ok();
            })
            .detach();
            return;
        }

        if let Some(secs) = exit_after {
            let dump = dump_out.clone();
            cx.spawn(async move |cx| {
                cx.background_executor()
                    .timer(Duration::from_secs(secs))
                    .await;
                let _ = cx.update(|cx| {
                    if let Some(path) = &dump {
                        let v = window
                            .update(cx, |demo, _, cx| demo.state_json(cx))
                            .unwrap();
                        std::fs::write(path, serde_json::to_string_pretty(&v).unwrap()).unwrap();
                        println!("state written to {path}");
                    }
                    cx.quit();
                });
            })
            .detach();
        }
    });
}
