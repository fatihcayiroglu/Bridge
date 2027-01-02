//! A game behind one of the world's portals, as a client plays it.
//!
//! The server runs the match and sends ten views per second, each made for this player. This keeps
//! the newest one, draws smoothly between the last two pictures, and turns held keys into the few
//! intents a game knows. Like [`crate::WorldUi`] it knows no window, toolkit or clock.

use bridge_game_core::{
    games::{self, Control, Info, View},
    kit::Vec2,
    protocol::{Intent, Target},
    scene::{Prim, Scene, cube},
};
use serde_json::{Value, json};

use crate::hud::{Locale, hud_line};

/// Time between two views.
const VIEW_EVERY: f64 = 0.1;
/// Not faster than the server steps, so that no key press falls between two steps.
const SEND_EVERY: f64 = 0.06;
/// Something that moved further than this between two views did not walk there.
const JUMP: f64 = 3.0;
const TURN_SPEED: f64 = 1.2;
const POWER_SPEED: f64 = 0.5;
/// A match seats at most 16.
const MAX_PLAYERS: usize = 16;
/// Far more than any game draws.
const MAX_PRIMS: usize = 2_000;
const MAX_TEXT: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Lobby,
    Playing,
    Finished,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Player {
    pub id: String,
    pub name: String,
    pub connected: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GameResult {
    pub winners: Vec<String>,
}

/// One message of the server about the match.
#[derive(Debug, Clone, PartialEq)]
pub struct GameState {
    pub info: &'static Info,
    pub phase: Phase,
    pub round: u64,
    pub host: Option<String>,
    pub you: String,
    pub players: Vec<Player>,
    pub view: Option<View>,
    pub result: Option<GameResult>,
    /// This person does not play; they look on.
    pub watching: bool,
    /// How many look on.
    pub watchers: u64,
}

fn text(v: &Value, key: &str) -> Option<String> {
    let text = v.get(key)?.as_str()?;
    Some(text.chars().take(MAX_TEXT).collect())
}

impl GameState {
    /// `None` for anything a server should not send, a view this client cannot draw included.
    pub fn from_json(v: &Value) -> Option<Self> {
        let info = games::lookup(v.get("game")?.as_str()?)?;
        let player = |p: &Value| {
            Some(Player {
                id: text(p, "id")?,
                name: text(p, "name")?,
                connected: p.get("connected")?.as_bool()?,
            })
        };
        let players = v.get("players")?.as_array()?;
        let present = |key| v.get(key).filter(|v| !v.is_null());
        let view = match present("view") {
            Some(view) => Some(View::from_wire(info.id, view).ok()?),
            None => None,
        };
        if players.len() > MAX_PLAYERS || view.as_ref().is_some_and(|v| !drawable(&v.scene())) {
            return None;
        }
        let result = match present("result") {
            Some(result) => {
                let winners = result.get("winners")?.as_array()?.iter();
                let id = |w: &Value| w.as_str().map(str::to_owned);
                Some(GameResult {
                    winners: winners.map(id).collect::<Option<_>>()?,
                })
            }
            None => None,
        };
        Some(Self {
            info,
            phase: match v.get("phase")?.as_str()? {
                "lobby" => Phase::Lobby,
                "playing" => Phase::Playing,
                "finished" => Phase::Finished,
                _ => return None,
            },
            round: v.get("round")?.as_u64()?,
            host: text(v, "host"),
            you: text(v, "you")?,
            players: players.iter().map(player).collect::<Option<_>>()?,
            view,
            result,
            // An older server knows nobody who only watches.
            watching: v.get("watching").and_then(Value::as_bool) == Some(true),
            watchers: v.get("watchers").and_then(Value::as_u64).unwrap_or(0),
        })
    }

    /// `line` with names in place of player ids.
    fn with_names(&self, line: &str) -> String {
        let mut named = String::new();
        let mut rest = line;
        while let Some(first) = rest.chars().next() {
            let here = |p: &&Player| !p.id.is_empty() && rest.starts_with(&p.id);
            // One id can be the beginning of another one.
            let player = self.players.iter().filter(here).max_by_key(|p| p.id.len());
            let (text, used) = match player {
                Some(p) => (p.name.as_str(), p.id.len()),
                None => (&rest[..first.len_utf8()], first.len_utf8()),
            };
            named.push_str(text);
            rest = &rest[used..];
        }
        named.chars().take(MAX_TEXT * 4).collect()
    }

    pub fn name<'a>(&'a self, id: &'a str) -> &'a str {
        let player = self.players.iter().find(|p| p.id == id);
        player.map_or(id, |p| p.name.as_str())
    }
}

fn drawable(scene: &Scene) -> bool {
    let near = |v: &f64| v.is_finite() && v.abs() < 1_000.0;
    scene.prims.len() <= MAX_PRIMS
        && scene.focus.iter().all(near)
        && near(&scene.zoom)
        && scene.prims.iter().all(|p| {
            let numbers = p.p.iter().chain(&p.d);
            numbers.chain([&p.r, &p.t]).all(near)
        })
}

/// An intent the way `parseInput` in the TypeScript games expects it.
pub fn intent_json(intent: &Intent) -> Value {
    match intent {
        Intent::Stick { dir, jump, action } => {
            json!({ "kind": "stick", "x": dir.x, "z": dir.z, "jump": jump, "action": action })
        }
        Intent::Shot { angle, power } => json!({ "kind": "shot", "angle": angle, "power": power }),
        Intent::Place { at } => json!({ "kind": "place", "x": at.x, "z": at.z }),
        Intent::Drop => json!({ "kind": "drop" }),
        Intent::Interact { target, code } => {
            let code = code.map(|code| code.map(char::from).iter().collect::<String>());
            json!({ "kind": "interact", "target": target.as_str(), "code": code })
        }
    }
}

/// What is held on the picture right now.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Held {
    /// Right is +x, down +z, as in the world.
    pub dir: Vec2,
    pub jump: bool,
    pub action: bool,
}

impl Held {
    /// This, or what somebody holds elsewhere.
    pub fn or(self, other: Self) -> Self {
        Self {
            dir: if self.dir.len() > 0.0 {
                self.dir
            } else {
                other.dir
            },
            jump: self.jump || other.jump,
            action: self.action || other.action,
        }
    }
}

/// One press.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Press {
    /// Jump, shoot or drop, depending on the game.
    Main,
    Action,
    /// Puts the cue ball down, with ball in hand.
    Place,
    Digit(u8),
    /// The last digit one higher, for those without a keyboard.
    RaiseDigit,
    /// One more digit.
    NextDigit,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GameUi {
    pub state: GameState,
    /// The last two pictures and when the newer one came.
    from: Option<Picture>,
    to: Option<Picture>,
    since: f64,
    now: f64,
    /// Radians and 0..1, for the games that are aimed.
    pub angle: f64,
    pub power: f64,
    /// Typed at the Escape Room's keypad.
    pub digits: Vec<u8>,
    /// Presses since the last intent: a quick tap must count too.
    jump: bool,
    action: bool,
    next: Option<Intent>,
    /// The movement the server knows; `None` when that is not certain.
    told: Option<Intent>,
    last_send: f64,
    sequence: u64,
    /// Whom the picture goes with, for somebody who watches.
    follows: Option<String>,
}

/// A scene and where the names in it belong.
#[derive(Debug, Clone, PartialEq)]
struct Picture {
    scene: Scene,
    heads: Vec<(String, [f64; 3])>,
}

impl Picture {
    fn new(view: &View) -> Self {
        let heads = view.heads().into_iter();
        Self {
            scene: view.scene(),
            heads: heads.map(|(id, at)| (id.to_owned(), at)).collect(),
        }
    }

    /// This, with everything on its way here from `from`.
    fn coming(&self, from: &Self, t: f64) -> Self {
        let mut picture = Self {
            scene: between(&from.scene, &self.scene, t),
            heads: self.heads.clone(),
        };
        for (id, at) in &mut picture.heads {
            if let Some((_, old)) = from.heads.iter().find(|(old, _)| old == id) {
                *at = std::array::from_fn(|i| mix(old[i], at[i], t));
            }
        }
        picture
    }
}

const STILL: Intent = Intent::Stick {
    dir: Vec2 { x: 0.0, z: 0.0 },
    jump: false,
    action: false,
};

impl GameUi {
    pub fn new(state: GameState, now: f64) -> Self {
        let follows = followed(&state, None);
        Self {
            to: shown(&state, follows.as_deref()),
            follows,
            from: None,
            since: now,
            now,
            angle: 0.0,
            power: 0.5,
            digits: vec![],
            jump: false,
            action: false,
            next: None,
            told: None,
            last_send: 0.0,
            sequence: 0,
            state,
        }
    }

    pub fn update(&mut self, state: GameState) {
        if state.round != self.state.round || state.phase != self.state.phase {
            self.told = Some(STILL);
            self.next = None;
            self.digits.clear();
        }
        self.from = self.picture();
        self.follows = followed(&state, self.follows.take());
        self.to = shown(&state, self.follows.as_deref());
        self.since = self.now;
        self.state = state;
    }

    /// This player starts the rounds.
    pub fn is_host(&self) -> bool {
        self.state.host.as_ref() == Some(&self.state.you)
    }

    pub fn can_start(&self) -> bool {
        let connected = self.state.players.iter().filter(|p| p.connected).count();
        self.is_host()
            && self.state.phase != Phase::Playing
            && connected >= self.state.info.min_players
    }

    /// The host of Mini Golf, Parkour Party, Mini Kart Racing, Last One Standing, Hide & Seek, Mini Football or Dodgeball
    /// Arena may start it on a course of the community (D10-20-02).
    pub fn can_choose_course(&self) -> bool {
        self.can_start()
            && matches!(
                self.state.info.id,
                "mini-golf"
                    | "parkour-party"
                    | "mini-kart-racing"
                    | "last-one-standing"
                    | "hide-and-seek"
                    | "mini-football"
                    | "dodgeball-arena"
            )
    }

    /// The name of the community's course being played; `None` on the built-in course.
    pub fn course(&self) -> Option<&str> {
        match &self.state.view {
            Some(View::Golf(v)) => v.course.as_ref().map(|c| c.name.as_str()),
            Some(View::Parkour(v)) => v.course.as_ref().map(|c| c.name.as_str()),
            Some(View::Kart(v)) => v.course.as_ref().map(|c| c.name.as_str()),
            Some(View::LastOne(v)) => v.course.as_ref().map(|c| c.name.as_str()),
            Some(View::HideSeek(v)) => v.course.as_ref().map(|c| c.name.as_str()),
            Some(View::Football(v)) => v.course.as_ref().map(|c| c.name.as_str()),
            Some(View::Dodgeball(v)) => v.court.as_ref().map(|c| c.name.as_str()),
            _ => None,
        }
    }

    /// The round this person plays in, not one they watch.
    pub fn plays(&self) -> bool {
        self.state.phase == Phase::Playing && !self.state.watching
    }

    fn playing(&self) -> Option<&View> {
        self.state.view.as_ref().filter(|_| self.plays())
    }

    /// The name of whom the picture goes with.
    pub fn follows(&self) -> Option<&str> {
        self.follows.as_deref().map(|id| self.state.name(id))
    }

    /// The picture goes with the next player.
    pub fn follow_next(&mut self) {
        let Some(view) = &self.state.view else { return };
        let heads = view.heads();
        let at = heads
            .iter()
            .position(|(id, _)| Some(*id) == self.follows.as_deref());
        if let Some((id, _)) = heads.get(at.map_or(0, |at| (at + 1) % heads.len())) {
            self.follows = Some((*id).to_owned());
            // At once, not after a flight over the whole field.
            self.from = None;
            self.to = shown(&self.state, self.follows.as_deref());
        }
    }

    /// Whether there is somebody else to follow.
    pub fn can_follow(&self) -> bool {
        let heads = self.state.view.as_ref().map(|v| v.heads().len());
        self.state.watching && heads.is_some_and(|n| n > 1)
    }

    /// Whether somebody who watches could sit down now.
    pub fn can_join(&self) -> bool {
        let GameState { info, players, .. } = &self.state;
        self.state.watching
            && self.state.phase != Phase::Playing
            && players.len() < info.max_players
    }

    /// Whether [`Press::Main`] shoots now; also when the aim is shown.
    pub fn can_shoot(&self) -> bool {
        self.playing().is_some_and(|v| v.strike_from().is_some())
    }

    pub fn can_place(&self) -> bool {
        self.playing().is_some_and(|v| v.place_at().is_some())
    }

    pub fn can_drop(&self) -> bool {
        matches!(self.playing(), Some(View::Tower(v)) if v.turn == v.viewer && v.falling.is_none())
    }

    /// Whether digits do something here.
    pub fn at_keypad(&self) -> bool {
        self.playing().and_then(View::within_reach) == Some(Target::Keypad)
    }

    pub fn press(&mut self, press: Press) {
        let Some(view) = self.playing() else { return };
        match (self.state.info.control, press) {
            (Control::Stick, Press::Main) => self.jump = true,
            (Control::Stick, Press::Action) => match view.within_reach() {
                Some(target) => {
                    let digits: String = self.digits.iter().map(u8::to_string).collect();
                    let code = (target == Target::Keypad).then_some(digits.as_str());
                    // Without three digits the keypad has nothing to check.
                    if let Ok(intent) = Intent::interact(target.as_str(), code) {
                        self.next = Some(intent);
                        self.digits.clear();
                    }
                }
                None => self.action = true,
            },
            (Control::Stick, Press::Digit(d)) if self.at_keypad() => {
                if self.digits.len() == 3 {
                    self.digits.clear();
                }
                self.digits.push(d.min(9));
            }
            (Control::Stick, Press::RaiseDigit) if self.at_keypad() => {
                match self.digits.last_mut() {
                    Some(last) => *last = (*last + 1) % 10,
                    None => self.digits.push(1),
                }
            }
            (Control::Stick, Press::NextDigit) if self.at_keypad() => {
                self.press(Press::Digit(0));
            }
            (Control::Aim, Press::Main) if self.can_shoot() => {
                let angle = self.angle.sin().atan2(self.angle.cos());
                self.next = Intent::shot(angle, self.power).ok();
            }
            (Control::Aim, Press::Place) => {
                self.next = view.place_at().map(|at| Intent::Place { at });
            }
            (Control::Drop, Press::Main) if self.can_drop() => self.next = Some(Intent::Drop),
            _ => {}
        }
    }

    /// Advances to `now` with these keys held; what the server must hear, and its number.
    pub fn tick(&mut self, now: f64, held: Held) -> Option<(u64, Intent)> {
        let dt = (now - self.now).clamp(0.0, 0.1);
        self.now = now;
        self.playing()?;
        if self.state.info.control == Control::Aim {
            self.angle += held.dir.x * TURN_SPEED * dt;
            self.power = (self.power - held.dir.z * POWER_SPEED * dt).clamp(0.05, 1.0);
        }
        if now - self.last_send < SEND_EVERY {
            return None;
        }
        let intent = self.next.take().or_else(|| self.stick(held))?;
        if matches!(intent, Intent::Stick { .. }) {
            self.told = Some(intent);
        }
        self.last_send = now;
        self.sequence += 1;
        Some((self.sequence, intent))
    }

    /// The movement, when it is not what the server already knows.
    fn stick(&mut self, held: Held) -> Option<Intent> {
        if self.state.info.control != Control::Stick {
            return None;
        }
        let (jump, action) = (
            std::mem::take(&mut self.jump),
            std::mem::take(&mut self.action),
        );
        let dir = held.dir.clamp_len(1.0);
        let intent = Intent::stick(dir.x, dir.z, held.jump || jump, held.action || action).ok()?;
        (self.told != Some(intent)).then_some(intent)
    }

    /// The server did not take an intent: say again what is held.
    pub fn refused(&mut self) {
        self.told = None;
    }

    /// The game as it looks now, between the last two views.
    fn picture(&self) -> Option<Picture> {
        let to = self.to.as_ref()?;
        let t = ((self.now - self.since) / VIEW_EVERY).clamp(0.0, 1.0);
        Some(match &self.from {
            Some(from) if t < 1.0 => to.coming(from, t),
            _ => to.clone(),
        })
    }

    /// The picture with this player's aim in it.
    pub fn scene(&self) -> Scene {
        let picture = self.picture();
        let mut scene = picture.map_or_else(waiting_room, |p| p.scene);
        if let Some(from) = self.playing().and_then(View::strike_from) {
            let (dx, dz) = (self.angle.cos(), self.angle.sin());
            let dots = 3 + (self.power * 9.0).round() as u32;
            scene.prims.extend((1..=dots).map(|i| {
                let far = f64::from(i) * 0.45;
                let (x, z) = (from.x + dx * far, from.z + dz * far);
                cube(x, 0.25, z, 0.14, 0.14, 0.14, [1.0, 1.0, 1.0])
            }));
        }
        scene
    }

    /// The other players' names and where to write them.
    pub fn labels(&self) -> Vec<(String, [f64; 3])> {
        let heads = self.picture().map(|p| p.heads).unwrap_or_default();
        let others = heads.into_iter().filter(|(id, _)| *id != self.state.you);
        others
            .map(|(id, at)| (self.state.name(&id).to_owned(), at))
            .collect()
    }

    /// The game's own lines, with names in place of ids.
    pub fn hud(&self, l: Locale) -> Vec<String> {
        let Some(view) = &self.state.view else {
            return vec![];
        };
        let lines = view.scene().hud.into_iter().filter(|line| !line.is_empty());
        let named = |ids: &str| self.state.with_names(ids);
        lines.map(|line| hud_line(l, &line, &named)).collect()
    }
}

/// Whom somebody who watches follows: whom they chose, as long as they are there, else the first one.
fn followed(state: &GameState, chosen: Option<String>) -> Option<String> {
    let heads = state.view.as_ref().filter(|_| state.watching)?.heads();
    let there = |id: &String| heads.iter().any(|(head, _)| head == id);
    let first = || heads.first().map(|(id, _)| (*id).to_owned());
    chosen.filter(there).or_else(first)
}

fn shown(state: &GameState, follows: Option<&str>) -> Option<Picture> {
    let view = state.view.as_ref()?;
    Some(match follows {
        Some(player) => Picture::new(&view.seen_by(player)),
        None => Picture::new(view),
    })
}

/// Before the first round: an empty floor.
fn waiting_room() -> Scene {
    Scene {
        prims: vec![cube(0.0, -0.1, 0.0, 16.0, 0.2, 10.0, [0.24, 0.26, 0.34])],
        focus: [0.0; 3],
        zoom: 14.0,
        hud: vec![],
    }
}

fn mix(a: f64, b: f64, t: f64) -> f64 {
    if (b - a).abs() > JUMP {
        b
    } else {
        a + (b - a) * t
    }
}

/// `to`, with everything on its way there from `from`. The scenery is listed first and things that
/// move last, so when something disappears the lists still match from the end.
fn between(from: &Scene, to: &Scene, t: f64) -> Scene {
    let mut scene = to.clone();
    let same = |a: &Prim, b: &Prim| a.shape == b.shape && a.d == b.d && a.c == b.c;
    for (new, old) in scene.prims.iter_mut().rev().zip(from.prims.iter().rev()) {
        if same(new, old) {
            for i in 0..3 {
                new.p[i] = mix(old.p[i], new.p[i], t);
            }
            let turn = (new.r - old.r + std::f64::consts::PI).rem_euclid(std::f64::consts::TAU)
                - std::f64::consts::PI;
            new.r = old.r + turn * t;
            new.t = mix(old.t, new.t, t);
        }
    }
    for i in 0..3 {
        scene.focus[i] = mix(from.focus[i], to.focus[i], t);
    }
    scene
}

#[cfg(test)]
#[path = "game_tests.rs"]
mod tests;
