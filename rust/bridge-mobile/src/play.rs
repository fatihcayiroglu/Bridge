//! The world of a voice channel and its ten games on the phones (D47-01-09, ADR-0018, ADR-0019).
//!
//! What the desktop client does is shared through `bridge-play`: reading what the server says,
//! walking ahead of its answers, the intents a stick or a press becomes, drawing smoothly between
//! two views, the games' own lines in ten languages. The picture is made here as well, by the CPU
//! rasteriser of the shared scenes (`bridge-soft3d`), so that a screen only shows pixels and writes
//! the labels where it is told. The match itself is the server's; nothing here decides a round.
//!
//! On the phones a person is in the voice room of the world muted and deaf: the phones have no
//! voice calls yet, and the world is only open to who is in its voice room.

use std::{
    collections::BTreeSet,
    sync::{Arc, PoisonError, Weak},
    time::{Duration, Instant},
};

use bridge_game_core::{
    avatar::{Appearance, Emote, Part},
    games::{self, CATALOG, Control, Info},
    world::{PORTALS, portal_near},
};
use bridge_net::ApiError;
use bridge_play::{
    GameUi, Held, Locale, Phase, Press, WorldCommand, WorldEvent, WorldNotice, WorldUi,
    world::{Outcome, Reason},
};
use bridge_soft3d::{Camera, Framebuffer, Meshes, view_projection};
use serde_json::{Value, json};

use crate::Trouble;
use crate::bridge::{Bridge, Inner};
use crate::views::Changed;

/// How often the world moves on: more often than the server's views come.
const TICK: Duration = Duration::from_millis(33);
/// How long the voice room and the world may take to let somebody in.
const JOIN_WAIT: Duration = Duration::from_secs(10);
/// A walk to a portal that does not get there is given up after this many new ways.
const TRIES: u8 = 3;
/// The longer side of a picture, at most; a screen scales it up.
const MAX_SIDE: u32 = 960;
const MIN_SIDE: u32 = 16;

/// How a game is played.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum GameControl {
    /// A stick to move, and a jump and an action button.
    Stick,
    /// Turning and power for a strike; the pool table also places the cue ball.
    Aim,
    /// One button: the block falls.
    Drop,
}

/// One of the ten games.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct GameInfo {
    pub id: String,
    pub title: String,
    pub min_players: u32,
    pub max_players: u32,
    pub control: GameControl,
    /// Others may look on.
    pub watchable: bool,
}

impl From<&Info> for GameInfo {
    fn from(info: &Info) -> Self {
        let players = |n: usize| u32::try_from(n).unwrap_or(u32::MAX);
        GameInfo {
            id: info.id.into(),
            title: info.title.into(),
            min_players: players(info.min_players),
            max_players: players(info.max_players),
            control: match info.control {
                Control::Stick => GameControl::Stick,
                Control::Aim => GameControl::Aim,
                Control::Drop => GameControl::Drop,
            },
            watchable: info.watchable(),
        }
    }
}

/// Where this person is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Stage {
    Out,
    /// Asked to be let into the voice room and the world.
    Entering,
    World,
    /// At a match, playing or looking on.
    Game,
}

/// Why something did not happen, or what ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum PlayNotice {
    /// This server has no world (it is off unless its operator opens it).
    NotOpen,
    Forbidden,
    /// The world or its voice room is full.
    Full,
    /// A moderator removed this person a short while ago.
    Removed,
    /// The world is open on another device of the same person.
    Replaced,
    /// The connection went; entering again is possible.
    Lost,
    Failed,
    /// The round has started, or every seat is taken.
    GameFull,
    GameFailed,
    NobodyPlays,
    /// Everybody left the match that was watched.
    WatchEnded,
    /// The way to the portal was blocked.
    TooFar,
    /// A report reached the moderators.
    Reported,
    ReportFailed,
}

/// As many others as the desktop lists in its world panel.
const OTHERS_LISTED: usize = 15;

/// What an avatar does for the others to see; nobody sees it at a game.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Gesture {
    None,
    Wave,
    Cheer,
    Dance,
    Sit,
}

impl From<Gesture> for Emote {
    fn from(g: Gesture) -> Self {
        match g {
            Gesture::None => Emote::None,
            Gesture::Wave => Emote::Wave,
            Gesture::Cheer => Emote::Cheer,
            Gesture::Dance => Emote::Dance,
            Gesture::Sit => Emote::Sit,
        }
    }
}

impl From<Emote> for Gesture {
    fn from(e: Emote) -> Self {
        match e {
            Emote::None => Gesture::None,
            Emote::Wave => Gesture::Wave,
            Emote::Cheer => Gesture::Cheer,
            Emote::Dance => Gesture::Dance,
            Emote::Sit => Gesture::Sit,
        }
    }
}

/// Why somebody in the world is reported, as the desktop offers it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum ReportWhy {
    Harassment,
    Name,
    Disruption,
    Other,
}

impl From<ReportWhy> for Reason {
    fn from(why: ReportWhy) -> Self {
        match why {
            ReportWhy::Harassment => Reason::Harassment,
            ReportWhy::Name => Reason::Name,
            ReportWhy::Disruption => Reason::Disruption,
            ReportWhy::Other => Reason::Other,
        }
    }
}

/// One thing of the avatar's look that a person chooses, as the desktop offers it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum LookPart {
    Skin,
    Hair,
    HairColor,
    Top,
    Bottom,
    Hat,
}

impl From<LookPart> for Part {
    fn from(p: LookPart) -> Self {
        match p {
            LookPart::Skin => Part::Skin,
            LookPart::Hair => Part::Hair,
            LookPart::HairColor => Part::HairColor,
            LookPart::Top => Part::Top,
            LookPart::Bottom => Part::Bottom,
            LookPart::Hat => Part::Hat,
        }
    }
}

/// A part with the choice made, counted from 1, of so many.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct LookChoice {
    pub part: LookPart,
    pub chosen: u8,
    pub of: u8,
}

const LOOK_PARTS: [LookPart; 6] = [
    LookPart::Skin,
    LookPart::Hair,
    LookPart::HairColor,
    LookPart::Top,
    LookPart::Bottom,
    LookPart::Hat,
];

/// Somebody else in the world.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct WorldPerson {
    pub user_id: String,
    pub name: String,
    /// How loud their voice is heard here, in percent: 100 close by, 0 out of earshot.
    pub heard: u8,
    /// Where it is heard from, in percent: -100 left, 100 right.
    pub side: i8,
}

impl From<WorldNotice> for PlayNotice {
    fn from(notice: WorldNotice) -> Self {
        match notice {
            WorldNotice::Full => Self::Full,
            WorldNotice::Removed => Self::Removed,
            WorldNotice::Forbidden => Self::Forbidden,
            WorldNotice::Replaced => Self::Replaced,
            WorldNotice::Lost => Self::Lost,
            WorldNotice::Failed => Self::Failed,
            WorldNotice::Reported => Self::Reported,
            WorldNotice::ReportFailed => Self::ReportFailed,
            WorldNotice::GameFull => Self::GameFull,
            WorldNotice::GameFailed => Self::GameFailed,
            WorldNotice::NobodyPlays => Self::NobodyPlays,
            WorldNotice::WatchEnded => Self::WatchEnded,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum RoundPhase {
    Lobby,
    Playing,
    Finished,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct PlayerRow {
    pub name: String,
    pub connected: bool,
    pub host: bool,
    pub you: bool,
    /// Won the last round.
    pub won: bool,
}

/// The match this person is at.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct MatchView {
    pub game: GameInfo,
    pub phase: RoundPhase,
    pub round: u64,
    pub players: Vec<PlayerRow>,
    /// This person looks on.
    pub watching: bool,
    pub watchers: u64,
    pub can_start: bool,
    /// The host may start Mini Golf on a course of the community ([`Bridge::game_courses`]).
    pub can_choose_course: bool,
    /// The community's course being played; none on the three holes every server has.
    pub course: Option<String>,
    /// Somebody who looks on can sit down now.
    pub can_join: bool,
    pub can_shoot: bool,
    pub can_place: bool,
    pub can_drop: bool,
    /// Digits do something: the Escape Room's keypad is within reach.
    pub at_keypad: bool,
    pub digits: String,
    /// Radians and 0..1, in the games that are aimed.
    pub angle: f64,
    pub power: f64,
    /// Whom the picture goes with, for somebody who looks on.
    pub follows: Option<String>,
    pub can_follow: bool,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PlayView {
    pub stage: Stage,
    pub server_id: Option<String>,
    pub channel_id: Option<String>,
    pub notice: Option<PlayNotice>,
    /// People in the world, this person included.
    pub people: u32,
    /// The game whose portal this person stands at.
    pub near: Option<GameInfo>,
    /// The game this person walks to, and whether to look on there.
    pub heading: Option<GameInfo>,
    pub watching_on_arrival: bool,
    pub playing: Option<MatchView>,
    /// What this person's avatar does now.
    pub gesture: Gesture,
    /// The others in the world, at most as many as the desktop lists.
    pub others: Vec<WorldPerson>,
    /// This person may take somebody out of the world for a while.
    pub can_remove: bool,
    /// The avatar's look as the world shows it; empty outside the world.
    pub look: Vec<LookChoice>,
}

/// A press on a game's buttons.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum GamePress {
    /// Jump, shoot or drop, depending on the game.
    Main,
    Action,
    /// Puts the cue ball down, with ball in hand.
    Place,
    Digit {
        digit: u8,
    },
    /// The last digit one higher.
    RaiseDigit,
    /// One more digit.
    NextDigit,
}

impl From<GamePress> for Press {
    fn from(press: GamePress) -> Self {
        match press {
            GamePress::Main => Press::Main,
            GamePress::Action => Press::Action,
            GamePress::Place => Press::Place,
            GamePress::Digit { digit } => Press::Digit(digit.min(9)),
            GamePress::RaiseDigit => Press::RaiseDigit,
            GamePress::NextDigit => Press::NextDigit,
        }
    }
}

/// A name and where it goes, 0..1 from the top left of the picture. Not called `Label`: the generated Swift type
/// would hide SwiftUI's `Label` in the whole iOS app.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct NameTag {
    pub text: String,
    pub x: f32,
    pub y: f32,
}

/// One picture: RGBA, row by row from the top.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
    pub labels: Vec<NameTag>,
    /// The game's own lines (score, clock, events), in the language chosen.
    pub lines: Vec<String>,
}

/// The world of one channel, as far as this phone is in it.
#[derive(Debug, Default)]
pub(crate) struct Play {
    /// Server and channel, from the moment the way in was asked for.
    pub(crate) place: Option<(String, String)>,
    entering: bool,
    world: Option<WorldUi>,
    held: Option<Held>,
    /// Walking to the portal of a game, to look on there or not, and how often a way was made.
    heading: Option<(&'static str, bool, u8)>,
    notice: Option<PlayNotice>,
    locale: Locale,
    started: Option<Instant>,
    /// What screens were told last.
    told: Option<PlayView>,
    /// Counts entries, so that an old ticker or timer stops by itself.
    generation: u64,
}

impl Play {
    fn now(&self) -> f64 {
        // `WorldUi` takes 0 as "never ticked".
        self.started
            .map_or(1.0, |at| at.elapsed().as_secs_f64() + 1.0)
    }

    fn game(&self) -> Option<&GameUi> {
        self.world.as_ref()?.game.as_ref()
    }

    fn view(&self) -> PlayView {
        let world = self.world.as_ref();
        let stage = match (self.entering, world) {
            (true, _) => Stage::Entering,
            (false, Some(world)) if world.game.is_some() => Stage::Game,
            (false, Some(_)) => Stage::World,
            (false, None) => Stage::Out,
        };
        let (server_id, channel_id) = self.place.clone().unzip();
        PlayView {
            stage,
            server_id,
            channel_id,
            notice: self.notice,
            people: world.map_or(0, |w| u32::try_from(w.count()).unwrap_or(u32::MAX)),
            near: world.and_then(WorldUi::portal).map(GameInfo::from),
            heading: self
                .heading
                .and_then(|(game, ..)| games::lookup(game))
                .map(GameInfo::from),
            watching_on_arrival: self.heading.is_some_and(|(_, watch, _)| watch),
            playing: self.game().map(match_view),
            gesture: world
                .and_then(WorldUi::own)
                .map_or(Gesture::None, |me| me.emote.into()),
            others: world
                .map(|w| {
                    let me = w.position();
                    let at: std::collections::HashMap<&str, bridge_game_core::kit::Vec2> =
                        w.drawn_others().collect();
                    w.others()
                        .take(OTHERS_LISTED)
                        .map(|a| {
                            let heard = at
                                .get(a.user_id.as_str())
                                .map(|at| bridge_play::world::heard_from(me, *at));
                            let percent = |v: f32| (v.clamp(-1., 1.) * 100.).round() as i16;
                            WorldPerson {
                                user_id: a.user_id.clone(),
                                name: a.name.clone(),
                                heard: heard.map_or(100, |h| percent(h.gain) as u8),
                                side: heard.map_or(0, |h| percent(h.pan) as i8),
                            }
                        })
                        .collect()
                })
                .unwrap_or_default(),
            can_remove: world.is_some_and(|w| w.can_remove),
            look: world
                .and_then(WorldUi::own)
                .map(|me| {
                    LOOK_PARTS
                        .iter()
                        .map(|&part| LookChoice {
                            part,
                            chosen: me.look.get(part.into()) + 1,
                            of: Part::from(part).choices(),
                        })
                        .collect()
                })
                .unwrap_or_default(),
        }
    }

    /// Out of the world, with why; `None` when this person chose to leave.
    fn out(&mut self, notice: Option<PlayNotice>) -> Option<(String, String)> {
        let place = self.place.take();
        let locale = self.locale;
        *self = Play {
            notice,
            locale,
            generation: self.generation + 1,
            ..Play::default()
        };
        place
    }
}

fn match_view(game: &GameUi) -> MatchView {
    let state = &game.state;
    let winners = state
        .result
        .as_ref()
        .map(|r| r.winners.clone())
        .unwrap_or_default();
    let players = state.players.iter().map(|p| PlayerRow {
        name: p.name.clone(),
        connected: p.connected,
        host: state.host.as_deref() == Some(&p.id),
        you: p.id == state.you,
        won: winners.contains(&p.id),
    });
    MatchView {
        game: state.info.into(),
        phase: match state.phase {
            Phase::Lobby => RoundPhase::Lobby,
            Phase::Playing => RoundPhase::Playing,
            Phase::Finished => RoundPhase::Finished,
        },
        round: state.round,
        players: players.collect(),
        watching: state.watching,
        watchers: state.watchers,
        can_start: game.can_start(),
        can_choose_course: game.can_choose_course(),
        course: game.course().map(str::to_owned),
        can_join: game.can_join(),
        can_shoot: game.can_shoot(),
        can_place: game.can_place(),
        can_drop: game.can_drop(),
        at_keypad: game.at_keypad(),
        digits: game.digits.iter().map(u8::to_string).collect(),
        angle: game.angle,
        power: game.power,
        follows: game.follows().map(str::to_owned),
        can_follow: game.can_follow(),
    }
}

/// The meshes and the buffer of the last picture, kept from one picture to the next.
#[derive(Debug, Default)]
pub(crate) struct Painter {
    meshes: Option<Meshes>,
    buffer: Option<Framebuffer>,
}

/// The size to draw for a screen of `width` × `height`, the form kept.
fn drawn_size(width: u32, height: u32) -> (u32, u32) {
    let (w, h) = (width.max(MIN_SIDE), height.max(MIN_SIDE));
    let longer = w.max(h);
    if longer <= MAX_SIDE {
        return (w, h);
    }
    let scale = |v: u32| (u64::from(v) * u64::from(MAX_SIDE) / u64::from(longer)) as u32;
    (scale(w).max(MIN_SIDE), scale(h).max(MIN_SIDE))
}

impl Painter {
    fn paint(
        &mut self,
        scene: &bridge_game_core::scene::Scene,
        labels: &[(String, [f64; 3])],
        size: (u32, u32),
    ) -> (Vec<u8>, Vec<NameTag>) {
        let meshes = self.meshes.get_or_insert_with(|| Meshes::new(12, 14));
        let fits = self
            .buffer
            .as_ref()
            .is_some_and(|b| (b.width, b.height) == size);
        if !fits {
            self.buffer = Some(Framebuffer::new(size.0, size.1));
        }
        let buffer = self.buffer.as_mut().expect("made above");
        let camera = Camera::default();
        buffer.render(scene, &camera, meshes);
        let m = view_projection(scene, &camera, size.0 as f32 / size.1 as f32);
        let placed = labels.iter().filter_map(|(text, p)| {
            let p = p.map(|v| v as f32);
            let row = |r: usize| m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r];
            let w = row(3);
            let (x, y) = (0.5 + row(0) / w / 2.0, 0.5 - row(1) / w / 2.0);
            let inside = w > 0.1 && (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y);
            inside.then(|| NameTag {
                text: text.clone(),
                x,
                y,
            })
        });
        (buffer.rgba.clone(), placed.collect())
    }
}

/// What a refusal of the way in means.
fn refused_entry(code: &str) -> PlayNotice {
    match code {
        "FULL" => PlayNotice::Full,
        "REMOVED" => PlayNotice::Removed,
        "FORBIDDEN" => PlayNotice::Forbidden,
        _ => PlayNotice::Failed,
    }
}

impl Inner {
    /// Tells the screens when what they show of the world changed.
    pub(crate) fn tell_play(&self) {
        let view = self.state().play.view();
        let mut state = self.state();
        if state.play.told.as_ref() == Some(&view) {
            return;
        }
        state.play.told = Some(view);
        drop(state);
        self.tell(Changed::Play);
    }

    /// A `world:*` message of the server.
    pub(crate) fn world_event(self: &Arc<Self>, event: &str, payload: &Value) {
        let Some((channel, event)) = WorldEvent::from_json(event, payload) else {
            // A refusal of the way in names no position and may not parse as a step; read it alone.
            self.entry_refused(event, payload);
            return;
        };
        let mut state = self.state();
        let play = &mut state.play;
        if play.place.as_ref().map(|(_, c)| c.as_str()) != Some(channel.as_str()) {
            return;
        }
        let mut leave = None;
        match (event, play.world.as_mut()) {
            (
                WorldEvent::State {
                    you,
                    revision,
                    can_remove,
                    avatars,
                    room,
                },
                None,
            ) if play.entering => {
                play.world = WorldUi::new(channel, you, revision, can_remove, avatars, room);
                play.entering = false;
                if play.world.is_none() {
                    leave = Some(play.out(Some(PlayNotice::Failed)));
                }
            }
            (WorldEvent::Refused { op, code, .. }, None) if op == "join" => {
                leave = Some(play.out(Some(refused_entry(&code))));
            }
            (event, Some(world)) => {
                let too_far = matches!(&event, WorldEvent::Refused { op, code, .. }
                    if matches!(op.as_str(), "portal" | "game-watch") && code == "TOO_FAR");
                let at_game = matches!(event, WorldEvent::Game(_));
                if let Outcome::Out(notice) = world.apply(event) {
                    leave = Some(play.out(notice.map(PlayNotice::from)));
                } else {
                    if at_game || too_far {
                        play.heading = None;
                    }
                    if let Some(notice) = world.notice.take() {
                        play.notice = Some(if too_far {
                            PlayNotice::TooFar
                        } else {
                            notice.into()
                        });
                    }
                }
            }
            _ => {}
        }
        drop(state);
        if let Some(Some(place)) = leave {
            self.leave_voice(place);
        }
        self.tell_play();
    }

    fn entry_refused(self: &Arc<Self>, event: &str, payload: &Value) {
        let text = |key| payload.get(key).and_then(Value::as_str);
        if event != "world:refused" || text("op") != Some("join") {
            return;
        }
        let mut state = self.state();
        let ours = state.play.place.as_ref().map(|(_, c)| c.as_str()) == text("channelId");
        if !ours || !state.play.entering {
            return;
        }
        let place = state
            .play
            .out(Some(refused_entry(text("code").unwrap_or(""))));
        drop(state);
        if let Some(place) = place {
            self.leave_voice(place);
        }
        self.tell_play();
    }

    /// The connection went or came back: the server forgot the world with the old socket.
    pub(crate) fn play_lost(self: &Arc<Self>) {
        let mut state = self.state();
        if state.play.place.is_none() {
            return;
        }
        state.play.out(Some(PlayNotice::Lost));
        drop(state);
        self.tell_play();
    }

    fn leave_voice(self: &Arc<Self>, (server_id, channel_id): (String, String)) {
        if self.call_channel().as_deref() == Some(channel_id.as_str()) {
            // The call is in this room still (`call.rs`).
            return;
        }
        let Ok(rt) = self.live() else { return };
        crate::spawn(async move {
            let payload = json!({ "channelId": channel_id, "serverId": server_id });
            let _ = rt.emit("voice:leave", payload).await;
        });
    }

    fn send_world(self: &Arc<Self>, command: WorldCommand) {
        let channel = self
            .state()
            .play
            .world
            .as_ref()
            .map(|w| w.channel_id.clone());
        let (Some(channel), Ok(rt)) = (channel, self.live()) else {
            return;
        };
        let (event, payload) = command.wire(&channel);
        crate::spawn(async move {
            let _ = rt.emit(event, payload).await;
        });
    }

    /// One step of the world: walking, the portal at the end of a walk, a game's input.
    fn step(self: &Arc<Self>) -> Vec<WorldCommand> {
        let mut state = self.state();
        let play = &mut state.play;
        let now = play.now();
        let held = play.held.unwrap_or(STILL);
        let mut heading = play.heading;
        let Some(world) = play.world.as_mut() else {
            return vec![];
        };
        let mut commands = vec![];
        if let Some((game, watch, tries)) = &mut heading {
            let arrived = world
                .own()
                .and_then(|me| portal_near(me.at))
                .is_some_and(|p| p.game == *game);
            if world.game.is_some() {
                heading = None;
            } else if arrived {
                commands.push(if *watch {
                    WorldCommand::Watch(game)
                } else {
                    WorldCommand::Portal(game)
                });
                heading = None;
            } else if world.walks_to().is_none() && world.position().dist(portal_at(game)) < 0.5 {
                // There on this side, not yet on the server's: wait for its answer.
            } else if world.walks_to().is_none() {
                if *tries >= TRIES {
                    heading = None;
                    play.notice = Some(PlayNotice::TooFar);
                } else {
                    *tries += 1;
                    world.walk_to(portal_at(game));
                }
            }
        }
        let held = if heading.is_some() { STILL } else { held };
        commands.extend(world.step(now, held));
        play.heading = heading;
        commands
    }
}

const STILL: Held = Held {
    dir: bridge_game_core::kit::Vec2 { x: 0.0, z: 0.0 },
    jump: false,
    action: false,
};

fn portal_at(game: &str) -> bridge_game_core::kit::Vec2 {
    let portal = PORTALS.iter().find(|p| p.game == game);
    portal.map_or(bridge_game_core::kit::Vec2::ZERO, |p| {
        bridge_game_core::kit::Vec2::new(p.x, p.z)
    })
}

/// Moves the world on until this entry ends.
async fn run(inner: Weak<Inner>, generation: u64) {
    let mut every = tokio::time::interval(TICK);
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        every.tick().await;
        let Some(inner) = inner.upgrade() else { return };
        let gone = {
            let state = inner.state();
            state.play.generation != generation || state.play.place.is_none()
        };
        if gone {
            return;
        }
        for command in inner.step() {
            inner.send_world(command);
        }
        inner.tell_play();
    }
}

/// The world is not open when no answer came while the way in was asked for.
async fn give_up(inner: Weak<Inner>, generation: u64) {
    tokio::time::sleep(JOIN_WAIT).await;
    let Some(inner) = inner.upgrade() else { return };
    let mut state = inner.state();
    if state.play.generation != generation || !state.play.entering {
        return;
    }
    let place = state.play.out(Some(PlayNotice::NotOpen));
    drop(state);
    if let Some(place) = place {
        inner.leave_voice(place);
    }
    inner.tell_play();
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The ten games, in the order of the catalogue.
    pub fn game_catalog(&self) -> Vec<GameInfo> {
        CATALOG.iter().map(GameInfo::from).collect()
    }

    /// The language of the games' lines: a tag such as `tr` or `pt-BR`; English for any other.
    pub fn set_play_language(&self, tag: String) {
        self.inner().state().play.locale = Locale::from_tag(&tag);
    }

    pub fn play(&self) -> PlayView {
        self.inner().state().play.view()
    }

    /// Goes into the world of a voice channel: its voice room first (muted and deaf), then the world.
    pub async fn enter_world(&self, server_id: String, channel_id: String) -> Result<(), Trouble> {
        let inner = self.inner_arc().clone();
        let rt = inner.live()?;
        self.leave_world();
        if inner.call_channel().is_some_and(|call| call != channel_id) {
            // One room at a time: the call of another channel ends.
            inner.end_call(None);
        }
        let generation = {
            let mut state = inner.state();
            let play = &mut state.play;
            play.generation += 1;
            play.place = Some((server_id.clone(), channel_id.clone()));
            play.entering = true;
            play.notice = None;
            play.started = Some(Instant::now());
            play.generation
        };
        inner.tell_play();
        let room = json!({ "channelId": channel_id, "serverId": server_id });
        let joined = rt
            .request("voice:join", room, "voice:joined", JOIN_WAIT)
            .await;
        if let Err(error) = joined {
            let notice = match &error {
                ApiError::Refused { payload, .. } => {
                    match payload.get("code").and_then(Value::as_str) {
                        Some("FULL") => PlayNotice::Full,
                        _ => PlayNotice::Forbidden,
                    }
                }
                _ => PlayNotice::Failed,
            };
            let mut state = inner.state();
            if state.play.generation == generation {
                state.play.out(Some(notice));
            }
            drop(state);
            inner.tell_play();
            return match error {
                ApiError::Refused { .. } => Ok(()),
                other => Err(inner.heard::<()>(Err(other)).unwrap_err()),
            };
        }
        if inner.state().play.generation != generation {
            return Ok(());
        }
        let quiet = json!({
            "channelId": channel_id, "muted": true, "deafened": true, "screensharing": false, "video": false,
        });
        let _ = rt.emit("voice:state-update", quiet).await;
        let (event, payload) = WorldCommand::Join(Appearance::default()).wire(&channel_id);
        if let Err(error) = rt.emit(event, payload).await {
            let mut state = inner.state();
            let place = state.play.out(Some(PlayNotice::Failed));
            drop(state);
            if let Some(place) = place {
                inner.leave_voice(place);
            }
            inner.tell_play();
            return Err(inner.heard::<()>(Err(error)).unwrap_err());
        }
        crate::spawn(run(Arc::downgrade(&inner), generation));
        crate::spawn(give_up(Arc::downgrade(&inner), generation));
        Ok(())
    }

    /// Leaves the world and its voice room.
    pub fn leave_world(&self) {
        self.inner_arc().leave_world();
    }

    /// Walks to the portal of `game` and goes in, or looks on there.
    pub fn go_to_game(&self, game: String, watch: bool) {
        let inner = self.inner_arc();
        let Some(info) = games::lookup(&game) else {
            return;
        };
        let mut state = inner.state();
        let play = &mut state.play;
        let Some(world) = play.world.as_mut() else {
            return;
        };
        if world.game.is_some() {
            return;
        }
        play.notice = None;
        world.walk_to(portal_at(info.id));
        play.heading = Some((info.id, watch && info.watchable(), 0));
        drop(state);
        inner.tell_play();
    }

    /// For the others to see; nobody sees it at a game, so it is not sent there.
    pub fn gesture(&self, gesture: Gesture) {
        let inner = self.inner_arc();
        let in_world = inner
            .state()
            .play
            .world
            .as_ref()
            .is_some_and(|w| w.game.is_none());
        if in_world {
            inner.send_world(WorldCommand::Emote(gesture.into()));
        }
    }

    /// The next choice of one part of the look; the server keeps it for the account, so every device shows it.
    pub fn change_look(&self, part: LookPart) {
        let inner = self.inner_arc();
        let look = {
            let state = inner.state();
            let Some(world) = state.play.world.as_ref().filter(|w| w.game.is_none()) else {
                return;
            };
            let Some(me) = world.own() else {
                return;
            };
            let mut look = me.look;
            look.cycle(part.into(), true);
            look
        };
        inner.send_world(WorldCommand::Look(look));
    }

    /// Tells the moderators about somebody here; the answer comes as a notice.
    pub fn report_in_world(&self, user_id: String, why: ReportWhy) {
        let inner = self.inner_arc();
        if inner.state().play.world.is_some() {
            inner.send_world(WorldCommand::Report {
                user_id,
                reason: why.into(),
            });
        }
    }

    /// Takes somebody out of the world for a while; the server decides whether this person may.
    pub fn remove_from_world(&self, user_id: String) {
        let inner = self.inner_arc();
        let may = inner
            .state()
            .play
            .world
            .as_ref()
            .is_some_and(|w| w.can_remove);
        if may {
            inner.send_world(WorldCommand::Remove { user_id });
        }
    }

    /// Somebody who looks on sits down.
    pub fn join_match(&self) {
        let inner = self.inner_arc();
        let game = inner.state().play.game().map(|g| g.state.info.id);
        if let Some(game) = game {
            inner.send_world(WorldCommand::Portal(game));
        }
    }

    pub fn start_round(&self) {
        let inner = self.inner_arc();
        let may = inner.state().play.game().is_some_and(GameUi::can_start);
        if may {
            inner.send_world(WorldCommand::GameStart);
        }
    }

    /// Starts Mini Golf on a course of the community (`course_id` from [`Bridge::game_courses`]), or on the three
    /// holes every server has (`None`); the next rounds keep it. A course the server no longer has is refused.
    pub fn start_round_on(&self, course_id: Option<String>) {
        let inner = self.inner_arc();
        let may = inner
            .state()
            .play
            .game()
            .is_some_and(GameUi::can_choose_course);
        if may {
            inner.send_world(WorldCommand::GameStartOn { course: course_id });
        }
    }

    /// Leaves the match, back into the world.
    pub fn leave_game(&self) {
        let inner = self.inner_arc();
        if inner.state().play.game().is_some() {
            inner.send_world(WorldCommand::GameLeave);
        }
    }

    /// What is held now: a stick (right is +x, down +z, length up to 1), jump and action.
    pub fn hold(&self, x: f64, z: f64, jump: bool, action: bool) {
        let finite = |v: f64| {
            if v.is_finite() {
                v.clamp(-1.0, 1.0)
            } else {
                0.0
            }
        };
        let dir = bridge_game_core::kit::Vec2::new(finite(x), finite(z)).clamp_len(1.0);
        let mut state = self.inner().state();
        state.play.held = Some(Held { dir, jump, action });
        if dir.len() > 0.0 {
            // Walking by hand ends a walk to a portal.
            state.play.heading = None;
        }
    }

    pub fn press(&self, press: GamePress) {
        let inner = self.inner_arc();
        let mut state = inner.state();
        if let Some(game) = state.play.world.as_mut().and_then(|w| w.game.as_mut()) {
            game.press(press.into());
        }
        drop(state);
        inner.tell_play();
    }

    /// For somebody who looks on: the picture goes with the next player.
    pub fn follow_next(&self) {
        let inner = self.inner_arc();
        if let Some(game) = inner
            .state()
            .play
            .world
            .as_mut()
            .and_then(|w| w.game.as_mut())
        {
            game.follow_next();
        }
        inner.tell_play();
    }

    /// The world or the match as it looks now, drawn for a screen of `width` × `height` points (at
    /// most 960 on the longer side). With `calm` nobody hops or sways. `None` outside the world.
    pub fn picture(&self, width: u32, height: u32, calm: bool) -> Option<Frame> {
        let inner = self.inner();
        let (scene, labels, lines) = {
            let state = inner.state();
            let world = state.play.world.as_ref()?;
            let lines = world
                .game
                .as_ref()
                .map(|g| g.hud(state.play.locale))
                .unwrap_or_default();
            (
                world.scene(&BTreeSet::new(), calm),
                world.labels(&BTreeSet::new()),
                lines,
            )
        };
        let size = drawn_size(width, height);
        let mut painter = inner.painter.lock().unwrap_or_else(PoisonError::into_inner);
        let (rgba, labels) = painter.paint(&scene, &labels, size);
        Some(Frame {
            width: size.0,
            height: size.1,
            rgba,
            labels,
            lines,
        })
    }
}

impl Inner {
    /// Where the others in the world of `channel` are heard from, by user; `None` when this phone is not in it.
    pub(crate) fn heard_in_world(
        &self,
        channel: &str,
    ) -> Option<std::collections::HashMap<String, bridge_play::world::Heard>> {
        let state = self.state();
        if state.play.place.as_ref()?.1 != channel {
            return None;
        }
        let world = state.play.world.as_ref()?;
        let me = world.position();
        let heard = world
            .drawn_others()
            .map(|(id, at)| (id.to_owned(), bridge_play::world::heard_from(me, at)));
        Some(heard.collect())
    }

    /// Leaves the world and its voice room.
    pub(crate) fn leave_world(self: &Arc<Self>) {
        let inner = self;
        let mut state = inner.state();

        let in_world = state.play.world.is_some();
        let channel = state.play.place.as_ref().map(|(_, c)| c.clone());
        let place = state.play.out(None);
        drop(state);
        if let (true, Some(channel), Ok(rt)) = (in_world, channel, inner.live()) {
            let (event, payload) = WorldCommand::Leave.wire(&channel);
            crate::spawn(async move {
                let _ = rt.emit(event, payload).await;
            });
        }
        if let Some(place) = place {
            inner.leave_voice(place);
        }
        inner.tell_play();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_picture_keeps_its_form_and_is_never_too_large_or_empty() {
        assert_eq!(drawn_size(640, 360), (640, 360));
        assert_eq!(drawn_size(1920, 1080), (960, 540));
        assert_eq!(drawn_size(1080, 2340), (443, 960));
        assert_eq!(drawn_size(0, 0), (MIN_SIDE, MIN_SIDE));
        assert_eq!(drawn_size(100_000, 1), (960, MIN_SIDE));
    }

    #[test]
    fn the_catalogue_is_the_shared_one() {
        let all: Vec<GameInfo> = CATALOG.iter().map(GameInfo::from).collect();
        assert_eq!(all.len(), 10);
        assert_eq!(all[0].id, "mini-golf");
        assert_eq!(all[0].control, GameControl::Aim);
        assert_eq!(all[2].control, GameControl::Drop);
        let hide = all.iter().find(|g| g.id == "hide-and-seek").unwrap();
        assert!(!hide.watchable && hide.min_players == 3);
        for game in &all {
            assert!(
                PORTALS.iter().any(|p| p.game == game.id),
                "{} has a portal",
                game.id
            );
        }
    }

    #[test]
    fn presses_keep_digits_to_one_place() {
        assert_eq!(Press::from(GamePress::Digit { digit: 42 }), Press::Digit(9));
        assert_eq!(Press::from(GamePress::Main), Press::Main);
    }

    #[test]
    fn the_painter_draws_the_world_and_places_names_over_people() {
        use bridge_game_core::{avatar::Pose, kit::Vec2, world};
        let mut painter = Painter::default();
        let person = (Pose::default(), Appearance::default(), false);
        let scene = world::scene(Vec2::new(0.0, 0.0), &[person]);
        let empty = world::scene(Vec2::new(0.0, 0.0), &[]);
        let labels = vec![
            ("Ayşe".to_owned(), [0.0, 2.55, 0.0]),
            ("behind".to_owned(), [0.0, 0.0, 300.0]),
        ];
        let (with, placed) = painter.paint(&scene, &labels, (320, 180));
        assert_eq!(with.len(), 320 * 180 * 4);
        let [NameTag { text, x, y }] = &placed[..] else {
            panic!("{placed:?}")
        };
        assert_eq!(text, "Ayşe");
        assert!((x - 0.5).abs() < 0.02 && (0.1..0.5).contains(y), "{x} {y}");
        let (without, _) = painter.paint(&empty, &[], (320, 180));
        let changed = with
            .chunks(4)
            .zip(without.chunks(4))
            .filter(|(a, b)| a != b)
            .count();
        assert!(changed > 50, "the person is drawn: {changed}");
        let (bigger, _) = painter.paint(&scene, &[], (640, 360));
        assert_eq!(bigger.len(), 640 * 360 * 4);
    }
}
