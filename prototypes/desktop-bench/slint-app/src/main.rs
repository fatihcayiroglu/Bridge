#![windows_subsystem = "windows"]
#[path = "../../native-common/bench.rs"]
mod bench;

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

slint::slint! {
    import { ListView } from "std-widgets.slint";
    export struct Row { author: string, tint: color, time: string, text: string, attachment: bool }
    export component Main inherits Window {
        title: "Bridge bench";
        width: 1200px;
        height: 800px;
        background: #1e1f22;
        default-font-size: 14px;
        in property <[Row]> rows;
        in property <length> offset;
        ListView {
            width: 100%;
            height: 100%;
            viewport-y: -root.offset;
            for row in root.rows: Rectangle {
                height: 64px;
                Rectangle { x: 16px; y: 14px; width: 36px; height: 36px; border-radius: 18px; background: row.tint; }
                Text { x: 64px; y: 12px; text: row.author; color: #dbdee1; font-weight: 700; }
                Text { x: 130px; y: 14px; text: row.time; color: #949ba4; font-size: 12px; }
                Text { x: 64px; y: 34px; width: 900px; overflow: elide; text: row.text; color: #dbdee1; }
                if row.attachment: Rectangle {
                    x: 980px; y: 32px; width: 90px; height: 22px; border-radius: 4px; background: #2b2d31;
                    Text { text: "attachment"; color: #dbdee1; font-size: 12px; }
                }
            }
        }
    }
}

fn main() -> Result<(), slint::PlatformError> {
    let messages = bench::load();
    let ui = Main::new()?;
    let rows: Vec<Row> = messages
        .iter()
        .map(|m| {
            let (r, g, b) = bench::rgb(&m.c);
            Row {
                author: m.a.clone().into(),
                tint: slint::Color::from_rgb_u8(r, g, b),
                time: m.t.clone().into(),
                text: m.x.clone().into(),
                attachment: m.f,
            }
        })
        .collect();
    let driver = Rc::new(RefCell::new(bench::Driver::new(rows.len())));
    ui.set_rows(Rc::new(slint::VecModel::from(rows)).into());

    let weak = ui.as_weak();
    let on_frame = driver.clone();
    ui.window()
        .set_rendering_notifier(move |state, _| {
            if !matches!(state, slint::RenderingState::AfterRendering) {
                return;
            }
            let offset = on_frame.borrow_mut().frame();
            if let Some(offset) = offset {
                let weak = weak.clone();
                // Properties may not change while rendering; apply on the next loop turn.
                slint::Timer::single_shot(Duration::ZERO, move || {
                    if let Some(ui) = weak.upgrade() {
                        ui.set_offset(offset);
                        ui.window().request_redraw();
                    }
                });
            }
        })
        .expect("rendering notifier");

    let ticker = slint::Timer::default();
    let on_tick = driver.clone();
    let weak = ui.as_weak();
    ticker.start(slint::TimerMode::Repeated, Duration::from_millis(250), move || {
        let (exit, scrolling) = {
            let mut driver = on_tick.borrow_mut();
            let before = driver.phase;
            let exit = driver.tick();
            (exit, before != driver.phase && driver.phase == bench::Phase::Scrolling)
        };
        if scrolling {
            if let Some(ui) = weak.upgrade() {
                ui.window().request_redraw();
            }
        }
        if exit {
            let _ = slint::quit_event_loop();
        }
    });
    ui.run()
}
