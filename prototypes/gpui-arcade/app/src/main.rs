//! gpui-arcade: native Activities V2 prototype.
//!
//! Last One Standing runs on the shared `bridge-game-core` rules (the same
//! rules the TypeScript lab server runs, proven by golden-vector parity), is
//! drawn by `bridge-soft3d` from the platform-independent scene contract, and
//! is shown in a GPUI 0.2.2 window as a `RenderImage` each animation frame.
//! The local player is driven by the keyboard; other seats are local bots.
//! Networking is intentionally out of scope: this proves the rules → scene →
//! native window path, not multiplayer transport.
//!
//!   gpui-arcade [--players N] [--seed S] [--autoplay] [--exit-after SECS] [--dump out.png]
//!
//! Keys: W/A/S/D or arrows move (camera-relative), Space jumps, E shoves,
//! Q/R orbit the camera, N starts a new round, Esc quits.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bridge_game_core::kit::{Rng, Vec2};
use bridge_game_core::lastone::LastOne;
use bridge_game_core::protocol::Intent;
use bridge_soft3d::{Camera, Framebuffer, Meshes, Stats};
use gpui::{
    App, Application, Bounds, Context, FocusHandle, ImageSource, KeyDownEvent, KeyUpEvent,
    RenderImage, Window, WindowBounds, WindowOptions, div, img, prelude::*, px, rgb, size,
};
use image::{Frame, RgbaImage};

const WIDTH: u32 = 800;
const HEIGHT: u32 = 500;
/// Same fixed step as the lab server's match host (20 Hz).
const STEP: f64 = 0.05;
const HUMAN: &str = "you";
const IDLE: Intent = Intent::Stick {
    dir: Vec2::ZERO,
    jump: false,
    action: false,
};

#[derive(Debug, Clone)]
struct Args {
    players: usize,
    seed: u32,
    autoplay: bool,
    exit_after: Option<f64>,
    dump: Option<String>,
}

fn parse_args() -> Args {
    let argv: Vec<String> = std::env::args().collect();
    let value = |flag: &str| {
        argv.iter()
            .position(|a| a == flag)
            .and_then(|i| argv.get(i + 1))
            .cloned()
    };
    Args {
        players: value("--players")
            .and_then(|v| v.parse().ok())
            .unwrap_or(8)
            .clamp(2, 16),
        seed: value("--seed").and_then(|v| v.parse().ok()).unwrap_or(7),
        autoplay: argv.iter().any(|a| a == "--autoplay"),
        exit_after: value("--exit-after").and_then(|v| v.parse().ok()),
        dump: value("--dump"),
    }
}

/// Simple seeded bot: wander toward the board centre, change heading every 0.6 s.
#[derive(Debug, Clone, Copy, Default)]
struct Bot {
    dir: Vec2,
    until: f64,
}

struct Arcade {
    args: Args,
    round: u32,
    game: LastOne,
    ids: Vec<String>,
    bots: Vec<Bot>,
    bot_rng: Rng,
    fb: Framebuffer,
    meshes: Meshes,
    camera: Camera,
    keys: HashSet<String>,
    shove_latch: bool,
    jump_latch: bool,
    focus: FocusHandle,
    shown: Option<Arc<RenderImage>>,
    started: Instant,
    last: Instant,
    acc: f64,
    finished_at: Option<f64>,
    frames: u64,
    ticks: u64,
    render_time: Duration,
    last_stats: Stats,
    quitting: bool,
    keys_seen: u64,
    /// Distance the local player has moved (all rounds); evidence that input reaches the rules.
    you_travel: f64,
}

impl Arcade {
    fn new(args: Args, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus);
        let ids: Vec<String> = std::iter::once(HUMAN.to_owned())
            .chain((1..args.players).map(|i| format!("bot{i}")))
            .collect();
        let game = Self::new_game(&ids, args.seed);
        Self {
            round: 1,
            bots: vec![Bot::default(); ids.len()],
            bot_rng: Rng::new(args.seed ^ 0xb07),
            game,
            ids,
            fb: Framebuffer::new(WIDTH, HEIGHT),
            meshes: Meshes::default(),
            camera: Camera::default(),
            keys: HashSet::new(),
            shove_latch: false,
            jump_latch: false,
            focus,
            shown: None,
            started: Instant::now(),
            last: Instant::now(),
            acc: 0.0,
            finished_at: None,
            frames: 0,
            ticks: 0,
            render_time: Duration::ZERO,
            last_stats: Stats::default(),
            quitting: false,
            keys_seen: 0,
            you_travel: 0.0,
            args,
        }
    }

    fn new_game(ids: &[String], seed: u32) -> LastOne {
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        LastOne::new(&refs, &mut Rng::new(seed))
    }

    fn held(&self, keys: &[&str]) -> f64 {
        f64::from(u8::from(keys.iter().any(|k| self.keys.contains(*k))))
    }

    fn human_intent(&mut self) -> Intent {
        let fwd = self.held(&["w", "up"]) - self.held(&["s", "down"]);
        let right = self.held(&["d", "right"]) - self.held(&["a", "left"]);
        // Camera-relative: forward points from the eye toward the focus on the floor plane.
        let yaw = f64::from(self.camera.yaw);
        let (f, r) = (
            Vec2::new(-yaw.cos(), -yaw.sin()),
            Vec2::new(yaw.sin(), -yaw.cos()),
        );
        let dir = Vec2::new(f.x * fwd + r.x * right, f.z * fwd + r.z * right).clamp_len(1.0);
        // Latches make a quick tap between two simulation steps still count.
        let jump = self.held(&["space"]) > 0.0 || std::mem::take(&mut self.jump_latch);
        let action = self.held(&["e"]) > 0.0 || std::mem::take(&mut self.shove_latch);
        Intent::stick(dir.x, dir.z, jump, action).unwrap_or(IDLE)
    }

    fn bot_intent(&mut self, seat: usize) -> Intent {
        let time = self.game.time;
        let pos = self
            .game
            .players
            .iter()
            .find(|p| p.id == self.ids[seat])
            .map_or(Vec2::ZERO, |p| p.pos);
        let bot = &mut self.bots[seat];
        if time >= bot.until {
            let wander = Vec2::new(self.bot_rng.range(-1.0, 1.0), self.bot_rng.range(-1.0, 1.0));
            bot.dir = Vec2::new(wander.x - pos.x * 0.12, wander.z - pos.z * 0.12).clamp_len(1.0);
            bot.until = time + 0.6;
        }
        let dir = bot.dir;
        let jump = self.bot_rng.next_f64() < 0.03;
        let action = self.bot_rng.next_f64() < 0.02;
        Intent::stick(dir.x, dir.z, jump, action).unwrap_or(IDLE)
    }

    fn step(&mut self) {
        for seat in 0..self.ids.len() {
            let intent = if seat == 0 && !self.args.autoplay {
                self.human_intent()
            } else {
                self.bot_intent(seat)
            };
            let id = self.ids[seat].clone();
            // Every seat is in the round; `not_in_round` cannot occur here.
            self.game.apply(&id, intent).ok();
        }
        let before = self
            .game
            .players
            .iter()
            .find(|p| p.id == HUMAN)
            .map(|p| p.pos);
        self.game.tick(STEP);
        self.ticks += 1;
        if let (Some(a), Some(p)) = (before, self.game.players.iter().find(|p| p.id == HUMAN)) {
            if p.out_at.is_none() {
                self.you_travel += a.dist(p.pos);
            }
        }
    }

    fn restart(&mut self) {
        self.round += 1;
        self.game = Self::new_game(&self.ids, self.args.seed.wrapping_add(self.round));
        self.bots = vec![Bot::default(); self.ids.len()];
        self.finished_at = None;
    }

    fn advance(&mut self) {
        let now = Instant::now();
        self.acc += now.duration_since(self.last).as_secs_f64().min(0.25);
        self.last = now;
        while self.acc >= STEP {
            self.acc -= STEP;
            if self.game.done {
                let elapsed = self.started.elapsed().as_secs_f64();
                let at = *self.finished_at.get_or_insert(elapsed);
                if elapsed - at > 3.0 {
                    self.restart();
                }
            } else {
                self.step();
            }
        }
    }

    fn summary(&self) -> String {
        let secs = self.started.elapsed().as_secs_f64();
        #[allow(clippy::cast_precision_loss)]
        let frames = self.frames.max(1) as f64;
        let you = self
            .game
            .players
            .iter()
            .find(|p| p.id == HUMAN)
            .map_or_else(
                || "absent".to_owned(),
                |p| {
                    format!(
                        "x={:.2},z={:.2},out={}",
                        p.pos.x,
                        p.pos.z,
                        p.out_at.is_some()
                    )
                },
            );
        format!(
            "gpui-arcade summary: you[{you}] you_travel={:.2} keys_seen={} frames={} seconds={secs:.1} fps={:.1} avg_render_ms={:.2} ticks={} rounds={} standing={} prims={} triangles={} fragments={}",
            self.you_travel,
            self.keys_seen,
            self.frames,
            frames / secs.max(1e-9),
            self.render_time.as_secs_f64() * 1000.0 / frames,
            self.ticks,
            self.round,
            self.game
                .players
                .iter()
                .filter(|p| p.out_at.is_none())
                .count(),
            self.last_stats.prims,
            self.last_stats.triangles,
            self.last_stats.fragments,
        )
    }

    fn finish(&mut self, cx: &mut Context<Self>) {
        if self.quitting {
            return;
        }
        self.quitting = true;
        println!("{}", self.summary());
        if let Some(path) = &self.args.dump {
            match RgbaImage::from_raw(WIDTH, HEIGHT, self.fb.rgba.clone()).map(|i| i.save(path)) {
                Some(Ok(())) => println!("gpui-arcade frame written to {path}"),
                Some(Err(e)) => eprintln!("gpui-arcade: could not write {path}: {e}"),
                None => eprintln!("gpui-arcade: frame buffer size mismatch"),
            }
        }
        cx.quit();
    }
}

impl Render for Arcade {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // The previous frame's texture is no longer referenced once we build this one.
        if let Some(old) = self.shown.take() {
            window.drop_image(old).ok();
        }
        self.advance();
        let scene = self
            .game
            .scene(if self.args.autoplay { "bot1" } else { HUMAN });
        let t0 = Instant::now();
        self.last_stats = self.fb.render(&scene, &self.camera, &self.meshes);
        self.render_time += t0.elapsed();
        self.frames += 1;
        // GPUI textures are BGRA.
        let mut bgra = self.fb.rgba.clone();
        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2);
        }
        let frame = RgbaImage::from_raw(WIDTH, HEIGHT, bgra)
            .map(|buf| Arc::new(RenderImage::new([Frame::new(buf)])));
        self.shown.clone_from(&frame);
        if self
            .args
            .exit_after
            .is_some_and(|s| self.started.elapsed().as_secs_f64() >= s)
        {
            self.finish(cx);
        }
        window.request_animation_frame();

        let mut hud: Vec<String> = scene.hud.clone();
        hud.push(format!(
            "round {} · {} prims · {} triangles",
            self.round, self.last_stats.prims, self.last_stats.triangles
        ));
        if self.game.done {
            let winners = self.game.winners().unwrap_or_default().join(", ");
            let who = if winners.is_empty() {
                "nobody".to_owned()
            } else {
                winners
            };
            hud.push(format!(
                "Round over — winner: {who}. New round in 3 s (N to skip)."
            ));
        }
        div()
            .id("arcade")
            .track_focus(&self.focus)
            .size_full()
            .flex()
            .flex_col()
            .items_center()
            .gap_2()
            .p_2()
            .bg(rgb(0x000f_1419))
            .text_color(rgb(0x00e8_edf2))
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                let key = ev.keystroke.key.to_lowercase();
                match key.as_str() {
                    "q" => this.camera.yaw -= 0.15,
                    "r" => this.camera.yaw += 0.15,
                    "n" => this.restart(),
                    "escape" => this.finish(cx),
                    "space" => this.jump_latch = true,
                    "e" => this.shove_latch = true,
                    _ => {}
                }
                this.keys_seen += 1;
                this.keys.insert(key);
                cx.notify();
            }))
            .on_key_up(cx.listener(|this, ev: &KeyUpEvent, _, cx| {
                this.keys.remove(&ev.keystroke.key.to_lowercase());
                cx.notify();
            }))
            .child(
                div()
                    .text_lg()
                    .child("Bridge Arcade — Last One Standing (native prototype)"),
            )
            .children(frame.map(|f| img(ImageSource::Render(f)).w(px(800.0)).h(px(500.0))))
            .children(hud.into_iter().map(|line| div().child(line)))
            .child(
                div().text_sm().text_color(rgb(0x009f_b0c0)).child(
                    "W/A/S/D move · Space jump · E shove · Q/R camera · N new round · Esc quit",
                ),
            )
    }
}

fn main() {
    let args = parse_args();
    let fallback = args.exit_after;
    Application::new().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(840.), px(680.)), cx);
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                app_id: Some("bridge-gpui-arcade".into()),
                titlebar: Some(gpui::TitlebarOptions {
                    title: Some("Bridge Arcade (native prototype)".into()),
                    ..Default::default()
                }),
                ..Default::default()
            },
            |window, cx| cx.new(|cx| Arcade::new(args.clone(), window, cx)),
        )
        .expect("open window");
        cx.activate(true);
        // Safety net: quit even if the compositor stops delivering frames.
        if let Some(secs) = fallback {
            cx.spawn(async move |cx| {
                cx.background_executor()
                    .timer(Duration::from_secs_f64(secs + 15.0))
                    .await;
                eprintln!("gpui-arcade: no frame after the deadline; quitting");
                cx.update(|cx| cx.quit()).ok();
            })
            .detach();
        }
    });
}
