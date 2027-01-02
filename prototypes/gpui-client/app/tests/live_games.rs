//! The games behind the portals, played by three native clients on a REAL Bridge server: everybody walks to a portal,
//! sits down, and plays through the same keys the window has until the server says the round is over. Mini Golf is
//! in `live_world.rs`. Run explicitly like that one, with
//! `--test-threads=3`: every test is a room of three, and the audio fixture has room for nine clients.
//!
//! The players below only know what their own client was sent, so a rule or a view that does not reach the client
//! fails here.

use std::{
    collections::BTreeMap,
    f64::consts::{PI, TAU},
    time::{Duration, Instant},
};

use bridge_game_core::{
    avatar::Appearance,
    escape,
    games::View,
    kart::{TRACK, track_distance},
    kit::Vec2,
    lastone::{self, tile_at},
    parkour::{COURSE, platform_offset},
    protocol::Target,
    world::PORTALS,
};
use bridge_gpui_client::{
    social::{CupChange, opponent},
    state::{ConnState, Panel},
    world::{
        WorldCommand,
        game::{GameUi, Phase, Press},
    },
};
use bridge_play::Locale;

mod cable;
mod world_lab;
use cable::Cable;
use world_lab::{Client, Lab, direct, voice_room};

/// What a player does now: the direction held, and at most one press.
type Move = (Vec2, Option<Press>);
const REST: Move = (Vec2 { x: 0.0, z: 0.0 }, None);

fn game(c: &Client) -> Option<&GameUi> {
    c.state.world.as_ref()?.game.as_ref()
}

fn results(c: &Client) -> Option<&bridge_net::GameResults> {
    let open = c.state.world.as_ref()?.results.as_ref()?;
    open.shown.as_ref()
}

fn view(c: &Client) -> Option<&View> {
    game(c)?.state.view.as_ref()
}

fn at(x: f64, z: f64) -> Vec2 {
    Vec2::new(x, z)
}

/// Straight to `to`; still when there.
fn go(from: Vec2, to: Vec2) -> Vec2 {
    let way = to - from;
    if way.len() < 0.2 {
        at(0.0, 0.0)
    } else {
        way.norm()
    }
}

/// The first of `players` sit at `id`, start and play as `player` says until `done`; what they saw is left to look at.
fn play<const N: usize>(
    lab: &mut Lab<N>,
    id: &'static str,
    players: usize,
    secs: u64,
    player: impl FnMut(usize, &mut GameUi) -> Move,
    done: impl Fn(&[Client]) -> bool,
) {
    let portal = PORTALS.iter().find(|p| p.game == id).unwrap();
    let door = at(portal.x, portal.z);
    let there = |c: &Client| {
        let world = c.state.world.as_ref();
        world.and_then(|w| w.portal()).map(|info| info.id) == Some(id)
    };
    // Chosen on the map; nobody holds a key.
    for client in &mut lab.clients[..players] {
        client.walking = at(0.0, 0.0);
        client.state.world.as_mut().unwrap().walk_to(door);
    }
    let deadline = Instant::now() + Duration::from_secs(60);
    while !lab.clients[..players].iter().all(there) {
        let places = lab.clients.each_ref().map(Client::place);
        assert!(Instant::now() < deadline, "on the way to {id}: {places:?}");
        lab.step();
    }
    for client in &lab.clients[..players] {
        client.act(WorldCommand::Portal(id));
    }
    let seated = |c: &Client| game(c).is_some_and(|g| g.state.players.len() == players);
    lab.wait(&format!("{id}: all sit at one match"), |c| {
        c[..players].iter().all(seated)
    });
    round(lab, id, players, secs, player, done);
}

/// The host starts, and those who sit there play.
fn round<const N: usize>(
    lab: &mut Lab<N>,
    id: &'static str,
    players: usize,
    secs: u64,
    mut player: impl FnMut(usize, &mut GameUi) -> Move,
    done: impl Fn(&[Client]) -> bool,
) {
    let hosts = |c: &Client| game(c).is_some_and(GameUi::can_start);
    let host = lab.clients.iter().position(hosts).expect("a host");
    lab.clients[host].act(WorldCommand::GameStart);
    lab.wait(&format!("{id}: the round starts for all"), |c| {
        let on = |c: &Client| game(c).is_some_and(|g| g.state.phase == Phase::Playing);
        c[..players].iter().all(on)
    });
    let begun = Instant::now();
    while !done(&lab.clients[..players]) {
        assert!(
            begun.elapsed() < Duration::from_secs(secs),
            "{id} is not over: {:?}",
            lab.clients[..players]
                .iter()
                .map(|c| (&c.state.conn, game(c).map(|g| g.hud(Locale::En))))
                .collect::<Vec<_>>()
        );
        for (i, client) in lab.clients[..players].iter_mut().enumerate() {
            let world = client.state.world.as_mut().expect("still in the world");
            let ui = world.game.as_mut().expect("still in the game");
            let (dir, press) = player(i, ui);
            if let Some(press) = press {
                ui.press(press);
            }
            client.walking = dir;
        }
        lab.step();
    }
    println!("GAME_PASS {id} in {:.1} s", begun.elapsed().as_secs_f64());
}

/// The server ended the round and everyone was told the same.
fn finished(clients: &[Client]) -> bool {
    clients
        .iter()
        .all(|c| game(c).is_some_and(|g| g.state.phase == Phase::Finished))
}

fn winners<const N: usize>(lab: &Lab<N>, players: usize) -> Vec<String> {
    let of = |c: &Client| {
        let mut ids = game(c)?.state.result.clone()?.winners;
        ids.sort();
        Some(ids)
    };
    let all: Vec<_> = lab.clients[..players].iter().map(of).collect();
    assert!(all.iter().all(|w| w == &all[0]), "{all:?}");
    all[0].clone().expect("a result")
}

fn leave<const N: usize>(lab: &mut Lab<N>) {
    for client in &lab.clients {
        if game(client).is_some() {
            client.act(WorldCommand::GameLeave);
        }
    }
    for client in &mut lab.clients {
        client.walking = at(0.0, 0.0);
    }
    lab.wait("all are back in the world", |c| {
        c.iter().all(|c| game(c).is_none())
    });
}

/// Lets a press through about three times a second: a key has to come up before it goes down again.
#[derive(Default)]
struct Keys(BTreeMap<usize, Instant>);

impl Keys {
    fn tap(&mut self, player: usize, press: Press) -> Option<Press> {
        let last = self.0.get(&player);
        if last.is_some_and(|t| t.elapsed() < Duration::from_millis(320)) {
            return None;
        }
        self.0.insert(player, Instant::now());
        Some(press)
    }
}

/// The last client walks to a running match, sees what the players see, and is seen to look on.
fn look_on<const N: usize>(lab: &mut Lab<N>, id: &'static str) {
    let portal = PORTALS.iter().find(|p| p.game == id).unwrap();
    let (last, players) = (N - 1, N - 1);
    let before = game(&lab.clients[0]).unwrap().state.players.clone();
    let door = at(portal.x, portal.z);
    let world = lab.clients[last].state.world.as_mut().unwrap();
    world.walk_to(door);
    lab.wait_for("at the portal", 60, |c| {
        let world = c[last].state.world.as_ref();
        world.and_then(|w| w.portal()).map(|info| info.id) == Some(id)
    });
    lab.clients[last].act(WorldCommand::Watch(id));
    lab.wait("the picture is there, and the players know", |c| {
        let seen = game(&c[last]).is_some_and(|g| g.state.watching && g.state.view.is_some());
        let told = |c: &Client| game(c).is_some_and(|g| g.state.watchers == 1);
        seen && c[..players].iter().all(told)
    });
    lab.wait("the same scene as for a player", |c| {
        let scene = |c: &Client| game(c).map(|g| g.state.view.as_ref().unwrap().scene().prims);
        scene(&c[last]) == scene(&c[0])
    });
    let seated = |c: &Client| game(c).unwrap().state.players.clone();
    assert_eq!(seated(&lab.clients[0]), before, "no seat was taken");
    // Another try to act in the round is refused by the server.
    lab.clients[last].act(WorldCommand::GameStart);
    lab.wait("whoever watches does not start anything", |c| {
        game(&c[last]).is_none()
    });
    println!("GAME_PASS looking on at {id}");
}

fn world<const N: usize>() -> Lab<N> {
    let mut lab = voice_room(direct);
    enter(&mut lab);
    lab
}

fn enter<const N: usize>(lab: &mut Lab<N>) {
    for (client, seed) in lab.clients.iter_mut().zip(1..) {
        client.state.world_look = Appearance::random(seed);
        let enter = client.state.enter_world();
        client.send(enter);
    }
    lab.wait("all are in the world", |c| {
        let all = |c: &Client| c.other().is_some() && c.state.world.as_ref().unwrap().count() == N;
        c.iter().all(all)
    });
}

fn close<const N: usize>(lab: Lab<N>) {
    for client in lab.clients {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

fn drive(ui: &GameUi) -> Move {
    let Some(View::Kart(v)) = &ui.state.view else {
        return REST;
    };
    let me = v.karts.iter().find(|k| k.id == v.viewer).unwrap();
    let here = at(me.x, me.z);
    let (_, seg) = track_distance(here);
    let mut next = (seg + 1) % TRACK.len();
    if here.dist(TRACK[next]) < 6.0 {
        next = (next + 1) % TRACK.len();
    }
    let way = TRACK[next] - here;
    let off = (way.z.atan2(way.x) - me.h + PI).rem_euclid(TAU) - PI;
    let throttle = if off.abs() > 0.7 && me.speed > 7.0 {
        0.6
    } else {
        -0.7
    };
    (at((off * 2.0).clamp(-0.7, 0.7), throttle), None)
}

/// `last` is the platform this player stood on last.
fn run_the_course(ui: &GameUi, last: &mut usize) -> Move {
    let Some(View::Parkour(v)) = &ui.state.view else {
        return REST;
    };
    let me = v.runners.iter().find(|r| r.id == v.viewer).unwrap();
    let here = at(me.x, me.z);
    // Where to come down on platform `i`.
    let landing = |i: usize, t: f64| {
        let (p, o) = (&COURSE[i], platform_offset(&COURSE[i], t));
        at(p.x + o.x + (p.w / 2.0).min(1.6), p.z + o.z + p.d / 2.0)
    };
    // Slower towards the end of a way, because what is seen is a moment old.
    let glide = |to: Vec2| {
        let (way, near) = (go(here, to), (here.dist(to) / 1.8).min(1.0));
        at(way.x * near, way.z * near)
    };
    // Two ledges lie side by side; one of them is enough.
    let after = |i: usize| if i == 10 { 12 } else { (i + 1).min(13) };
    let stands = |i: &usize| {
        let (p, o) = (&COURSE[*i], platform_offset(&COURSE[*i], v.time));
        let inside = |v: f64, low: f64, size: f64| (low - 0.4..=low + size + 0.4).contains(&v);
        (me.y - p.top).abs() < 0.05 && inside(me.x, p.x + o.x, p.w) && inside(me.z, p.z + o.z, p.d)
    };
    let Some(on) = (0..COURSE.len()).find(stands) else {
        return (glide(landing(after(*last), v.time + 0.2)), None);
    };
    *last = on;
    let next = after(on);
    let (p, slid) = (&COURSE[on], platform_offset(&COURSE[on], v.time));
    let to = landing(next, v.time + 0.65);
    let edge = p.x + p.w + slid.x;
    let (low, high) = (p.z + slid.z + p.d * 0.15, p.z + slid.z + p.d * 0.85);
    let lane = to.z.clamp(low, high);
    // A long way to the side is less far forward.
    let (reach, stop) = if (to.z - lane).abs() > 1.5 {
        (5.4, 0.7)
    } else {
        (5.6, 1.1)
    };
    let aligned = (to.z - me.z).abs() < 3.3 && here.dist(to) < reach;
    // The view is a moment old and the key takes one more to arrive: slowly to a spot before the edge, then jump.
    let spot = at(edge - stop, lane);
    if me.x > edge - 1.6 && aligned {
        return (go(here, to), Some(Press::Main));
    }
    (glide(spot), None)
}

#[test]
fn karts_and_parkour() {
    let mut lab = world::<3>();
    play(
        &mut lab,
        "mini-kart-racing",
        3,
        200,
        |_, ui| drive(ui),
        finished,
    );
    let first = winners(&lab, 3);
    assert_eq!(first.len(), 1);
    for client in &lab.clients {
        let Some(View::Kart(v)) = view(client) else {
            panic!("a race");
        };
        assert_eq!(v.ranking[0], first[0], "the one who won leads");
        let winner = v.karts.iter().find(|k| k.id == first[0]).unwrap();
        assert!(
            winner.finished.is_some_and(|t| t > 20.0),
            "three whole laps"
        );
    }
    leave(&mut lab);

    let (mut keys, mut stood) = (Keys::default(), [0; 3]);
    play(
        &mut lab,
        "parkour-party",
        3,
        235,
        |i, ui| {
            let (dir, press) = run_the_course(ui, &mut stood[i]);
            (dir, press.and_then(|p| keys.tap(i, p)))
        },
        |c| {
            let done =
                |c: &Client| matches!(view(c), Some(View::Parkour(v)) if !v.podium.is_empty());
            c.iter().all(done)
        },
    );
    leave(&mut lab);
    close(lab);
}

/// Where the floor is still whole and nobody else is; over a hole with a jump.
fn over_whole_tiles(v: &lastone::View) -> Move {
    let me = v.players.iter().find(|p| p.id == v.viewer).unwrap();
    let (here, side) = (at(me.x, me.z), lastone::side_of(&v.tiles));
    let ahead = |d: Vec2, far: f64| at(here.x + d.x * far, here.z + d.z * far);
    let whole = |d: Vec2, far: f64| tile_at(ahead(d, far), side).is_some_and(|t| v.tiles[t] == 0.0);
    let others = v.players.iter().filter(|p| p.id != v.viewer && !p.out);
    let others: Vec<_> = others.map(|p| at(p.x, p.z)).collect();
    let score = |d: Vec2| {
        let to = ahead(d, 2.0);
        let near = others.iter().map(|o| (*o - to).len()).fold(4.0, f64::min);
        let floor = [(1.0, 4.0), (1.8, 6.0), (3.4, 3.0), (5.0, 1.0)];
        let floor = floor
            .iter()
            .map(|(far, worth)| if whole(d, *far) { *worth } else { 0.0 });
        floor.sum::<f64>() + near
    };
    let ways = (0..16).map(|k| {
        let a = f64::from(k) * TAU / 16.0;
        at(a.cos(), a.sin())
    });
    let best = ways.max_by(|a, b| score(*a).total_cmp(&score(*b))).unwrap();
    let hole = !whole(best, 1.0) && !whole(best, 1.8);
    (best, hole.then_some(Press::Main))
}

#[test]
fn hiding_escaping_and_standing() {
    let mut lab = world::<3>();

    // One hider walks out of sight; the other one waits to be found.
    let mut out_of_sight = false;
    let mut keys = Keys::default();
    let mut spot = None;
    play(
        &mut lab,
        "hide-and-seek",
        3,
        170,
        |i, ui| {
            let Some(View::HideSeek(v)) = &ui.state.view else {
                return REST;
            };
            let me = v.players.iter().find(|p| p.id == v.viewer).unwrap();
            let here = at(me.x, me.z);
            if me.seeker {
                out_of_sight |= v.players.len() < 3;
                let seen = v.players.iter().find(|p| !p.seeker);
                // Around the wall in the middle, to where the hiders started.
                let to = match seen {
                    Some(p) => at(p.x, p.z),
                    None if here.z < 18.0 && here.x < 25.0 => at(25.5, 16.0),
                    None if here.z < 21.0 => at(25.5, 22.5),
                    None => at(20.0, 23.0),
                };
                return (go(here, to), keys.tap(i, Press::Action));
            }
            let runs = spot.get_or_insert(i) == &i;
            let to = if runs && v.time < 14.0 {
                at(20.0, 31.0)
            } else {
                at(21.0, 23.0)
            };
            (go(here, to), None)
        },
        finished,
    );
    assert!(
        out_of_sight,
        "the server kept a hidden player from the seeker"
    );
    assert!(!winners(&lab, 3).is_empty());
    leave(&mut lab);

    escape_together(&mut lab);
    leave(&mut lab);

    // Two stand still until the floor gives way under them.
    play(
        &mut lab,
        "last-one-standing",
        3,
        60,
        |i, ui| {
            let Some(View::LastOne(v)) = &ui.state.view else {
                return REST;
            };
            if i > 0 {
                return REST;
            }
            over_whole_tiles(v)
        },
        finished,
    );
    let me = game(&lab.clients[0]).unwrap().state.you.clone();
    assert_eq!(
        winners(&lab, 3),
        std::slice::from_ref(&me),
        "the one who kept moving"
    );

    // The server kept all three rounds, and everybody reads the same of them.
    for client in &mut lab.clients {
        let ask = client.state.toggle_game_results();
        client.send(ask);
    }
    lab.wait("the results are read", |c| {
        c.iter().all(|c| results(c).is_some())
    });
    for client in &lab.clients {
        let read = results(client).unwrap();
        let first = read.standings.iter().find(|s| s.user_id == me).unwrap();
        assert!(first.won >= 1, "{:?}", read.standings);
        assert!(
            read.standings.iter().all(|s| s.played == 3),
            "{:?}",
            read.standings
        );
        let played: Vec<_> = read.games.iter().map(|g| g.game.as_str()).collect();
        assert_eq!(
            played,
            ["escape-room", "hide-and-seek", "last-one-standing"]
        );
        let reached = |id| read.achievements.iter().any(|a| a.id == id && a.reached);
        assert!(reached("first_round") && !reached("all_games"));
    }
    println!("GAME_PASS results");
    leave(&mut lab);
    close(lab);
}

/// Nobody can do it alone: the clues are private, and the exit needs two on the plates.
fn escape_together(lab: &mut Lab<3>) {
    let stand = escape::position;
    let mut keys = Keys::default();
    // What was said aloud: position of the digit → digit, and which levers are up.
    let mut code: BTreeMap<usize, u8> = BTreeMap::new();
    let mut pattern: Option<Vec<bool>> = None;
    let mut wrong = false;
    let notes = [Target::Note1, Target::Note2, Target::Note3];
    play(
        lab,
        "escape-room",
        3,
        150,
        |i, ui| {
            let Some(View::Escape(v)) = &ui.state.view else {
                return REST;
            };
            for clue in &v.clues {
                if let Some(levers) = clue.strip_prefix("Painting: levers ") {
                    pattern = Some(levers.split(" · ").map(|l| l == "UP").collect());
                } else {
                    let roman = clue.split([' ', ':']).nth(1).unwrap();
                    let digit = clue.bytes().last().unwrap() - b'0';
                    code.insert(roman.len() - 1, digit);
                }
            }
            let me = v.players.iter().find(|p| p.id == v.viewer).unwrap();
            let here = at(me.x, me.z);
            let missing = v.clues.iter().all(|c| !c.starts_with("Note"));
            let through = |to: Vec2| {
                // The door between the rooms is at z = 6.
                if here.x < 16.5 && to.x > 16.0 {
                    if here.x < 13.0 && (here.z - 6.0).abs() > 0.3 {
                        at(12.5, 6.0)
                    } else {
                        at(17.0, 6.0)
                    }
                } else {
                    to
                }
            };
            let (to, use_it) = if !v.inner_open {
                if missing {
                    (stand(notes[i]), Some(notes[i]))
                } else if i == 0 && pattern.is_none() {
                    (stand(Target::Painting), Some(Target::Painting))
                } else if i == 1 {
                    (stand(Target::Keypad), Some(Target::Keypad))
                } else {
                    (at(9.0, 6.0), None)
                }
            } else if v.exit_open {
                (
                    at(
                        if here.x > 28.0 && (here.z - 6.0).abs() < 0.4 {
                            32.0
                        } else {
                            28.5
                        },
                        6.0,
                    ),
                    None,
                )
            } else if i < 2 {
                (through(escape::PLATES[i]), None)
            } else {
                let levers = [
                    Target::Lever1,
                    Target::Lever2,
                    Target::Lever3,
                    Target::Lever4,
                ];
                let up = pattern.as_ref().expect("the painting was read first");
                match (0..4).find(|l| v.levers[*l] != up[*l]) {
                    Some(l) => (through(stand(levers[l])), Some(levers[l])),
                    None => (at(24.0, 4.0), None),
                }
            };
            let reached = use_it.is_some() && view_reach(ui) == use_it;
            let near = reached && here.dist(to) < 1.0;
            if !near {
                return (go(here, to), None);
            }
            if use_it != Some(Target::Keypad) {
                return (at(0.0, 0.0), keys.tap(i, Press::Action));
            }
            // First a wrong code: the pad must refuse it, and lock for a moment.
            wrong |= v.cooldown > 0.0;
            if v.cooldown > 0.0 || code.len() < 3 || pattern.is_none() {
                return REST;
            }
            let digits: Vec<u8> = (0..3).map(|k| code[&k]).collect();
            let digits = if wrong {
                digits
            } else {
                vec![(digits[0] + 1) % 10, 0, 0]
            };
            let Some(press) = keys.tap(i, Press::Action) else {
                return REST;
            };
            ui.digits.clear();
            for d in digits {
                ui.press(Press::Digit(d));
            }
            (at(0.0, 0.0), Some(press))
        },
        finished,
    );
    assert!(wrong, "a wrong code was refused");
    assert_eq!(winners(lab, 3).len(), 3, "all escaped");
}

fn view_reach(ui: &GameUi) -> Option<Target> {
    ui.state.view.as_ref()?.within_reach()
}

#[test]
fn balls_and_blocks() {
    let mut lab = world::<3>();

    // Two play at pool, the third one looks on.
    let mut shots = 0;
    play(
        &mut lab,
        "eight-ball-pool",
        2,
        90,
        |_, ui| {
            if !ui.can_shoot() {
                let place = ui.can_place().then_some(Press::Place);
                return (at(0.0, 0.0), place);
            }
            let Some(View::Pool(v)) = &ui.state.view else {
                return REST;
            };
            let find = |cue: bool| v.balls.iter().filter(move |b| (b.n == 0) == cue);
            let cue = find(true).next().unwrap();
            let far = |b: &&bridge_game_core::pool::ViewBall| (b.x - cue.x).hypot(b.z - cue.z);
            let ball = find(false)
                .min_by(|a, b| far(a).total_cmp(&far(b)))
                .unwrap();
            ui.angle = (ball.z - cue.z).atan2(ball.x - cue.x);
            ui.power = 0.9;
            shots += 1;
            (at(0.0, 0.0), Some(Press::Main))
        },
        |c| {
            let still = |c: &Client| match view(c) {
                Some(View::Pool(v)) if !v.moving => {
                    let spread = v.balls.iter().filter(|b| b.x < 10.0).count();
                    (spread > 2).then(|| v.balls.clone())
                }
                _ => None,
            };
            still(&c[0]).is_some() && still(&c[0]) == still(&c[1])
        },
    );
    look_on(&mut lab, "eight-ball-pool");
    leave(&mut lab);

    let mut keys = Keys::default();
    play(
        &mut lab,
        "tower-chaos",
        3,
        120,
        |i, ui| {
            let Some(View::Tower(v)) = &ui.state.view else {
                return REST;
            };
            let top = v.stack.last().map_or(0.0, |b| b.x);
            let over = (v.crane - top).abs() < 0.5;
            (
                at(0.0, 0.0),
                over.then(|| keys.tap(i, Press::Main)).flatten(),
            )
        },
        |c| {
            let high = |c: &Client| matches!(view(c), Some(View::Tower(v)) if v.placed.iter().all(|p| *p > 1));
            c.iter().all(high)
        },
    );
    leave(&mut lab);

    // One team plays, the other one stands there.
    let mut keys = Keys::default();
    play(
        &mut lab,
        "mini-football",
        3,
        100,
        |i, ui| {
            let Some(View::Football(v)) = &ui.state.view else {
                return REST;
            };
            let me = v.players.iter().find(|p| p.id == v.viewer).unwrap();
            if me.team == 1 {
                return REST;
            }
            let (here, ball) = (at(me.x, me.z), v.ball);
            let goal = at(16.0, 0.0);
            let shot = (goal - ball).norm();
            let behind = at(ball.x - shot.x * 1.1, ball.z - shot.z * 1.1);
            if here.dist(behind) < 0.5 {
                return (shot, keys.tap(i, Press::Action));
            }
            // Not through the ball on the way back.
            let around = here.x > ball.x - 0.4 && (here.z - ball.z).abs() < 1.2;
            let to = if around {
                at(
                    ball.x - 1.5,
                    ball.z + if here.z > ball.z { 1.8 } else { -1.8 },
                )
            } else {
                behind
            };
            (go(here, to), None)
        },
        |c| {
            let goal = |c: &Client| matches!(view(c), Some(View::Football(v)) if v.score[0] > 0);
            c.iter().all(goal)
        },
    );
    leave(&mut lab);

    let mut keys = Keys::default();
    play(
        &mut lab,
        "dodgeball-arena",
        3,
        160,
        |i, ui| {
            let Some(View::Dodgeball(v)) = &ui.state.view else {
                return REST;
            };
            let me = v.players.iter().find(|p| p.id == v.viewer).unwrap();
            if me.team == 1 || me.out {
                return REST;
            }
            let here = at(me.x, me.z);
            if me.holding {
                let Some(foe) = v.players.iter().find(|p| p.team == 1 && !p.out) else {
                    return REST;
                };
                let line = at(-1.0, foe.z);
                if here.dist(line) > 0.5 {
                    return (go(here, line), None);
                }
                let way = at(foe.x, foe.z) - here;
                return (way.norm(), keys.tap(i, Press::Action));
            }
            let mine = v.balls.iter().filter(|b| b.x < 0.3 && !b.held && !b.live);
            let near = mine
                .map(|b| at(b.x, b.z))
                .min_by(|a, b| here.dist(*a).total_cmp(&here.dist(*b)));
            match near {
                Some(ball) if here.dist(ball) < 0.9 => (at(0.0, 0.0), keys.tap(i, Press::Action)),
                Some(ball) => (go(here, ball), None),
                None => REST,
            }
        },
        |c| {
            let hit = |c: &Client| matches!(view(c), Some(View::Dodgeball(v)) if v.players.iter().any(|p| p.team == 1 && p.out));
            c.iter().all(hit)
        },
    );
    leave(&mut lab);
    close(lab);
}

/// The connection of one player breaks in the middle of a match. Without anybody pressing a button
/// they are back in the world and on their own seat of the same round, and can play on.
#[test]
fn a_lost_connection_comes_back_to_the_running_match() {
    let cable = Cable::default();
    let mut lab: Lab<3> = voice_room(|i, server| match i {
        0 => cable.to(server),
        _ => direct(i, server),
    });
    enter(&mut lab);
    let running = |_: &[Client]| true;
    play(&mut lab, "mini-football", 2, 60, |_, _| REST, running);
    let round = game(&lab.clients[0]).unwrap().state.round;
    let me = game(&lab.clients[0]).unwrap().state.you.clone();
    let seat = |c: &Client, me: &str| {
        let players = &game(c)?.state.players;
        players.iter().find(|p| p.id == me).map(|p| p.connected)
    };
    let place = |c: &Client, me: &str| match view(c) {
        Some(View::Football(v)) => v.players.iter().find(|p| p.id == me).map(|p| at(p.x, p.z)),
        _ => None,
    };

    cable.pull();
    lab.wait("the client notices that it is alone", |c| {
        c[0].state.conn != Some(ConnState::Online) && c[0].state.world.is_none()
    });
    lab.wait("the other one keeps playing, and the seat waits", |c| {
        c[0].state.world.is_none() && game(&c[1]).is_some() && seat(&c[1], &me).is_some()
    });
    cable.plug_in();
    lab.wait_for("back at the same match without a button", 30, |c| {
        let same = |g: &GameUi| g.state.phase == Phase::Playing && g.state.round == round;
        game(&c[0]).is_some_and(same) && seat(&c[1], &me) == Some(true)
    });

    let before = place(&lab.clients[1], &me).unwrap();
    lab.clients[0].walking = at(0.0, if before.z > 0.0 { -1.0 } else { 1.0 });
    lab.wait("the other one sees them play on", |c| {
        place(&c[1], &me).is_some_and(|p| p.dist(before) > 1.0)
    });
    leave(&mut lab);
    close(lab);
}

/// Nobody is in a voice room: the server brings the two together, and each of them agrees.
#[test]
fn two_who_look_for_the_same_game_meet_at_it() {
    let mut lab = voice_room::<2>(direct);
    for client in &mut lab.clients {
        let leave = client.state.leave_voice();
        client.send(leave);
    }
    let golf = bridge_game_core::games::lookup("mini-golf").unwrap();
    let ask = lab.clients[0].state.seek_players(golf);
    lab.clients[0].send(ask);
    lab.wait("the first one is told that they wait", |c| {
        let seeking = c[0].state.social.games.seeking.as_ref();
        seeking.is_some_and(|(_, waiting)| *waiting == Some(0))
    });
    let ask = lab.clients[1].state.seek_players(golf);
    lab.clients[1].send(ask);
    lab.wait("both are told of the match", |c| {
        c.iter().all(|c| {
            let games = &c.state.social.games;
            games.found.as_ref().is_some_and(|f| f.players.len() == 2) && games.seeking.is_none()
        })
    });
    assert!(
        lab.clients.iter().all(|c| c.state.voice.is_none()),
        "nobody was moved"
    );
    for client in &mut lab.clients {
        let go = client.state.accept_match();
        client.send(go);
    }
    lab.wait_for("both sit at the game without having walked", 40, |c| {
        c.iter()
            .all(|c| game(c).is_some_and(|g| g.state.players.len() == 2))
    });
    println!("GAME_PASS matchmaking");
    leave(&mut lab);
    close(lab);
}

/// Reads what is open in the panel as often as the window would, and waits for it.
fn with_panel<const N: usize>(lab: &mut Lab<N>, phase: &str, ready: impl Fn(&Client) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while !lab.clients.iter().all(&ready) {
        let shown = |c: &Client| format!("{:?} {:?}", c.state.social.cups, c.state.inbox.notice);
        assert!(
            Instant::now() < deadline,
            "timed out: {phase}: {:?}",
            lab.clients.each_ref().map(shown)
        );
        for client in &mut lab.clients {
            let due = client.state.social_due();
            client.send(due);
        }
        lab.step();
    }
    println!("WORLD_PHASE_PASS {phase}");
}

fn cup(c: &Client) -> Option<&bridge_net::Tournament> {
    c.state.social.cups.list.items.as_ref()?.tournaments.first()
}

#[test]
fn a_tournament_is_decided_by_the_round_the_two_play() {
    let mut lab = voice_room::<2>(direct);
    for client in &mut lab.clients {
        let leave = client.state.leave_voice();
        client.send(leave);
        let server = client.state.channels.keys().next().cloned().unwrap();
        client.state.selected_server = Some(server);
        client.state.toggle_panel(Panel::Games);
    }
    with_panel(&mut lab, "there are none", |c| {
        c.state.social.cups.list.items.is_some()
    });
    let manages = |c: &Client| c.state.social.cups.list.items.as_ref().unwrap().manages;
    assert_eq!(lab.clients.each_ref().map(manages), [true, false]);

    lab.clients[0].state.social.cups.game = "last-one-standing";
    let make = lab.clients[0].state.create_cup("Fixture Cup");
    lab.clients[0].send(make);
    with_panel(&mut lab, "both see the new one", |c| cup(c).is_some());
    let id = cup(&lab.clients[0]).unwrap().id.clone();
    for client in &mut lab.clients {
        let join = client.state.change_cup(Some(CupChange::Join(id.clone())));
        assert!(!join.is_empty(), "nothing else is on its way");
        client.send(join);
    }
    with_panel(&mut lab, "both take part", |c| {
        cup(c).unwrap().players.len() == 2 && !c.state.social.cups.changing()
    });
    let start = (lab.clients[0].state).change_cup(Some(CupChange::Start(id)));
    lab.clients[0].send(start);
    let me = |c: &Client| c.state.me.as_ref().unwrap().id.clone();
    let rival = |c: &Client| opponent(cup(c)?, &me(c)).map(str::to_string);
    with_panel(&mut lab, "each is told whom to play", |c| {
        rival(c).is_some()
    });
    let other = rival(&lab.clients[0]).unwrap();
    assert_eq!(other, me(&lab.clients[1]));

    let server = lab.clients[0].state.selected_server.clone().unwrap();
    let ask = (lab.clients[0].state).invite_to_game(&server, "last-one-standing", &other, "Rival");
    lab.clients[0].send(ask);
    with_panel(&mut lab, "both are told where to meet", |c| {
        c.state.social.games.found.is_some()
    });
    for client in &mut lab.clients {
        let go = client.state.accept_match();
        client.send(go);
    }
    lab.wait_for("both sit at the game", 40, |c| {
        c.iter()
            .all(|c| game(c).is_some_and(|g| g.state.players.len() == 2))
    });
    round(
        &mut lab,
        "last-one-standing",
        2,
        120,
        |i, ui| match &ui.state.view {
            Some(View::LastOne(v)) if i == 0 => over_whole_tiles(v),
            _ => REST,
        },
        finished,
    );
    let won = winners(&lab, 2);
    assert_eq!(won.len(), 1, "one of them won");
    with_panel(&mut lab, "the tournament is over for both", |c| {
        cup(c).unwrap().winner_id.as_ref() == won.first()
    });
    println!("GAME_PASS tournament");
    leave(&mut lab);
    close(lab);
}

/// As many as a match takes. Run alone: `sixteen_in_one_match --test-threads=1`.
#[test]
fn sixteen_in_one_match() {
    const ALL: usize = 16;
    let mut lab = world::<ALL>();
    let moving = 14;
    // What the last one was sent: how often, and the longest time without news.
    let (mut news, mut seen, mut longest) = (0, -1.0, Duration::ZERO);
    let (mut first, mut last) = (None, Instant::now());
    play(
        &mut lab,
        "last-one-standing",
        ALL,
        120,
        |i, ui| {
            let Some(View::LastOne(v)) = &ui.state.view else {
                return REST;
            };
            if i == ALL - 1 && v.time != seen {
                if first.is_some() {
                    longest = longest.max(last.elapsed());
                }
                first.get_or_insert_with(Instant::now);
                (seen, last, news) = (v.time, Instant::now(), news + 1);
            }
            assert_eq!(v.players.len(), ALL);
            if i < moving {
                over_whole_tiles(v)
            } else {
                REST
            }
        },
        finished,
    );
    let took = last.duration_since(first.unwrap()).as_secs_f64();
    println!(
        "SIXTEEN news {:.1} a second, longest gap {} ms",
        f64::from(news) / took,
        longest.as_millis()
    );
    let won = winners(&lab, ALL);
    assert_eq!(won.len(), 1, "{won:?}");
    let of = |c: &Client| game(c).unwrap().state.you.clone();
    let movers: Vec<_> = lab.clients[..moving].iter().map(of).collect();
    assert!(movers.contains(&won[0]), "who stands still falls first");
    leave(&mut lab);
    close(lab);
}
