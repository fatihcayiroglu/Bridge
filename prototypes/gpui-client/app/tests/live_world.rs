//! The 3D social world between two native clients and a REAL Bridge server and SFU: login, voice
//! admission, entry, walking, avatars, a game behind a portal, reports and removal, all through the client's own backend.
//! Run explicitly with `BRIDGE_G6_URL` pointing to a disposable loopback lab started with
//! `SOCIAL_WORLD_ENABLED=true`, inside `scripts/audio-fixture.sh` (no physical media inputs).

use std::time::{Duration, Instant};

use bridge_game_core::{
    avatar::{Appearance, Emote},
    games::View,
    kit::Vec2,
    world::PORTALS,
};
use bridge_gpui_client::world::{
    Reason, WorldCommand, WorldNotice,
    game::{Phase, Press},
};

mod world_lab;
use world_lab::{Client, Lab, direct, voice_room};

#[test]
fn two_native_clients_share_the_world() {
    let mut lab: Lab<2> = voice_room(direct);
    let looks = [3, 4].map(Appearance::random);
    for (client, look) in lab.clients.iter_mut().zip(looks) {
        client.state.world_look = look;
        let enter = client.state.enter_world();
        assert_eq!(enter.len(), 1);
        client.send(enter);
    }
    lab.wait(
        "both are in and see each other as they chose to look",
        |c| {
            let sees = |i: usize| c[i].other().is_some_and(|o| o.look == looks[1 - i]);
            sees(0) && sees(1)
        },
    );
    let can_remove = lab.clients.each_ref().map(|c| {
        let world = c.state.world.as_ref();
        world.is_some_and(|w| w.can_remove)
    });
    assert_eq!(can_remove, [true, false], "the owner moderates");

    // Both walk at once, for real seconds, through the plaza.
    let start = lab.clients.each_ref().map(|c| c.place().unwrap());
    lab.clients[0].walking = Vec2::new(-1.0, 0.0);
    lab.clients[1].walking = Vec2::new(0.6, 0.8);
    let walked = Instant::now();
    while walked.elapsed() < Duration::from_secs(4) {
        lab.step();
    }
    for client in &mut lab.clients {
        client.walking = Vec2::new(0.0, 0.0);
    }
    lab.wait("both end where the other one sees them", |c| {
        let agree = |i: usize| c[i].other().map(|o| o.at) == c[1 - i].place();
        agree(0) && agree(1)
    });
    for (i, client) in lab.clients.iter().enumerate() {
        let to = client.place().unwrap();
        let far = (to.x - start[i].x).hypot(to.z - start[i].z);
        println!("client {i}: {far:.2} m, {} corrections", client.jumps);
        assert!(far > 3.0, "client {i} walked only {far}");
        assert_eq!(client.jumps, 0, "the server never disagreed");
    }

    let hat = Appearance::random(77);
    lab.clients[0].act(WorldCommand::Look(hat));
    lab.clients[0].act(WorldCommand::Emote(Emote::Dance));
    lab.wait("a new look and a dance arrive", |c| {
        let other = c[1].other();
        other.is_some_and(|o| o.look == hat && o.emote == Emote::Dance)
    });

    // Another device of the same account: it starts with some other look, and the account's one counts.
    let leave = lab.clients[0].state.leave_world();
    lab.clients[0].send(leave);
    lab.wait("the owner has left the world", |c| c[1].other().is_none());
    lab.clients[0].state.world_look = Appearance::random(5);
    let enter = lab.clients[0].state.enter_world();
    lab.clients[0].send(enter);
    lab.wait("the account kept the look", |c| {
        c[0].state.world.is_some()
            && c[0].state.world_look == hat
            && c[1].other().is_some_and(|o| o.look == hat)
    });

    play_golf(&mut lab);

    let id = |c: &Client| c.other().unwrap().user_id.clone();
    let owner = id(&lab.clients[1]);
    let member = id(&lab.clients[0]);
    let notice = |c: &Client| c.state.world.as_ref().and_then(|w| w.notice);
    lab.clients[1].act(WorldCommand::Report {
        user_id: owner.clone(),
        reason: Reason::Other,
    });
    lab.wait("a report is accepted", |c| {
        notice(&c[1]) == Some(WorldNotice::Reported)
    });
    lab.clients[1].act(WorldCommand::Remove { user_id: owner });
    lab.wait("a member cannot remove the owner", |c| {
        notice(&c[1]) == Some(WorldNotice::Failed) && c[0].state.world.is_some()
    });
    lab.clients[0].act(WorldCommand::Remove { user_id: member });
    lab.wait("the owner removes the member", |c| {
        c[1].state.world.is_none()
            && c[1].state.world_notice == Some(WorldNotice::Removed)
            && c[0].other().is_none()
    });
    let again = lab.clients[1].state.enter_world();
    lab.clients[1].send(again);
    lab.wait("who was removed cannot come straight back", |c| {
        !c[1].state.world_joining && c[1].state.world_notice == Some(WorldNotice::Removed)
    });
    let leave = lab.clients[0].state.leave_voice();
    lab.clients[0].send(leave);
    assert!(lab.clients[0].state.world.is_none());
    for client in lab.clients {
        client.runtime.shutdown().expect("clean shutdown");
    }
}

/// Where to walk now: along the lane at x = -8, which nothing stands in, then to the door.
fn towards(from: Vec2, door: Vec2) -> Vec2 {
    let to = if (from.z - door.z).abs() > 1.0 {
        Vec2::new(-8.0, door.z)
    } else {
        door
    };
    let axis = |d: f64| if d.abs() < 0.6 { 0.0 } else { d.signum() };
    match axis(to.x - from.x) {
        0.0 => Vec2::new(0.0, axis(to.z - from.z)),
        x => Vec2::new(x, 0.0),
    }
}

/// Both walk to the golf portal and play with keys; the server decides turns and where balls go.
fn play_golf(lab: &mut Lab<2>) {
    let portal = PORTALS.iter().find(|p| p.game == "mini-golf").unwrap();
    let door = Vec2::new(portal.x, portal.z);
    let deadline = Instant::now() + Duration::from_secs(40);
    let at_portal = |c: &Client| {
        let world = c.state.world.as_ref();
        world.and_then(|w| w.portal()).map(|info| info.id) == Some("mini-golf")
    };
    while !lab.clients.iter().all(at_portal) {
        let places = lab.clients.each_ref().map(Client::place);
        assert!(Instant::now() < deadline, "on the way: {places:?}");
        for (client, at) in lab.clients.iter_mut().zip(places) {
            client.walking = towards(at.unwrap(), door);
        }
        lab.step();
    }
    println!("WORLD_PHASE_PASS both walked to the portal");
    let game = |c: &Client| c.state.world.as_ref().and_then(|w| w.game.clone());
    for client in &mut lab.clients {
        client.walking = Vec2::new(0.0, 0.0);
        client.act(WorldCommand::Portal("mini-golf"));
    }
    lab.wait("both sit at the same match", |c| {
        let seats = |c: &Client| game(c).map(|g| g.state.players.len());
        c.iter().all(|c| seats(c) == Some(2))
    });
    let host = usize::from(!game(&lab.clients[0]).unwrap().is_host());
    lab.clients[host].act(WorldCommand::GameStart);
    lab.wait("the round starts for both", |c| {
        let running = |c: &Client| game(c).is_some_and(|g| g.state.phase == Phase::Playing);
        c.iter().all(running)
    });
    let ball = |c: &Client, id: &str| match game(c)?.state.view? {
        View::Golf(v) => {
            let ball = v.balls.iter().find(|b| b.id == id)?.clone();
            Some((ball.x, ball.z, ball.strokes))
        }
        _ => None,
    };
    let mut shots = [0, 0];
    for _ in 0..2 {
        lab.wait("somebody can shoot", |c| {
            c.iter().any(|c| game(c).is_some_and(|g| g.can_shoot()))
        });
        let can = |c: &Client| game(c).is_some_and(|g| g.can_shoot());
        let who = lab.clients.iter().position(can).unwrap();
        assert!(!can(&lab.clients[1 - who]), "one turn at a time");
        let id = game(&lab.clients[who]).unwrap().state.you;
        let before = ball(&lab.clients[1 - who], &id).unwrap();
        let world = lab.clients[who].state.world.as_mut().unwrap();
        world.game.as_mut().unwrap().press(Press::Main);
        shots[who] += 1;
        lab.wait("the other one sees the ball roll", |c| {
            let now = ball(&c[1 - who], &id).unwrap();
            now.2 == before.2 + 1 && (now.0 - before.0).hypot(now.1 - before.1) > 0.5
        });
        lab.wait("it comes to rest where both see it", |c| {
            let at = |i: usize| ball(&c[i], &id);
            let resting = c.iter().any(|c| game(c).is_some_and(|g| g.can_shoot()));
            resting && at(0) == at(1)
        });
    }
    println!("shots per client: {shots:?}");
    lab.clients[1].act(WorldCommand::GameLeave);
    lab.wait("leaving gives the other one the match", |c| {
        let other = game(&c[0]);
        let won = other.is_some_and(|g| {
            let winners = g.state.result.as_ref().map(|r| r.winners.clone());
            winners == Some(vec![g.state.you.clone()])
        });
        won && game(&c[1]).is_none()
    });
    lab.clients[0].act(WorldCommand::GameLeave);
    lab.wait("both are back in the world", |c| {
        c.iter().all(|c| game(c).is_none() && c.other().is_some())
    });
}
