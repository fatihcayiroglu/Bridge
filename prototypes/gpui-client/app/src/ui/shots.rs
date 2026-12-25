//! Pictures of this client, for before and after: `BRIDGE_SHOTS=DIR BRIDGE_SHOT_STEPS="server:0 channel:1 panel:Members shot:chat"`.
//! It walks through the steps, writes `DIR/<name>.png` and ends. Compiled only with the feature `shots`.

use std::{path::PathBuf, time::Duration};

use gpui::{App, WindowHandle, size};

use super::*;

/// Longer than anything here takes to come and to settle.
const STEP: Duration = Duration::from_millis(900);

/// Nobody looks at this window, so it stays out of the way.
pub fn wanted() -> bool {
    std::env::var_os("BRIDGE_SHOTS").is_some()
}

pub fn run(window: WindowHandle<ClientView>, cx: &App) {
    let (Ok(dir), Ok(steps)) = (
        std::env::var("BRIDGE_SHOTS"),
        std::env::var("BRIDGE_SHOT_STEPS"),
    ) else {
        return;
    };
    let dir = PathBuf::from(dir);
    cx.spawn(async move |cx| {
        let clock = cx.background_executor().clone();
        clock.timer(Duration::from_secs(4)).await;
        for step in steps.split_whitespace() {
            let (what, with) = step.split_once(':').unwrap_or((step, ""));
            if what == "shot" {
                let file = dir.join(format!("{with}.png"));
                // Lists measure themselves while they are drawn; the root must not be lent out here.
                let any = gpui::AnyWindowHandle::from(window);
                let _ = any.update(cx, |_, window, cx| {
                    for _ in 0..3 {
                        window.refresh();
                        window.draw_unseen(cx);
                    }
                    window.save_picture(file);
                });
                continue;
            }
            let done = window.update(cx, |view, window, cx| {
                view.shot_step(what, with, window, cx);
            });
            if done.is_err() {
                return;
            }
            clock.timer(STEP).await;
            let any = gpui::AnyWindowHandle::from(window);
            let _ = any.update(cx, |_, window, cx| window.draw_unseen(cx));
        }
        let _ = cx.update(|cx| cx.quit());
    })
    .detach();
}

impl ClientView {
    fn shot_step(&mut self, what: &str, with: &str, window: &mut Window, cx: &mut Context<Self>) {
        let at = with.parse::<usize>().unwrap_or(0);
        match what {
            "size" => {
                let (w, h) = with.split_once('x').unwrap_or(("1200", "800"));
                window.resize(size(
                    px(w.parse().unwrap_or(1200.)),
                    px(h.parse().unwrap_or(800.)),
                ));
            }
            "look" => {
                let (layout, theme) = with.split_once('/').unwrap_or((with, ""));
                let theme = crate::theme::Theme::named(theme);
                self.try_look(
                    "",
                    |l| {
                        l.arrange_like(layout);
                        l.dress(theme);
                    },
                    cx,
                );
            }
            "pick" => {
                let (key, option) = with.split_once('/').unwrap_or((with, ""));
                let pick = appearance::Pick::all().find(|p| p.key() == key);
                if let Some(pick) = pick {
                    self.try_look("", |l| l.choose(pick, option), cx);
                }
            }
            "dial" => {
                let (key, value) = with.split_once('/').unwrap_or((with, "100"));
                let dial = appearance::Dial::all().find(|d| d.key() == key);
                if let Some(dial) = dial {
                    self.try_look("", |l| l.turn(dial, value.parse().unwrap_or(100.)), cx);
                }
            }
            "press" => {
                self.press_named(with, window, cx);
            }
            "home" => self.shell.home = true,
            "server" => {
                let id = self.state.servers.get(at).map(|s| s.id.clone());
                self.shell.home = false;
                if let Some(id) = id {
                    self.select_server(&id, cx);
                }
            }
            "channel" => {
                let server = self.state.selected_server.clone().unwrap_or_default();
                let id = (self.state.text_channels(&server).get(at)).map(|c| c.id.clone());
                if let Some(id) = id {
                    self.select_channel(&id, cx);
                }
            }
            "talk" => {
                let key = self.state.inbox.convs.get(at).map(|c| c.key.clone());
                if let Some(key) = key {
                    self.select_conversation(key, cx);
                }
            }
            "voice" => {
                let server = self.state.selected_server.clone().unwrap_or_default();
                let id = (self.state.voice_channels(&server).get(at)).map(|c| c.id.clone());
                if let Some(id) = id {
                    self.act(|s| s.join_voice(&id), cx);
                }
            }
            "panel" => {
                let panel = shell::panels().find(|(p, ..)| format!("{p:?}") == with);
                if let Some((panel, ..)) = panel {
                    self.toggle_panel(panel, cx);
                }
            }
            "write" => {
                let words = with.replace('_', " ").replace('|', "\n");
                self.composer.update(cx, |f, cx| f.set_text(&words, cx));
                window.focus(&self.composer.read(cx).focus_handle(cx));
            }
            "more" => self.open_menu(menu::Overlay::More, window, cx),
            "modules" => self.open_menu(menu::Overlay::Modules, window, cx),
            "palette" => self.open_palette(window, cx),
            "wait" => {}
            _ => eprintln!("no such step: {what}"),
        }
        cx.notify();
    }
}
