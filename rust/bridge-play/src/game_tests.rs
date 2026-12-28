use super::*;
use bridge_game_core::{
    games::Game,
    golf,
    kit::Rng,
    pool::{self, ViewBall},
};

/// What the real server modules send, and garbage in the same places.
#[test]
fn reads_every_game_and_nothing_a_server_should_not_send() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../bridge-game-core/vectors/views.json"
    );
    let cases = std::fs::read_to_string(path).unwrap();
    let cases: Vec<Value> = serde_json::from_str(&cases).unwrap();
    let mut seen = std::collections::BTreeSet::new();
    for case in &cases {
        let message = json!({
            "game": case["game"], "phase": "playing", "round": 1, "host": "p0", "you": "p0",
            "players": [{ "id": "p0", "name": "Ayşe", "connected": true, "inRound": true }],
            "view": case["view"], "result": null,
        });
        let state = GameState::from_json(&message).unwrap_or_else(|| panic!("{message}"));
        assert_eq!((state.phase, state.name("p0")), (Phase::Playing, "Ayşe"));
        seen.insert(state.info.id);

        let bad = |change: &dyn Fn(&mut Value)| {
            let mut message = message.clone();
            change(&mut message);
            assert_eq!(GameState::from_json(&message), None, "{message}");
        };
        bad(&|m| m["game"] = "chess".into());
        bad(&|m| m["phase"] = "paused".into());
        bad(&|m| m["view"] = json!({}));
        bad(&|m| m["players"] = vec![m["players"][0].clone(); 17].into());
        bad(&|m| m["result"] = json!({ "winners": [1] }));
        for list in ["players", "balls", "karts", "runners"] {
            if message["view"][list][0]["x"].is_number() {
                bad(&|m| m["view"][list][0]["x"] = 1e300.into());
            }
        }
    }
    assert_eq!(seen.len(), games::CATALOG.len());
}

fn state(id: &str, view: Option<View>, phase: Phase) -> GameState {
    let player = |id: &str, name: &str| Player {
        id: id.into(),
        name: name.into(),
        connected: true,
    };
    GameState {
        info: games::lookup(id).unwrap(),
        phase,
        round: 1,
        host: Some("a".into()),
        you: "a".into(),
        players: vec![player("a", "Ayşe"), player("ab", "Barış")],
        view,
        result: None,
        watching: false,
        watchers: 0,
    }
}

/// The camera goes with one player after the other; nothing a watcher presses reaches the game.
#[test]
fn who_watches_follows_the_players_and_plays_nothing() {
    let game = Game::new("parkour-party", &["a", "ab"], 1).unwrap();
    let watched = |view| GameState {
        you: "z".into(),
        watching: true,
        ..state("parkour-party", Some(view), Phase::Playing)
    };
    let mut ui = GameUi::new(watched(game.view("")), 10.0);
    assert!(!ui.plays() && !ui.is_host() && !ui.can_join() && ui.can_follow());
    let seen = |player: &str| game.view(player).scene().focus;
    assert_eq!((ui.follows(), ui.scene().focus), (Some("Ayşe"), seen("a")));
    ui.follow_next();
    assert_eq!(
        (ui.follows(), ui.scene().focus),
        (Some("Barış"), seen("ab"))
    );
    ui.update(watched(game.view("")));
    assert_eq!(ui.follows(), Some("Barış"), "who was chosen stays chosen");
    assert!(ui.hud(Locale::En).contains(&"Spectating".to_owned()));
    assert_eq!(ui.labels().len(), 2, "both have their names");
    ui.press(Press::Main);
    let run = Held {
        dir: Vec2::new(1.0, 0.0),
        jump: true,
        action: true,
    };
    assert_eq!(ui.tick(11.0, run), None);
    // Whom they followed is gone; then the round is over and a seat is free.
    let mut alone = game.clone();
    alone.remove("ab");
    ui.update(watched(alone.view("")));
    assert_eq!((ui.follows(), ui.can_follow()), (Some("Ayşe"), false));
    ui.update(GameState {
        phase: Phase::Finished,
        ..watched(alone.view(""))
    });
    assert!(ui.can_join());

    // Where the picture shows the whole table there is nobody to follow, and nothing is "yours".
    for (id, own) in [
        ("eight-ball-pool", "Your"),
        ("tower-chaos", "your"),
        ("mini-golf", "Your"),
    ] {
        let game = Game::new(id, &["a", "ab"], 1).unwrap();
        let state = GameState {
            watching: true,
            ..state(id, Some(game.view("")), Phase::Playing)
        };
        let ui = GameUi::new(state, 10.0);
        assert!(!ui.can_follow() && !ui.can_shoot() && !ui.can_place() && !ui.can_drop());
        assert_eq!(ui.follows(), None);
        let hud = ui.hud(Locale::En).join("\n");
        assert!(!hud.contains(own) && !hud.contains("(you)"), "{hud}");
    }
}

fn playing(id: &str) -> GameUi {
    let game = Game::new(id, &["a", "ab"], 1).unwrap();
    GameUi::new(state(id, Some(game.view("a")), Phase::Playing), 10.0)
}

const NONE: Held = Held {
    dir: Vec2 { x: 0.0, z: 0.0 },
    jump: false,
    action: false,
};

fn stick(x: f64, z: f64, jump: bool, action: bool) -> Intent {
    Intent::stick(x, z, jump, action).unwrap()
}

#[test]
fn movement_is_sent_when_it_changes_and_a_quick_tap_counts() {
    let mut ui = playing("mini-football");
    let right = Held {
        dir: Vec2::new(1.0, 0.0),
        ..NONE
    };
    assert_eq!(ui.tick(10.1, NONE), Some((1, STILL)), "a clean start");
    assert_eq!(ui.tick(10.2, NONE), None);
    assert_eq!(
        ui.tick(10.3, right),
        Some((2, stick(1.0, 0.0, false, false)))
    );
    assert_eq!(
        ui.tick(10.32, NONE),
        None,
        "not faster than the server steps"
    );
    assert_eq!(ui.tick(10.4, NONE), Some((3, STILL)));
    // Pressed and released between two frames.
    ui.press(Press::Main);
    ui.press(Press::Action);
    assert_eq!(ui.tick(10.5, NONE), Some((4, stick(0.0, 0.0, true, true))));
    assert_eq!(ui.tick(10.6, NONE), Some((5, STILL)));
    ui.refused();
    assert_eq!(ui.tick(10.7, NONE), Some((6, STILL)), "said again");
    // Two keys at once are not faster than one.
    let both = Held {
        dir: Vec2::new(1.0, 1.0),
        ..NONE
    };
    let Some((7, Intent::Stick { dir, .. })) = ui.tick(10.8, both) else {
        panic!()
    };
    assert!((dir.x.hypot(dir.z) - 1.0).abs() < 1e-9);
    ui.update(state("mini-football", None, Phase::Finished));
    assert_eq!(ui.tick(10.9, right), None, "nothing to play");
}

#[test]
fn only_the_player_whose_turn_it_is_can_shoot_or_drop() {
    let mut mine = playing("mini-golf");
    let mut golf = golf::Golf::new(&["a", "ab"], &mut Rng::new(1));
    golf.order = vec!["a".into(), "ab".into()];
    mine.update(state(
        "mini-golf",
        Some(View::Golf(golf.view("a"))),
        Phase::Playing,
    ));
    assert!(mine.can_shoot() && mine.can_start() == mine.can_drop());
    let aimed = mine.scene().prims.len();
    let turn = Held {
        dir: Vec2::new(1.0, -1.0),
        ..NONE
    };
    for i in 1..=200 {
        assert_eq!(mine.tick(10.0 + f64::from(i) * 0.1, turn), None);
    }
    assert!(mine.angle > 20.0 && mine.power == 1.0);
    assert!(
        mine.scene().prims.len() > aimed,
        "more power, a longer line"
    );
    mine.press(Press::Main);
    let Some((1, Intent::Shot { angle, power })) = mine.tick(31.0, NONE) else {
        panic!()
    };
    assert!(angle.abs() <= std::f64::consts::PI && power == 1.0);
    assert!((angle.cos() - mine.angle.cos()).abs() < 1e-9);

    golf.order.reverse();
    let theirs = state(
        "mini-golf",
        Some(View::Golf(golf.view("a"))),
        Phase::Playing,
    );
    mine.update(theirs);
    assert!(!mine.can_shoot());
    mine.press(Press::Main);
    mine.press(Press::Place);
    assert_eq!(mine.tick(32.0, NONE), None);

    let mut tower = playing("tower-chaos");
    let Some(View::Tower(mut view)) = tower.state.view.clone() else {
        panic!()
    };
    for (turn, sent) in [("a", Some((1, Intent::Drop))), ("ab", None)] {
        view.turn = turn.into();
        let view = Some(View::Tower(view.clone()));
        tower.update(state("tower-chaos", view, Phase::Playing));
        assert_eq!(tower.can_drop(), sent.is_some());
        tower.press(Press::Main);
        assert_eq!(tower.tick(11.0 + tower.now, NONE), sent);
    }
}

#[test]
fn the_cue_ball_is_placed_only_with_ball_in_hand() {
    let mut view = pool::View {
        players: vec!["a".into(), "ab".into()],
        shooter: "a".into(),
        groups: vec![],
        ball_in_hand: false,
        moving: false,
        event: String::new(),
        viewer: "a".into(),
        balls: vec![ViewBall {
            n: 0,
            x: 9.0,
            z: 4.0,
        }],
    };
    let show = |view: &pool::View| {
        state(
            "eight-ball-pool",
            Some(View::Pool(view.clone())),
            Phase::Playing,
        )
    };
    let mut ui = GameUi::new(show(&view), 1.0);
    ui.press(Press::Place);
    assert_eq!(ui.tick(2.0, NONE), None);
    view.ball_in_hand = true;
    ui.update(show(&view));
    assert!(ui.can_place());
    ui.press(Press::Place);
    let at = Vec2::new(5.0, 5.0);
    assert_eq!(ui.tick(3.0, NONE), Some((1, Intent::Place { at })));
}

#[test]
fn the_keypad_needs_three_digits() {
    let mut ui = playing("escape-room");
    let Some(View::Escape(mut view)) = ui.state.view.clone() else {
        panic!()
    };
    ui.press(Press::Digit(1));
    assert!(ui.digits.is_empty(), "not at the keypad");
    let place = Target::ALL.into_iter().find_map(|_| {
        let grid = (0..300).flat_map(|x| (0..120).map(move |z| (x, z)));
        let mut spots = grid.map(|(x, z)| (f64::from(x) * 0.1, f64::from(z) * 0.1));
        spots.find(|(x, z)| {
            bridge_game_core::escape::nearest_interactable(*x, *z) == Some(Target::Keypad)
        })
    });
    let me = view.players.iter_mut().find(|p| p.id == "a").unwrap();
    (me.x, me.z) = place.unwrap();
    let view = Some(View::Escape(view));
    ui.update(state("escape-room", view, Phase::Playing));
    assert!(ui.at_keypad());
    ui.tick(10.1, NONE);
    for d in [4, 7] {
        ui.press(Press::Digit(d));
    }
    ui.press(Press::Action);
    assert_eq!((ui.tick(10.2, NONE), ui.digits.len()), (None, 2));
    // A gamepad has no digits: one more, and higher.
    ui.press(Press::NextDigit);
    ui.press(Press::RaiseDigit);
    assert_eq!(ui.digits.last(), Some(&1));
    ui.digits.pop();
    ui.press(Press::Digit(0));
    ui.press(Press::Action);
    let (2, sent) = ui.tick(10.3, NONE).unwrap() else {
        panic!()
    };
    let want = json!({ "kind": "interact", "target": "keypad", "code": "470" });
    assert_eq!(intent_json(&sent), want);
    assert!(ui.digits.is_empty());
}

#[test]
fn pictures_move_smoothly_and_jumps_stay_jumps() {
    let at = |x: f64, floor: usize| {
        let mut prims = vec![cube(0.0, 0.0, 0.0, 9.0, 0.1, 9.0, [0.5; 3]); floor];
        prims.push(cube(x, 0.5, 0.0, 1.0, 1.0, 1.0, [1.0; 3]));
        Scene {
            prims,
            ..waiting_room()
        }
    };
    let x = |scene: &Scene| scene.prims.last().unwrap().p[0];
    assert_eq!(x(&between(&at(0.0, 3), &at(1.0, 3), 0.25)), 0.25);
    assert_eq!(
        x(&between(&at(0.0, 5), &at(1.0, 3), 0.25)),
        0.25,
        "scenery gone"
    );
    assert_eq!(
        x(&between(&at(0.0, 3), &at(9.0, 3), 0.25)),
        9.0,
        "respawned"
    );
    let mut turned = [at(0.0, 1), at(0.0, 1)];
    turned[0].prims[1].r = 3.1;
    turned[1].prims[1].r = -3.1;
    let r = between(&turned[0], &turned[1], 0.5).prims[1].r;
    assert!(
        (r.abs() - std::f64::consts::PI).abs() < 0.01,
        "the short way: {r}"
    );
}

#[test]
fn names_replace_ids() {
    let mut ui = playing("mini-golf");
    let Some(View::Golf(mut view)) = ui.state.view.clone() else {
        panic!()
    };
    view.turn = Some("ab".into());
    view.event = "ab shot".into();
    ui.update(state("mini-golf", Some(View::Golf(view)), Phase::Playing));
    assert_eq!(ui.hud(Locale::En)[1..], ["Turn: Barış", "Barış shot"]);
    assert_eq!(ui.hud(Locale::Tr)[1..], ["Sıra: Barış", "Barış vurdu"]);
    let football = playing("mini-football");
    let labels = football.labels();
    let [(name, _)] = &labels[..] else {
        panic!("{labels:?}")
    };
    assert_eq!(name, "Barış");
}

/// Every view after the first ten seconds of a fall used to be refused, so the round stood still on the screen.
#[test]
fn a_long_round_stays_drawable_for_who_fell() {
    use bridge_game_core::lastone::LastOne;
    let mut game = LastOne::new(&["a", "b", "c"], &mut Rng::new(13));
    game.players[2].pos.x = 50.0;
    for _ in 0..1200 {
        for player in &mut game.players[..2] {
            player.air = 1.0; // Still jumping.
        }
        game.tick(0.05);
        assert!(drawable(&View::LastOne(game.view("c")).scene()));
    }
    assert!(!game.done && game.players[2].out_at.is_some());
}
