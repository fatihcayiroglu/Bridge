//! The panel of the 3D social world: the picture, walking, the avatar editor and what can be done
//! about other people.
//!
//! As with Controller Pass, the panel and the accessibility tree are built from the same [`items`]
//! and [`lines`].

use std::{path::PathBuf, sync::Arc, time::Duration};

use bridge_game_core::{
    avatar::{Appearance, Emote, Part},
    games::Control,
    kit::Vec2,
    world::{District, PORTALS, WORLD},
};
use gpui::{
    Context, Div, KeyDownEvent, KeyUpEvent, ObjectFit, RenderImage, Rgba, Task, Window, div, img,
    prelude::*, px, relative,
};

use crate::theme;
use crate::{
    a11y,
    appearance::{self, Pick},
    control::Person,
    control_ui::{Tone, who},
    i18n::{self, Locale, Msg},
    icons::Icon,
    kit,
    state::AppState,
    ui::ClientView,
    world::{
        AvatarState, Reason, Voices, WorldCommand, WorldNotice,
        controls::{Ask, Controls, Does, words},
        game::{GameUi, Phase, Press},
        look_from_json, look_json,
        pad::{Pads, Tap},
        render::{Frame, HEIGHT, Renderer, WIDTH},
    },
};

/// Key context of the picture: letters walk instead of triggering shortcuts.
pub const CTX_WORLD: &str = "World";
const LEAVE_KEY: &str = "Tab";
const FRAME_EVERY: Duration = Duration::from_millis(33);
/// To spare the battery or a busy processor.
const FRAME_SPARING: Duration = Duration::from_millis(66);

#[derive(Debug, Clone, PartialEq)]
pub enum Act {
    Enter,
    Leave,
    Send(WorldCommand),
    Edit,
    Results,
    /// Opens or closes the map.
    Map,
    /// Walks there; the map is done then.
    Go(Vec2),
    Change(Part),
    Select(String),
    /// Hides or shows this person, on this computer only.
    Hide(String),
    /// The same as its key on the picture of a game.
    Press(Press),
    /// The picture of a game that is watched goes with the next player.
    Follow,
    /// Opens or closes the list of keys and buttons.
    Controls,
    /// The next key or button that is pressed is this one from now on.
    Ask(Ask),
    /// All keys and buttons as they were at first.
    Usual,
    /// People are heard from where they stand, or all alike.
    Near,
    /// Opens or closes the game courses the host may choose from.
    Courses,
}

/// One button. `slot` names its focus handle and accessibility node.
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub slot: usize,
    pub label: String,
    pub act: Act,
    pub tone: Tone,
}

const DOOR: usize = 0;
const EMOTE: usize = 1;
const EDIT: usize = 5;
const PART: usize = 6;
const PERSON: usize = PART + Part::ALL.len();
/// A world holds 16 people, this one included.
const MAX_OTHERS: usize = 15;
const ABOUT: usize = PERSON + MAX_OTHERS;
const GAME: usize = ABOUT + 2 + Reason::ALL.len();
/// Focus handles needed.
const RESULTS: usize = GAME + 5;
const MAP: usize = RESULTS + 1;
const PLACES: usize = MAP + 1;
const CONTROLS: usize = PLACES + District::ALL.len() + PORTALS.len();
const CHOICE: usize = CONTROLS + 1;
const NEAR: usize = CHOICE + Ask::COUNT + 1;
/// Reserve a focus slot for every community course allowed by GameCourseRepository.
const COURSES: usize = NEAR + 1;
const COURSES_SHOWN: usize = 25;
const COURSE: usize = COURSES + 1;
pub const SLOTS: usize = COURSE + 1 + COURSES_SHOWN;
/// The map in pixels, both ways.
const MAP_SIDE: f32 = 256.;
/// How many of the ranking are shown.
const RANKED: usize = 10;

fn whose(avatar: &AvatarState) -> String {
    who(&Person {
        id: avatar.user_id.clone(),
        name: avatar.name.clone(),
    })
}

pub fn items(l: Locale, state: &AppState) -> Vec<Item> {
    let tx = |msg| i18n::text(l, msg).to_owned();
    let mut items = Vec::new();
    let mut add = |slot, label, act, tone| {
        items.push(Item {
            slot,
            label,
            act,
            tone,
        });
    };
    let Some(world) = &state.world else {
        if state.world_offered() && !state.world_joining {
            add(DOOR, tx(Msg::WorldEnter), Act::Enter, Tone::Plain);
        }
        return items;
    };
    add(DOOR, tx(Msg::WorldLeave), Act::Leave, Tone::Plain);

    if let Some(game) = &world.game {
        if game.can_shoot() {
            let shoot = Act::Press(Press::Main);
            add(GAME, tx(Msg::WorldShoot), shoot, Tone::Plain);
        }
        if game.can_drop() {
            let drop = Act::Press(Press::Main);
            add(GAME + 1, tx(Msg::WorldDrop), drop, Tone::Plain);
        }
        if game.can_place() {
            let key = state.world_controls.key_name(Does::Place, space(l));
            let label = i18n::textf(l, Msg::WorldPlace, &[("key", &key)]);
            add(GAME + 2, label, Act::Press(Press::Place), Tone::Plain);
        }
        if game.can_start() {
            let label = match game.state.phase {
                Phase::Finished => Msg::WorldGameAgain,
                _ => Msg::WorldGameStart,
            };
            let start = Act::Send(WorldCommand::GameStart);
            add(GAME + 3, tx(label), start, Tone::Plain);
        }
        if game.can_choose_course() {
            // Mini Golf lists each course with its holes and par; the other games by name, beside their own.
            let named = game.state.info.id != "mini-golf";
            let open = world
                .courses
                .as_ref()
                .filter(|c| c.game_id == game.state.info.id);
            let tone = if open.is_some() {
                Tone::Chosen
            } else {
                Tone::Plain
            };
            let label = match open {
                Some(c) if c.failed => Msg::WorldCoursesFailed,
                _ => Msg::WorldCourseChoose,
            };
            add(COURSES, tx(label), Act::Courses, tone);
            if let Some(list) = open.and_then(|c| c.list.as_ref()) {
                let plain = Act::Send(WorldCommand::GameStartOn { course: None });
                let built_in = if named {
                    game.state.info.title.to_owned()
                } else {
                    tx(Msg::WorldCoursePlain)
                };
                add(COURSE, built_in, plain, Tone::Plain);
                for (i, course) in list.iter().take(COURSES_SHOWN).enumerate() {
                    let (holes, par) = (course.holes.to_string(), course.pars.to_string());
                    let words = [
                        ("name", course.name.as_str()),
                        ("holes", holes.as_str()),
                        ("par", par.as_str()),
                    ];
                    let label = if named {
                        course.name.clone()
                    } else {
                        i18n::textf(l, Msg::WorldCourseRow, &words)
                    };
                    let on = Act::Send(WorldCommand::GameStartOn {
                        course: Some(course.id.clone()),
                    });
                    add(COURSE + 1 + i, label, on, Tone::Plain);
                }
            }
        }
        if game.can_follow() {
            add(GAME, tx(Msg::WorldFollowNext), Act::Follow, Tone::Plain);
        }
        if game.can_join() {
            let play = Act::Send(WorldCommand::Portal(game.state.info.id));
            add(GAME + 3, tx(Msg::WorldPlayAlong), play, Tone::Plain);
        }
        let leave = if game.state.watching {
            Msg::WorldWatchStop
        } else {
            Msg::WorldGameLeave
        };
        let out = Act::Send(WorldCommand::GameLeave);
        add(GAME + 4, tx(leave), out, Tone::Plain);
    } else if let Some(info) = world.portal() {
        let label = i18n::textf(l, Msg::WorldPlay, &[("game", info.title)]);
        let play = Act::Send(WorldCommand::Portal(info.id));
        add(GAME, label, play, Tone::Plain);
        if info.watchable() {
            let watch = Act::Send(WorldCommand::Watch(info.id));
            add(GAME + 1, tx(Msg::WorldWatch), watch, Tone::Plain);
        }
    }

    let sitting = world.own().is_some_and(|me| me.emote == Emote::Sit);
    let sit = if sitting {
        (Msg::WorldStand, Emote::None)
    } else {
        (Msg::WorldSit, Emote::Sit)
    };
    let emotes = [
        (Msg::WorldWave, Emote::Wave),
        (Msg::WorldCheer, Emote::Cheer),
        (Msg::WorldDance, Emote::Dance),
        sit,
    ];
    // At a game nobody sees them.
    let emotes = emotes.into_iter().filter(|_| world.game.is_none());
    for (i, (msg, emote)) in emotes.enumerate() {
        let act = Act::Send(WorldCommand::Emote(emote));
        add(EMOTE + i, tx(msg), act, Tone::Plain);
    }

    if world.game.is_some() {
        // The avatar is not in the picture now.
    } else if world.editing {
        add(EDIT, tx(Msg::WorldLookDone), Act::Edit, Tone::Chosen);
        for (i, part) in Part::ALL.into_iter().enumerate() {
            let msg = match part {
                Part::Skin => Msg::WorldPartSkin,
                Part::Hair => Msg::WorldPartHair,
                Part::HairColor => Msg::WorldPartHairColor,
                Part::Top => Msg::WorldPartTop,
                Part::Bottom => Msg::WorldPartBottom,
                Part::Hat => Msg::WorldPartHat,
            };
            let n = (state.world_look.get(part) + 1).to_string();
            let max = part.choices().to_string();
            let label = i18n::textf(l, msg, &[("n", &n), ("max", &max)]);
            add(PART + i, label, Act::Change(part), Tone::Plain);
        }
    } else {
        add(EDIT, tx(Msg::WorldLook), Act::Edit, Tone::Plain);
    }

    let tone = if world.results.is_some() {
        Tone::Chosen
    } else {
        Tone::Plain
    };
    add(RESULTS, tx(Msg::GamesResults), Act::Results, tone);

    // At a game the avatar waits at the portal.
    if world.game.is_none() {
        let tone = if world.map { Tone::Chosen } else { Tone::Plain };
        add(MAP, tx(Msg::WorldMap), Act::Map, tone);
    }
    if world.map && world.game.is_none() {
        let goes = world.walks_to();
        for (i, (name, at)) in places(l).into_iter().enumerate() {
            let tone = if goes == Some(at) {
                Tone::Chosen
            } else {
                Tone::Plain
            };
            let label = i18n::textf(l, Msg::WorldWalkTo, &[("place", &name)]);
            add(PLACES + i, label, Act::Go(at), tone);
        }
    }

    let tone = if state.world_near {
        Tone::Chosen
    } else {
        Tone::Plain
    };
    add(NEAR, tx(Msg::WorldNear), Act::Near, tone);

    let tone = if world.controls {
        Tone::Chosen
    } else {
        Tone::Plain
    };
    add(CONTROLS, tx(Msg::WorldControls), Act::Controls, tone);
    if world.controls {
        // A button can only be chosen by pressing it.
        let offered = |ask: &Ask| world.padded || matches!(ask, Ask::Key(_));
        for (i, ask) in Ask::all().enumerate().filter(|(_, ask)| offered(ask)) {
            let what = i18n::text(l, words(ask.does()));
            let now = state.world_controls.name(ask, space(l));
            let asked = world.asks == Some(ask);
            let msg = match ask {
                Ask::Key(_) if asked => Msg::WorldPressKey,
                Ask::Pad(_) if asked => Msg::WorldPressButton,
                Ask::Key(_) => Msg::WorldKeyFor,
                Ask::Pad(_) => Msg::WorldButtonFor,
            };
            let label = i18n::textf(l, msg, &[("what", what), ("key", &now)]);
            let tone = if asked { Tone::Chosen } else { Tone::Plain };
            add(CHOICE + i, label, Act::Ask(ask), tone);
        }
        if state.world_controls != Controls::default() {
            let label = tx(Msg::WorldControlsUsual);
            add(CHOICE + Ask::COUNT, label, Act::Usual, Tone::Plain);
        }
    }

    for (i, avatar) in world.others().take(MAX_OTHERS).enumerate() {
        let id = &avatar.user_id;
        let chosen = world.selected.as_ref() == Some(id);
        let tone = if chosen { Tone::Chosen } else { Tone::Plain };
        let select = Act::Select(id.clone());
        add(PERSON + i, whose(avatar), select, tone);
        if !chosen {
            continue;
        }
        let name = |msg| i18n::textf(l, msg, &[("name", &whose(avatar))]);
        let hide = if state.world_hidden.contains(id) {
            Msg::WorldShow
        } else {
            Msg::WorldHide
        };
        add(ABOUT, name(hide), Act::Hide(id.clone()), Tone::Plain);
        if world.can_remove {
            let user_id = id.clone();
            let remove = Act::Send(WorldCommand::Remove { user_id });
            add(ABOUT + 1, name(Msg::WorldRemove), remove, Tone::Danger);
        }
        for (i, reason) in Reason::ALL.into_iter().enumerate() {
            let msg = match reason {
                Reason::Harassment => Msg::WorldReportHarassment,
                Reason::Name => Msg::WorldReportName,
                Reason::Disruption => Msg::WorldReportDisruption,
                Reason::Other => Msg::WorldReportOther,
            };
            let user_id = id.clone();
            let report = Act::Send(WorldCommand::Report { user_id, reason });
            add(ABOUT + 2 + i, tx(msg), report, Tone::Plain);
        }
    }
    items.sort_by_key(|i| i.slot);
    items
}

fn space(l: Locale) -> &'static str {
    i18n::text(l, Msg::KeySpace)
}

fn district(of: District) -> Msg {
    match of {
        District::Plaza => Msg::WorldPlaza,
        District::Park => Msg::WorldPark,
        District::Arcade => Msg::WorldArcade,
        District::Festival => Msg::WorldFestival,
    }
}

/// Where the map leads: the middle of every district, and the games.
fn places(l: Locale) -> Vec<(String, Vec2)> {
    let middles = District::ALL.into_iter().map(|d| {
        let b = d.bounds();
        let middle = Vec2::new((b.min_x + b.max_x) / 2.0, (b.min_z + b.max_z) / 2.0);
        (i18n::text(l, district(d)).to_owned(), middle)
    });
    let games = PORTALS.iter().filter_map(|p| {
        let info = bridge_game_core::games::lookup(p.game)?;
        Some((info.title.to_owned(), Vec2::new(p.x, p.z)))
    });
    middles.chain(games).collect()
}

/// What the panel says: where this person is, how many are here, and what happened last.
pub fn lines(l: Locale, state: &AppState) -> Vec<String> {
    let tx = |msg| i18n::text(l, msg).to_owned();
    let mut lines = Vec::new();
    if let Some(game) = state.world.as_ref().and_then(|w| w.game.as_ref()) {
        lines.extend(game_lines(l, game));
    } else if let Some(world) = &state.world {
        lines.push(tx(district(world.district())));
        let n = world.count().to_string();
        lines.push(i18n::textf(l, Msg::WorldPeople, &[("n", &n)]));
    } else if state.world_joining {
        lines.push(tx(Msg::WorldEntering));
    }
    // The event of this voice channel is held here (D10-09-08).
    if let Some(event) = state.event_here(crate::ui::now_ms() as i64) {
        lines.push(event_line(l, &event));
    }
    let notice = state.world.as_ref().and_then(|w| w.notice);
    if let Some(notice) = notice.or(state.world_notice) {
        lines.push(tx(match notice {
            WorldNotice::Full => Msg::WorldErrFull,
            WorldNotice::Removed => Msg::WorldErrRemoved,
            WorldNotice::Forbidden => Msg::WorldErrForbidden,
            WorldNotice::Replaced => Msg::WorldErrReplaced,
            WorldNotice::Lost => Msg::WorldErrLost,
            WorldNotice::Failed => Msg::WorldErrFailed,
            WorldNotice::Reported => Msg::WorldReported,
            WorldNotice::ReportFailed => Msg::WorldErrReport,
            WorldNotice::GameFull => Msg::WorldErrGameFull,
            WorldNotice::GameFailed => Msg::WorldErrGame,
            WorldNotice::NobodyPlays => Msg::WorldNobodyPlays,
            WorldNotice::WatchEnded => Msg::WorldWatchEnded,
        }));
    }
    lines
}

/// The event of the channel whose world is open: under way, or when it begins.
pub fn event_line(l: Locale, event: &crate::social::EventHere) -> String {
    if event.now {
        return i18n::textf(l, Msg::WorldEventNow, &[("title", &event.title)]);
    }
    let time = crate::ui::date_of(event.starts);
    i18n::textf(
        l,
        Msg::WorldEventSoon,
        &[("time", &time), ("title", &event.title)],
    )
}

/// How the games ended, as far as it is looked at.
pub fn results(l: Locale, open: Option<&crate::world::Results>) -> Vec<String> {
    let Some(open) = open else {
        return vec![];
    };
    let tx = |msg| i18n::text(l, msg).to_owned();
    let mut lines = Vec::new();
    if open.failed {
        lines.push(tx(Msg::GamesResultsFailed));
    }
    let Some(shown) = &open.shown else {
        if !open.failed {
            lines.push(tx(Msg::Loading));
        }
        return lines;
    };
    lines.push(tx(Msg::GamesRanking));
    if shown.standings.is_empty() {
        lines.push(tx(Msg::GamesNobodyPlayed));
    }
    for (i, one) in shown.standings.iter().take(RANKED).enumerate() {
        let [n, won, played] = [i as u32 + 1, one.won, one.played].map(|v| v.to_string());
        let parts = [
            ("n", n.as_str()),
            ("name", &one.name),
            ("won", &won),
            ("played", &played),
        ];
        lines.push(i18n::textf(l, Msg::GamesRank, &parts));
    }
    lines.push(tx(Msg::GamesOwn));
    for one in &shown.games {
        // A game this version does not know is not named by its key.
        let Some(info) = bridge_game_core::games::lookup(&one.game) else {
            continue;
        };
        let [won, played] = [one.won, one.played].map(|v| v.to_string());
        let parts = [
            ("game", info.title),
            ("won", won.as_str()),
            ("played", &played),
        ];
        lines.push(i18n::textf(l, Msg::GamesRecord, &parts));
    }
    for one in &shown.achievements {
        let name = match one.id.as_str() {
            "first_round" => Msg::GamesFirstRound,
            "first_win" => Msg::GamesFirstWin,
            "wins_10" => Msg::GamesWins10,
            "wins_50" => Msg::GamesWins50,
            "rounds_100" => Msg::GamesRounds100,
            "all_games" => Msg::GamesAll,
            "five_games_won" => Msg::GamesFiveWon,
            _ => continue,
        };
        let name = i18n::text(l, name);
        lines.push(if one.reached {
            format!("✓ {name}")
        } else {
            format!("{name} ({}/{})", one.have, one.need)
        });
    }
    lines
}

/// What changes rarely: which game, who starts it, who won.
fn game_lines(l: Locale, game: &GameUi) -> Vec<String> {
    let (state, info) = (&game.state, game.state.info);
    let mut lines = vec![info.title.to_owned()];
    if state.watching {
        lines.push(i18n::text(l, Msg::WorldWatching).into());
    } else if state.watchers > 0 {
        let n = state.watchers.to_string();
        lines.push(i18n::textf(l, Msg::WorldWatchers, &[("n", &n)]));
    }
    if state.phase == Phase::Playing {
        return lines;
    }
    if let Some(result) = &state.result {
        let names: Vec<&str> = result.winners.iter().map(|id| state.name(id)).collect();
        lines.push(if names.is_empty() {
            i18n::text(l, Msg::WorldGameOver).into()
        } else {
            i18n::textf(l, Msg::WorldGameWinner, &[("names", &names.join(", "))])
        });
    }
    let [n, min, max] = [state.players.len(), info.min_players, info.max_players];
    let [n, min, max] = [n, min, max].map(|v| v.to_string());
    let seats = [("n", n.as_str()), ("min", &min), ("max", &max)];
    lines.push(i18n::textf(l, Msg::WorldGameSeats, &seats));
    if let Some(host) = state.host.as_ref().filter(|_| !game.is_host()) {
        let name = [("name", state.name(host))];
        lines.push(i18n::textf(l, Msg::WorldGameHost, &name));
    }
    lines
}

/// The running game's own lines: score, clock, turn. They change all the time.
pub fn hud(l: Locale, state: &AppState) -> Vec<String> {
    let Some(game) = state.world.as_ref().and_then(|w| w.game.as_ref()) else {
        return vec![];
    };
    let mut lines = game.hud(bridge_play::Locale::from_tag(l.code()));
    // The usual keys, as the rules write them. The line below the picture has the chosen ones.
    lines.retain(|line| line != i18n::text(l, Msg::HudLastKeys));
    if !game.digits.is_empty() {
        let code: String = game.digits.iter().map(u8::to_string).collect();
        lines.push(i18n::textf(l, Msg::WorldCode, &[("code", &code)]));
    }
    lines
}

pub fn walk_label(l: Locale, state: &AppState, focused: bool) -> String {
    let game = state.world.as_ref().and_then(|w| w.game.as_ref());
    if let Some(game) = game.filter(|g| g.state.watching) {
        // No key does anything here.
        return match game.follows() {
            Some(name) => i18n::textf(l, Msg::WorldFollows, &[("name", name)]),
            None => i18n::text(l, Msg::WorldWatching).into(),
        };
    }
    let keys = match game.map(|g| g.state.info.control) {
        None if focused => Msg::WorldWalkActive,
        None => return i18n::text(l, Msg::WorldWalkStart).into(),
        Some(_) if !focused => return i18n::text(l, Msg::WorldPlayStart).into(),
        Some(Control::Stick) => Msg::WorldKeysStick,
        Some(Control::Aim) => Msg::WorldKeysAim,
        Some(Control::Drop) => Msg::WorldKeysDrop,
    };
    let c = &state.world_controls;
    let [up, down, left, right, main, action] = [
        Does::Up,
        Does::Down,
        Does::Left,
        Does::Right,
        Does::Main,
        Does::Action,
    ]
    .map(|does| c.key_name(does, space(l)));
    let parts = [
        ("key", LEAVE_KEY.to_owned()),
        ("ways", c.ways(space(l))),
        ("turn", format!("{left}/{right}")),
        ("power", format!("{up}/{down}")),
        ("main", main),
        ("action", action),
    ];
    i18n::textf(l, keys, &parts.each_ref().map(|(k, v)| (*k, v.as_str())))
}

/// What the gamepad does, if there is one.
pub fn pad_line(l: Locale, state: &AppState) -> Option<String> {
    state.world.as_ref().filter(|w| w.padded)?;
    let pads = Ask::all().filter(|ask| matches!(ask, Ask::Pad(_)));
    let each = pads.map(|ask| {
        let what = i18n::text(l, words(ask.does()));
        format!("{what}: {}", state.world_controls.name(ask, space(l)))
    });
    let all = std::iter::once(i18n::text(l, Msg::WorldPad).to_owned()).chain(each);
    Some(all.collect::<Vec<_>>().join(" · "))
}

/// What drawing the world needs while this person is in it.
#[derive(Default)]
pub struct WorldView {
    /// The keys held on the picture, as pressed: two keys can mean the same direction.
    keys: Vec<String>,
    /// Read while the world is open.
    pads: Option<Pads>,
    /// Another window is in front: the gamepad is not meant for this one.
    behind: bool,
    /// Runs while the world is open.
    running: Option<Task<()>>,
    renderer: Option<Renderer>,
    drawn: Option<((u32, u32), bridge_game_core::scene::Scene)>,
    picture: Option<Frame>,
    /// Pictures that were on screen; their textures are freed on the next draw.
    old: Vec<Arc<RenderImage>>,
    /// Where the avatar is kept between runs.
    look_file: Option<PathBuf>,
    controls_file: Option<PathBuf>,
    /// Where the voices came from when it was last said.
    voices: Voices,
}

impl ClientView {
    /// Reads the saved avatar and saves later changes there.
    pub fn set_avatar_file(&mut self, path: PathBuf) {
        let look = crate::kept::settings(&path);
        if let Some(look) = look.as_ref().and_then(look_from_json) {
            self.state.world_look = look;
        }
        self.world_view.look_file = Some(path);
    }

    fn save_look(&self, look: &Appearance) {
        if let Some(path) = &self.world_view.look_file
            && let Err(e) =
                bridge_shell::fsutil::write_atomic(path, look_json(look).to_string().as_bytes())
        {
            eprintln!("the avatar could not be saved: {e}");
        }
    }

    /// Reads the chosen keys and buttons and saves later changes there.
    pub fn set_controls_file(&mut self, path: PathBuf) {
        let kept = crate::kept::settings(&path);
        if let Some(controls) = kept.as_ref().and_then(Controls::from_json) {
            self.state.world_controls = controls;
        }
        self.world_view.controls_file = Some(path);
    }

    fn save_controls(&self) {
        let what = self.state.world_controls.to_json().to_string();
        if let Some(path) = &self.world_view.controls_file
            && let Err(e) = bridge_shell::fsutil::write_atomic(path, what.as_bytes())
        {
            eprintln!("the keys could not be saved: {e}");
        }
    }

    /// The key that was asked for; `true` if one was. One that cannot be chosen ends the question.
    fn answer_key(&mut self, key: &str) -> bool {
        let world = self.state.world.as_mut();
        let Some(Ask::Key(at)) = world.and_then(|w| w.asks.take()) else {
            return false;
        };
        if self.state.world_controls.choose_key(at, key) {
            self.save_controls();
        }
        true
    }

    /// A button of the gamepad: the one that was asked for, or what it does.
    pub fn gamepad_button(&mut self, button: gilrs::Button, cx: &mut Context<Self>) {
        let world = self.state.world.as_mut();
        if let Some(Ask::Pad(at)) = world.and_then(|w| w.asks.take_if(|a| matches!(a, Ask::Pad(_))))
        {
            if self.state.world_controls.choose_button(at, button) {
                self.save_controls();
            }
            cx.notify();
        } else if let Some(tap) = self.state.world_controls.tap(button) {
            self.tap(tap, cx);
        }
    }

    /// Runs the button in `slot`, if it is still offered.
    pub(crate) fn activate_world(&mut self, slot: usize, cx: &mut Context<Self>) {
        let mut items = items(i18n::locale(), &self.state).into_iter();
        let Some(item) = items.find(|i| i.slot == slot) else {
            return;
        };
        let commands = match item.act {
            Act::Enter => self.state.enter_world(),
            Act::Leave => self.state.leave_world(),
            Act::Send(command) => {
                // A round started on a course closes the list it was chosen from.
                let starts = matches!(command, WorldCommand::GameStartOn { .. });
                if let Some(world) = self.state.world.as_mut().filter(|_| starts) {
                    world.courses = None;
                }
                self.state.world_command(command)
            }
            Act::Press(press) => {
                if let Some(game) = self.state.world.as_mut().and_then(|w| w.game.as_mut()) {
                    game.press(press);
                }
                vec![]
            }
            Act::Follow => {
                if let Some(game) = self.state.world.as_mut().and_then(|w| w.game.as_mut()) {
                    game.follow_next();
                }
                vec![]
            }
            Act::Change(part) => {
                self.state.world_look.cycle(part, true);
                let look = self.state.world_look;
                self.save_look(&look);
                self.state.world_command(WorldCommand::Look(look))
            }
            Act::Hide(id) => {
                if !self.state.world_hidden.remove(&id) {
                    self.state.world_hidden.insert(id);
                }
                vec![]
            }
            Act::Results => self.state.toggle_game_results(),
            Act::Courses => self.state.toggle_game_courses(),
            Act::Controls => {
                if let Some(world) = &mut self.state.world {
                    world.controls = !world.controls;
                    world.asks = None;
                }
                vec![]
            }
            Act::Ask(ask) => {
                if let Some(world) = &mut self.state.world {
                    world.asks = (world.asks != Some(ask)).then_some(ask);
                }
                vec![]
            }
            Act::Near => {
                let on = !self.state.world_near;
                self.state.hear_by_distance(on);
                self.sync_voices();
                vec![]
            }
            Act::Usual => {
                self.state.world_controls = Controls::default();
                self.save_controls();
                vec![]
            }
            Act::Map => {
                if let Some(world) = &mut self.state.world {
                    world.map = !world.map;
                }
                vec![]
            }
            Act::Go(to) => {
                if let Some(world) = &mut self.state.world {
                    world.walk_to(to);
                }
                vec![]
            }
            Act::Edit => {
                if let Some(world) = &mut self.state.world {
                    world.editing = !world.editing;
                }
                vec![]
            }
            Act::Select(id) => {
                if let Some(world) = &mut self.state.world {
                    world.selected = (world.selected.as_ref() != Some(&id)).then_some(id);
                }
                vec![]
            }
        };
        self.dispatch(commands, cx);
        self.sync_world(cx);
    }

    /// The picture lost the keyboard: stop walking.
    pub(crate) fn stop_walking(&mut self) {
        self.world_view.keys.clear();
    }

    /// The app is closing: the graphics driver must be idle before the process ends.
    pub(crate) fn stop_drawing(&mut self) {
        self.world_view.running = None;
        self.world_view.renderer = None;
    }

    /// Starts or stops drawing, depending on whether the world is open.
    pub(crate) fn sync_world(&mut self, cx: &mut Context<Self>) {
        if self.state.world.is_none() {
            self.sync_voices();
            let view = &mut self.world_view;
            view.keys.clear();
            view.pads = None;
            view.running = None;
            view.renderer = None;
            view.drawn = None;
            view.old.extend(view.picture.take().map(|p| p.image));
            return;
        }
        if self.world_view.running.is_some() {
            return;
        }
        self.world_view.renderer = Renderer::start();
        self.world_view.pads = Some(Pads::open());
        self.world_view.running = Some(cx.spawn(async move |view, cx| {
            let start = cx.background_executor().now();
            loop {
                let sparing = appearance::strained() || appearance::picked(Pick::PACE) == "saver";
                let every = if sparing { FRAME_SPARING } else { FRAME_EVERY };
                cx.background_executor().timer(every).await;
                let now = 1.0 + (cx.background_executor().now() - start).as_secs_f64();
                if view.update(cx, |v, cx| v.world_frame(now, cx)).is_err() {
                    return;
                }
            }
        }));
    }

    /// Tells the loudspeaker where everybody is heard from, when that has changed.
    fn sync_voices(&mut self) {
        let near = self.state.world.as_ref().filter(|_| self.state.world_near);
        let voices = near.map(|w| w.voices()).unwrap_or_default();
        if voices != self.world_view.voices {
            if let Some(control) = &self.talk_control {
                control.hear_from(&voices);
            }
            self.world_view.voices = voices;
        }
    }

    fn world_frame(&mut self, now: f64, cx: &mut Context<Self>) {
        let controls = &self.state.world_controls;
        let mut held = controls.held(&self.world_view.keys);
        if let Some(pads) = &self.world_view.pads {
            let connected = pads.connected();
            let (pad, buttons) = pads.read(controls);
            if let Some(world) = &mut self.state.world
                && std::mem::replace(&mut world.padded, connected) != connected
            {
                cx.notify();
            }
            if !self.world_view.behind {
                held = held.or(pad);
                for button in buttons {
                    self.gamepad_button(button, cx);
                }
            }
        }
        let Some(world) = &mut self.state.world else {
            return;
        };
        let before = world.district();
        let step = world.step(now, held);
        let mut changed = world.district() != before;
        self.sync_voices();
        let Some(world) = &self.state.world else {
            return;
        };
        let view = &mut self.world_view;
        if let Some(renderer) = &mut view.renderer {
            match renderer.frame() {
                Ok(Some(frame)) => {
                    let old = view.picture.replace(frame);
                    view.old.extend(old.map(|p| p.image));
                    changed = true;
                }
                Ok(None) => {}
                Err(()) => view.renderer = None,
            }
        }
        if let Some(renderer) = &mut view.renderer {
            let hidden = &self.state.world_hidden;
            let size = appearance::world_size();
            let scene = (size, world.scene(hidden, appearance::calm()));
            // Nobody moved: the picture on screen is still right.
            if view.drawn.as_ref() != Some(&scene)
                && renderer.draw(&scene.1, world.labels(hidden), size)
            {
                view.drawn = Some(scene);
            }
        }
        if let Some(step) = step {
            let commands = self.state.world_command(step);
            self.dispatch(commands, cx);
        } else if changed {
            cx.notify();
        }
    }

    /// The other window that came to the front has the gamepad now.
    pub(crate) fn world_behind(&mut self, behind: bool) {
        self.world_view.behind = behind;
    }

    /// A press on the gamepad.
    pub fn tap(&mut self, tap: Tap, cx: &mut Context<Self>) {
        let game = self.state.world.as_mut().and_then(|w| w.game.as_mut());
        let playing = game.as_ref().is_some_and(|g| g.plays());
        let slots = match tap {
            Tap::Game(press) if playing => {
                if let Some(game) = game {
                    game.press(press);
                }
                cx.notify();
                return;
            }
            Tap::Go | Tap::Game(Press::Main) if !playing => GAME..GAME + 4,
            Tap::Out => GAME + 4..GAME + 5,
            _ => return,
        };
        let items = items(i18n::locale(), &self.state);
        if let Some(item) = items.iter().find(|i| slots.contains(&i.slot)) {
            self.activate_world(item.slot, cx);
            cx.notify();
        }
    }

    fn world_button(&self, item: &Item, cx: &Context<Self>) -> gpui::AnyElement {
        let slot = item.slot;
        let chosen = item.tone == Tone::Chosen;
        kit::plate(item.tone.look())
            .id(("world", slot))
            .relative()
            .border_1()
            .border_color(gpui::transparent_black())
            .track_focus(&self.world_focus[slot])
            .focus(|d| d.border_color(theme::rgb(theme::STRONG)))
            .children(self.swatch(&item.act))
            .child(if chosen {
                format!("✓ {}", item.label)
            } else {
                item.label.clone()
            })
            .child(a11y::track(a11y::world_id(slot).0, &self.bounds))
            .on_click(cx.listener(move |v, _, window, cx| {
                window.focus(&v.world_focus[slot]);
                v.activate_world(slot, cx);
            }))
            .into_any_element()
    }

    /// The colour a part of the avatar has now.
    fn swatch(&self, act: &Act) -> Option<Div> {
        let Act::Change(part) = act else { return None };
        let [r, g, b] = part.color(self.state.world_look.get(*part))?;
        let color = Rgba { r, g, b, a: 1.0 };
        Some(div().size(px(12.)).rounded(px(2.)).bg(color))
    }

    fn world_picture(&self, window: &Window, cx: &Context<Self>) -> gpui::AnyElement {
        const LABEL: f32 = 160.;
        let focused = self.world_walk_focus.is_focused(window);
        let picture = self.world_view.picture.as_ref();
        let labels = picture.map(|p| p.labels.as_slice()).unwrap_or_default();
        div()
            .id("world-picture")
            .key_context(CTX_WORLD)
            .track_focus(&self.world_walk_focus)
            .relative()
            .flex_none()
            .w(px(WIDTH))
            .max_w_full()
            .h(px(HEIGHT))
            .overflow_hidden()
            .rounded(px(4.))
            .bg(theme::rgb(theme::FIELD))
            .border_2()
            .border_color(theme::rgb(if focused { theme::LIVE } else { theme::EDGE }))
            .children(picture.map(|p| img(p.image.clone()).size_full().object_fit(ObjectFit::Fill)))
            .children(labels.iter().map(|(name, [x, y])| {
                div()
                    .absolute()
                    .left(relative(*x))
                    .top(relative(*y))
                    .ml(px(-LABEL / 2.))
                    .mt(px(-10.))
                    .w(px(LABEL))
                    .flex()
                    .justify_center()
                    .child(
                        div()
                            .px_1()
                            .rounded(px(3.))
                            .bg(theme::veil(theme::FIELD))
                            .text_size(crate::kit::text(crate::kit::LABEL))
                            .truncate()
                            .child(name.clone()),
                    )
            }))
            .child(a11y::track(a11y::WORLD_WALK.0, &self.bounds))
            .on_click(cx.listener(|v, _, window, cx| {
                window.focus(&v.world_walk_focus);
                cx.notify();
            }))
            .on_key_down(cx.listener(|v, e: &KeyDownEvent, _, cx| {
                let (key, m) = (&e.keystroke.key, &e.keystroke.modifiers);
                let shortcut = m.control || m.alt || m.platform;
                let keys = &mut v.world_view.keys;
                let controls = &v.state.world_controls;
                if !shortcut && controls.key(key).is_some() && !keys.contains(key) {
                    keys.push(key.clone());
                }
                let game = v.state.world.as_mut().and_then(|w| w.game.as_mut());
                if let Some(game) = game.filter(|_| !shortcut && !e.is_held)
                    && let Some(press) = controls.press(key)
                {
                    game.press(press);
                    cx.notify();
                }
            }))
            .on_key_up(cx.listener(|v, e: &KeyUpEvent, _, _| {
                let key = &e.keystroke.key;
                v.world_view.keys.retain(|k| !k.eq_ignore_ascii_case(key));
            }))
            .into_any_element()
    }

    /// The world from above: its districts, the games and who is where. A click walks there.
    fn world_map(&self, l: Locale, cx: &Context<Self>) -> Option<Div> {
        const KEY: u64 = a11y::WORLD_MAP;
        let world = self.state.world.as_ref();
        let world = world.filter(|w| w.map && w.game.is_none())?;
        let (wide, deep) = (WORLD.max_x - WORLD.min_x, WORLD.max_z - WORLD.min_z);
        let x = move |v: f64| relative(((v - WORLD.min_x) / wide) as f32);
        let z = move |v: f64| relative(((v - WORLD.min_z) / deep) as f32);
        let dot = move |at: Vec2, size: f32, color: theme::Paint| {
            div()
                .absolute()
                .left(x(at.x))
                .top(z(at.z))
                .ml(px(-size / 2.))
                .mt(px(-size / 2.))
                .size(px(size))
                .rounded_full()
                .bg(theme::rgb(color))
        };
        let districts = District::ALL.into_iter().map(|d| {
            let b = d.bounds();
            let here = d == world.district();
            div()
                .absolute()
                .left(x(b.min_x))
                .top(z(b.min_z))
                .size(relative(0.5))
                .p_1()
                .border_1()
                .border_color(theme::rgb(theme::EDGE))
                .when(here, |d| d.bg(theme::rgb(theme::RAISED)))
                .text_size(kit::text(kit::LABEL))
                .child(i18n::text(l, district(d)))
        });
        let games = PORTALS.iter();
        let games = games.map(|p| dot(Vec2::new(p.x, p.z), 8., theme::STRONG));
        let hidden = &self.state.world_hidden;
        let others = world.others().filter(|a| !hidden.contains(&a.user_id));
        let others = others.map(|a| dot(a.at, 7., theme::MUTED));
        let goes = world.walks_to().map(|to| dot(to, 6., theme::WARN));
        Some(
            div()
                .relative()
                .flex_none()
                .size(px(MAP_SIDE))
                .max_w_full()
                .overflow_hidden()
                .rounded(px(4.))
                .bg(theme::rgb(theme::FIELD))
                .cursor_pointer()
                .children(districts)
                .children(games)
                .children(others)
                .children(goes)
                .child(dot(world.position(), 10., theme::LIVE))
                .child(a11y::track(KEY, &self.bounds))
                .on_mouse_down(
                    gpui::MouseButton::Left,
                    cx.listener(move |v, e: &gpui::MouseDownEvent, _, cx| {
                        let Some(all) = v.bounds.borrow().get(&KEY).copied() else {
                            return;
                        };
                        let part = |at: gpui::Pixels, from: gpui::Pixels, all: gpui::Pixels| {
                            f64::from(((at - from) / all).clamp(0., 1.))
                        };
                        let to = Vec2::new(
                            WORLD.min_x + wide * part(e.position.x, all.left(), all.size.width),
                            WORLD.min_z + deep * part(e.position.y, all.top(), all.size.height),
                        );
                        if let Some(world) = &mut v.state.world {
                            world.walk_to(to);
                        }
                        cx.notify();
                    }),
                ),
        )
    }

    /// The way in, while this person is outside.
    pub(crate) fn world_door(&self, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let outside = self.state.world.is_none();
        let items = outside.then(|| items(i18n::locale(), &self.state));
        let door = items?.into_iter().find(|i| i.slot == DOOR)?;
        Some(self.world_button(&door, cx))
    }

    /// Nothing while the server does not offer the world here and there is nothing to say.
    pub(crate) fn world_panel(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<gpui::AnyElement> {
        for image in std::mem::take(&mut self.world_view.old) {
            let _ = window.drop_image(image);
        }
        let l = i18n::locale();
        if !self.state.world_shown() {
            return None;
        }
        // Outside, the door is on the card of the room.
        if self.state.world.is_none() && lines(l, &self.state).is_empty() {
            return None;
        }
        // Whoever went on to something else does not want their next key taken.
        if let Some(world) = &mut self.state.world
            && let Some(ask) = world.asks
        {
            let at = CHOICE + Ask::all().position(|a| a == ask).unwrap_or_default();
            if !self.world_focus[at].is_focused(window) {
                world.asks = None;
            }
        }
        let items = items(l, &self.state);
        let row = |range: std::ops::Range<usize>| {
            let mut row = div().flex().flex_wrap().gap_1();
            for item in items.iter().filter(|i| range.contains(&i.slot)) {
                row = row.child(self.world_button(item, cx));
            }
            row
        };
        let status = div()
            .relative()
            .child(lines(l, &self.state).join(" · "))
            .child(a11y::track(a11y::WORLD_STATUS.0, &self.bounds));
        let title = i18n::text(l, Msg::WorldTitle);
        let mut panel = kit::scene("world-panel", Icon::Cube, title, None).child(status);
        if self.state.world.is_some() {
            let focused = self.world_walk_focus.is_focused(window);
            panel = panel
                .child(self.world_picture(window, cx))
                .children(hud(l, &self.state))
                .child(
                    div()
                        .text_size(crate::kit::text(crate::kit::LABEL))
                        .child(walk_label(l, &self.state, focused)),
                )
                .children(pad_line(l, &self.state).map(|line| {
                    div()
                        .text_size(crate::kit::text(crate::kit::LABEL))
                        .child(line)
                }))
                .child(row(GAME..RESULTS))
                .child(row(RESULTS..PLACES))
                .children(self.world_map(l, cx))
                .child(row(PLACES..CONTROLS))
                .child(row(NEAR..SLOTS))
                .child(row(CONTROLS..CHOICE))
                .child(row(CHOICE..NEAR));
            let open = self.state.world.as_ref();
            let results = results(l, open.and_then(|w| w.results.as_ref()));
            if !results.is_empty() {
                let lines = results.into_iter().map(|line| div().child(line));
                panel = panel.child(
                    div()
                        .relative()
                        .flex()
                        .flex_col()
                        .children(lines)
                        .child(a11y::track(a11y::WORLD_RESULTS.0, &self.bounds)),
                );
            }
        }
        if self.state.world.is_none() {
            return Some(panel.into_any_element());
        }
        // When it comes up, for the one that asked for it is still down before.
        let panel = panel.capture_key_up(cx.listener(|v, e: &KeyUpEvent, _, cx| {
            if v.answer_key(&e.keystroke.key) {
                cx.stop_propagation();
                cx.notify();
            }
        }));
        Some(
            panel
                .child(row(DOOR..PART))
                .child(row(PART..PERSON))
                .child(row(PERSON..ABOUT))
                .child(row(ABOUT..GAME))
                .into_any_element(),
        )
    }
}
