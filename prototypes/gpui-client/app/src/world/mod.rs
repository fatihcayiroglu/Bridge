//! The 3D social world of the voice channel this client is in.
//!
//! The server decides who is where. [`WorldUi`] keeps what it said, moves this person's avatar ahead
//! of the answers so that walking feels immediate, and walks the others smoothly between updates.
//! Nothing here knows GPUI or a clock: [`WorldUi::tick`] gets the time and the keys.

pub mod controls;
pub mod game;
pub mod hud;
pub mod pad;
pub(crate) mod render;

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use bridge_game_core::{
    avatar::{Appearance, Emote, Part, Pose},
    games,
    kit::Vec2,
    protocol::Intent,
    room::{self, Room},
    scene::Scene,
    world::{self, District},
};
use game::{GameState, GameUi, Held, Phase};
use serde_json::{Value, json};

/// Walking speed; the server accepts up to 4 m/s, and the rest absorbs network jitter.
const SPEED: f64 = 3.0;
const SEND_EVERY: f64 = 0.15;
/// Speed budget for one message, which also catches up after a slow answer.
const SEND_SPEED: f64 = 3.4;
/// This far ahead of the server the avatar waits.
const MAX_AHEAD: f64 = 2.5;
/// An answer that never comes must not block walking for good.
const ANSWER_TIMEOUT: f64 = 3.0;
const EMOTE_SECONDS: f64 = 4.0;
/// The server drops an avatar after 30 silent seconds.
const HEARTBEAT_EVERY: f64 = 10.0;

/// Where people are heard from, by their id.
pub type Voices = BTreeMap<String, bridge_voice::devices::Place>;
/// As in the voice rooms of the browser (`proximity-audio.ts`): as sent up to here, in metres …
const NEAR: f64 = 2.0;
/// … and not at all from here on.
const OUT_OF_EARSHOT: f64 = 40.0;
/// A voice from the side is still heard a little on the other one.
const MOST_PAN: f64 = 0.8;

fn heard_from(me: Vec2, at: Vec2) -> bridge_voice::devices::Place {
    let (dx, dz) = (at.x - me.x, at.z - me.z);
    let far = dx.hypot(dz);
    let gain = if far >= OUT_OF_EARSHOT {
        0.0
    } else {
        NEAR / far.max(NEAR)
    };
    // The camera looks towards -z: what is right in the picture is heard on the right. Close by
    // there is no side, or stepping past somebody would throw their voice across.
    let pan = dx / far.max(NEAR) * MOST_PAN;
    bridge_voice::devices::Place {
        gain: gain as f32,
        pan: pan as f32,
    }
}

/// Sent to the server as `world:<name>`.
#[derive(Debug, Clone, PartialEq)]
pub enum WorldCommand {
    Join(Appearance),
    Leave,
    /// Tells the server that this quiet client is still there.
    Heartbeat,
    Move {
        sequence: u64,
        to: Vec2,
    },
    Look(Appearance),
    Emote(Emote),
    Remove {
        user_id: String,
    },
    Report {
        user_id: String,
        reason: Reason,
    },
    /// Enters the game behind a portal, or comes back to it.
    Portal(&'static str),
    /// Looks on at the game behind a portal without playing.
    Watch(&'static str),
    GameStart,
    GameInput {
        sequence: u64,
        intent: Intent,
    },
    GameLeave,
}

impl WorldCommand {
    pub fn wire(&self, channel_id: &str) -> (&'static str, Value) {
        let (event, mut payload) = match self {
            // `account`: the look the account keeps counts, this one only when it keeps none.
            Self::Join(look) => (
                "world:join",
                json!({ "appearance": look_json(look), "account": true }),
            ),
            Self::Leave => ("world:leave", json!({})),
            Self::Heartbeat => ("world:heartbeat", json!({})),
            Self::Move { sequence, to } => (
                "world:move",
                json!({ "sequence": sequence, "x": to.x, "z": to.z }),
            ),
            Self::Look(look) => ("world:appearance", json!({ "appearance": look_json(look) })),
            Self::Emote(emote) => ("world:emote", json!({ "emote": emote.key() })),
            Self::Remove { user_id } => ("world:remove", json!({ "userId": user_id })),
            Self::Report { user_id, reason } => (
                "world:report",
                json!({ "userId": user_id, "reason": reason.key() }),
            ),
            Self::Portal(game) => ("world:portal", json!({ "game": game })),
            Self::Watch(game) => ("world:game-watch", json!({ "game": game })),
            Self::GameStart => ("world:game-start", json!({})),
            Self::GameInput { sequence, intent } => (
                "world:game-input",
                json!({ "sequence": sequence, "input": game::intent_json(intent) }),
            ),
            Self::GameLeave => ("world:game-leave", json!({})),
        };
        payload["channelId"] = channel_id.into();
        (event, payload)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Harassment,
    Name,
    Disruption,
    Other,
}

impl Reason {
    pub const ALL: [Self; 4] = [Self::Harassment, Self::Name, Self::Disruption, Self::Other];

    const fn key(self) -> &'static str {
        match self {
            Self::Harassment => "harassment",
            Self::Name => "offensive_name",
            Self::Disruption => "disruption",
            Self::Other => "other",
        }
    }
}

pub fn look_json(look: &Appearance) -> Value {
    Part::ALL
        .into_iter()
        .map(|part| (part.key().to_owned(), Value::from(look.get(part))))
        .collect::<serde_json::Map<_, _>>()
        .into()
}

/// `None` unless every part is there and in range.
pub fn look_from_json(value: &Value) -> Option<Appearance> {
    let mut look = Appearance::default();
    for part in Part::ALL {
        let choice = u8::try_from(value.get(part.key())?.as_u64()?).ok()?;
        look.set(part, choice).then_some(())?;
    }
    Some(look)
}

/// One avatar as the server describes it.
#[derive(Debug, Clone, PartialEq)]
pub struct AvatarState {
    pub user_id: String,
    pub name: String,
    pub look: Appearance,
    pub emote: Emote,
    pub at: Vec2,
    pub sequence: u64,
}

impl AvatarState {
    fn from_json(v: &Value) -> Option<Self> {
        let text = |key| v.get(key).and_then(Value::as_str).map(str::to_owned);
        let number = |key| v.get(key).and_then(Value::as_f64);
        let at = Vec2::new(number("x")?, number("z")?);
        world::in_world(at).then_some(Self {
            user_id: text("userId").filter(|id| !id.is_empty())?,
            name: text("name")?,
            look: look_from_json(v.get("appearance")?)?,
            emote: Emote::from_key(v.get("emote")?.as_str()?)?,
            at,
            sequence: v.get("sequence")?.as_u64()?,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorldNotice {
    Full,
    /// A moderator removed this person a short while ago.
    Removed,
    Forbidden,
    /// The world is open in another client of the same person.
    Replaced,
    /// The server dropped this client.
    Lost,
    Failed,
    Reported,
    ReportFailed,
    /// The game has started, or every seat is taken.
    GameFull,
    GameFailed,
    /// There is no match to look on at.
    NobodyPlays,
    /// Everybody left the match that was watched.
    WatchEnded,
}

#[derive(Debug, Clone, PartialEq)]
pub enum WorldEvent {
    State {
        you: String,
        revision: u64,
        can_remove: bool,
        avatars: Vec<AvatarState>,
        /// The square as the channel's room has it; plain from a server that has no rooms.
        room: Room,
    },
    /// The channel's room was changed.
    Room {
        revision: u64,
        room: Room,
    },
    Avatar {
        revision: u64,
        avatar: AvatarState,
    },
    Left {
        revision: u64,
        user_id: String,
        reason: String,
    },
    Refused {
        op: String,
        code: String,
        /// For a refused step: the position that counts.
        at: Option<Vec2>,
    },
    Reported,
    Game(Box<GameState>),
    GameClosed {
        game: String,
        reason: String,
    },
}

impl WorldEvent {
    /// The channel and event of a `world:*` message; `None` for anything malformed.
    pub fn from_json(event: &str, payload: &Value) -> Option<(String, Self)> {
        let text = |key| payload.get(key).and_then(Value::as_str).map(str::to_owned);
        let revision = || payload.get("revision").and_then(Value::as_u64);
        let parsed = match event {
            "world:state" => Self::State {
                you: text("you")?,
                revision: revision()?,
                can_remove: payload.get("canRemove").and_then(Value::as_bool) == Some(true),
                avatars: payload
                    .get("avatars")?
                    .as_array()?
                    .iter()
                    .map(AvatarState::from_json)
                    .collect::<Option<_>>()?,
                room: payload
                    .get("room")
                    .and_then(room_from_json)
                    .unwrap_or_default(),
            },
            "world:room" => Self::Room {
                revision: revision()?,
                room: room_from_json(payload.get("room")?)?,
            },
            "world:avatar" => Self::Avatar {
                revision: revision()?,
                avatar: AvatarState::from_json(payload.get("avatar")?)?,
            },
            "world:left" => Self::Left {
                revision: revision()?,
                user_id: text("userId")?,
                reason: text("reason")?,
            },
            "world:refused" => {
                let number = |key| payload.get(key).and_then(Value::as_f64);
                Self::Refused {
                    op: text("op")?,
                    code: text("code")?,
                    at: number("x")
                        .zip(number("z"))
                        .map(|(x, z)| Vec2::new(x, z))
                        .filter(|p| world::in_world(*p)),
                }
            }
            "world:reported" => Self::Reported,
            "world:game" => Self::Game(Box::new(GameState::from_json(payload)?)),
            "world:game-closed" => Self::GameClosed {
                game: text("game")?,
                reason: text("reason")?,
            },
            _ => return None,
        };
        Some((text("channelId")?, parsed))
    }
}

/// A room as the server sends it; `None` when any part of it is unknown or out of the square.
pub fn room_from_json(v: &Value) -> Option<Room> {
    let theme = room::Theme::from_name(v.get("theme")?.as_str()?)?;
    let items = v.get("items")?.as_array()?;
    if items.len() > room::MAX_ITEMS {
        return None;
    }
    let items = items
        .iter()
        .map(|i| {
            let at = Vec2::new(i.get("x")?.as_f64()?, i.get("z")?.as_f64()?);
            world::in_world(at).then_some(())?;
            Some(room::Item {
                kind: room::Kind::from_name(i.get("kind")?.as_str()?)?,
                x: at.x,
                z: at.z,
                turned: i.get("turned").and_then(Value::as_bool).unwrap_or(false),
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some(Room {
        theme,
        items,
        version: v.get("version").and_then(Value::as_u64).unwrap_or(0),
    })
}

/// Somebody in the world, with how they are drawn right now.
#[derive(Debug, Clone, PartialEq)]
pub struct Person {
    pub state: AvatarState,
    revision: u64,
    pose: Pose,
    emote_since: f64,
}

impl Person {
    fn new(state: AvatarState, revision: u64, now: f64) -> Self {
        let pose = Pose {
            x: state.at.x,
            z: state.at.z,
            facing: std::f64::consts::FRAC_PI_2,
            emote: state.emote,
            ..Pose::default()
        };
        Self {
            state,
            revision,
            pose,
            emote_since: now,
        }
    }

    /// Moves what is drawn to `to`, walking there.
    fn walk(&mut self, to: Vec2, dt: f64) {
        let (dx, dz) = (to.x - self.pose.x, to.z - self.pose.z);
        let moved = dx.hypot(dz);
        if moved > 1e-4 {
            let turn = (dz.atan2(dx) - self.pose.facing + std::f64::consts::PI)
                .rem_euclid(std::f64::consts::TAU)
                - std::f64::consts::PI;
            self.pose.facing += turn * (dt * 14.0).min(1.0);
            self.pose.phase += moved * 4.2;
            (self.pose.x, self.pose.z) = (to.x, to.z);
        }
        let stride = if moved > 1e-4 { 1.0 } else { 0.0 };
        self.pose.stride += (stride - self.pose.stride) * (dt * 10.0).min(1.0);
        if moved <= 1e-4 && self.pose.stride < 0.02 {
            self.pose.stride = 0.0;
        }
    }

    fn emote(&mut self, now: f64) {
        let over = matches!(self.state.emote, Emote::Wave | Emote::Cheer)
            && now - self.emote_since > EMOTE_SECONDS;
        self.pose.emote = if over { Emote::None } else { self.state.emote };
        // Standing still looks the same at any time, so the picture need not be drawn again.
        self.pose.time = if self.pose.emote == Emote::None {
            0.0
        } else {
            now
        };
    }
}

/// How the games ended, while it is looked at.
#[derive(Debug, Clone, PartialEq)]
pub struct Results {
    pub generation: u64,
    pub failed: bool,
    pub shown: Option<bridge_net::GameResults>,
}

/// A corner is reached this close to it, in metres.
const CORNER: f64 = 0.3;

/// The world as this client shows it.
#[derive(Debug, Clone, PartialEq)]
pub struct WorldUi {
    pub channel_id: String,
    me: String,
    pub can_remove: bool,
    people: BTreeMap<String, Person>,
    /// Who left, and at which revision: a late update must not bring them back.
    gone: BTreeMap<String, u64>,
    /// Whose buttons are shown.
    pub selected: Option<String>,
    pub editing: bool,
    pub notice: Option<WorldNotice>,
    /// The game this person sits at; their avatar waits at the portal meanwhile.
    pub game: Option<GameUi>,
    pub results: Option<Results>,
    /// The map is open.
    pub map: bool,
    /// The list of keys and buttons is open.
    pub controls: bool,
    /// The next key or button that is pressed becomes this one.
    pub asks: Option<controls::Ask>,
    /// A gamepad is connected.
    pub padded: bool,
    /// Where this person walks by themselves, the next corner first.
    way: VecDeque<Vec2>,
    now: f64,
    /// Where the server last said, or will say, this person is.
    base: Vec2,
    /// Own steps after `base`, oldest first.
    trail: VecDeque<Vec2>,
    sequence: u64,
    /// Position before the unanswered step.
    pending: Option<Vec2>,
    last_send: f64,
    /// When the server last heard from this client.
    heard: f64,
    /// The channel's room: its look, and things that stop steps.
    pub room: Room,
    room_revision: u64,
}

/// What the server's answer means for the world as a whole.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Stay,
    /// This person is no longer in the world.
    Out(Option<WorldNotice>),
}

impl WorldUi {
    /// `None` when the state does not contain this person.
    pub fn new(
        channel_id: String,
        you: String,
        revision: u64,
        can_remove: bool,
        avatars: Vec<AvatarState>,
        room: Room,
    ) -> Option<Self> {
        let people: BTreeMap<_, _> = avatars
            .into_iter()
            .map(|a| (a.user_id.clone(), Person::new(a, revision, 0.0)))
            .collect();
        let own = &people.get(&you)?.state;
        Some(Self {
            base: own.at,
            sequence: own.sequence,
            channel_id,
            me: you,
            can_remove,
            people,
            gone: BTreeMap::new(),
            selected: None,
            editing: false,
            notice: None,
            game: None,
            results: None,
            map: false,
            controls: false,
            asks: None,
            padded: false,
            way: VecDeque::new(),
            now: 0.0,
            trail: VecDeque::new(),
            pending: None,
            last_send: 0.0,
            heard: 0.0,
            room,
            room_revision: revision,
        })
    }

    pub fn is_me(&self, user_id: &str) -> bool {
        self.me == user_id
    }

    pub fn count(&self) -> usize {
        self.people.len()
    }

    /// The others, in a stable order.
    pub fn others(&self) -> impl Iterator<Item = &AvatarState> {
        let others = self
            .people
            .values()
            .filter(|p| !self.is_me(&p.state.user_id));
        others.map(|p| &p.state)
    }

    pub fn own(&self) -> Option<&AvatarState> {
        self.people.get(&self.me).map(|p| &p.state)
    }

    /// Where this person's avatar is drawn.
    pub fn position(&self) -> Vec2 {
        self.trail.back().copied().unwrap_or(self.base)
    }

    /// Walks there without a key held; any direction key ends it.
    pub fn walk_to(&mut self, to: Vec2) {
        self.way = self.room.route(self.position(), to).into();
    }

    pub fn walks_to(&self) -> Option<Vec2> {
        self.way.back().copied()
    }

    /// The direction of the next corner. Standing still when there is none.
    fn follow_way(&mut self) -> Vec2 {
        let here = self.position();
        while let Some(next) = self.way.front() {
            if (next.x - here.x).hypot(next.z - here.z) > CORNER {
                return Vec2::new(next.x - here.x, next.z - here.z);
            }
            self.way.pop_front();
        }
        Vec2::new(0.0, 0.0)
    }

    pub fn district(&self) -> District {
        District::at(self.position()).unwrap_or(District::Plaza)
    }

    pub fn apply(&mut self, event: WorldEvent) -> Outcome {
        match event {
            WorldEvent::State { .. } => {}
            WorldEvent::Room { revision, room } => {
                if revision > self.room_revision && room.version >= self.room.version {
                    self.room_revision = revision;
                    self.room = room;
                    // A way around the old things may lead through a new one.
                    self.way.clear();
                }
            }
            WorldEvent::Avatar { revision, avatar } => self.update(revision, avatar),
            WorldEvent::Left {
                revision,
                user_id,
                reason,
            } => {
                if self.is_me(&user_id) {
                    return Outcome::Out(match reason.as_str() {
                        "left" => None,
                        "removed" => Some(WorldNotice::Removed),
                        "replaced" => Some(WorldNotice::Replaced),
                        _ => Some(WorldNotice::Lost),
                    });
                }
                if self
                    .people
                    .get(&user_id)
                    .is_none_or(|p| p.revision < revision)
                {
                    self.people.remove(&user_id);
                    if self.selected.as_ref() == Some(&user_id) {
                        self.selected = None;
                    }
                    self.gone.insert(user_id, revision);
                }
            }
            WorldEvent::Refused { op, code, at } => return self.refused(&op, &code, at),
            WorldEvent::Reported => self.notice = Some(WorldNotice::Reported),
            WorldEvent::Game(state) => match &mut self.game {
                Some(game) if game.state.info == state.info => game.update(*state),
                _ => {
                    self.notice = None;
                    self.trail.clear();
                    self.game = Some(GameUi::new(*state, self.now));
                }
            },
            WorldEvent::GameClosed { game, reason } => {
                if self.game.as_ref().is_some_and(|g| g.state.info.id == game) {
                    self.game = None;
                    self.notice = match reason.as_str() {
                        "error" => Some(WorldNotice::GameFailed),
                        "ended" => Some(WorldNotice::WatchEnded),
                        _ => None,
                    };
                }
            }
        }
        Outcome::Stay
    }

    fn update(&mut self, revision: u64, avatar: AvatarState) {
        let id = avatar.user_id.clone();
        if self.gone.get(&id).is_some_and(|gone| *gone >= revision) {
            return;
        }
        self.gone.remove(&id);
        if self.is_me(&id) && avatar.sequence == self.sequence {
            self.pending = None;
            // Moved by the server, as when a thing was put where this person stood.
            if self.trail.is_empty() {
                self.base = avatar.at;
            }
        }
        let now = self.now;
        match self.people.get_mut(&id) {
            Some(p) if p.revision < revision => {
                if p.state.emote != avatar.emote {
                    p.emote_since = now;
                }
                p.revision = revision;
                p.state = avatar;
            }
            Some(_) => {}
            None => {
                self.people.insert(id, Person::new(avatar, revision, now));
            }
        }
    }

    fn refused(&mut self, op: &str, code: &str, at: Option<Vec2>) -> Outcome {
        if code == "NOT_IN_WORLD" && !matches!(op, "report" | "remove") || code == "NOT_IN_VOICE" {
            return Outcome::Out(Some(WorldNotice::Lost));
        }
        match op {
            "move" => {
                let before = self.pending.take();
                self.last_send = self.now;
                // Without a place the step did not count: back to where it began.
                if let Some(at) = at.or(before) {
                    if matches!(code, "TOO_FAST" | "UNAVAILABLE") {
                        // Right path, too early: walk it again from where the server is.
                        self.trail.push_front(self.base);
                    } else {
                        self.trail.clear();
                    }
                    self.base = at;
                }
            }
            "report" => self.notice = Some(WorldNotice::ReportFailed),
            "portal" => {
                self.notice = Some(match code {
                    "MATCH_FULL" | "MATCH_IN_PROGRESS" => WorldNotice::GameFull,
                    _ => WorldNotice::GameFailed,
                });
            }
            "game-watch" => {
                self.notice = Some(match code {
                    "NOBODY_PLAYS" => WorldNotice::NobodyPlays,
                    _ => WorldNotice::GameFailed,
                });
            }
            // Usually a turn that was just over; the next view shows what counts.
            "game-start" | "game-input" | "game-leave" => {
                if code == "NOT_IN_GAME" {
                    self.game = None;
                } else if let Some(game) = &mut self.game {
                    game.refused();
                }
            }
            _ => self.notice = Some(WorldNotice::Failed),
        }
        Outcome::Stay
    }

    /// The game whose portal this person stands at, as far as the server knows.
    pub fn portal(&self) -> Option<&'static games::Info> {
        let near = world::portal_near(self.own()?.at)?;
        games::lookup(near.game).filter(|_| self.game.is_none())
    }

    pub fn playing(&self) -> bool {
        let game = self.game.as_ref();
        game.is_some_and(|g| g.state.phase == Phase::Playing)
    }

    /// Advances to `now` (seconds on a steady clock) with these keys held: they walk in the world,
    /// or play the game this person sits at.
    pub fn step(&mut self, now: f64, held: Held) -> Option<WorldCommand> {
        let Some(game) = &mut self.game else {
            return self.tick(now, held.dir);
        };
        let input = game.tick(now, held);
        let input = input.map(|(sequence, intent)| WorldCommand::GameInput { sequence, intent });
        // One message at a time; the world's own only tells that this client is still there.
        input.or_else(|| self.tick(now, Vec2::new(0.0, 0.0)))
    }

    /// Advances the world itself with the direction keys held.
    pub fn tick(&mut self, now: f64, dir: Vec2) -> Option<WorldCommand> {
        if self.now == 0.0 {
            (self.last_send, self.heard) = (now, now);
            self.people.values_mut().for_each(|p| p.emote_since = now);
        }
        let dt = if self.now == 0.0 { 0.0 } else { now - self.now }.clamp(0.0, 0.1);
        self.now = now;
        if dir.len() > 0.0 || self.game.is_some() {
            self.way.clear();
        }
        let dir = if self.way.is_empty() {
            dir
        } else {
            self.follow_way()
        };
        let here = self.position();
        let ahead = (here.x - self.base.x).hypot(here.z - self.base.z);
        if ahead < MAX_AHEAD && dt > 0.0 {
            match self.room.step(here, dir, SPEED * dt) {
                Some(to) => self.trail.push_back(to),
                // The server put this person somewhere else: a new way from there.
                None => {
                    if let Some(to) = self.walks_to() {
                        self.walk_to(to);
                    }
                }
            }
        }
        let (own, me) = (self.position(), self.me.clone());
        for (id, p) in &mut self.people {
            let to = if *id == me {
                own
            } else {
                follow(Vec2::new(p.pose.x, p.pose.z), p.state.at, dt)
            };
            p.walk(to, dt);
            p.emote(now);
        }
        let mut command = self.send(now);
        if command.is_none() && now - self.heard >= HEARTBEAT_EVERY {
            command = Some(WorldCommand::Heartbeat);
        }
        if command.is_some() {
            self.heard = now;
        }
        command
    }

    fn send(&mut self, now: f64) -> Option<WorldCommand> {
        let waited = now - self.last_send;
        if let Some(before) = self.pending {
            if waited < ANSWER_TIMEOUT {
                return None;
            }
            self.trail.push_front(self.base);
            self.base = before;
            self.pending = None;
        }
        if waited < SEND_EVERY {
            return None;
        }
        // The furthest point of the own path the server will accept in one straight step.
        let reach = (SEND_SPEED * waited).min(world::MAX_STEP);
        let fits = |to: &Vec2| {
            (to.x - self.base.x).hypot(to.z - self.base.z) <= reach
                && self.room.walkable(self.base, *to)
        };
        let Some(index) = self.trail.iter().rposition(fits) else {
            // Nothing on the way can be reached from there any more: go on from where the server is.
            if reach >= world::MAX_STEP {
                self.trail.clear();
            }
            return None;
        };
        let to = self.trail[index];
        self.trail.drain(..=index);
        if to == self.base {
            return None;
        }
        self.pending = Some(self.base);
        self.base = to;
        self.last_send = now;
        self.sequence += 1;
        Some(WorldCommand::Move {
            sequence: self.sequence,
            to,
        })
    }

    /// With `calm` nobody hops, sways or swings their arms: they stand, or glide from place to place.
    pub fn scene(&self, hidden: &BTreeSet<String>, calm: bool) -> Scene {
        if let Some(game) = &self.game {
            return game.scene();
        }
        let people: Vec<_> = self
            .people
            .iter()
            .filter(|(id, _)| !hidden.contains(*id))
            .map(|(id, p)| {
                let mut pose = p.pose;
                if calm {
                    (pose.phase, pose.time) = (0.0, 0.0);
                }
                (pose, p.state.look, *id == self.me)
            })
            .collect();
        world::scene_in(self.position(), &people, &self.room)
    }

    /// Everybody else here. Who is only in the voice room is not in it, and is heard as always.
    pub fn voices(&self) -> Voices {
        let me = self.position();
        let others = self.people.iter().filter(|(id, _)| **id != self.me);
        others
            .map(|(id, p)| (id.clone(), heard_from(me, Vec2::new(p.pose.x, p.pose.z))))
            .collect()
    }

    /// Names and where their owners' heads are, for the labels over the picture.
    pub fn labels(&self, hidden: &BTreeSet<String>) -> Vec<(String, [f64; 3])> {
        if let Some(game) = &self.game {
            return game.labels();
        }
        let shown = self.people.iter();
        let shown = shown.filter(|(id, _)| **id != self.me && !hidden.contains(*id));
        shown
            .map(|(_, p)| (p.state.name.clone(), [p.pose.x, 2.55, p.pose.z]))
            .collect()
    }
}

/// The next drawn position of someone walking to `to`.
fn follow(from: Vec2, to: Vec2, dt: f64) -> Vec2 {
    let (dx, dz) = (to.x - from.x, to.z - from.z);
    let far = dx.hypot(dz);
    let step = dt * (far * 5.0).max(SPEED * 1.1);
    if far <= step || far > 8.0 {
        return to;
    }
    Vec2::new(from.x + dx / far * step, from.z + dz / far * step)
}

#[cfg(test)]
mod tests;
