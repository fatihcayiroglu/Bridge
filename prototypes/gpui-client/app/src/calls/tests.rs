use super::*;

fn socket(event: &str, payload: Value) -> Input {
    Input::Socket {
        event: format!("dm:call:{event}"),
        payload,
    }
}

fn media(number: u64, media: Media) -> Input {
    Input::Media {
        number,
        peer: PEER.into(),
        media,
    }
}

fn start() -> Input {
    Input::Cmd(Cmd::Start {
        whom: can(),
        video: false,
    })
}

fn can() -> Whom {
    Whom::Person {
        user_id: "u2".into(),
        name: "Can".into(),
    }
}

fn incoming(id: &str) -> Input {
    socket(
        "incoming",
        json!({"callId": id, "type": "voice", "callerId": "u2", "callerDisplayName": "Can"}),
    )
}

fn sent(todo: &[Do]) -> Vec<(&'static str, Value)> {
    let emitted = |d: &Do| match d {
        Do::Emit(event, payload) => Some((*event, payload.clone())),
        _ => None,
    };
    todo.iter().filter_map(emitted).collect()
}

fn shown(todo: &[Do]) -> Option<Option<Phase>> {
    todo.iter().rev().find_map(|d| match d {
        Do::Tell(Event::Now(call)) => Some(call.as_ref().map(|c| c.phase)),
        _ => None,
    })
}

fn said(todo: &[Do]) -> Option<&str> {
    todo.iter().find_map(|d| match d {
        Do::Tell(Event::Say(text)) => Some(text.as_str()),
        _ => None,
    })
}

fn id(id: &str) -> Value {
    json!({ "callId": id })
}

/// Rings at the other side as `c1`.
fn ringing() -> Calls {
    let mut calls = Calls::new(true, "u1");
    assert!(calls.step(start()).contains(&Do::Open(1, false)));
    let todo = calls.step(media(1, Media::Opened(Ok(()))));
    let start = json!({"toUserId": "u2", "type": "voice"});
    assert_eq!(sent(&todo), [("dm:call:start", start)]);
    let todo = calls.step(socket(
        "outgoing",
        json!({"callId": "c1", "type": "voice", "toUserId": "u2"}),
    ));
    assert_eq!(shown(&todo), Some(Some(Phase::Ringing)));
    calls
}

#[test]
fn the_caller_begins_when_the_server_says_so() {
    let mut calls = ringing();
    let todo = calls.step(socket("accepted", id("c1")));
    assert_eq!(shown(&todo), Some(Some(Phase::Connecting)));
    assert!(!todo.contains(&Do::Offer(PEER.into())));
    assert_eq!(
        calls.step(socket("ready", id("c1"))),
        [Do::Offer(PEER.into())]
    );
    let signal = |key: &str| json!({"callId": "c1", "targetUserId": "u2", key: 1});
    let todo = calls.step(media(1, Media::Offer(json!(1))));
    assert_eq!(sent(&todo), [("dm:call:offer", signal("offer"))]);
    let todo = calls.step(media(1, Media::Candidate(json!(1))));
    assert_eq!(sent(&todo), [("dm:call:ice", signal("candidate"))]);
    let todo = calls.step(socket("answer", json!({"callId": "c1", "answer": 5})));
    assert_eq!(todo, [Do::Answered(PEER.into(), json!(5))]);
    let todo = calls.step(media(1, Media::Connected));
    assert_eq!(shown(&todo), Some(Some(Phase::Active)));

    let todo = calls.step(Input::Cmd(Cmd::End { number: 1 }));
    assert_eq!(sent(&todo), [("dm:call:end", id("c1"))]);
    assert!(shown(&todo) == Some(None) && todo.contains(&Do::Close));
    assert!(calls.step(socket("ended", id("c1"))).is_empty(), "the echo");
}

#[test]
fn the_microphone_opens_only_after_a_call_was_accepted() {
    let mut calls = Calls::new(true, "u1");
    let todo = calls.step(incoming("c1"));
    assert_eq!(shown(&todo), Some(Some(Phase::Incoming)));
    assert!(todo.contains(&Do::Ring(true)));
    assert!(!todo.iter().any(|d| matches!(d, Do::Open(..))));
    // Nobody can make it connect before.
    let early = [
        socket("ready", json!({"callId": "c1", "role": "caller"})),
        socket("ice", json!({"callId": "c1", "candidate": 1})),
    ];
    for input in early {
        assert!(calls.step(input).is_empty());
    }

    let todo = calls.step(Input::Cmd(Cmd::Accept { number: 1 }));
    assert!(todo.contains(&Do::Ring(false)) && todo.contains(&Do::Open(1, false)));
    assert!(sent(&todo).is_empty(), "not accepted without a microphone");
    let todo = calls.step(media(1, Media::Opened(Ok(()))));
    assert_eq!(sent(&todo), [("dm:call:accept", id("c1"))]);
    let todo = calls.step(socket("offer", json!({"callId": "c1", "offer": 7})));
    assert_eq!(todo, [Do::Answer(PEER.into(), json!(7))]);
}

#[test]
fn an_answer_is_for_the_call_that_was_seen() {
    let mut calls = Calls::new(true, "u1");
    calls.step(incoming("c1"));
    calls.step(socket("missed", id("c1")));
    calls.step(incoming("c2"));
    assert!(calls.step(Input::Cmd(Cmd::Accept { number: 1 })).is_empty());
    assert!(calls.step(Input::Cmd(Cmd::End { number: 1 })).is_empty());
    let todo = calls.step(Input::Cmd(Cmd::End { number: 2 }));
    assert_eq!(sent(&todo), [("dm:call:decline", id("c2"))]);
}

#[test]
fn a_second_caller_is_told_at_once() {
    let mut calls = ringing();
    let todo = calls.step(incoming("c2"));
    assert_eq!(todo, [Do::Emit("dm:call:decline", id("c2"))]);
    assert_eq!(said(&calls.step(start())), Some(i18n::t(Msg::CallBusy)));
    let mut calls = Calls::new(true, "u1");
    calls.step(incoming("c1"));
    assert!(calls.step(incoming("c1")).is_empty(), "the same call");
}

#[test]
fn a_call_given_up_early_stops_ringing() {
    let mut calls = Calls::new(true, "u1");
    calls.step(start());
    calls.step(media(1, Media::Opened(Ok(()))));
    let todo = calls.step(Input::Cmd(Cmd::End { number: 1 }));
    assert!(sent(&todo).is_empty(), "it has no name yet");
    // The same person is called again before the server answered the first time.
    calls.step(start());
    calls.step(media(2, Media::Opened(Ok(()))));
    let named = |c: &str| socket("outgoing", json!({"callId": c, "toUserId": "u2"}));
    let todo = calls.step(named("c1"));
    assert_eq!(todo, [Do::Emit("dm:call:end", id("c1"))]);
    let todo = calls.step(named("c2"));
    assert_eq!(shown(&todo), Some(Some(Phase::Ringing)));

    // One that was given up before the server heard of it is not waited for.
    let mut calls = Calls::new(true, "u1");
    calls.step(start());
    calls.step(Input::Cmd(Cmd::End { number: 1 }));
    assert!(calls.given_up.is_empty());
    let late = calls.step(media(1, Media::Opened(Ok(()))));
    assert!(late.is_empty());
}

#[test]
fn a_call_the_server_refuses_ends_with_a_word() {
    let mut calls = Calls::new(true, "u1");
    calls.step(start());
    let todo = calls.step(media(1, Media::Opened(Ok(()))));
    assert!(todo.contains(&Do::Wait(1, Phase::Starting, REPLY_SECS)));
    let over = |calls: &mut Calls| {
        calls.step(Input::Waited {
            number: 1,
            phase: Phase::Starting,
        })
    };
    let todo = over(&mut calls);
    assert_eq!(said(&todo), Some(i18n::t(Msg::CallRefused)));
    assert_eq!(shown(&todo), Some(None));
    assert!(over(&mut ringing()).is_empty(), "it was answered in time");
}

#[test]
fn every_end_closes_the_microphone_and_is_said() {
    let ends = [
        (socket("declined", id("c1")), Msg::CallDeclined),
        (socket("missed", id("c1")), Msg::CallNoAnswer),
        (socket("ended", id("c1")), Msg::CallEnded),
        (
            socket("ended", json!({"callId": "c1", "reason": "disconnect"})),
            Msg::CallLost,
        ),
        (Input::Offline, Msg::CallLost),
    ];
    for (end, why) in ends {
        let todo = ringing().step(end.clone());
        assert!(todo.contains(&Do::Close), "{end:?}");
        assert_eq!(said(&todo), Some(i18n::t(why)), "{end:?}");
        assert!(sent(&todo).is_empty(), "the server knows");
    }
    let mut calls = ringing();
    let todo = calls.step(media(1, Media::Failed));
    assert_eq!(sent(&todo), [("dm:call:end", id("c1"))]);
    let todo = ringing().step(Input::Shutdown);
    assert_eq!(sent(&todo), [("dm:call:end", id("c1"))]);
    assert!(todo.contains(&Do::Close));
    let other = ringing().step(socket("ended", id("c9")));
    assert!(other.is_empty(), "another call");
}

#[test]
fn answered_on_another_device_stops_ringing_here() {
    let mut calls = Calls::new(true, "u1");
    calls.step(incoming("c1"));
    let elsewhere = json!({"callId": "c1", "reason": "answered_elsewhere"});
    let todo = calls.step(socket("ended", elsewhere));
    assert!(todo.contains(&Do::Ring(false)));
    assert_eq!(said(&todo), Some(i18n::t(Msg::CallElsewhere)));
}

#[test]
fn without_a_microphone_there_is_no_call() {
    let broken = || Media::Opened(Err("yok".into()));
    let mut calls = Calls::new(true, "u1");
    calls.step(start());
    let todo = calls.step(media(1, broken()));
    assert!(sent(&todo).is_empty() && said(&todo).unwrap().ends_with("yok"));
    calls.step(incoming("c1"));
    calls.step(Input::Cmd(Cmd::Accept { number: 2 }));
    let todo = calls.step(media(2, broken()));
    assert_eq!(sent(&todo), [("dm:call:end", id("c1"))]);
}

fn at_a_conversation() -> AppState {
    use crate::messaging::{ConvKey, ConvSummary};
    let mut s = AppState::default();
    s.conn = Some(ConnState::Online);
    s.inbox.convs = vec![ConvSummary {
        key: ConvKey::Dm("u1_u2".into()),
        title: "Can".into(),
        face: Default::default(),
        peer_id: Some("u2".into()),
        unread: 0,
        last_at: 1.0,
        encrypted: false,
    }];
    s.select_conversation(&ConvKey::Dm("u1_u2".into()));
    s
}

fn on_screen(phase: Phase) -> Event {
    Event::Now(Some(Call {
        number: 4,
        user_id: "u2".into(),
        name: "Can".into(),
        incoming: phase == Phase::Incoming,
        video: false,
        phase,
        showing: None,
        group: None,
    }))
}

#[test]
fn a_call_can_be_started_once_and_only_from_a_direct_conversation() {
    assert!(AppState::default().start_call(false).is_empty());
    let mut s = at_a_conversation();
    let start = |video| Command::Call(Cmd::Start { whom: can(), video });
    assert_eq!(s.start_call(true), [start(true)]);
    assert_eq!(s.start_call(false), [start(false)]);
    s.apply_call(on_screen(Phase::Ringing));
    assert!(s.start_call(false).is_empty());
    assert!(s.accept_call().is_empty(), "it is not for this side");
    assert_eq!(s.end_call(), [Command::Call(Cmd::End { number: 4 })]);
    s.apply_call(on_screen(Phase::Incoming));
    assert_eq!(s.accept_call(), [Command::Call(Cmd::Accept { number: 4 })]);
}

#[test]
fn levels_and_talking_belong_to_the_call_that_runs() {
    let mut s = at_a_conversation();
    let tick = |number| Event::Tick {
        number,
        seconds: 3,
        levels: AudioLevels {
            mic: 5,
            ..AudioLevels::default()
        },
    };
    s.apply_call(on_screen(Phase::Connecting));
    s.apply_call(tick(4));
    assert_eq!((s.call_seconds, s.call_attempt()), (0, None));
    s.apply_call(on_screen(Phase::Active));
    s.apply_call(tick(3));
    assert_eq!(s.call_seconds, 0, "an older call");
    s.apply_call(tick(4));
    assert_eq!((s.call_seconds, s.audio_levels.mic), (3, 5));
    assert_eq!(s.call_attempt(), Some(CALL_ATTEMPT | 4));
    s.apply_call(Event::Now(None));
    assert_eq!((s.call_seconds, s.audio_levels.mic), (0, 0));
    assert_eq!(s.call_attempt(), None);
}

#[test]
fn a_voice_room_does_not_end_a_call() {
    let mut s = AppState::default();
    s.conn = Some(ConnState::Online);
    let room = json!([{"_id": "v1", "serverId": "s1", "name": "lobi", "type": "voice"}]);
    s.channels
        .insert("s1".into(), serde_json::from_value(room).unwrap());
    s.selected_server = Some("s1".into());
    s.apply_call(on_screen(Phase::Active));
    assert!(s.join_voice("v1").is_empty());
    assert_eq!(s.inbox.notice.as_deref(), Some(i18n::t(Msg::CallBusy)));
    s.apply_call(Event::Now(None));
    assert!(!s.join_voice("v1").is_empty());
}

fn group(event: &str, mut payload: Value) -> Input {
    payload["groupId"] = json!("g1");
    Input::Socket {
        event: format!("gdm:call:{event}"),
        payload,
    }
}

fn of(peer: &str, media: Media) -> Input {
    Input::Media {
        number: 1,
        peer: peer.into(),
        media,
    }
}

fn people(todo: &[Do]) -> Vec<String> {
    let call = todo.iter().rev().find_map(|d| match d {
        Do::Tell(Event::Now(call)) => Some(call.as_ref().expect("a call")),
        _ => None,
    });
    let people = &call.expect("shown").group.as_ref().unwrap().people;
    people.iter().map(|p| p.name.clone()).collect()
}

/// In the call of the group `g1`, alone.
fn in_group(video: bool) -> Calls {
    let mut calls = Calls::new(true, "u1");
    let whom = Whom::Group {
        id: "g1".into(),
        name: "Ekip".into(),
    };
    calls.step(Input::Cmd(Cmd::Start { whom, video }));
    let todo = calls.step(of("", Media::Opened(Ok(()))));
    let kind = if video { "video" } else { "voice" };
    let start = json!({"groupId": "g1", "type": kind});
    assert_eq!(sent(&todo), [("gdm:call:start", start)]);
    let todo = calls.step(group("started", json!({"type": kind})));
    assert_eq!(shown(&todo), Some(Some(Phase::Active)));
    calls
}

#[test]
fn who_joins_a_group_offers_to_everybody_who_is_there() {
    let mut calls = Calls::new(true, "u1");
    let from = |id: &str| json!({"type": "voice", "callerId": id, "callerDisplayName": "Can"});
    let own = calls.step(group("incoming", from("u1")));
    assert!(own.is_empty(), "begun on another device");
    let todo = calls.step(group("incoming", from("u2")));
    assert!(shown(&todo) == Some(Some(Phase::Incoming)) && todo.contains(&Do::Ring(true)));
    let todo = calls.step(Input::Cmd(Cmd::Accept { number: 1 }));
    assert!(todo.contains(&Do::Open(1, false)) && sent(&todo).is_empty());
    let todo = calls.step(of("", Media::Opened(Ok(()))));
    let join = json!({"groupId": "g1", "type": "voice"});
    assert_eq!(sent(&todo), [("gdm:call:join", join)]);
    calls.step(group("joined", json!({"type": "voice"})));
    let there = json!({"peers": [
        {"socketId": "s2", "userId": "u2", "displayName": "Can"},
        {"socketId": "s3", "userId": "u3", "displayName": "Ece"},
        {"userId": "u4"},
    ]});
    let todo = calls.step(group("existing:peers", there));
    assert_eq!(people(&todo), ["Can", "Ece"]);
    assert_eq!(todo[1..], [Do::Offer("s2".into()), Do::Offer("s3".into())]);
    let todo = calls.step(of("s3", Media::Offer(json!(1))));
    let to = json!({"groupId": "g1", "targetSocketId": "s3", "offer": 1});
    assert_eq!(sent(&todo), [("gdm:call:offer", to)]);
    let todo = calls.step(group("answer", json!({"fromSocketId": "s3", "answer": 2})));
    assert_eq!(todo, [Do::Answered("s3".into(), json!(2))]);
    let stranger = group("answer", json!({"fromSocketId": "s9", "answer": 2}));
    assert!(calls.step(stranger).is_empty());
}

#[test]
fn a_group_goes_on_when_one_of_them_leaves_or_is_lost() {
    let mut calls = in_group(false);
    let joins = |id: &str, name: &str| {
        group(
            "peer:joined",
            json!({"socketId": id, "userId": id, "displayName": name}),
        )
    };
    let todo = calls.step(joins("s2", "Can"));
    assert_eq!(people(&todo), ["Can"]);
    assert_eq!(todo.len(), 1, "they will offer");
    let offer = group("offer", json!({"fromSocketId": "s2", "offer": 1}));
    assert_eq!(calls.step(offer), [Do::Answer("s2".into(), json!(1))]);
    calls.step(joins("s3", "Ece"));
    let muted = group("peer:state", json!({"socketId": "s3", "muted": true}));
    assert_eq!(calls.step(muted.clone()).len(), 1);
    assert!(calls.step(muted).is_empty(), "nothing new");

    let todo = calls.step(of("s2", Media::Failed));
    assert_eq!(todo[0], Do::Drop("s2".into()));
    assert_eq!(people(&todo), ["Ece"]);
    assert!(sent(&todo).is_empty() && !todo.contains(&Do::Close));
    assert!(calls.step(of("s2", Media::Candidate(json!(1)))).is_empty());
    let todo = calls.step(group("peer:left", json!({"socketId": "s3"})));
    assert_eq!(people(&todo), Vec::<String>::new());

    let todo = calls.step(Input::Cmd(Cmd::End { number: 1 }));
    assert_eq!(sent(&todo), [("gdm:call:leave", json!({"groupId": "g1"}))]);
    assert!(todo.contains(&Do::Close));
}

#[test]
fn a_group_call_ends_for_somebody_who_is_removed_and_when_the_server_goes() {
    let todo = in_group(false).step(group("ended", json!({"reason": "removed"})));
    assert_eq!(said(&todo), Some(i18n::t(Msg::GroupCallRemoved)));
    assert!(todo.contains(&Do::Close) && sent(&todo).is_empty());
    let todo = in_group(false).step(Input::Shutdown);
    assert_eq!(sent(&todo), [("gdm:call:leave", json!({"groupId": "g1"}))]);
    let mut other = in_group(false);
    let elsewhere = Input::Socket {
        event: "gdm:call:ended".into(),
        payload: json!({"groupId": "g2"}),
    };
    assert!(other.step(elsewhere).is_empty(), "another group");
}

#[test]
fn a_group_stops_ringing_when_nobody_is_left_in_it() {
    let from = json!({"type": "voice", "callerId": "u2", "callerDisplayName": "Can"});
    let mut calls = Calls::new(true, "u1");
    let todo = calls.step(group("incoming", from.clone()));
    assert!(todo.contains(&Do::Wait(1, Phase::Incoming, group::RING_SECS)));
    let todo = calls.step(group("over", json!({})));
    assert_eq!(shown(&todo), Some(None));
    assert!(said(&todo).unwrap().ends_with("Can"));
    calls.step(group("incoming", from));
    let todo = calls.step(Input::Cmd(Cmd::End { number: 2 }));
    assert!(sent(&todo).is_empty(), "nobody waits for an answer");
}

#[test]
fn the_camera_opens_by_itself_only_for_who_asked_for_pictures() {
    let opened = |calls: &mut Calls| calls.step(media(1, Media::Opened(Ok(()))));
    let camera = Do::Show(Some(CaptureTarget::AnyCamera.into()));
    let mut calls = Calls::new(true, "u1");
    calls.step(Input::Cmd(Cmd::Start {
        whom: can(),
        video: true,
    }));
    let todo = opened(&mut calls);
    assert_eq!(sent(&todo)[0].1["type"], "video");
    assert!(todo.contains(&camera));
    let shown = |shown| Input::Shown { number: 1, shown };
    let todo = calls.step(shown(Ok(Some(VideoKind::Camera))));
    let on = |d: &Do| matches!(d, Do::Tell(Event::Now(Some(c))) if c.showing.is_some());
    assert!(todo.iter().any(on));
    assert!(calls.step(shown(Ok(Some(VideoKind::Camera)))).is_empty());
    let todo = calls.step(shown(Err("yok".into())));
    assert_eq!(todo, [Do::Tell(Event::NoPictures("yok".into()))]);

    let mut calls = Calls::new(true, "u1");
    let mut rings = incoming("c1");
    if let Input::Socket { payload, .. } = &mut rings {
        payload["type"] = json!("video");
    }
    calls.step(rings);
    let show = |target| Input::Cmd(Cmd::Show { number: 1, target });
    let early = calls.step(show(Some(CaptureTarget::AnyCamera.into())));
    assert!(early.is_empty(), "not before it is accepted");
    let todo = calls.step(Input::Cmd(Cmd::Accept { number: 1 }));
    assert!(todo.contains(&Do::Open(1, true)));
    assert!(!opened(&mut calls).contains(&camera), "their choice");
    assert_eq!(calls.step(show(None)), [Do::Show(None)]);
    let mut without = ringing();
    assert!(
        without
            .step(show(Some(CaptureTarget::AnyCamera.into())))
            .is_empty()
    );
}
