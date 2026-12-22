//! gpui-arcade: native Activities V2 prototype.
//!
//! All ten games run on the shared `bridge-game-core` rules (the same rules the
//! TypeScript lab server runs, proven by golden-vector parity) through its
//! `games::Game` dispatch, are drawn by `bridge-soft3d` from the
//! platform-independent scene contract, and are shown in a GPUI 0.2.2 window as
//! a `RenderImage` each animation frame. The local player uses the keyboard;
//! other seats are local bots that play each game properly. Networking is out
//! of scope here: this proves the rules → scene → native window path.
//!
//!   gpui-arcade [--game ID] [--players N] [--seed S] [--renderer auto|gpu|cpu]
//!               [--autoplay] [--exit-after SECS] [--dump out.png]
//!
//! `--renderer gpu` draws with wgpu (`bridge-gpu3d`), `cpu` with `bridge-soft3d`;
//! `auto` (the default) uses wgpu on any adapter and soft3d when there is none.
//!
//! Keys (all games): G next game, N new round, Q/R orbit the camera, Esc quits.
//! Stick games: W/A/S/D or arrows move, Space jumps, E acts (shove, kick, throw,
//! interact; type three digits before using the keypad in Escape Room).
//! Aim games (golf, pool): A/D aim, W/S power, Space shoots, P places the cue ball.
//! Tower Chaos: Space drops the block.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bridge_game_core::escape::nearest_interactable;
use bridge_game_core::games::{CATALOG, Control, Game, Info, lookup};
use bridge_game_core::golf::HOLES;
use bridge_game_core::kit::{Rng, Vec2, js_atan2};
use bridge_game_core::pool;
use bridge_game_core::protocol::{Intent, Target};
use bridge_gpu3d::GpuRenderer;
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
    game: &'static Info,
    players: usize,
    seed: u32,
    autoplay: bool,
    exit_after: Option<f64>,
    dump: Option<String>,
    renderer: Choice,
}

/// Which renderer `--renderer` asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Choice {
    Auto,
    Gpu,
    Cpu,
}

/// The renderer in use: wgpu, or the CPU reference.
enum Renderer {
    Gpu(Box<GpuRenderer>),
    Cpu(Framebuffer),
}

impl Renderer {
    fn pick(choice: Choice, meshes: &Meshes) -> Result<Self, String> {
        if choice == Choice::Cpu {
            return Ok(Self::Cpu(Framebuffer::new(WIDTH, HEIGHT)));
        }
        match GpuRenderer::new(WIDTH, HEIGHT, meshes) {
            // Measured in WSLg (Last One Standing, 16 players, 800×500): wgpu on
            // lavapipe ran at 58.6 fps against soft3d's 29.5, so even a software
            // adapter beats the CPU reference; soft3d is the no-adapter fallback.
            Ok(gpu) => Ok(Self::Gpu(Box::new(gpu))),
            Err(e) if choice == Choice::Auto => {
                eprintln!("gpui-arcade: {e}; using the CPU renderer");
                Ok(Self::Cpu(Framebuffer::new(WIDTH, HEIGHT)))
            }
            Err(e) => Err(e.to_string()),
        }
    }

    fn name(&self) -> String {
        match self {
            Self::Gpu(g) => format!("wgpu[{}]", g.adapter()),
            Self::Cpu(_) => "soft3d[cpu]".to_owned(),
        }
    }

    fn rgba(&self) -> &[u8] {
        match self {
            Self::Gpu(g) => &g.rgba,
            Self::Cpu(fb) => &fb.rgba,
        }
    }

    /// Draws a frame; a GPU failure (device lost, readback error) switches to
    /// the CPU renderer for the rest of the run instead of ending it.
    fn render(
        &mut self,
        scene: &bridge_game_core::scene::Scene,
        camera: &Camera,
        meshes: &Meshes,
    ) -> Stats {
        if let Self::Gpu(g) = self {
            match g.render(scene, camera) {
                Ok(stats) => return stats,
                Err(e) => {
                    eprintln!("gpui-arcade: {e}; switching to the CPU renderer");
                    *self = Self::Cpu(Framebuffer::new(WIDTH, HEIGHT));
                }
            }
        }
        match self {
            Self::Cpu(fb) => fb.render(scene, camera, meshes),
            Self::Gpu(_) => Stats::default(),
        }
    }
}

fn parse_args() -> Result<Args, String> {
    let argv: Vec<String> = std::env::args().collect();
    let value = |flag: &str| {
        argv.iter()
            .position(|a| a == flag)
            .and_then(|i| argv.get(i + 1))
            .cloned()
    };
    let game = match value("--game") {
        None => lookup("last-one-standing").unwrap_or(&CATALOG[0]),
        Some(id) => lookup(&id).ok_or_else(|| {
            let ids: Vec<&str> = CATALOG.iter().map(|g| g.id).collect();
            format!("unknown game {id:?}; one of: {}", ids.join(", "))
        })?,
    };
    Ok(Args {
        game,
        players: value("--players").and_then(|v| v.parse().ok()).unwrap_or(8),
        seed: value("--seed").and_then(|v| v.parse().ok()).unwrap_or(7),
        autoplay: argv.iter().any(|a| a == "--autoplay"),
        exit_after: value("--exit-after").and_then(|v| v.parse().ok()),
        dump: value("--dump"),
        renderer: match value("--renderer").as_deref() {
            None | Some("auto") => Choice::Auto,
            Some("gpu") => Choice::Gpu,
            Some("cpu") => Choice::Cpu,
            Some(other) => return Err(format!("--renderer {other:?}: use auto, gpu or cpu")),
        },
    })
}

/// Per-seat bot memory: a wander heading for stick games and a pause before acting.
#[derive(Debug, Clone, Copy, Default)]
struct Bot {
    dir: Vec2,
    until: f64,
}

/// The local player's aim for golf and pool.
#[derive(Debug, Clone, Copy)]
struct Aim {
    angle: f64,
    power: f64,
}

struct Arcade {
    args: Args,
    info: &'static Info,
    round: u32,
    game: Game,
    ids: Vec<String>,
    bots: Vec<Bot>,
    bot_rng: Rng,
    /// Simulated seconds in this round (bots pace themselves with it).
    clock: f64,
    renderer: Renderer,
    meshes: Meshes,
    camera: Camera,
    keys: HashSet<String>,
    action_latch: bool,
    jump_latch: bool,
    place_latch: bool,
    digits: String,
    aim: Aim,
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
    /// Inputs the rules accepted from the local player; evidence input reaches them.
    you_accepted: u64,
    /// Inputs the rules accepted from any seat (bots included).
    accepted: u64,
    /// Distance the local player has moved (stick games); evidence of the same.
    you_travel: f64,
    games_played: Vec<&'static str>,
}

impl Arcade {
    fn new(args: Args, renderer: Renderer, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus);
        let info = args.game;
        let ids = seats(info, args.players);
        let game = start(info, &ids, args.seed);
        Self {
            info,
            round: 1,
            bots: vec![Bot::default(); ids.len()],
            bot_rng: Rng::new(args.seed ^ 0xb07),
            clock: 0.0,
            game,
            ids,
            renderer,
            meshes: Meshes::default(),
            camera: Camera::default(),
            keys: HashSet::new(),
            action_latch: false,
            jump_latch: false,
            place_latch: false,
            digits: String::new(),
            aim: Aim {
                angle: 0.0,
                power: 0.5,
            },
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
            you_accepted: 0,
            accepted: 0,
            you_travel: 0.0,
            games_played: vec![info.id],
            args,
        }
    }

    fn held(&self, keys: &[&str]) -> f64 {
        f64::from(u8::from(keys.iter().any(|k| self.keys.contains(*k))))
    }

    /// The local player's intent this step, if any, for the current control scheme.
    fn human_intent(&mut self) -> Option<Intent> {
        match self.info.control {
            Control::Stick => Some(self.human_stick()),
            Control::Drop => std::mem::take(&mut self.jump_latch).then_some(Intent::Drop),
            Control::Aim => {
                self.aim.angle +=
                    (self.held(&["d", "right"]) - self.held(&["a", "left"])) * 1.2 * STEP;
                self.aim.power = (self.aim.power
                    + (self.held(&["w", "up"]) - self.held(&["s", "down"])) * 0.5 * STEP)
                    .clamp(0.05, 1.0);
                if std::mem::take(&mut self.place_latch) {
                    // Ball in hand: propose the head spot; the rules validate it.
                    return pool::place_intent(5.0, 5.0).ok();
                }
                if std::mem::take(&mut self.jump_latch) {
                    return Intent::shot(wrap(self.aim.angle), self.aim.power).ok();
                }
                None
            }
        }
    }

    fn human_stick(&mut self) -> Intent {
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
        let action = self.held(&["e"]) > 0.0 || std::mem::take(&mut self.action_latch);
        if action
            && matches!(self.game, Game::Escape(_))
            && let Some(intent) = self.interact(HUMAN)
        {
            return intent;
        }
        Intent::stick(dir.x, dir.z, jump, action).unwrap_or(IDLE)
    }

    /// Escape Room: interact with whatever is in reach, using typed digits at the keypad.
    fn interact(&mut self, who: &str) -> Option<Intent> {
        let at = self.game.position(who)?;
        let target = nearest_interactable(at.x, at.z)?;
        let code: Option<String> = (target == Target::Keypad).then(|| {
            if who == HUMAN {
                std::mem::take(&mut self.digits)
            } else {
                (0..3)
                    .map(|_| char::from(b'0' + u8::try_from(self.bot_rng.int(10)).unwrap_or(0)))
                    .collect()
            }
        });
        Intent::interact(target.as_str(), code.as_deref()).ok()
    }

    fn bot_intent(&mut self, seat: usize) -> Option<Intent> {
        let id = self.ids[seat].clone();
        match self.info.control {
            Control::Stick => Some(self.bot_stick(seat, &id)),
            Control::Drop => self.bot_drop(&id),
            Control::Aim => self.bot_aim(seat, &id),
        }
    }

    fn bot_stick(&mut self, seat: usize, id: &str) -> Intent {
        let pos = self.game.position(id).unwrap_or(Vec2::ZERO);
        let centre = match &self.game {
            Game::Kart(_) | Game::Parkour(_) => None,
            Game::Escape(_) => Some(Vec2::new(10.0, 8.0)),
            Game::HideSeek(_) => Some(Vec2::new(20.0, 15.0)),
            _ => Some(Vec2::ZERO),
        };
        let clock = self.clock;
        let bot = &mut self.bots[seat];
        if clock >= bot.until {
            let wander = Vec2::new(self.bot_rng.range(-1.0, 1.0), self.bot_rng.range(-1.0, 1.0));
            bot.dir = match centre {
                Some(c) => Vec2::new(
                    wander.x + (c.x - pos.x) * 0.08,
                    wander.z + (c.z - pos.z) * 0.08,
                ),
                // Racing games: weave while driving (karts steer by x, throttle by -z).
                None => Vec2::new(wander.x * 0.6, -1.0),
            }
            .clamp_len(1.0);
            bot.until = clock + 0.6;
        }
        let dir = bot.dir;
        let jump = self.bot_rng.next_f64() < 0.03;
        let action = self.bot_rng.next_f64() < 0.02;
        if action
            && matches!(self.game, Game::Escape(_))
            && let Some(intent) = self.interact(id)
        {
            return intent;
        }
        Intent::stick(dir.x, dir.z, jump, action).unwrap_or(IDLE)
    }

    fn bot_drop(&self, id: &str) -> Option<Intent> {
        let Game::Tower(t) = &self.game else {
            return None;
        };
        if t.falling.is_some() || t.order[t.turn] != id || t.turn_time < 0.5 {
            return None;
        }
        let top = t.stack.last().map_or(0.0, |b| b.x);
        let close = (t.crane_x() - top).abs() < 0.35;
        (close || t.turn_time > 6.0).then_some(Intent::Drop)
    }

    fn bot_aim(&mut self, seat: usize, id: &str) -> Option<Intent> {
        if self.game.turn() != Some(id) {
            return None;
        }
        // Think for a moment before each shot.
        let clock = self.clock;
        let bot = &mut self.bots[seat];
        if bot.until == 0.0 || bot.until < clock - 5.0 {
            bot.until = clock + 0.8;
        }
        if clock < bot.until {
            return None;
        }
        bot.until = 0.0;
        let noise = self.bot_rng.range(-0.06, 0.06);
        if let Game::Golf(g) = &self.game {
            let ball = self.game.position(id)?;
            let cup = HOLES[g.hole.min(HOLES.len() - 1)].cup;
            let angle = js_atan2(cup.z - ball.z, cup.x - ball.x) + noise;
            let power = (ball.dist(cup) / 22.0).clamp(0.15, 1.0);
            return Intent::shot(angle, power).ok();
        }
        let in_hand = matches!(&self.game, Game::Pool(p) if p.ball_in_hand);
        if in_hand {
            let spot = Vec2::new(self.bot_rng.range(2.0, 8.0), self.bot_rng.range(2.0, 8.0));
            if let Ok(intent) = pool::place_intent(spot.x, spot.z) {
                // An illegal spot is rejected and the cue ball stays where it is.
                self.game.apply(id, intent).ok();
            }
        }
        let Game::Pool(p) = &self.game else {
            return None;
        };
        let cue = p.balls[0].pos;
        let mine = p.group_of(id);
        let targets: Vec<Vec2> = p
            .balls
            .iter()
            .filter(|b| !b.potted && b.n != 0)
            .filter(|b| match mine {
                Some(pool::Group::Solids) => b.n < 8,
                Some(pool::Group::Stripes) => b.n > 8,
                None => b.n != 8,
            })
            .map(|b| b.pos)
            .collect();
        let aim = if targets.is_empty() {
            p.balls.iter().find(|b| b.n == 8).map_or(cue, |b| b.pos)
        } else {
            targets[self.bot_rng.int(targets.len())]
        };
        let power = if p.break_shot {
            1.0
        } else {
            self.bot_rng.range(0.35, 0.9)
        };
        Intent::shot(js_atan2(aim.z - cue.z, aim.x - cue.x) + noise, power).ok()
    }

    fn step(&mut self) {
        for seat in 0..self.ids.len() {
            let human = seat == 0 && !self.args.autoplay;
            let intent = if human {
                self.human_intent()
            } else {
                self.bot_intent(seat)
            };
            let id = self.ids[seat].clone();
            // A rejection (wrong turn, ball in motion…) is part of normal play.
            if let Some(intent) = intent
                && self.game.apply(&id, intent).is_ok()
            {
                self.accepted += 1;
                if seat == 0 {
                    self.you_accepted += 1;
                }
            }
        }
        let before = self.game.position(HUMAN);
        self.game.tick(STEP);
        self.clock += STEP;
        self.ticks += 1;
        if let (Some(a), Some(b), Control::Stick) =
            (before, self.game.position(HUMAN), self.info.control)
        {
            self.you_travel += a.dist(b);
        }
    }

    fn restart(&mut self) {
        self.round += 1;
        self.ids = seats(self.info, self.args.players);
        self.game = start(
            self.info,
            &self.ids,
            self.args.seed.wrapping_add(self.round),
        );
        self.bots = vec![Bot::default(); self.ids.len()];
        self.clock = 0.0;
        self.finished_at = None;
    }

    fn next_game(&mut self) {
        let at = CATALOG
            .iter()
            .position(|g| g.id == self.info.id)
            .unwrap_or(0);
        self.info = &CATALOG[(at + 1) % CATALOG.len()];
        if !self.games_played.contains(&self.info.id) {
            self.games_played.push(self.info.id);
        }
        self.restart();
    }

    fn advance(&mut self) {
        let now = Instant::now();
        self.acc += now.duration_since(self.last).as_secs_f64().min(0.25);
        self.last = now;
        while self.acc >= STEP {
            self.acc -= STEP;
            if self.game.finished() {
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
        let you = self.game.position(HUMAN).map_or_else(
            || "absent".to_owned(),
            |p| format!("x={:.2},z={:.2}", p.x, p.z),
        );
        let result = self.game.result();
        format!(
            "gpui-arcade summary: renderer={} game={} games_played={} you[{you}] you_accepted={} accepted={} you_travel={:.2} keys_seen={} frames={} seconds={secs:.1} fps={:.1} avg_render_ms={:.2} ticks={} rounds={} finished={} winners={} prims={} triangles={} fragments={}",
            self.renderer.name(),
            self.info.id,
            self.games_played.join(","),
            self.you_accepted,
            self.accepted,
            self.you_travel,
            self.keys_seen,
            self.frames,
            frames / secs.max(1e-9),
            self.render_time.as_secs_f64() * 1000.0 / frames,
            self.ticks,
            self.round,
            result.finished,
            result.winners.join(","),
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
            match RgbaImage::from_raw(WIDTH, HEIGHT, self.renderer.rgba().to_vec())
                .map(|i| i.save(path))
            {
                Some(Ok(())) => println!("gpui-arcade frame written to {path}"),
                Some(Err(e)) => eprintln!("gpui-arcade: could not write {path}: {e}"),
                None => eprintln!("gpui-arcade: frame buffer size mismatch"),
            }
        }
        cx.quit();
    }

    fn controls_hint(&self) -> &'static str {
        match self.info.control {
            Control::Stick if matches!(self.game, Game::Escape(_)) => {
                "W/A/S/D move · E interact (type 3 digits first at the keypad) · G next game · N new round · Q/R camera · Esc quit"
            }
            Control::Stick => {
                "W/A/S/D move · Space jump · E action · G next game · N new round · Q/R camera · Esc quit"
            }
            Control::Aim => {
                "A/D aim · W/S power · Space shoot · P place cue ball · G next game · N new round · Esc quit"
            }
            Control::Drop => "Space drop · G next game · N new round · Q/R camera · Esc quit",
        }
    }
}

/// Seat ids for a game: the local player plus bots, within the game's limits.
fn seats(info: &Info, wanted: usize) -> Vec<String> {
    let n = wanted.clamp(info.min_players, info.max_players);
    std::iter::once(HUMAN.to_owned())
        .chain((1..n).map(|i| format!("bot{i}")))
        .collect()
}

/// Starts a round; `seats` keeps the count within the catalog limits, so the
/// only failure would be a catalog bug, reported and replaced by the default game.
fn start(info: &Info, ids: &[String], seed: u32) -> Game {
    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    Game::new(info.id, &refs, seed).unwrap_or_else(|e| {
        eprintln!("gpui-arcade: cannot start {}: {e}", info.id);
        let pair = [HUMAN, "bot1"];
        Game::new("last-one-standing", &pair, seed).expect("two players always fit")
    })
}

/// Keeps an aim angle within ±π (the protocol accepts ±4π).
fn wrap(a: f64) -> f64 {
    let tau = std::f64::consts::TAU;
    a - tau * (a / tau).round()
}

impl Render for Arcade {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // The previous frame's texture is no longer referenced once we build this one.
        if let Some(old) = self.shown.take() {
            window.drop_image(old).ok();
        }
        self.advance();
        let viewer = if self.args.autoplay { "bot1" } else { HUMAN };
        let scene = self.game.scene(viewer);
        let t0 = Instant::now();
        self.last_stats = self.renderer.render(&scene, &self.camera, &self.meshes);
        self.render_time += t0.elapsed();
        self.frames += 1;
        // GPUI textures are BGRA.
        let mut bgra = self.renderer.rgba().to_vec();
        for px in bgra.as_chunks_mut::<4>().0 {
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
        if self.info.control == Control::Aim {
            hud.push(format!(
                "aim {:.0}° · power {:.0}%",
                wrap(self.aim.angle).to_degrees(),
                self.aim.power * 100.0
            ));
        }
        if !self.digits.is_empty() {
            hud.push(format!("keypad digits: {}", self.digits));
        }
        hud.push(format!(
            "round {} · {} players · {} prims · {} triangles",
            self.round,
            self.ids.len(),
            self.last_stats.prims,
            self.last_stats.triangles
        ));
        let result = self.game.result();
        if result.finished {
            let who = if result.winners.is_empty() {
                "nobody".to_owned()
            } else {
                result.winners.join(", ")
            };
            hud.push(format!(
                "Round over — winner: {who}. New round in 3 s (N to skip, G for the next game)."
            ));
        }
        let title = format!("Bridge Arcade — {} (native prototype)", self.info.title);
        let hint = self.controls_hint();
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
                    "g" => this.next_game(),
                    "escape" => this.finish(cx),
                    "space" => this.jump_latch = true,
                    "e" => this.action_latch = true,
                    "p" => this.place_latch = true,
                    d if d.len() == 1 && d.chars().all(|c| c.is_ascii_digit()) => {
                        this.digits.push_str(d);
                        if this.digits.len() > 3 {
                            this.digits.remove(0);
                        }
                    }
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
            .child(div().text_lg().child(title))
            .children(frame.map(|f| img(ImageSource::Render(f)).w(px(800.0)).h(px(500.0))))
            .children(hud.into_iter().map(|line| div().child(line)))
            .child(div().text_sm().text_color(rgb(0x009f_b0c0)).child(hint))
    }
}

fn main() {
    let args = match parse_args() {
        Ok(args) => args,
        Err(e) => {
            eprintln!("gpui-arcade: {e}");
            std::process::exit(2);
        }
    };
    let fallback = args.exit_after;
    // Chosen before the window opens, so a forced `--renderer gpu` without an
    // adapter fails fast with a clear message.
    let renderer = match Renderer::pick(args.renderer, &Meshes::default()) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("gpui-arcade: --renderer gpu: {e}");
            std::process::exit(2);
        }
    };
    let mut renderer = Some(renderer);
    Application::new().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(840.), px(720.)), cx);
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
            |window, cx| {
                let renderer = renderer
                    .take()
                    .unwrap_or_else(|| Renderer::Cpu(Framebuffer::new(WIDTH, HEIGHT)));
                cx.new(|cx| Arcade::new(args.clone(), renderer, window, cx))
            },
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
