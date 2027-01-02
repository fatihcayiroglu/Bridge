use super::*;

/// The server's movement rules (`server/socket/handlers/social-world.ts`), fed over a link with
/// delay and jitter.
struct Server {
    at: Vec2,
    sequence: u64,
    moved_at: f64,
    revision: u64,
    refused: Vec<String>,
}

impl Server {
    fn receive(&mut self, now: f64, sequence: u64, to: Vec2) -> WorldEvent {
        let elapsed = now - self.moved_at;
        let step = (to.x - self.at.x).hypot(to.z - self.at.z);
        let code = if sequence <= self.sequence {
            "REPLAYED"
        } else if elapsed < 0.05 || step > 1.0 + 1e-9 || step > 4.0 * elapsed + 1e-9 {
            "TOO_FAST"
        } else if !world::walkable(self.at, to) {
            "BLOCKED"
        } else {
            (self.at, self.sequence, self.moved_at) = (to, sequence, now);
            self.revision += 1;
            return WorldEvent::Avatar {
                revision: self.revision,
                avatar: person("me", to, sequence),
            };
        };
        self.refused.push(code.into());
        WorldEvent::Refused {
            op: "move".into(),
            code: code.into(),
            at: Some(self.at),
        }
    }
}

fn person(id: &str, at: Vec2, sequence: u64) -> AvatarState {
    AvatarState {
        user_id: id.into(),
        name: id.to_uppercase(),
        look: Appearance::default(),
        emote: Emote::None,
        at,
        sequence,
    }
}

fn at(x: f64, z: f64) -> Vec2 {
    Vec2::new(x, z)
}

fn world_with(others: &[&str], start: Vec2) -> WorldUi {
    let mut avatars = vec![person("me", start, 0)];
    avatars.extend(others.iter().map(|id| person(id, at(0.0, 0.0), 0)));
    WorldUi::new("c1".into(), "me".into(), 1, false, avatars, Room::default()).unwrap()
}

/// Walks for `seconds` with a delay per direction from `delay`; returns the client and the server.
fn walk(
    start: Vec2,
    seconds: f64,
    keys: impl FnMut(f64) -> Vec2,
    delay: impl FnMut() -> f64,
) -> (WorldUi, Server) {
    walk_on(world_with(&[], start), seconds, keys, delay)
}

/// The same for somebody who is in the world already.
fn walk_on(
    mut ui: WorldUi,
    seconds: f64,
    mut keys: impl FnMut(f64) -> Vec2,
    mut delay: impl FnMut() -> f64,
) -> (WorldUi, Server) {
    let start = ui.position();
    let mut server = Server {
        at: start,
        sequence: 0,
        moved_at: 99.0,
        revision: 1,
        refused: vec![],
    };
    let mut up = VecDeque::<(f64, u64, Vec2)>::new();
    let mut down = VecDeque::<(f64, WorldEvent)>::new();
    let mut now = 100.0;
    while now < 100.0 + seconds {
        now += 1.0 / 60.0;
        while up.front().is_some_and(|(t, ..)| *t <= now) {
            let (_, sequence, to) = up.pop_front().unwrap();
            down.push_back((now + delay(), server.receive(now, sequence, to)));
        }
        while down.front().is_some_and(|(t, _)| *t <= now) {
            assert_eq!(ui.apply(down.pop_front().unwrap().1), Outcome::Stay);
        }
        if let Some(WorldCommand::Move { sequence, to }) = ui.tick(now, keys(now - 100.0)) {
            up.push_back((now + delay(), sequence, to));
        }
    }
    (ui, server)
}

#[test]
fn walking_reaches_the_server_at_full_speed_and_is_never_refused() {
    // Released after four seconds; the last second lets the rest arrive.
    let keys = |t| if t < 4.0 { at(1.0, 0.0) } else { at(0.0, 0.0) };
    let (ui, server) = walk(at(-14.0, 0.0), 5.0, keys, || 0.04);
    assert!(server.refused.is_empty(), "{:?}", server.refused);
    assert!((server.at.x - -2.0).abs() < 0.2, "{:?}", server.at);
    assert_eq!(ui.position(), server.at, "both agree once it stands still");
}

#[test]
fn a_place_on_the_map_is_walked_to_and_a_key_ends_that() {
    let still = |_| at(0.0, 0.0);
    // From the plaza past the fountain to a game in the arcade, and the server agrees with each step.
    let golf = at(-12.0, 23.0);
    let mut ui = world_with(&[], at(0.0, 0.0));
    ui.walk_to(golf);
    assert_eq!(ui.walks_to(), Some(golf));
    let (ui, server) = walk_on(ui, 14.0, still, || 0.04);
    assert!(server.refused.is_empty(), "{:?}", server.refused);
    assert_eq!((ui.walks_to(), ui.position()), (None, server.at));
    assert_eq!(ui.portal().unwrap().id, "mini-golf");

    let mut ui = world_with(&[], at(0.0, 0.0));
    ui.walk_to(golf);
    let back = |t| {
        if t > 1.0 && t < 1.1 {
            at(0.0, -1.0)
        } else {
            at(0.0, 0.0)
        }
    };
    let (ui, _) = walk_on(ui, 10.0, back, || 0.04);
    assert!(ui.walks_to().is_none() && ui.position().z < 5.0);

    // On a bad connection the server puts them back; they go on from there.
    let mut rng = bridge_game_core::kit::Rng::new(3);
    let mut ui = world_with(&[], at(0.0, 0.0));
    ui.walk_to(at(32.0, 32.0));
    let (ui, server) = walk_on(ui, 40.0, still, move || 0.03 + rng.next_f64() * 0.12);
    assert_eq!(ui.position(), server.at);
    let off = (server.at.x - 32.0).hypot(server.at.z - 32.0);
    assert!(off < 0.5, "{:?}", server.at);
}

#[test]
fn walking_around_props_on_a_bad_connection_ends_where_the_server_says() {
    let mut rng = bridge_game_core::kit::Rng::new(3);
    let mut turns = bridge_game_core::kit::Rng::new(5);
    let mut dir = at(0.0, 0.0);
    let mut next = 0.0;
    let keys = move |t: f64| {
        if t > 50.0 {
            return at(0.0, 0.0);
        }
        if t >= next {
            next = t + 0.7;
            dir = at(turns.next_f64() - 0.5, turns.next_f64() - 0.5);
        }
        dir
    };
    let (ui, server) = walk(at(0.0, 0.0), 53.0, keys, move || {
        0.03 + rng.next_f64() * 0.12
    });
    assert_eq!(ui.position(), server.at);
    assert!(server.sequence > 100);
    // Early steps are walked again; a wrong path would be the client's mistake.
    assert!(!server.refused.iter().any(|c| c != "TOO_FAST"));
}

#[test]
fn a_blocked_step_puts_the_avatar_back() {
    let mut ui = world_with(&[], at(-14.0, 0.0));
    ui.tick(1.0, at(1.0, 0.0));
    let mut sent = None;
    for i in 1..20 {
        sent = sent.or(ui.tick(1.0 + f64::from(i) / 60.0, at(1.0, 0.0)));
    }
    assert!(matches!(sent, Some(WorldCommand::Move { sequence: 1, .. })));
    ui.apply(WorldEvent::Refused {
        op: "move".into(),
        code: "BLOCKED".into(),
        at: Some(at(-14.0, 0.0)),
    });
    assert_eq!(ui.position(), at(-14.0, 0.0));
}

/// A server under load refuses steps without saying where the avatar is.
#[test]
fn steps_that_the_server_could_not_take_do_not_strand_the_avatar() {
    let mut ui = world_with(&[], at(-14.0, 0.0));
    let mut server = Server {
        at: at(-14.0, 0.0),
        sequence: 0,
        moved_at: 0.0,
        revision: 1,
        refused: vec![],
    };
    let mut steps = 0;
    for i in 0..60 * 12 {
        let now = 1.0 + f64::from(i) / 60.0;
        let dir = if i < 60 * 4 {
            at(1.0, 0.0)
        } else {
            at(0.0, 0.0)
        };
        if let Some(WorldCommand::Move { sequence, to }) = ui.tick(now, dir) {
            steps += 1;
            let answer = if steps % 3 == 2 {
                WorldEvent::Refused {
                    op: "move".into(),
                    code: "UNAVAILABLE".into(),
                    at: None,
                }
            } else {
                server.receive(now, sequence, to)
            };
            ui.apply(answer);
        }
    }
    assert!(server.at.x > -4.0, "{:?}", server.at);
    assert_eq!(ui.position(), server.at);

    // Even a place far from the own path does not stop it for good.
    ui.apply(WorldEvent::Refused {
        op: "move".into(),
        code: "TOO_FAST".into(),
        at: Some(at(-14.0, 0.0)),
    });
    for i in 0..60 {
        ui.tick(13.0 + f64::from(i) / 60.0, at(0.0, 0.0));
    }
    assert_eq!(ui.position(), at(-14.0, 0.0));
}

#[test]
fn a_lost_answer_stops_the_avatar_only_for_a_while() {
    let mut ui = world_with(&[], at(-14.0, 0.0));
    let mut sent = 0;
    for i in 0..60 * 5 {
        sent += usize::from(ui.tick(1.0 + f64::from(i) / 60.0, at(1.0, 0.0)).is_some());
        assert!(ui.position().x + 14.0 < MAX_AHEAD + 1.1);
    }
    assert_eq!(sent, 2);
}

#[test]
fn a_late_update_does_not_bring_back_who_left_but_returning_works() {
    let mut ui = world_with(&["bob"], at(4.0, 0.0));
    let left = |revision| WorldEvent::Left {
        revision,
        user_id: "bob".into(),
        reason: "left".into(),
    };
    let update = |revision| WorldEvent::Avatar {
        revision,
        avatar: person("bob", at(1.0, 1.0), 1),
    };
    ui.apply(left(5));
    assert_eq!(ui.count(), 1);
    ui.apply(update(4));
    assert_eq!(ui.count(), 1);
    ui.apply(update(6));
    assert_eq!(ui.count(), 2);
    ui.apply(left(5));
    assert_eq!(ui.count(), 2, "an old departure");
    let old = person("bob", at(9.0, 9.0), 0);
    ui.apply(WorldEvent::Avatar {
        revision: 5,
        avatar: old,
    });
    assert_eq!(ui.others().next().unwrap().at, at(1.0, 1.0));
}

#[test]
fn being_out_of_the_world_says_why() {
    let out = |event| world_with(&["bob"], at(4.0, 0.0)).apply(event);
    let left = |reason: &str| WorldEvent::Left {
        revision: 9,
        user_id: "me".into(),
        reason: reason.into(),
    };
    let refused = |op: &str, code: &str| WorldEvent::Refused {
        op: op.into(),
        code: code.into(),
        at: None,
    };
    use WorldNotice as N;
    assert_eq!(out(left("left")), Outcome::Out(None));
    assert_eq!(out(left("removed")), Outcome::Out(Some(N::Removed)));
    assert_eq!(out(left("replaced")), Outcome::Out(Some(N::Replaced)));
    assert_eq!(out(left("timeout")), Outcome::Out(Some(N::Lost)));
    for op in ["move", "heartbeat", "emote"] {
        let lost = out(refused(op, "NOT_IN_WORLD"));
        assert_eq!(lost, Outcome::Out(Some(N::Lost)));
    }
    // The other person left; this one did not.
    assert_eq!(out(refused("report", "NOT_IN_WORLD")), Outcome::Stay);
}

#[test]
fn others_walk_smoothly_and_hidden_people_are_not_drawn() {
    let mut ui = world_with(&["bob"], at(4.0, 0.0));
    ui.tick(1.0, at(0.0, 0.0));
    ui.apply(WorldEvent::Avatar {
        revision: 2,
        avatar: person("bob", at(0.45, 0.0), 1),
    });
    let mut seen = vec![];
    for i in 1..=12 {
        ui.tick(1.0 + f64::from(i) / 60.0, at(0.0, 0.0));
        seen.push(ui.labels(&BTreeSet::new())[0].1[0]);
    }
    assert!(seen.windows(2).all(|w| w[1] >= w[0] && w[1] - w[0] < 0.1));
    assert_eq!(*seen.last().unwrap(), 0.45);
    let hidden = BTreeSet::from(["bob".to_owned()]);
    let drawn = |hidden| ui.scene(hidden, false).prims.len();
    assert!(drawn(&hidden) < drawn(&BTreeSet::new()));
    assert!(ui.labels(&hidden).is_empty());
}

#[test]
fn a_wave_ends_by_itself_and_sitting_does_not() {
    for (emote, lasts) in [(Emote::Wave, false), (Emote::Sit, true)] {
        let mut ui = world_with(&["bob"], at(4.0, 0.0));
        ui.tick(1.0, at(0.0, 0.0));
        let standing = ui.scene(&BTreeSet::new(), false);
        let mut bob = person("bob", at(0.0, 0.0), 0);
        bob.emote = emote;
        ui.apply(WorldEvent::Avatar {
            revision: 2,
            avatar: bob,
        });
        ui.tick(1.1, at(0.0, 0.0));
        assert_ne!(ui.scene(&BTreeSet::new(), false), standing);
        // Without motion the wave is one raised hand, the same at any time.
        let calm = ui.scene(&BTreeSet::new(), true);
        assert_ne!(calm, standing);
        ui.tick(1.7, at(0.0, 0.0));
        assert_eq!(ui.scene(&BTreeSet::new(), true), calm);
        ui.tick(1.1 + EMOTE_SECONDS + 0.1, at(0.0, 0.0));
        assert_eq!(
            ui.scene(&BTreeSet::new(), false) != standing,
            lasts,
            "{emote:?}"
        );
    }
}

#[test]
fn messages_are_read_strictly_and_written_as_the_server_expects() {
    let look = Appearance::random(9);
    assert_eq!(look_from_json(&look_json(&look)), Some(look));
    let avatar = json!({ "userId": "bob", "name": "Bob", "appearance": look_json(&look),
        "emote": "sit", "x": 1.5, "z": -2, "sequence": 3 });
    let read = |event: &str, payload: Value| WorldEvent::from_json(event, &payload);
    let payload = json!({ "channelId": "c1", "revision": 7, "avatar": avatar });
    let (channel, event) = read("world:avatar", payload.clone()).unwrap();
    assert_eq!(channel, "c1");
    let WorldEvent::Avatar {
        revision: 7,
        avatar,
    } = event
    else {
        panic!("{event:?}")
    };
    assert_eq!((avatar.emote, avatar.at), (Emote::Sit, at(1.5, -2.0)));
    for (path, bad) in [
        ("/avatar/x", json!(1000)),
        ("/avatar/x", json!("1")),
        ("/avatar/emote", json!("fly")),
        ("/avatar/appearance/hat", json!(6)),
        ("/avatar/appearance/hat", json!(256)),
        ("/avatar/sequence", json!(-1)),
        ("/revision", json!(null)),
        ("/channelId", json!(null)),
    ] {
        let mut broken = payload.clone();
        *broken.pointer_mut(path).unwrap() = bad;
        assert_eq!(read("world:avatar", broken), None, "{path}");
    }
    let to = at(1.0, 2.0);
    assert_eq!(
        WorldCommand::Move { sequence: 4, to }.wire("c1"),
        (
            "world:move",
            json!({ "channelId": "c1", "sequence": 4, "x": 1.0, "z": 2.0 })
        )
    );
}

#[test]
fn a_round_of_mini_golf_starts_on_a_course_of_the_community_or_on_the_three_holes() {
    let on = |course: Option<&str>| {
        WorldCommand::GameStartOn {
            course: course.map(str::to_owned),
        }
        .wire("c1")
    };
    assert_eq!(
        on(Some("k1")),
        (
            "world:game-start",
            json!({ "channelId": "c1", "course": "k1" })
        )
    );
    assert_eq!(
        on(None),
        (
            "world:game-start",
            json!({ "channelId": "c1", "course": null })
        )
    );
    assert_eq!(
        WorldCommand::GameStart.wire("c1"),
        ("world:game-start", json!({ "channelId": "c1" }))
    );
}

#[test]
fn a_person_who_stands_still_stays_and_costs_no_drawing() {
    let mut ui = world_with(&["bob"], at(4.0, 0.0));
    let mut beats = 0;
    ui.tick(1.0, at(1.0, 0.0));
    let scenes: Vec<_> = (1..=30 * 25)
        .map(|i| {
            let command = ui.tick(1.0 + f64::from(i) / 30.0, at(0.0, 0.0));
            beats += usize::from(command == Some(WorldCommand::Heartbeat));
            ui.scene(&BTreeSet::new(), false)
        })
        .collect();
    assert_eq!(beats, 2, "well within the server's 30 seconds");
    assert!(scenes[60..].windows(2).all(|w| w[0] == w[1]));
}

#[test]
fn the_room_comes_with_the_state_and_changes_only_forward() {
    let look = look_json(&Appearance::default());
    let me = json!({ "userId": "me", "name": "Me", "appearance": look, "emote": "none", "x": -8, "z": -8, "sequence": 0 });
    let room = json!({ "theme": "night", "items": [{ "kind": "crate", "x": -8, "z": -12, "turned": false }], "version": 2 });
    let state = json!({ "channelId": "c1", "you": "me", "revision": 1, "canRemove": false, "avatars": [me], "room": room });
    let (_, WorldEvent::State { room, avatars, .. }) =
        WorldEvent::from_json("world:state", &state).unwrap()
    else {
        panic!()
    };
    assert_eq!(
        (room.theme, room.items.len(), room.version),
        (room::Theme::Night, 1, 2)
    );
    // From a server without rooms, and with a room that cannot be: the plain square.
    let mut old = state.clone();
    old.as_object_mut().unwrap().remove("room");
    let mut odd = state.clone();
    *odd.pointer_mut("/room/items/0/kind").unwrap() = json!("sofa");
    for payload in [old, odd] {
        let (_, WorldEvent::State { room, .. }) =
            WorldEvent::from_json("world:state", &payload).unwrap()
        else {
            panic!()
        };
        assert_eq!(room, Room::default());
    }
    assert_eq!(
        WorldEvent::from_json(
            "world:room",
            &json!({ "channelId": "c1", "revision": 3, "room": { "theme": "pink", "items": [] } })
        ),
        None
    );

    let mut ui = WorldUi::new("c1".into(), "me".into(), 1, false, avatars, room).unwrap();
    let change = |revision, theme: &str, version| {
        WorldEvent::from_json("world:room", &json!({ "channelId": "c1", "revision": revision, "room": { "theme": theme, "items": [], "version": version } })).unwrap().1
    };
    ui.apply(change(5, "winter", 3));
    assert_eq!(ui.room.theme, room::Theme::Winter);
    // A late message of an older room changes nothing.
    ui.apply(change(4, "garden", 2));
    ui.apply(change(6, "garden", 2));
    assert_eq!(ui.room.theme, room::Theme::Winter);
}

#[test]
fn steps_go_around_the_things_of_the_room_and_the_server_may_move_this_person() {
    let crate_at = room::Item {
        kind: room::Kind::Crate,
        x: -8.0,
        z: -12.0,
        turned: false,
    };
    let room = Room {
        items: vec![crate_at],
        ..Room::default()
    };
    let mut ui = WorldUi::new(
        "c1".into(),
        "me".into(),
        1,
        false,
        vec![person("me", at(-8.0, -8.0), 0)],
        room,
    )
    .unwrap();
    // Straight down into the crate: the avatar stops in front of it or slides past it, never enters it.
    let mut now = 0.0;
    for _ in 0..200 {
        now += 0.05;
        let _ = ui.tick(now, Vec2::new(0.0, -1.0));
        assert!(
            ui.room.allows(ui.position(), ui.position()),
            "{:?}",
            ui.position()
        );
    }
    // A way to the other side leads around it.
    ui.walk_to(at(-8.0, -14.0));
    assert!(ui.walks_to().is_some());

    // Put where a thing now is, the server moves this person: they are drawn there.
    let mut ui = world_with(&[], at(0.0, 0.0));
    ui.apply(WorldEvent::Avatar {
        revision: 2,
        avatar: person("me", at(1.5, 0.0), 0),
    });
    assert_eq!(ui.position(), at(1.5, 0.0));
}

#[test]
fn a_voice_is_heard_as_near_as_it_is_and_from_its_side() {
    use super::{OUT_OF_EARSHOT, heard_from};
    let me = Vec2::new(0.0, 0.0);
    let near = heard_from(me, Vec2::new(1.0, 0.0));
    assert_eq!(near.gain, 1.0, "as sent up to two metres");
    assert!(
        (near.pan - 0.4).abs() < 1e-6,
        "close by there is little side"
    );
    let right = heard_from(me, Vec2::new(10.0, 0.0));
    assert!((right.gain - 0.2).abs() < 1e-6 && (right.pan - 0.8).abs() < 1e-6);
    let left = heard_from(me, Vec2::new(-10.0, 0.0));
    assert!((left.pan + 0.8).abs() < 1e-6);
    let ahead = heard_from(me, Vec2::new(0.0, -20.0));
    assert!((ahead.gain - 0.1).abs() < 1e-6 && ahead.pan.abs() < 1e-6);
    assert_eq!(
        heard_from(me, Vec2::new(0.0, OUT_OF_EARSHOT)).gain,
        0.0,
        "out of earshot"
    );
}
