//! Reducer rules: navigation, history paging, optimistic send / ack / retry, reconnection refresh.
use bridge_gpui_client::state::{
    AccessChange, AppState, CanvasEvent, ChessEvent, ChessPromotion, ChessState, Command,
    ConnState, Delivery, DrawActivityEvent, NetEvent, Secret, SignIn, VoicePerson, VoicePhase,
    VoiceUi, WatchEvent,
};
use bridge_net::{Channel, ChannelList, Message, MessagePage, Server, User};
use bridge_shell::deeplink::DeepLink;
use serde_json::json;

#[path = "support/access.rs"]
mod access_test;
use access_test::{channels_reply, refresh_after_reconnect, servers_reply};

fn server(id: &str) -> Server {
    serde_json::from_value(json!({"_id": id, "name": format!("Sunucu {id}")})).unwrap()
}
fn channel(id: &str, sid: &str, kind: &str, pos: f64) -> Channel {
    serde_json::from_value(
        json!({"_id": id, "serverId": sid, "name": id, "type": kind, "position": pos}),
    )
    .unwrap()
}
fn msg(id: &str, cid: &str, at: f64, text: &str) -> Message {
    serde_json::from_value(json!({"_id": id, "channelId": cid, "userId": "u2", "displayName": "Ayşe", "content": text, "createdAt": at})).unwrap()
}
fn page(ms: Vec<Message>, more: bool, cursor: Option<&str>) -> MessagePage {
    MessagePage {
        messages: ms,
        has_more: more,
        next_cursor: Some(json!("newer")),
        prev_cursor: cursor.map(|c| json!(c)),
    }
}
fn me() -> User {
    serde_json::from_value(json!({"_id": "u1", "username": "ben", "displayName": "Ben"})).unwrap()
}

/// Logged in, server s1 with text channels c1, c2 and voice v1; c1 selected.
fn ready() -> AppState {
    let mut s = AppState::default();
    let servers = s.apply(NetEvent::LoggedIn { user: me() });
    let channels = s.apply(servers_reply(&servers, vec![server("s1"), server("s2")]));
    let cmds = s.apply(channels_reply(
        &channels,
        "s1",
        vec![
            channel("c2", "s1", "text", 2.0),
            channel("v1", "s1", "voice", 1.0),
            channel("c1", "s1", "text", 0.0),
        ],
    ));
    // channels arrive unsorted here; the reducer takes the first text channel in given order
    assert_eq!(
        cmds,
        vec![
            Command::JoinChannel {
                channel_id: "c2".into()
            },
            Command::LoadHistory {
                channel_id: "c2".into(),
                cursor: None
            }
        ]
    );
    let cmds = s.select_channel("c1");
    assert_eq!(
        cmds,
        vec![
            Command::LeaveChannel {
                channel_id: "c2".into()
            },
            Command::JoinChannel {
                channel_id: "c1".into()
            },
            Command::LoadHistory {
                channel_id: "c1".into(),
                cursor: None
            },
        ]
    );
    s
}

fn reauthorize_ready_directory(state: &mut AppState) -> Vec<Command> {
    refresh_after_reconnect(
        state,
        vec![server("s1"), server("s2")],
        "s1",
        vec![
            channel("c2", "s1", "text", 2.0),
            channel("v1", "s1", "voice", 1.0),
            channel("c1", "s1", "text", 0.0),
        ],
    )
}

#[test]
fn startup_and_navigation_skip_voice_channels() {
    let mut s = ready();
    assert_eq!(s.text_channels("s1").len(), 2);
    // text channels in server order: [c2, c1]; c1 selected → next wraps to c2, then back to c1
    let cmds = s.step_channel(1);
    assert_eq!(
        cmds[1],
        Command::JoinChannel {
            channel_id: "c2".into()
        }
    );
    s.step_channel(1);
    assert_eq!(s.selected_channel.as_deref(), Some("c1"));
    s.step_channel(-1);
    assert_eq!(
        s.selected_channel.as_deref(),
        Some("c2"),
        "voice channel v1 is never selected"
    );
    // switching server leaves the room and asks for the new server's channels
    let cmds = s.select_server("s2");
    assert!(matches!(cmds[0], Command::LeaveChannel { .. }));
    assert!(matches!(&cmds[1], Command::LoadChannels { server_id, .. } if server_id == "s2"));
    assert_eq!(s.selected_channel, None);
}

#[test]
fn a_share_that_ends_by_itself_is_told_and_one_that_was_ended_is_not() {
    use bridge_gpui_client::media::{CaptureStatus, CaptureTarget, Running, Share};
    use bridge_voice::video::VideoKind;

    let mut state = ready();
    let attempt = voice_attempt(state.join_voice("v1"));
    state.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    let status = |camera: bool| {
        let share = Share {
            name: "Desk".into(),
            ..CaptureTarget::AnyCamera.into()
        };
        let running = Running {
            share,
            paused: false,
            real: None,
        };
        let status = CaptureStatus {
            codec: Default::default(),
            camera,
            screen: false,
            running: if camera { vec![running] } else { vec![] },
            most_kbps: None,
        };
        NetEvent::CaptureStatus { attempt, status }
    };
    state.apply(status(true));
    assert_eq!(state.stop_capture(VideoKind::Camera).len(), 1);
    state.apply(status(true));
    state.apply(status(false));
    assert_eq!(state.capture_error, None, "it was asked for");
    state.apply(status(true));
    state.apply(status(false));
    let told = state.capture_error.take().expect("it is told");
    assert!(told.contains("Desk"), "{told}");
    state.apply(status(false));
    assert_eq!(state.capture_error, None, "once");
}

fn voice_attempt(commands: Vec<Command>) -> u64 {
    let [Command::JoinVoice { attempt, .. }] = commands.as_slice() else {
        panic!("expected a single voice join command");
    };
    *attempt
}

#[test]
fn only_the_connected_attempt_can_start_or_report_capture() {
    use bridge_gpui_client::media::{
        CaptureAction, CaptureChoice, CaptureChoices, CaptureStatus, CaptureTarget, Running, Share,
    };
    use bridge_voice::video::VideoKind;

    let mut state = ready();
    let named = Share {
        name: "camera".into(),
        ..CaptureTarget::AnyCamera.into()
    };
    let target = CaptureTarget::AnyCamera;
    assert!(state.start_capture(target.clone()).is_empty());
    let old = voice_attempt(state.join_voice("v1"));
    assert!(state.start_capture(target.clone()).is_empty());
    state.apply(voice_status(old, "v1", VoicePhase::Connected));
    assert!(
        state.start_capture(target.clone()).is_empty(),
        "only a displayed choice is eligible"
    );
    state.apply(NetEvent::CaptureTargets(CaptureChoices {
        choices: vec![CaptureChoice::new(target.clone(), "camera", None)],
        errors: vec![],
    }));
    assert_eq!(
        state.start_capture(target.clone()),
        vec![Command::Capture {
            attempt: old,
            action: CaptureAction::Start(named.clone())
        },]
    );
    state.apply(NetEvent::CaptureStatus {
        attempt: old,
        status: CaptureStatus {
            codec: Default::default(),
            running: vec![],
            most_kbps: None,
            camera: true,
            screen: false,
        },
    });
    assert_eq!(
        state.start_capture(target.clone()).len(),
        1,
        "another one takes its place; the driver ends the old one when the new one is there"
    );
    // It rests and goes on as it was, without being chosen again.
    let mut rests = |paused| {
        let running = Running {
            share: named.clone(),
            paused,
            real: None,
        };
        state.apply(NetEvent::CaptureStatus {
            attempt: old,
            status: CaptureStatus {
                codec: Default::default(),
                camera: true,
                screen: false,
                running: vec![running],
                most_kbps: None,
            },
        });
        let (pause, resume) = (
            state.pause_capture(VideoKind::Camera),
            state.resume_capture(VideoKind::Camera),
        );
        let (one, none) = if paused {
            (resume, pause)
        } else {
            (pause, resume)
        };
        assert!(none.is_empty(), "paused: {paused}");
        one
    };
    let command = |action| {
        vec![Command::Capture {
            attempt: old,
            action,
        }]
    };
    assert_eq!(
        rests(false),
        command(CaptureAction::Pause(VideoKind::Camera))
    );
    assert_eq!(rests(true), command(CaptureAction::Start(named.clone())));
    assert_eq!(
        state.stop_capture(VideoKind::Camera),
        vec![Command::Capture {
            attempt: old,
            action: CaptureAction::Stop(VideoKind::Camera)
        },]
    );

    state.leave_voice();
    let newest = voice_attempt(state.join_voice("v1"));
    state.apply(voice_status(newest, "v1", VoicePhase::Connected));
    state.apply(NetEvent::CaptureStatus {
        attempt: old,
        status: CaptureStatus {
            codec: Default::default(),
            running: vec![],
            most_kbps: None,
            camera: true,
            screen: false,
        },
    });
    state.apply(NetEvent::CaptureError {
        attempt: old,
        error: "stale request".into(),
    });
    assert_eq!(state.capture_status, CaptureStatus::default());
    assert!(state.capture_error.is_none());
}

fn voice_status(attempt: u64, channel_id: &str, phase: VoicePhase) -> NetEvent {
    NetEvent::Voice {
        attempt,
        status: VoiceUi {
            channel_id: channel_id.into(),
            phase,
            sent_frames: 70,
            peers: 1,
            received_rtp: 64,
            lost_rtp: 0,
        },
    }
}

#[test]
fn voice_activity_queries_follow_the_connected_voice_attempt() {
    let mut state = ready();
    let attempt = voice_attempt(state.join_voice("v1"));
    let connected = voice_status(attempt, "v1", VoicePhase::Connected);
    let commands = state.apply(connected.clone());
    let [
        Command::LoadVoiceActivity {
            attempt: pending,
            query: first,
            channel_id,
        },
    ] = commands.as_slice()
    else {
        panic!("{commands:?}")
    };
    assert_eq!((*pending, channel_id.as_str()), (attempt, "v1"));
    assert!(
        state.apply(connected).is_empty(),
        "voice statistics must not start additional discovery"
    );
    assert!(
        state
            .apply(NetEvent::VoiceActivityChanged {
                attempt,
                channel_id: "other".into()
            })
            .is_empty()
    );
    for _ in 0..3 {
        assert!(
            state
                .apply(NetEvent::VoiceActivityChanged {
                    attempt,
                    channel_id: "v1".into()
                })
                .is_empty()
        );
    }

    let changed = state.apply(NetEvent::VoiceActivity {
        attempt,
        query: *first,
        channel_id: "v1".into(),
        result: Ok(None),
    });
    let [Command::LoadVoiceActivity { query: second, .. }] = changed.as_slice() else {
        panic!("{changed:?}")
    };
    assert_ne!(first, second);
    let session = bridge_net::ActivitySession {
        activity_id: "chess".into(),
        channel_id: "v1".into(),
        server_id: "s1".into(),
        session_id: "game".into(),
        host_user_id: "host".into(),
        participants: vec!["host".into()],
    };
    state.apply(NetEvent::VoiceActivity {
        attempt,
        query: *second,
        channel_id: "v1".into(),
        result: Ok(Some(session.clone())),
    });
    state.apply(NetEvent::VoiceActivity {
        attempt,
        query: *first,
        channel_id: "v1".into(),
        result: Ok(None),
    });
    assert_eq!(state.voice_activity.as_ref(), Some(&session));

    let refresh = state.apply(NetEvent::VoiceActivityChanged {
        attempt,
        channel_id: "v1".into(),
    });
    let [Command::LoadVoiceActivity { query, .. }] = refresh.as_slice() else {
        panic!("{refresh:?}")
    };
    state.apply(NetEvent::VoiceActivity {
        attempt,
        query: *query,
        channel_id: "v1".into(),
        result: Err("timeout".into()),
    });
    assert_eq!(state.voice_activity.as_ref(), Some(&session));
    let refresh = state.apply(NetEvent::VoiceActivityChanged {
        attempt,
        channel_id: "v1".into(),
    });
    let [Command::LoadVoiceActivity { query, .. }] = refresh.as_slice() else {
        panic!("{refresh:?}")
    };
    state.apply(NetEvent::VoiceActivity {
        attempt,
        query: *query,
        channel_id: "v1".into(),
        result: Ok(None),
    });
    assert!(state.voice_activity.is_none());

    state.apply(NetEvent::Connection(ConnState::Reconnecting));
    state.apply(NetEvent::VoiceActivity {
        attempt,
        query: *query,
        channel_id: "v1".into(),
        result: Ok(Some(session.clone())),
    });
    state.apply(NetEvent::Connection(ConnState::Online));
    let rejoined = state.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    let [
        Command::LoadVoiceActivity {
            query: reconnect, ..
        },
    ] = rejoined.as_slice()
    else {
        panic!("{rejoined:?}")
    };
    assert_ne!(reconnect, query);
    state.apply(NetEvent::VoiceActivity {
        attempt,
        query: *query,
        channel_id: "v1".into(),
        result: Ok(Some(session)),
    });
    assert!(state.voice_activity.is_none());
}

#[test]
fn stale_voice_statistics_cannot_restore_a_left_or_rejoined_channel() {
    let mut state = ready();
    let old = voice_attempt(state.join_voice("v1"));
    assert!(state.join_voice("v1").is_empty());
    assert_eq!(state.leave_voice(), vec![Command::LeaveVoice]);
    state.apply(voice_status(old, "v1", VoicePhase::Connected));
    assert!(state.voice.is_none());

    let current = voice_attempt(state.join_voice("v1"));
    assert_ne!(old, current);
    state.apply(voice_status(
        old,
        "v1",
        VoicePhase::Failed("old timeout".into()),
    ));
    state.apply(voice_status(old, "v1", VoicePhase::Connected));
    assert_eq!(state.voice.as_ref().unwrap().phase, VoicePhase::Joining);
    assert!(state.last_error.is_none());
    assert_eq!(state.selected_channel.as_deref(), Some("c1"));

    state.apply(voice_status(current, "v1", VoicePhase::Connected));
    assert_eq!(state.voice.as_ref().unwrap().received_rtp, 64);
}

#[test]
fn switching_voice_channels_ignores_the_previous_rooms_completion() {
    let mut state = ready();
    state
        .channels
        .get_mut("s1")
        .unwrap()
        .push(channel("v2", "s1", "voice", 3.0));
    let old = voice_attempt(state.join_voice("v1"));
    let current = voice_attempt(state.join_voice("v2"));
    state.apply(voice_status(old, "v1", VoicePhase::Connected));
    let voice = state.voice.as_ref().unwrap();
    assert_eq!(voice.channel_id, "v2");
    assert_eq!(voice.phase, VoicePhase::Joining);

    state.apply(voice_status(
        current,
        "v2",
        VoicePhase::Failed("refused".into()),
    ));
    assert!(matches!(
        &state.voice.as_ref().unwrap().phase,
        VoicePhase::Failed(_)
    ));
    assert_ne!(voice_attempt(state.join_voice("v2")), current);
}

#[test]
fn reconnect_clears_voice_counters_until_the_new_transport_is_online() {
    let mut state = ready();
    state.apply(NetEvent::Connection(ConnState::Online));
    let attempt = voice_attempt(state.join_voice("v1"));
    state.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    state.apply(NetEvent::Connection(ConnState::Reconnecting));
    state.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    let voice = state.voice.as_ref().unwrap();
    assert_eq!(voice.phase, VoicePhase::Joining);
    assert_eq!(
        (voice.sent_frames, voice.peers, voice.received_rtp),
        (0, 0, 0)
    );

    let commands = reauthorize_ready_directory(&mut state);
    assert_eq!(
        commands,
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: None
        }]
    );
    state.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    assert_eq!(state.voice.as_ref().unwrap().phase, VoicePhase::Connected);
}

#[test]
fn history_pages_prepend_and_paging_is_single_flight() {
    let mut s = ready();
    s.apply(NetEvent::History {
        channel_id: "c1".into(),
        page: page(
            vec![msg("m3", "c1", 30.0, "üç"), msg("m4", "c1", 40.0, "dört")],
            true,
            Some("cur-1"),
        ),
        older: false,
    });
    let cmds = s.load_older();
    assert_eq!(
        cmds,
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: Some("cur-1".into())
        }]
    );
    assert!(
        s.load_older().is_empty(),
        "no second request while one is in flight"
    );
    s.apply(NetEvent::History {
        channel_id: "c1".into(),
        page: page(
            vec![msg("m1", "c1", 10.0, "bir"), msg("m2", "c1", 20.0, "iki")],
            false,
            None,
        ),
        older: true,
    });
    let ids: Vec<&str> = s
        .current_log()
        .unwrap()
        .rows
        .iter()
        .map(|r| r.id.as_str())
        .collect();
    assert_eq!(ids, ["m1", "m2", "m3", "m4"]);
    assert!(s.load_older().is_empty(), "history exhausted");
    // a refreshed newest page must not reset has_more/cursor to the newest page's values
    s.apply(NetEvent::History {
        channel_id: "c1".into(),
        page: page(vec![msg("m4", "c1", 40.0, "dört")], true, Some("cur-x")),
        older: false,
    });
    assert!(!s.current_log().unwrap().has_more);
    assert_eq!(
        s.current_log().unwrap().rows.len(),
        4,
        "no duplicates on refetch"
    );
}

#[test]
fn an_answer_names_its_message_and_shows_nothing_of_one_that_is_gone() {
    use bridge_net::MessagingEvent;
    let quoted = |s: &AppState, id: &str| {
        let quote = s.row_meta(id).and_then(|m| m.quote.clone()).unwrap();
        (quote.name, quote.words, quote.gone)
    };
    let live = |s: &mut AppState, event| {
        s.apply(NetEvent::Messaging(
            bridge_gpui_client::messaging::Event::Live(event),
        ))
    };
    let mut s = ready();
    s.apply(NetEvent::History {
        channel_id: "c1".into(),
        page: page(
            vec![msg("m1", "c1", 10.0, "geheim  und\nlang")],
            false,
            None,
        ),
        older: false,
    });
    assert!(!s.begin_answer("unknown"));
    assert!(s.begin_answer("m1"));
    // It waits in its own channel, and does not go with a message of another one.
    s.select_channel("c2");
    assert!(s.answering().is_none() && !s.cancel_answer());
    let elsewhere = s.submit("woanders", 50.0);
    assert!(matches!(
        &elsewhere[0],
        Command::Send { reply_to: None, .. }
    ));
    s.select_channel("c1");
    assert_eq!(s.answering().unwrap().words, "geheim und lang");

    let first = s.submit("Antwort", 100.0).remove(0);
    let Command::Send {
        ack_id, reply_to, ..
    } = first
    else {
        panic!()
    };
    assert_eq!(reply_to.as_deref(), Some("m1"));
    assert!(
        s.answering().is_none(),
        "one message answers it, not every one after"
    );
    let local = format!("local:{ack_id}");
    let shown = ("Ayşe".to_string(), "geheim und lang".to_string(), false);
    assert_eq!(quoted(&s, &local), shown, "shown at once");
    // A second attempt still answers it.
    s.apply(NetEvent::SendFailed {
        ack_id: ack_id.clone(),
        error: "offline".into(),
    });
    let again = s.retry(&ack_id);
    assert!(matches!(&again[0], Command::Send { reply_to: Some(id), .. } if id == "m1"));
    s.apply(NetEvent::SendAcked {
        ack_id,
        message_id: "m2".into(),
    });
    assert!(s.row_meta(&local).is_none(), "nothing is left of the echo");
    assert_eq!(quoted(&s, "m2"), shown);

    live(
        &mut s,
        MessagingEvent::Edited(msg("m1", "c1", 10.0, "harmlos")),
    );
    assert_eq!(quoted(&s, "m2").1, "harmlos");
    assert!(s.begin_answer("m1"));
    live(&mut s, MessagingEvent::Deleted { id: "m1".into() });
    assert_eq!(quoted(&s, "m2"), ("Ayşe".into(), String::new(), true));
    assert!(s.answering().is_none(), "there is nothing left to answer");
}

#[test]
fn optimistic_send_ack_and_broadcast_do_not_duplicate() {
    let mut s = ready();
    s.apply(NetEvent::History {
        channel_id: "c1".into(),
        page: page(vec![msg("m1", "c1", 10.0, "eski")], false, None),
        older: false,
    });
    let cmds = s.submit("  Merhaba İstanbul 👋  ", 100.0);
    let Command::Send {
        ack_id,
        content,
        channel_id,
        server_id,
        reply_to: None,
    } = &cmds[0]
    else {
        panic!()
    };
    assert_eq!(
        (content.as_str(), channel_id.as_str(), server_id.as_str()),
        ("Merhaba İstanbul 👋", "c1", "s1")
    );
    let ack_id = ack_id.clone();
    // someone else's message arrives while ours is pending: it goes above the pending row
    s.apply(NetEvent::Message(msg("m2", "c1", 101.0, "araya giren")));
    let rows = &s.current_log().unwrap().rows;
    assert_eq!(
        rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>()[..2],
        ["m1", "m2"]
    );
    assert!(matches!(rows[2].delivery, Delivery::Sending { .. }));
    s.apply(NetEvent::SendAcked {
        ack_id,
        message_id: "m3".into(),
    });
    s.apply(NetEvent::Message(msg(
        "m3",
        "c1",
        102.0,
        "Merhaba İstanbul 👋",
    )));
    let rows = &s.current_log().unwrap().rows;
    assert_eq!(
        rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        ["m1", "m2", "m3"]
    );
    assert!(rows.iter().all(|r| r.delivery == Delivery::Sent));
}

#[test]
fn during_a_call_the_devices_are_read_again_now_and_then_and_never_outside_one() {
    let mut state = ready();
    assert!(state.devices_due(1_000_000).is_empty());
    let attempt = voice_attempt(state.join_voice("v1"));
    state.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    // The call's devices were just opened: the first reading is ten seconds in.
    assert!(state.devices_due(1_000_000).is_empty());
    assert!(state.devices_due(1_005_000).is_empty());
    assert!(matches!(
        state.devices_due(1_010_000)[..],
        [Command::ListAudioDevices]
    ));
    assert!(state.devices_due(1_015_000).is_empty());
    assert!(matches!(
        state.devices_due(1_020_000)[..],
        [Command::ListAudioDevices]
    ));
    state.leave_voice();
    assert!(state.devices_due(1_040_000).is_empty(), "never outside one");
}

#[test]
fn the_control_center_counts_what_waits_to_go_out_until_the_server_takes_it() {
    let mut s = ready();
    assert_eq!(s.waiting_to_send(), 0);
    let first = s.submit("bir", 100.0);
    let second = s.submit("iki", 101.0);
    assert_eq!(s.waiting_to_send(), 2);
    let Command::Send { ack_id, .. } = &first[0] else {
        panic!()
    };
    s.apply(NetEvent::SendAcked {
        ack_id: ack_id.clone(),
        message_id: "m1".into(),
    });
    assert_eq!(s.waiting_to_send(), 1);
    let Command::Send { ack_id, .. } = &second[0] else {
        panic!()
    };
    s.apply(NetEvent::SendAcked {
        ack_id: ack_id.clone(),
        message_id: "m2".into(),
    });
    assert_eq!(s.waiting_to_send(), 0);
}

#[test]
fn broadcast_before_ack_drops_the_local_echo() {
    let mut s = ready();
    let Command::Send { ack_id, .. } = s.submit("hızlı", 100.0).remove(0) else {
        panic!()
    };
    s.apply(NetEvent::Message(msg("m9", "c1", 100.5, "hızlı")));
    assert_eq!(
        s.current_log().unwrap().rows.len(),
        2,
        "echo + broadcast until the ack correlates them"
    );
    s.apply(NetEvent::SendAcked {
        ack_id,
        message_id: "m9".into(),
    });
    let rows = &s.current_log().unwrap().rows;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "m9");
}

#[test]
fn failed_send_retries_with_the_same_ack_id() {
    let mut s = ready();
    let Command::Send { ack_id, .. } = s.submit("tekrar dene", 100.0).remove(0) else {
        panic!()
    };
    s.apply(NetEvent::SendFailed {
        ack_id: ack_id.clone(),
        error: "timed out".into(),
    });
    assert!(matches!(
        &s.current_log().unwrap().rows[0].delivery,
        Delivery::Failed { .. }
    ));
    let cmds = s.retry(&ack_id);
    assert!(
        matches!(&cmds[0], Command::Send { ack_id: a, content, .. } if *a == ack_id && content == "tekrar dene")
    );
    assert!(matches!(
        &s.current_log().unwrap().rows[0].delivery,
        Delivery::Sending { .. }
    ));
    assert!(
        s.submit("   ", 101.0).is_empty(),
        "blank messages are not sent"
    );
}

#[test]
fn reconnect_refetches_the_open_channel() {
    let mut s = ready();
    assert!(s.apply(NetEvent::Connection(ConnState::Online)).is_empty());
    assert!(
        s.apply(NetEvent::Connection(ConnState::Reconnecting))
            .is_empty()
    );
    let servers = s.servers.clone();
    let channels = s.channels["s1"].clone();
    assert_eq!(
        access_test::refresh_after_reconnect(&mut s, servers, "s1", channels),
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: None
        }],
    );
}

#[test]
fn voice_controls_send_whole_preferences_and_ptt_key_only_in_ptt_mode() {
    use bridge_gpui_client::state::VoicePrefs;
    let mut s = ready();
    assert_eq!(
        s.talk_key(true),
        vec![],
        "open microphone ignores the talk key"
    );
    assert_eq!(
        s.toggle_mute(),
        vec![Command::VoicePrefs(VoicePrefs {
            muted: true,
            ..VoicePrefs::default()
        })]
    );
    assert_eq!(
        s.toggle_deafen(),
        vec![Command::VoicePrefs(VoicePrefs {
            muted: true,
            deafened: true,
            ..VoicePrefs::default()
        })]
    );
    s.toggle_mute();
    s.toggle_deafen();
    assert_eq!(
        s.toggle_push_to_talk(),
        vec![
            Command::VoicePrefs(VoicePrefs {
                push_to_talk: true,
                ..VoicePrefs::default()
            }),
            Command::TalkKey(false)
        ],
        "entering push-to-talk starts released"
    );
    assert!(s.talk_key(true).is_empty(), "no connected voice");
    let attempt = voice_attempt(s.join_voice("v1"));
    assert!(s.talk_key(true).is_empty(), "voice still joining");
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    assert_eq!(s.talk_key(true), vec![Command::TalkKey(true)]);
    assert_eq!(s.talk_key(false), vec![Command::TalkKey(false)]);
}

#[test]
fn device_selection_cycles_and_drops_a_vanished_device() {
    use bridge_gpui_client::state::{AudioDevices, DeviceChoice};
    let dev = |id: &str| DeviceChoice {
        id: id.into(),
        name: format!("Aygıt {id}"),
        is_default: false,
    };
    let mut s = ready();
    assert_eq!(
        s.cycle_input_device(),
        vec![Command::ListAudioDevices],
        "no list yet: ask for one"
    );
    s.apply(NetEvent::AudioDevices(AudioDevices {
        host: "PulseAudio".into(),
        inputs: vec![dev("pulse:mic1"), dev("pulse:mic2")],
        outputs: vec![dev("pulse:spk")],
        error: None,
    }));
    let input = |s: &AppState| s.voice_prefs.input_device.clone();
    s.cycle_input_device();
    assert_eq!(input(&s).as_deref(), Some("pulse:mic1"));
    s.cycle_input_device();
    assert_eq!(input(&s).as_deref(), Some("pulse:mic2"));
    let cmds = s.cycle_input_device();
    assert_eq!(input(&s), None, "back to the system default");
    assert!(matches!(&cmds[..], [Command::VoicePrefs(p)] if p.input_device.is_none()));
    s.cycle_input_device();
    s.cycle_output_device();
    assert_eq!(s.voice_prefs.output_device.as_deref(), Some("pulse:spk"));
    // mic1 is unplugged: the choice falls back to the default and the backend is told.
    let cmds = s.apply(NetEvent::AudioDevices(AudioDevices {
        host: "PulseAudio".into(),
        inputs: vec![dev("pulse:mic2")],
        outputs: vec![dev("pulse:spk")],
        error: None,
    }));
    assert_eq!(input(&s), None);
    assert!(
        matches!(&cmds[..], [Command::VoicePrefs(p)] if p.input_device.is_none() && p.output_device.as_deref() == Some("pulse:spk"))
    );
}

#[test]
fn audio_levels_apply_only_while_connected_and_reset_on_leave() {
    use bridge_gpui_client::state::AudioLevels;
    let mut s = ready();
    let levels = AudioLevels {
        mic: 42,
        speaker: 17,
        transmitting: true,
    };
    s.apply(NetEvent::AudioLevels(levels));
    assert_eq!(
        s.audio_levels,
        AudioLevels::default(),
        "no session: ignored"
    );
    let attempt = match s.join_voice("v1").as_slice() {
        [Command::JoinVoice { attempt, .. }] => *attempt,
        other => panic!("{other:?}"),
    };
    s.apply(NetEvent::AudioLevels(levels));
    assert_eq!(s.audio_levels, AudioLevels::default(), "joining: ignored");
    s.apply(NetEvent::Voice {
        attempt,
        status: VoiceUi {
            channel_id: "v1".into(),
            phase: VoicePhase::Connected,
            sent_frames: 1,
            peers: 0,
            received_rtp: 0,
            lost_rtp: 0,
        },
    });
    s.apply(NetEvent::AudioLevels(levels));
    assert_eq!(s.audio_levels, levels);
    assert_eq!(s.leave_voice(), vec![Command::LeaveVoice]);
    assert_eq!(s.audio_levels, AudioLevels::default());
}

fn own_msg(id: &str, cid: &str, at: f64) -> Message {
    serde_json::from_value(json!({"_id": id, "channelId": cid, "userId": "u1", "displayName": "Ben", "content": "ben", "createdAt": at})).unwrap()
}

#[test]
fn voice_that_was_lost_comes_back_and_does_not_begin() {
    let mut s = ready();
    let attempt = voice_attempt(s.join_voice("v1"));
    assert!(!s.voice_returns(), "joining for the first time");
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    assert!(!s.voice_returns());
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    assert!(s.voice_returns());
    s.apply(NetEvent::Connection(ConnState::Online));
    s.apply(voice_status(attempt, "v1", VoicePhase::Joining));
    assert!(s.voice_returns());
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    assert!(!s.voice_returns());
    s.leave_voice();
    s.join_voice("v1");
    assert!(!s.voice_returns(), "another time is a beginning again");
}

#[test]
fn who_is_in_the_voice_channel_is_known_only_inside() {
    let mut s = ready();
    let one = |speaking| VoicePerson {
        id: "u2".into(),
        name: "Ada".into(),
        color: None,
        muted: false,
        deafened: false,
        speaking,
        shares: false,
        camera: false,
    };
    let said = |attempt, speaking| NetEvent::VoicePeople {
        attempt,
        people: vec![one(speaking)],
    };
    let attempt = voice_attempt(s.join_voice("v1"));
    s.apply(said(attempt, false));
    assert!(s.people_in("v1").is_empty(), "not connected yet");
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    s.apply(said(attempt, true));
    s.apply(said(attempt + 1, false));
    assert_eq!(s.people_in("v1"), [one(true)]);
    assert!(s.people_in("v2").is_empty());
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    assert!(s.people_in("v1").is_empty());
    s.apply(NetEvent::Connection(ConnState::Online));
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    assert!(s.people_in("v1").is_empty(), "nobody from before");
    s.apply(said(attempt, false));
    s.leave_voice();
    assert!(s.people_in("v1").is_empty());
}

#[test]
fn force_release_clears_both_talk_inputs() {
    let mut s = ready();
    assert!(s.talk_key(true).is_empty(), "open microphone ignores PTT");
    assert_eq!(s.release_talk(), vec![Command::TalkKey(false)]);
    let attempt = voice_attempt(s.join_voice("v1"));
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    s.toggle_push_to_talk();
    assert_eq!(s.talk_key(true), vec![Command::TalkKey(true)]);
    assert!(
        s.global_talk_key(true).is_empty(),
        "already transmitting locally"
    );
    assert_eq!(s.release_talk(), vec![Command::TalkKey(false)]);
    assert!(s.talk_key(false).is_empty());
    assert!(s.global_talk_key(false).is_empty());
}

#[test]
fn global_hotkey_toggles_once_but_push_to_talk_follows_both_edges() {
    use bridge_shell::global_hotkeys::{Event, HotkeyAction::*};

    let mut s = ready();
    let attempt = voice_attempt(s.join_voice("v1"));
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    let event = |action, pressed| Event { action, pressed };

    assert!(
        matches!(&s.apply_global_hotkey(event(ToggleMute, true))[..],
        [Command::VoicePrefs(prefs)] if prefs.muted)
    );
    assert!(s.apply_global_hotkey(event(ToggleMute, false)).is_empty());
    assert!(s.voice_prefs.muted);

    assert!(
        matches!(&s.apply_global_hotkey(event(ToggleDeafen, true))[..],
        [Command::VoicePrefs(prefs)] if prefs.deafened)
    );
    assert!(s.apply_global_hotkey(event(ToggleDeafen, false)).is_empty());
    assert!(s.voice_prefs.deafened);

    s.toggle_mute();
    s.toggle_deafen();
    s.toggle_push_to_talk();
    assert_eq!(
        s.apply_global_hotkey(event(PushToTalk, true)),
        vec![Command::TalkKey(true)]
    );
    assert_eq!(
        s.apply_global_hotkey(event(PushToTalk, false)),
        vec![Command::TalkKey(false)]
    );
}

#[test]
fn local_focus_loss_leaves_an_independent_global_hold_active() {
    let mut s = ready();
    let attempt = voice_attempt(s.join_voice("v1"));
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    s.toggle_push_to_talk();
    assert_eq!(s.talk_key(true), vec![Command::TalkKey(true)]);
    assert!(s.talk_key(true).is_empty(), "duplicate local press");
    assert!(
        s.global_talk_key(true).is_empty(),
        "other source is already held"
    );
    assert!(
        s.talk_key(false).is_empty(),
        "window blur releases only the local hold"
    );
    assert_eq!(s.global_talk_key(false), vec![Command::TalkKey(false)]);
    assert!(
        s.global_talk_key(false).is_empty(),
        "duplicate global release"
    );
}

#[test]
fn disconnect_and_room_change_discard_both_talk_sources() {
    let mut s = ready();
    s.apply(NetEvent::Connection(ConnState::Online));
    let attempt = voice_attempt(s.join_voice("v1"));
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    s.toggle_push_to_talk();
    assert_eq!(s.global_talk_key(true), vec![Command::TalkKey(true)]);
    assert!(s.talk_key(true).is_empty());
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    assert!(s.global_talk_key(true).is_empty());
    assert!(s.talk_key(false).is_empty());
    reauthorize_ready_directory(&mut s);
    s.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    assert!(
        s.global_talk_key(false).is_empty(),
        "old hold did not carry forward"
    );
    assert_eq!(s.talk_key(true), vec![Command::TalkKey(true)]);

    s.leave_voice();
    assert!(s.talk_key(false).is_empty());
    let next = voice_attempt(s.join_voice("v1"));
    s.apply(voice_status(next, "v1", VoicePhase::Connected));
    assert_eq!(
        s.global_talk_key(true),
        vec![Command::TalkKey(true)],
        "new room requires a fresh press"
    );
}

#[test]
fn channel_badge_counts_only_accessible_channels_and_never_own_messages() {
    let mut s = ready();
    assert_eq!(s.unread_messages(), 0);
    // c2 is a listed text channel and not open → counted.
    s.apply(NetEvent::Message(msg("m1", "c2", 10.0, "merhaba")));
    assert_eq!(s.unread_messages(), 1);
    assert_eq!(s.channel_unread.get("c2"), Some(&1));
    s.apply(NetEvent::Message(msg("m1", "c2", 10.0, "merhaba")));
    assert_eq!(
        s.channel_unread.get("c2"),
        Some(&1),
        "duplicate delivery preserves the count"
    );
    // Own message never raises a badge.
    s.apply(NetEvent::Message(own_msg("m2", "c2", 11.0)));
    assert_eq!(s.unread_messages(), 1);
    // A channel the server did not return (permission-filtered out) is not counted.
    s.apply(NetEvent::Message(msg("m3", "secret", 12.0, "gizli")));
    assert!(!s.channel_unread.contains_key("secret"));
    assert_eq!(s.unread_messages(), 1);
    // A message in the channel the user is reading does not raise one either.
    s.apply(NetEvent::Message(msg("m4", "c1", 13.0, "buradasin")));
    assert!(!s.channel_unread.contains_key("c1"));
    // Opening the badged channel clears it.
    s.select_channel("c2");
    assert!(!s.channel_unread.contains_key("c2"));
    assert_eq!(s.unread_messages(), 0);
}

#[test]
fn hidden_window_keeps_channel_unread_until_restore() {
    let mut s = ready();
    assert!(s.set_hidden_in_tray(true).is_empty());
    // Message on the currently open channel while hidden: badge kept, no read advance.
    assert!(
        s.apply(NetEvent::Message(msg("m1", "c1", 10.0, "arka plan")))
            .is_empty()
    );
    assert_eq!(s.channel_unread.get("c1"), Some(&1));
    assert_eq!(s.unread_messages(), 1);
    // Restoring clears the open channel badge and refetches the page it may have missed
    // (loading it advances the server-side read cursor).
    let cmds = s.set_hidden_in_tray(false);
    assert_eq!(
        cmds,
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: None
        }]
    );
    assert_eq!(s.unread_messages(), 0);
}

#[test]
fn restoring_a_dm_keeps_the_underlying_channel_unread_until_opened() {
    let mut state = ready();
    state.select_conversation(&bridge_gpui_client::messaging::ConvKey::Dm("dm".into()));
    state.set_hidden_in_tray(true);
    state.apply(NetEvent::Message(msg("m1", "c1", 10.0, "new")));
    state.set_hidden_in_tray(false);
    assert_eq!(state.channel_unread.get("c1"), Some(&1));
    assert_eq!(
        state.select_channel("c1"),
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: None
        }]
    );
    assert!(!state.channel_unread.contains_key("c1"));
}

#[test]
fn channel_listing_refresh_drops_badges_for_revoked_channels() {
    let mut s = ready();
    s.apply(NetEvent::Message(msg("m1", "c2", 10.0, "merhaba")));
    assert_eq!(s.unread_messages(), 1);
    // The server now lists only c1/v1 for s1: c2 access is gone.
    let commands = s.apply(NetEvent::AccessChanged(AccessChange::ChannelsChanged {
        server_id: "s1".into(),
    }));
    s.apply(channels_reply(
        &commands,
        "s1",
        vec![
            channel("v1", "s1", "voice", 1.0),
            channel("c1", "s1", "text", 0.0),
        ],
    ));
    assert!(!s.channel_unread.contains_key("c2"));
    assert_eq!(s.unread_messages(), 0);
}

#[test]
fn membership_revocation_drops_badges_history_and_stale_membership_responses() {
    let mut s = ready();
    s.apply(NetEvent::History {
        channel_id: "c1".into(),
        page: page(vec![msg("history", "c1", 1.0, "cached")], false, None),
        older: false,
    });
    s.apply(NetEvent::Message(msg("new", "c2", 2.0, "unread")));
    assert_eq!(s.unread_messages(), 1);
    let old = s.reload_servers();

    let revoked = s.apply(NetEvent::AccessChanged(AccessChange::MembershipRevoked {
        server_id: "s1".into(),
    }));
    let [
        Command::LeaveChannel { channel_id },
        reload @ Command::LoadServers { .. },
    ] = revoked.as_slice()
    else {
        panic!("{revoked:?}")
    };
    assert_eq!(channel_id, "c1");
    assert!(!s.channels.contains_key("s1"));
    assert!(!s.logs.contains_key("c1"));
    assert_eq!(s.unread_messages(), 0);
    assert!(s.current_log().is_none());

    assert!(
        s.apply(servers_reply(&[old], vec![server("s1")]))
            .is_empty()
    );
    assert!(
        s.apply(NetEvent::Message(msg("late", "c2", 3.0, "ignored")))
            .is_empty()
    );
    assert!(!s.logs.contains_key("c2"));
    assert!(!s.servers.iter().any(|server| server.id == "s1"));
    let next = s.apply(servers_reply(
        std::slice::from_ref(reload),
        vec![server("s2")],
    ));
    assert!(
        matches!(next.as_slice(), [Command::LoadChannels { server_id, .. }] if server_id == "s2")
    );
}

#[test]
fn channel_revocation_rejects_previous_list_and_accepts_only_current_scope() {
    let mut s = ready();
    s.apply(NetEvent::Message(msg("new", "c2", 1.0, "unread")));
    let stale = s.apply(NetEvent::AccessChanged(AccessChange::ChannelsChanged {
        server_id: "s1".into(),
    }));
    assert_eq!(
        s.unread_messages(),
        0,
        "unverified IDs never count toward the badge"
    );
    let current = s.apply(NetEvent::AccessChanged(AccessChange::ChannelRevoked {
        server_id: "s1".into(),
        channel_id: "c2".into(),
    }));
    let old_channels = s.channels["s1"]
        .iter()
        .cloned()
        .chain([channel("c2", "s1", "text", 1.0)])
        .collect();
    assert!(
        s.apply(channels_reply(&stale, "s1", old_channels))
            .is_empty()
    );
    assert!(s.text_channels("s1").is_empty());
    assert!(!s.logs.contains_key("c2"));
    assert_eq!(s.unread_messages(), 0);
    assert_eq!(
        s.apply(channels_reply(
            &current,
            "s1",
            vec![channel("c1", "s1", "text", 0.0)]
        )),
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: None
        }],
    );
    assert_eq!(
        s.text_channels("s1")
            .iter()
            .map(|channel| channel.id.as_str())
            .collect::<Vec<_>>(),
        ["c1"]
    );
}

#[test]
fn reconnect_keeps_confirmed_live_unread_without_inventing_missed_counts() {
    let mut s = ready();
    s.apply(NetEvent::Connection(ConnState::Online));
    s.apply(NetEvent::Message(msg("known", "c2", 1.0, "unread")));
    assert_eq!(s.unread_messages(), 1);
    let servers = s.servers.clone();
    let channels = s.channels["s1"].clone();

    assert!(
        s.apply(NetEvent::Connection(ConnState::Reconnecting))
            .is_empty()
    );
    let requests = s.apply(NetEvent::Connection(ConnState::Online));
    assert_eq!(s.unread_messages(), 0);
    assert!(
        s.apply(NetEvent::Message(msg("unverified", "c2", 2.0, "ignored")))
            .is_empty()
    );
    let listings = s.apply(servers_reply(&requests, servers));
    assert_eq!(s.unread_messages(), 0);
    let history = s.apply(channels_reply(&listings, "s1", channels));
    assert_eq!(
        history,
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: None
        }]
    );
    assert_eq!(
        s.unread_messages(),
        1,
        "only the previously observed, now authorized count survives"
    );
}

#[test]
fn room_access_events_allow_only_known_shapes() {
    assert_eq!(
        AccessChange::from_realtime(
            "channel:access-revoked",
            &json!({"serverId": "s1", "channelId": "c1"})
        ),
        Some(AccessChange::ChannelRevoked {
            server_id: "s1".into(),
            channel_id: "c1".into()
        }),
    );
    assert_eq!(
        AccessChange::from_realtime("channel:expired", &json!({"serverId": "s1"})),
        Some(AccessChange::ChannelsChanged {
            server_id: "s1".into()
        }),
    );
    let of_s1 = |event| AccessChange::from_realtime(event, &json!({"serverId": "s1"}));
    let server_id = "s1".to_string();
    assert_eq!(
        of_s1("permissions:updated"),
        Some(AccessChange::PermissionsChanged { server_id })
    );
    assert_eq!(of_s1("server:changed"), Some(AccessChange::ServerChanged));
    assert!(
        AccessChange::from_realtime("channel:access-revoked", &json!({"serverId": "s1"})).is_none()
    );
    assert!(AccessChange::from_realtime("permissions:updated", &json!({"serverId": 1})).is_none());
}

#[test]
fn deep_link_server_navigates_when_listed_and_leaves_no_pending_state() {
    let mut s = ready();
    let cmds = s.offer_deep_link(&DeepLink::Server { id: "s2".into() });
    // s2's listing is not loaded: switch server and ask for it (no history is fetched yet).
    assert!(
        matches!(cmds.as_slice(), [
        Command::LeaveChannel { channel_id },
        Command::LoadChannels { server_id, .. },
    ] if channel_id == "c1" && server_id == "s2"),
        "{cmds:?}"
    );
    assert_eq!(s.selected_server.as_deref(), Some("s2"));
    assert!(s.pending_deep_link_destination().is_none());
}

#[test]
fn deep_link_server_waits_for_the_list_then_selects_it_without_a_detour() {
    let mut s = AppState::default();
    let cmds = s.offer_deep_link(&DeepLink::Server { id: "s9".into() });
    let [Command::LoadDeepLinkServers { generation }] = cmds.as_slice() else {
        panic!("{cmds:?}")
    };
    // When the matching list arrives the pending link wins over the default first server.
    let cmds = s.apply(NetEvent::DeepLinkServers {
        generation: *generation,
        result: Ok(vec![server("s1"), server("s9")]),
    });
    assert_eq!(s.selected_server.as_deref(), Some("s9"));
    assert!(
        cmds.iter()
            .any(|c| matches!(c, Command::LoadChannels { server_id, .. } if server_id == "s9"))
    );
    assert!(
        !cmds
            .iter()
            .any(|c| matches!(c, Command::LoadChannels { server_id, .. } if server_id == "s1"))
    );
}

#[test]
fn deep_link_server_warns_when_the_account_does_not_list_it() {
    let mut s = ready();
    let cmds = s.offer_deep_link(&DeepLink::Server { id: "gone".into() });
    assert!(
        cmds.is_empty(),
        "servers are already loaded; nothing to fetch: {cmds:?}"
    );
    assert!(
        s.inbox
            .notice
            .as_deref()
            .is_some_and(|n| n.contains("sunucu"))
    );
}

#[test]
fn deep_link_channel_probes_other_servers_and_opens_the_match() {
    let mut s = ready();
    // Only s1's listing is loaded; s1 has no c7, so s2 (the remaining server) is asked once.
    let cmds = s.offer_deep_link(&DeepLink::Channel { id: "c7".into() });
    let generation = channel_probe(&cmds, "s2");
    // s2 lists the channel: the reducer selects s2 and opens c7.
    let cmds = s.apply(NetEvent::DeepLinkChannels {
        generation,
        server_id: "s2".into(),
        result: Ok(ChannelList::new(
            vec![channel("c7", "s2", "text", 0.0)],
            vec![],
        )),
    });
    assert_eq!(s.selected_server.as_deref(), Some("s2"));
    assert_eq!(s.selected_channel.as_deref(), Some("c7"));
    assert_eq!(
        cmds,
        vec![
            Command::LeaveChannel {
                channel_id: "c1".into()
            },
            Command::JoinChannel {
                channel_id: "c7".into()
            },
            Command::LoadHistory {
                channel_id: "c7".into(),
                cursor: None
            },
        ]
    );
}

#[test]
fn deep_link_channel_to_the_open_one_is_a_no_op_and_unavailable_ones_warn() {
    let mut s = ready();
    assert!(
        s.offer_deep_link(&DeepLink::Channel { id: "c1".into() })
            .is_empty(),
        "c1 is already open"
    );
    assert!(s.pending_deep_link_destination().is_none());

    let cmds = s.offer_deep_link(&DeepLink::Channel {
        id: "missing".into(),
    });
    let generation = channel_probe(&cmds, "s2");
    let cmds = s.apply(NetEvent::DeepLinkChannels {
        generation,
        server_id: "s2".into(),
        result: Ok(ChannelList::new(
            vec![channel("other", "s2", "text", 0.0)],
            vec![],
        )),
    });
    assert!(
        cmds.is_empty(),
        "no navigation for a channel the account cannot see: {cmds:?}"
    );
    assert_eq!(s.selected_server.as_deref(), Some("s1"));
    assert!(s.pending_deep_link_destination().is_none());
    assert!(
        s.inbox
            .notice
            .as_deref()
            .is_some_and(|n| n.contains("kanal"))
    );
}

#[test]
fn deep_link_invite_uses_the_code_then_selects_the_joined_server() {
    let mut s = ready();
    s.apply(NetEvent::Connection(ConnState::Online));
    let cmds = s.offer_deep_link(&DeepLink::Invite {
        code: "CODE_9".into(),
    });
    let generation = invite_generation(&cmds, "CODE_9");
    assert_eq!(
        s.apply(NetEvent::InviteResult {
            generation,
            result: Ok("s3".into())
        }),
        vec![Command::LoadDeepLinkServers { generation }],
    );
    assert_eq!(s.pending_deep_link_destination(), Some("s3"));
    let cmds = s.apply(NetEvent::DeepLinkServers {
        generation,
        result: Ok(vec![server("s1"), server("s3")]),
    });
    assert_eq!(s.selected_server.as_deref(), Some("s3"));
    assert!(
        cmds.iter()
            .any(|c| matches!(c, Command::LoadChannels { server_id, .. } if server_id == "s3"))
    );
    assert!(
        s.inbox
            .notice
            .as_deref()
            .is_some_and(|n| n.contains("katıldınız"))
    );
}

#[test]
fn deep_link_invite_refusal_is_reported_without_navigating() {
    let mut s = ready();
    s.apply(NetEvent::Connection(ConnState::Online));
    let started = s.offer_deep_link(&DeepLink::Invite {
        code: "EXPIRED".into(),
    });
    let generation = invite_generation(&started, "EXPIRED");
    let cmds = s.apply(NetEvent::InviteResult {
        generation,
        result: Err("Invite has expired".into()),
    });
    assert!(cmds.is_empty());
    assert_eq!(s.selected_server.as_deref(), Some("s1"));
    let notice = s.inbox.notice.as_deref().unwrap_or_default();
    assert!(
        notice.contains("başarısız") && notice.contains("expired"),
        "{notice:?}"
    );
}

fn channel_probe(cmds: &[Command], expected_server_id: &str) -> u64 {
    let [
        Command::LoadDeepLinkChannels {
            generation,
            server_id,
        },
    ] = cmds
    else {
        panic!("{cmds:?}")
    };
    assert_eq!(server_id, expected_server_id);
    *generation
}

fn invite_generation(cmds: &[Command], expected_code: &str) -> u64 {
    let [Command::UseInvite { generation, code }] = cmds else {
        panic!("{cmds:?}")
    };
    assert_eq!(code, expected_code);
    *generation
}

#[test]
fn deep_link_channel_discovery_has_one_budget_and_completes_after_listing_errors() {
    let mut s = ready();
    let limit = bridge_shell::deeplink::CHANNEL_LOOKUP_SERVER_LIMIT;
    let mut servers = vec![server("s1")];
    servers.extend((0..=limit * 2).map(|index| server(&format!("probe-{index}"))));
    let reload = s.reload_servers();
    assert!(s.apply(servers_reply(&[reload], servers)).is_empty());

    let mut cmds = s.offer_deep_link(&DeepLink::Channel {
        id: "missing".into(),
    });
    let generation = channel_probe(&cmds, "probe-0");
    for index in 0..limit {
        let server_id = format!("probe-{index}");
        assert_eq!(channel_probe(&cmds, &server_id), generation);
        assert!(
            s.apply(NetEvent::Error("independent event".into()))
                .is_empty()
        );
        let result = if index == 0 {
            Err("timed out".into())
        } else {
            Ok(vec![])
        };
        cmds = s.apply(NetEvent::DeepLinkChannels {
            generation,
            server_id,
            result: result.map(|channels| ChannelList::new(channels, vec![])),
        });
    }
    assert!(
        cmds.is_empty(),
        "no lookup after the original budget is exhausted"
    );
    assert!(s.pending_deep_link_destination().is_none());
    assert_eq!(s.selected_channel.as_deref(), Some("c1"));
    assert_eq!(s.inbox.notice.as_deref(), Some("Kanal doğrulanamadı."));
}

#[test]
fn deep_link_discards_old_and_mismatched_channel_results_and_avoids_a_detour() {
    let mut s = ready();
    let first = s.offer_deep_link(&DeepLink::Channel { id: "first".into() });
    let old = channel_probe(&first, "s2");
    let next = s.offer_deep_link(&DeepLink::Channel { id: "next".into() });
    let generation = channel_probe(&next, "s2");
    assert_ne!(generation, old);

    assert!(
        s.apply(NetEvent::DeepLinkChannels {
            generation: old,
            server_id: "s2".into(),
            result: Ok(ChannelList::new(
                vec![channel("next", "s2", "text", 0.0)],
                vec![]
            )),
        })
        .is_empty()
    );
    assert!(
        s.apply(NetEvent::DeepLinkChannels {
            generation,
            server_id: "unrequested".into(),
            result: Ok(ChannelList::default()),
        })
        .is_empty()
    );
    assert!(!s.channels.contains_key("s2"));
    assert_eq!(s.selected_channel.as_deref(), Some("c1"));

    let cmds = s.apply(NetEvent::DeepLinkChannels {
        generation,
        server_id: "s2".into(),
        result: Ok(ChannelList::new(
            vec![
                channel("default", "s2", "text", 0.0),
                channel("next", "s2", "text", 1.0),
            ],
            vec![],
        )),
    });
    assert_eq!(
        cmds,
        vec![
            Command::LeaveChannel {
                channel_id: "c1".into()
            },
            Command::JoinChannel {
                channel_id: "next".into()
            },
            Command::LoadHistory {
                channel_id: "next".into(),
                cursor: None
            },
        ]
    );
}

#[test]
fn stale_invite_responses_do_not_replace_newer_navigation() {
    let mut s = ready();
    s.apply(NetEvent::Connection(ConnState::Online));
    let started = s.offer_deep_link(&DeepLink::Invite { code: "A".into() });
    let generation = invite_generation(&started, "A");
    s.offer_deep_link(&DeepLink::Server { id: "s2".into() });

    for result in [Ok("joined".into()), Err("expired".into())] {
        assert!(
            s.apply(NetEvent::InviteResult { generation, result })
                .is_empty()
        );
        assert_eq!(s.selected_server.as_deref(), Some("s2"));
        assert!(s.pending_deep_link_destination().is_none());
        assert!(s.inbox.notice.is_none());
    }
}

#[test]
fn only_latest_invite_is_redeemed_after_connection() {
    let mut s = AppState::default();
    for code in ["older", "latest"] {
        assert!(
            s.offer_deep_link(&DeepLink::Invite { code: code.into() })
                .is_empty()
        );
    }
    let login = s.apply(NetEvent::LoggedIn { user: me() });
    assert!(matches!(login.as_slice(), [Command::LoadServers { .. }]));
    let commands = s.apply(NetEvent::Connection(ConnState::Online));
    invite_generation(&commands, "latest");
    assert!(s.apply(NetEvent::Connection(ConnState::Online)).is_empty());
}

#[test]
fn failed_targeted_server_listing_releases_default_navigation() {
    let mut s = AppState::default();
    let cmds = s.offer_deep_link(&DeepLink::Server {
        id: "missing".into(),
    });
    let [Command::LoadDeepLinkServers { generation }] = cmds.as_slice() else {
        panic!("{cmds:?}")
    };
    let reload = s.reload_servers();
    assert!(
        s.apply(servers_reply(&[reload], vec![server("s1")]))
            .is_empty()
    );
    let selected = s.apply(NetEvent::DeepLinkServers {
        generation: *generation,
        result: Err("network unavailable".into()),
    });
    assert!(
        matches!(selected.as_slice(), [Command::LoadChannels { server_id, .. }] if server_id == "s1")
    );
    assert_eq!(s.selected_server.as_deref(), Some("s1"));
    assert_eq!(s.inbox.notice.as_deref(), Some("Sunucu listesi alınamadı."));
}

// ── Native Chess ─────────────────────────────────────────────────────────────

/// Logged in and connected to voice channel v1, with an empty activity listing.
fn connected_voice() -> (AppState, u64) {
    let mut state = ready();
    let attempt = voice_attempt(state.join_voice("v1"));
    let commands = state.apply(voice_status(attempt, "v1", VoicePhase::Connected));
    let [Command::LoadVoiceActivity { query, .. }] = commands.as_slice() else {
        panic!("{commands:?}")
    };
    state.apply(NetEvent::VoiceActivity {
        attempt,
        query: *query,
        channel_id: "v1".into(),
        result: Ok(None),
    });
    (state, attempt)
}

/// A white pawn on e2, both kings in place; the rest is empty.
fn chess_json(turn: &str, white: &str, black: Option<&str>) -> serde_json::Value {
    let mut board = vec![vec![json!(null); 8]; 8];
    board[0][4] = json!("bK");
    board[7][4] = json!("wK");
    board[6][4] = json!("wP");
    json!({
        "board": board,
        "turn": turn,
        "whiteUserId": white,
        "blackUserId": black,
        "inCheck": false,
        "gameOver": false,
        "result": null,
    })
}

fn chess_position(turn: &str, white: &str, black: Option<&str>) -> ChessState {
    ChessState::from_json(&chess_json(turn, white, black)).expect("valid server position")
}

fn chess_event(attempt: u64, channel_id: &str, event: ChessEvent) -> NetEvent {
    NetEvent::Chess {
        attempt,
        channel_id: channel_id.into(),
        session_id: None,
        event,
    }
}

fn refresh_chess_listing(s: &mut AppState, attempt: u64, session_id: &str) {
    let cmds = s.apply(NetEvent::VoiceActivityChanged {
        attempt,
        channel_id: "v1".into(),
    });
    let [Command::LoadVoiceActivity { query, .. }] = cmds.as_slice() else {
        panic!("{cmds:?}")
    };
    s.apply(NetEvent::VoiceActivity {
        attempt,
        query: *query,
        channel_id: "v1".into(),
        result: Ok(Some(bridge_net::ActivitySession {
            activity_id: "chess".into(),
            channel_id: "v1".into(),
            server_id: "s1".into(),
            session_id: session_id.into(),
            host_user_id: "u2".into(),
            participants: vec!["u2".into()],
        })),
    });
}

fn join_listed_chess(s: &mut AppState, attempt: u64, session_id: &str) {
    refresh_chess_listing(s, attempt, session_id);
    assert_eq!(
        s.join_chess(),
        vec![Command::ChessJoin {
            channel_id: "v1".into(),
            session_id: session_id.into(),
        }]
    );
}

#[test]
fn chess_start_joins_as_white_and_moves_are_server_authoritative() {
    let (mut s, attempt) = connected_voice();
    assert_eq!(
        s.start_chess(),
        vec![Command::ChessStart {
            channel_id: "v1".into()
        }]
    );
    // The start broadcast returns our own seat request (a spectator would not auto-join).
    let cmds = s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityStarted {
            activity_id: "chess".into(),
            session_id: "sess-1".into(),
            host_user_id: "u1".into(),
        },
    ));
    assert_eq!(
        cmds,
        vec![Command::ChessJoin {
            channel_id: "v1".into(),
            session_id: "sess-1".into()
        }]
    );
    assert_eq!(
        s.chess.as_ref().map(|c| c.session_id.as_str()),
        Some("sess-1")
    );

    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Joined {
            color: Some("w".into()),
            state: chess_position("w", "u1", Some("u2")),
        },
    ));
    assert_eq!(s.chess.as_ref().and_then(|c| c.color.as_deref()), Some("w"));

    // First click selects e2, the second submits e2→e4; algebraic form matches the server.
    assert!(s.chess_click(6, 4).is_empty());
    assert_eq!(s.chess.as_ref().and_then(|c| c.selected), Some((6, 4)));
    assert_eq!(
        s.chess_click(4, 4),
        vec![Command::ChessMove {
            channel_id: "v1".into(),
            session_id: "sess-1".into(),
            from: "e2".into(),
            to: "e4".into(),
            promote_to: None,
        }]
    );
    assert!(s.chess.as_ref().and_then(|c| c.selected).is_none());

    // Without a selection an opponent piece is not pickable.
    assert!(s.chess_click(0, 4).is_empty());
    assert!(s.chess.as_ref().and_then(|c| c.selected).is_none());

    // The server broadcast is the only position change.
    let mut moved = chess_json("b", "u1", Some("u2"));
    moved["board"][4][4] = json!("wP");
    moved["board"][6][4] = json!(null);
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::MoveApplied {
            state: ChessState::from_json(&moved).unwrap(),
        },
    ));
    assert_eq!(
        s.chess
            .as_ref()
            .and_then(|c| c.game.as_ref())
            .and_then(|g| g.board[36].as_deref()),
        Some("wP")
    );
    assert_eq!(
        s.chess
            .as_ref()
            .and_then(|c| c.game.as_ref())
            .map(|g| g.turn.as_str()),
        Some("b")
    );
    // It is not white's turn any more: no move can be produced.
    assert!(s.chess_move((6, 0), (4, 0)).is_empty());
}

#[test]
fn chess_started_assigns_black_from_the_server_player_ids() {
    let (mut s, attempt) = connected_voice();
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityStarted {
            activity_id: "chess".into(),
            session_id: "sess-black".into(),
            host_user_id: "u2".into(),
        },
    ));
    join_listed_chess(&mut s, attempt, "sess-black");
    // The first guest receives this broadcast and no separate chess:joined response.
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Started {
            state: chess_position("w", "u2", Some("u1")),
        },
    ));
    let chess = s.chess.as_ref().unwrap();
    assert_eq!(chess.color.as_deref(), Some("b"));
    assert_eq!(chess.session_id.as_str(), "sess-black");
    assert!(
        s.chess_move((0, 4), (1, 4)).is_empty(),
        "Black waits for White"
    );

    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::MoveApplied {
            state: chess_position("b", "u2", Some("u1")),
        },
    ));
    assert!(s.chess_click(0, 4).is_empty());
    assert_eq!(
        s.chess_click(1, 4),
        vec![Command::ChessMove {
            channel_id: "v1".into(),
            session_id: "sess-black".into(),
            from: "e8".into(),
            to: "e7".into(),
            promote_to: None,
        }]
    );
}

#[test]
fn chess_spectator_response_clears_a_previous_seat() {
    let (mut s, attempt) = connected_voice();
    join_listed_chess(&mut s, attempt, "sess-seat");
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Joined {
            color: Some("w".into()),
            state: chess_position("w", "u1", Some("u2")),
        },
    ));
    assert!(
        s.chess
            .as_ref()
            .is_some_and(|chess| chess.color.as_deref() == Some("w"))
    );
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::State {
            color: None,
            state: chess_position("w", "u2", Some("u3")),
        },
    ));
    assert!(s.chess.as_ref().is_some_and(|chess| chess.color.is_none()));
    assert!(s.chess_move((6, 4), (4, 4)).is_empty());

    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::State {
            color: Some("w".into()),
            state: chess_position("w", "u2", Some("u1")),
        },
    ));
    assert!(s.chess.as_ref().is_some_and(|chess| chess.color.is_none()));
}

#[test]
fn chess_promotion_waits_for_choice_and_authoritative_result() {
    let (mut s, attempt) = connected_voice();
    join_listed_chess(&mut s, attempt, "sess-white-promotion");
    let mut board = chess_json("w", "u1", Some("u2"));
    board["board"][1][0] = json!("wP");
    let position = ChessState::from_json(&board).unwrap();
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Joined {
            color: Some("w".into()),
            state: position.clone(),
        },
    ));
    assert!(s.chess_click(1, 0).is_empty());
    assert!(s.chess_click(0, 0).is_empty());
    let chess = s.chess.as_ref().unwrap();
    assert!(chess.pending_promotion.is_some());
    assert_eq!(chess.game.as_ref(), Some(&position));

    s.cancel_chess_promotion();
    assert!(s.chess_click(0, 0).is_empty());
    assert!(s.choose_chess_promotion(ChessPromotion::Queen).is_empty());
    assert!(s.chess_click(1, 0).is_empty());
    assert!(s.chess_click(0, 0).is_empty());
    assert!(
        s.chess_click(6, 4).is_empty(),
        "other board clicks wait for a choice"
    );
    assert_eq!(
        s.choose_chess_promotion(ChessPromotion::Knight),
        vec![Command::ChessMove {
            channel_id: "v1".into(),
            session_id: "sess-white-promotion".into(),
            from: "a7".into(),
            to: "a8".into(),
            promote_to: Some(ChessPromotion::Knight),
        }]
    );
    assert!(s.choose_chess_promotion(ChessPromotion::Queen).is_empty());
    assert_eq!(s.chess.as_ref().unwrap().game.as_ref(), Some(&position));

    board["board"][0][0] = json!("wN");
    board["board"][1][0] = json!(null);
    board["turn"] = json!("b");
    let promoted = ChessState::from_json(&board).unwrap();
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::MoveApplied {
            state: promoted.clone(),
        },
    ));
    assert_eq!(s.chess.as_ref().unwrap().game.as_ref(), Some(&promoted));
}

#[test]
fn chess_black_promotion_choice_is_discarded_on_new_state() {
    let (mut s, attempt) = connected_voice();
    join_listed_chess(&mut s, attempt, "sess-black-promotion");
    let mut board = chess_json("b", "u2", Some("u1"));
    board["board"][6][7] = json!("bP");
    let position = ChessState::from_json(&board).unwrap();
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Started {
            state: position.clone(),
        },
    ));
    assert!(s.chess_move((6, 7), (7, 7)).is_empty());
    assert_eq!(
        s.choose_chess_promotion(ChessPromotion::Rook),
        vec![Command::ChessMove {
            channel_id: "v1".into(),
            session_id: "sess-black-promotion".into(),
            from: "h2".into(),
            to: "h1".into(),
            promote_to: Some(ChessPromotion::Rook),
        }]
    );

    assert!(s.chess_move((6, 7), (7, 7)).is_empty());
    assert!(s.chess.as_ref().unwrap().pending_promotion.is_some());
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::State {
            color: Some("b".into()),
            state: position,
        },
    ));
    assert!(s.chess.as_ref().unwrap().pending_promotion.is_none());
    assert!(s.choose_chess_promotion(ChessPromotion::Bishop).is_empty());
}

#[test]
fn chess_join_of_a_running_session_keeps_a_spectator_off_the_board() {
    let (mut s, attempt) = connected_voice();
    let session = bridge_net::ActivitySession {
        activity_id: "chess".into(),
        channel_id: "v1".into(),
        server_id: "s1".into(),
        session_id: "sess-2".into(),
        host_user_id: "u3".into(),
        participants: vec!["u3".into(), "u4".into()],
    };
    let cmds = s.apply(NetEvent::VoiceActivityChanged {
        attempt,
        channel_id: "v1".into(),
    });
    let [Command::LoadVoiceActivity { query, .. }] = cmds.as_slice() else {
        panic!("{cmds:?}")
    };
    s.apply(NetEvent::VoiceActivity {
        attempt,
        query: *query,
        channel_id: "v1".into(),
        result: Ok(Some(session)),
    });
    assert_eq!(
        s.join_chess(),
        vec![Command::ChessJoin {
            channel_id: "v1".into(),
            session_id: "sess-2".into(),
        }]
    );

    // Seats are full: the arbiter answers with spectator state (color null).
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::State {
            color: None,
            state: chess_position("w", "u3", Some("u4")),
        },
    ));
    assert!(
        s.chess
            .as_ref()
            .is_some_and(|c| c.color.is_none() && c.game.is_some())
    );
    assert!(s.chess_click(6, 4).is_empty());
    assert!(s.chess_move((6, 4), (4, 4)).is_empty());
    assert!(s.resign_chess().is_empty());
    assert!(s.offer_chess_draw().is_empty());
    assert!(s.accept_chess_draw().is_empty());
}

#[test]
fn chess_refusals_game_over_and_leaving_voice_update_or_clear_the_panel() {
    let (mut s, attempt) = connected_voice();
    assert_eq!(
        s.start_chess(),
        vec![Command::ChessStart {
            channel_id: "v1".into()
        }]
    );
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityStarted {
            activity_id: "chess".into(),
            session_id: "sess-3".into(),
            host_user_id: "u1".into(),
        },
    ));
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Joined {
            color: Some("w".into()),
            state: chess_position("w", "u1", Some("u2")),
        },
    ));

    // A refusal only affects the panel of its own channel and keeps the selection None.
    assert_eq!(s.chess_notice, None);
    s.apply(chess_event(
        attempt,
        "other",
        ChessEvent::Invalid {
            reason: "Yasadışı hamle.".into(),
        },
    ));
    assert_eq!(s.chess_notice, None, "another channel's event is ignored");
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Invalid {
            reason: "Yasadışı hamle.".into(),
        },
    ));
    assert!(
        s.chess_notice
            .as_deref()
            .is_some_and(|n| n.contains("Yasadışı"))
    );
    assert!(
        s.chess
            .as_ref()
            .and_then(|c| c.notice.as_deref())
            .is_some_and(|n| n.contains("Yasadışı"))
    );

    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::GameOver {
            result: "w".into(),
            reason: "Şah mat".into(),
            state: chess_position("b", "u1", Some("u2")),
        },
    ));
    let chess = s.chess.as_ref().expect("panel stays for the result");
    assert!(
        chess
            .game
            .as_ref()
            .is_some_and(|g| g.game_over && g.result.as_deref() == Some("w"))
    );
    assert_eq!(chess.notice.as_deref(), Some("Şah mat"));

    // Leaving voice ends the Chess panel with the room.
    assert_eq!(s.leave_voice(), vec![Command::LeaveVoice]);
    assert!(s.chess.is_none());
    assert!(s.chess_notice.is_none());
}

#[test]
fn chess_activity_end_only_clears_the_matching_session() {
    let (mut s, attempt) = connected_voice();
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityStarted {
            activity_id: "chess".into(),
            session_id: "sess-4".into(),
            host_user_id: "u2".into(),
        },
    ));
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityEnded {
            session_id: "someone-else".into(),
        },
    ));
    assert!(
        s.chess.is_some(),
        "a stale session id does not close this panel"
    );
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityEnded {
            session_id: "sess-4".into(),
        },
    ));
    assert!(s.chess.is_none());
}

#[test]
fn chess_draw_offer_and_resign_respect_seats_and_pending_offers() {
    let (mut s, attempt) = connected_voice();
    join_listed_chess(&mut s, attempt, "sess-draw");
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Joined {
            color: Some("w".into()),
            state: chess_position("w", "u1", Some("u2")),
        },
    ));
    assert_eq!(
        s.offer_chess_draw(),
        vec![Command::ChessDrawOffer {
            channel_id: "v1".into(),
            session_id: "sess-draw".into(),
        }]
    );
    assert_eq!(
        s.resign_chess(),
        vec![Command::ChessResign {
            channel_id: "v1".into(),
            session_id: "sess-draw".into(),
        }]
    );

    // Our own offer cannot be accepted or re-sent.
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::DrawOffered { by: "u1".into() },
    ));
    assert!(s.accept_chess_draw().is_empty());
    assert!(s.offer_chess_draw().is_empty());
    // The opponent's offer may be accepted.
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::DrawOffered { by: "u2".into() },
    ));
    assert_eq!(
        s.accept_chess_draw(),
        vec![Command::ChessDrawAccept {
            channel_id: "v1".into(),
            session_id: "sess-draw".into(),
        }]
    );
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::MoveApplied {
            state: chess_position("b", "u1", Some("u2")),
        },
    ));
    assert!(
        s.accept_chess_draw().is_empty(),
        "an authoritative move withdraws the offer"
    );
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::DrawOffered {
            by: "spectator".into(),
        },
    ));
    assert!(s.chess.as_ref().unwrap().draw_offered_by.is_none());
}

#[test]
fn chess_scoped_snapshot_restores_only_a_seated_players_offer() {
    let (mut s, attempt) = connected_voice();
    join_listed_chess(&mut s, attempt, "sess-draw");
    let mut position = chess_position("w", "u1", Some("u2"));
    for (offer, allowed) in [("u2", true), ("spectator", false)] {
        position.draw_offered_by = Some(offer.into());
        s.apply(NetEvent::Chess {
            attempt,
            channel_id: "v1".into(),
            session_id: Some("sess-draw".into()),
            event: ChessEvent::State {
                color: Some("w".into()),
                state: position.clone(),
            },
        });
        let commands = s.accept_chess_draw();
        if allowed {
            assert_eq!(
                commands,
                vec![Command::ChessDrawAccept {
                    channel_id: "v1".into(),
                    session_id: "sess-draw".into(),
                }]
            );
        } else {
            assert!(commands.is_empty());
        }
    }
}

#[test]
fn chess_replacement_discards_old_state_and_requires_a_fresh_join() {
    let (mut s, attempt) = connected_voice();
    join_listed_chess(&mut s, attempt, "old");
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Joined {
            color: Some("w".into()),
            state: chess_position("w", "u1", Some("u2")),
        },
    ));
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::DrawOffered { by: "u2".into() },
    ));
    assert!(s.chess.as_ref().unwrap().draw_offered_by.is_some());

    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityStarted {
            activity_id: "chess".into(),
            session_id: "replacement".into(),
            host_user_id: "u3".into(),
        },
    ));
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Started {
            state: chess_position("w", "u1", Some("u2")),
        },
    ));
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::DrawOffered { by: "u2".into() },
    ));
    let replacement = s.chess.as_ref().unwrap();
    assert_eq!(replacement.session_id, "replacement");
    assert!(replacement.color.is_none() && replacement.game.is_none());
    assert!(replacement.draw_offered_by.is_none());

    join_listed_chess(&mut s, attempt, "replacement");
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityEnded {
            session_id: "old".into(),
        },
    ));
    s.apply(NetEvent::Chess {
        attempt,
        channel_id: "v1".into(),
        session_id: Some("old".into()),
        event: ChessEvent::State {
            color: Some("w".into()),
            state: chess_position("w", "u1", Some("u2")),
        },
    });
    assert!(s.chess.as_ref().unwrap().game.is_none());
    s.apply(NetEvent::Chess {
        attempt,
        channel_id: "v1".into(),
        session_id: Some("replacement".into()),
        event: ChessEvent::State {
            color: None,
            state: chess_position("w", "u3", Some("u4")),
        },
    });
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::Started {
            state: chess_position("w", "u1", Some("u2")),
        },
    ));
    assert_eq!(
        s.chess.as_ref().unwrap().game,
        Some(chess_position("w", "u3", Some("u4")))
    );
    assert_eq!(s.chess.as_ref().unwrap().color, None);
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityEnded {
            session_id: "replacement".into(),
        },
    ));
    assert!(s.chess.is_none());
    assert!(s.voice_activity.is_none());
}

#[test]
fn chess_disconnect_and_same_channel_rejoin_discard_stale_attempt_and_refresh_listing() {
    let (mut s, old_attempt) = connected_voice();
    join_listed_chess(&mut s, old_attempt, "old");
    s.apply(chess_event(
        old_attempt,
        "v1",
        ChessEvent::Joined {
            color: Some("w".into()),
            state: chess_position("w", "u1", Some("u2")),
        },
    ));
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    assert!(s.chess.is_none() && s.voice_activity.is_none());
    s.apply(chess_event(
        old_attempt,
        "v1",
        ChessEvent::Started {
            state: chess_position("w", "u1", Some("u2")),
        },
    ));
    assert!(s.chess.is_none());

    s.leave_voice();
    assert!(
        s.join_voice("v1").is_empty(),
        "rejoin needs a fresh permission-filtered directory"
    );
    reauthorize_ready_directory(&mut s);
    let new_attempt = voice_attempt(s.join_voice("v1"));
    assert_ne!(old_attempt, new_attempt);
    let cmds = s.apply(voice_status(new_attempt, "v1", VoicePhase::Connected));
    let [
        Command::LoadVoiceActivity {
            attempt,
            channel_id,
            query,
        },
    ] = cmds.as_slice()
    else {
        panic!("{cmds:?}")
    };
    s.apply(NetEvent::VoiceActivity {
        attempt: *attempt,
        query: *query,
        channel_id: channel_id.clone(),
        result: Ok(None),
    });
    join_listed_chess(&mut s, new_attempt, "new");
    s.apply(chess_event(
        old_attempt,
        "v1",
        ChessEvent::Started {
            state: chess_position("w", "u1", Some("u2")),
        },
    ));
    assert!(s.chess.as_ref().unwrap().game.is_none());
    assert_eq!(s.chess.as_ref().unwrap().session_id, "new");
}

#[test]
fn chess_start_ignores_an_old_end_and_a_different_hosts_broadcast() {
    let (mut s, attempt) = connected_voice();
    assert_eq!(
        s.start_chess(),
        vec![Command::ChessStart {
            channel_id: "v1".into()
        }]
    );
    s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityEnded {
            session_id: "old".into(),
        },
    ));
    assert!(
        s.apply(chess_event(
            attempt,
            "v1",
            ChessEvent::ActivityStarted {
                activity_id: "chess".into(),
                session_id: "competing".into(),
                host_user_id: "u2".into(),
            }
        ))
        .is_empty()
    );
    assert_eq!(
        s.apply(chess_event(
            attempt,
            "v1",
            ChessEvent::ActivityStarted {
                activity_id: "chess".into(),
                session_id: "ours".into(),
                host_user_id: "u1".into(),
            }
        )),
        vec![Command::ChessJoin {
            channel_id: "v1".into(),
            session_id: "ours".into()
        }]
    );
}

#[test]
fn chess_state_parser_rejects_shapes_the_board_contract_does_not_describe() {
    let good = chess_json("w", "u1", Some("u2"));
    assert!(ChessState::from_json(&good).is_some());

    let mut short_board = good.clone();
    let rows: Vec<_> = (0..7)
        .map(|_| json!([null, null, null, null, null, null, null, null]))
        .collect();
    short_board["board"] = json!(rows);
    assert!(ChessState::from_json(&short_board).is_none());

    let mut bad_square = good.clone();
    bad_square["board"][0][0] = json!(7);
    assert!(ChessState::from_json(&bad_square).is_none());

    let mut bad_turn = good.clone();
    bad_turn["turn"] = json!("x");
    assert!(ChessState::from_json(&bad_turn).is_none());

    let mut long_piece = good;
    long_piece["board"][0][0] = json!("white king");
    assert!(ChessState::from_json(&long_piece).is_none());
}

#[test]
fn unsolicited_canvas_event_does_not_join_or_switch_canvas() {
    let mut s = ready();
    assert!(s.draw.is_none());
    // Unsolicited state-sync establishes the canvas (pending admission).
    // But a second, different-channel state-sync must not switch it.
    let mut s2 = ready();
    s2.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::StateSync {
            strokes: vec![],
            cleared_at: None,
        },
    });
    assert!(s2.draw.is_some());
    s2.apply(NetEvent::Canvas {
        channel_id: "c2".into(),
        event: CanvasEvent::StateSync {
            strokes: vec![],
            cleared_at: None,
        },
    });
    assert_eq!(
        s2.draw.as_ref().unwrap().channel_id.as_deref(),
        Some("c1"),
        "unsolicited state-sync must not switch canvas"
    );
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::Draw {
            stroke: serde_json::json!({"id":"s1","tool":"pen","color":"#ff0000","width":2,"points":[{"x":0,"y":0}],"userId":"u2","ts":1}),
        },
    });
    assert!(
        s.draw.is_none(),
        "unsolicited draw must not create a canvas"
    );
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::Clear {
            cleared_at: Some(5),
        },
    });
    assert!(
        s.draw.is_none(),
        "unsolicited clear must not create a canvas"
    );
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::StateSync {
            strokes: vec![],
            cleared_at: None,
        },
    });
    assert!(s.draw.as_ref().map(|d| d.joined).unwrap_or(false));
    assert_eq!(
        s.draw.as_ref().and_then(|d| d.channel_id.as_deref()),
        Some("c1")
    );
    s.apply(NetEvent::Canvas {
        channel_id: "c2".into(),
        event: CanvasEvent::Clear {
            cleared_at: Some(9),
        },
    });
    assert_eq!(
        s.draw.as_ref().and_then(|d| d.channel_id.as_deref()),
        Some("c1")
    );
}

#[test]
fn canvas_reconnect_requests_state_sync() {
    let mut s = ready();
    // Join a canvas.
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::StateSync {
            strokes: vec![],
            cleared_at: None,
        },
    });
    assert!(s.draw.as_ref().unwrap().joined);
    // Simulate reconnect: Offline then Online.
    s.apply(NetEvent::Connection(ConnState::Offline));
    let cmds = s.apply(NetEvent::Connection(ConnState::Online));
    // Should include a CanvasStateRequest for the joined canvas.
    assert!(
        cmds.iter()
            .any(|c| matches!(c, Command::CanvasJoin { channel_id } if channel_id == "c1")),
        "reconnect should re-join canvas: {:?}",
        cmds
    );
}

#[test]
fn canvas_reconnect_via_reconnecting_requests_state_sync() {
    let mut s = ready();
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::StateSync {
            strokes: vec![],
            cleared_at: None,
        },
    });
    assert!(s.draw.as_ref().unwrap().joined);
    // Reconnecting transition.
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    let cmds = s.apply(NetEvent::Connection(ConnState::Online));
    assert!(
        cmds.iter()
            .any(|c| matches!(c, Command::CanvasJoin { channel_id } if channel_id == "c1")),
        "reconnecting should re-join canvas: {:?}",
        cmds
    );
}

#[test]
fn canvas_state_sync_applies_strokes_and_clear() {
    let mut s = ready();
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::StateSync {
            strokes: vec![serde_json::json!({"id":"s1","tool":"pen","color":"#ff0000","width":2,"points":[{"x":0,"y":0},{"x":10,"y":10}],"userId":"u2","ts":1})],
            cleared_at: None,
        },
    });
    let draw = s.draw.as_ref().unwrap();
    assert!(draw.joined);
    assert_eq!(draw.strokes.len(), 1);
    assert_eq!(draw.strokes[0].id, "s1");
    // Clear event
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::Clear {
            cleared_at: Some(5),
        },
    });
    let draw = s.draw.as_ref().unwrap();
    assert!(draw.strokes.is_empty());
    assert_eq!(draw.cleared_at, Some(5));
    // Draw event adds stroke
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::Draw {
            stroke: serde_json::json!({"id":"s2","tool":"pen","color":"#00ff00","width":3,"points":[{"x":5,"y":5}],"userId":"u2","ts":2}),
        },
    });
    assert_eq!(s.draw.as_ref().unwrap().strokes.len(), 1);
    // Duplicate draw ignored
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::Draw {
            stroke: serde_json::json!({"id":"s2","tool":"pen","color":"#00ff00","width":3,"points":[{"x":5,"y":5}],"userId":"u2","ts":2}),
        },
    });
    assert_eq!(s.draw.as_ref().unwrap().strokes.len(), 1);
    // Clear resets in-progress stroke.
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::Clear {
            cleared_at: Some(7),
        },
    });
    assert!(s.draw.as_ref().unwrap().strokes.is_empty());
    assert_eq!(s.draw.as_ref().unwrap().cleared_at, Some(7));
    // Clear resets in-progress stroke.
    assert!(s.draw.as_ref().unwrap().current_stroke.is_none());
    // StrokeDelete
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::StrokeDelete {
            stroke_id: "s2".into(),
        },
    });
    assert!(s.draw.as_ref().unwrap().strokes.is_empty());

    // Ownership validation: stroke with empty userId is rejected.
    let before = s.draw.as_ref().unwrap().strokes.len();
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::Draw {
            stroke: serde_json::json!({"id":"s3","tool":"pen","color":"#0000ff","width":1,"points":[{"x":1,"y":1}],"userId":"","ts":3}),
        },
    });
    assert_eq!(
        s.draw.as_ref().unwrap().strokes.len(),
        before,
        "empty userId stroke rejected"
    );
    // Out-of-range coordinates rejected.
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::Draw {
            stroke: serde_json::json!({"id":"s4","tool":"pen","color":"#0000ff","width":1,"points":[{"x":2_000_000,"y":0}],"userId":"u2","ts":4}),
        },
    });
    assert_eq!(
        s.draw.as_ref().unwrap().strokes.len(),
        before,
        "out-of-range coords rejected"
    );
}

#[test]
fn canvas_eraser_stroke_accepted() {
    let mut s = ready();
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::StateSync {
            strokes: vec![],
            cleared_at: None,
        },
    });
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::Draw {
            stroke: serde_json::json!({"id":"e1","tool":"eraser","color":"#000000","width":8,"points":[{"x":0,"y":0},{"x":10,"y":10}],"userId":"u2","ts":5}),
        },
    });
    let draw = s.draw.as_ref().unwrap();
    assert_eq!(draw.strokes.len(), 1);
    assert_eq!(
        draw.strokes[0].tool,
        bridge_gpui_client::draw_ui::Tool::Eraser
    );
}

#[test]
fn draw_ui_stroke_lifecycle() {
    use bridge_gpui_client::draw_ui::{DrawUi, Stroke, StrokePoint, Tool};
    let mut d = DrawUi::new();
    assert!(d.strokes.is_empty());
    let stroke = Stroke {
        id: "s1".into(),
        tool: Tool::Pen,
        color: "#ff0000".into(),
        width: 2,
        points: vec![StrokePoint { x: 0, y: 0 }, StrokePoint { x: 10, y: 10 }],
        user_id: "u1".into(),
        display_name: Some("Ben".into()),
        ts: 1,
    };
    d.apply_stroke(stroke.clone());
    assert_eq!(d.strokes.len(), 1);
    // Undo: only own stroke removable.
    assert!(d.remove_stroke("s1", "u1"));
    assert!(d.strokes.is_empty());
    d.apply_stroke(stroke);
    assert!(
        !d.remove_stroke("s1", "other"),
        "cannot remove another user's stroke"
    );
    assert_eq!(d.strokes.len(), 1);
    d.clear();
    assert!(d.strokes.is_empty());
    assert!(d.cleared_at.is_some());

    // Undo: only own strokes removable.
    let s2 = Stroke {
        id: "s2".into(),
        tool: Tool::Pen,
        color: "#00ff00".into(),
        width: 3,
        points: vec![StrokePoint { x: 1, y: 1 }],
        user_id: "u1".into(),
        display_name: None,
        ts: 2,
    };
    d.apply_stroke(s2);
    assert_eq!(d.strokes.len(), 1);
    assert_eq!(d.undo_last("u1"), Some("s2".into()));
    assert!(d.strokes.is_empty());
    // undo on empty returns None
    assert!(d.undo_last("u1").is_none());

    // Tool selection and ownership.
    d.active_tool = bridge_gpui_client::draw_ui::Tool::Eraser;
    assert_eq!(d.active_tool, bridge_gpui_client::draw_ui::Tool::Eraser);
    let s3 = Stroke {
        id: "s3".into(),
        tool: bridge_gpui_client::draw_ui::Tool::Pen,
        color: "#0000ff".into(),
        width: 1,
        points: vec![StrokePoint { x: 5, y: 5 }],
        user_id: "u2".into(),
        display_name: None,
        ts: 3,
    };
    d.apply_stroke(s3);
    // u1 cannot undo u2's stroke.
    assert!(d.undo_last("u1").is_none());
    assert_eq!(d.strokes.len(), 1);
    // u2 can undo their own.
    assert_eq!(d.undo_last("u2"), Some("s3".into()));
    assert!(d.strokes.is_empty());

    // begin/append/end stroke lifecycle (fresh instance).
    let mut d2 = bridge_gpui_client::draw_ui::DrawUi::new();
    let id = d2.begin_stroke_as("u1", 10, 20);
    assert!(!id.is_empty());
    d2.append_point(30, 40);
    d2.append_point(50, 60);
    let finished = d2.end_stroke().unwrap();
    assert_eq!(finished.points.len(), 3);
    assert_eq!(d2.strokes.len(), 1);
    // end_stroke with no active stroke returns None.
    assert!(d2.end_stroke().is_none());

    // Bounded retention mirrors server LTRIM.
    for i in 0..5 {
        d.apply_stroke(Stroke {
            id: format!("b{}", i),
            tool: Tool::Pen,
            color: "#ffffff".into(),
            width: 1,
            points: vec![StrokePoint { x: 0, y: 0 }],
            user_id: "u1".into(),
            display_name: None,
            ts: i as u64,
        });
    }
    assert_eq!(d.strokes.len(), 5);
}

#[test]
fn draw_ui_max_strokes_constant() {
    assert_eq!(bridge_gpui_client::draw_ui::DrawUi::MAX_STROKES, 2_000);
}

#[test]
fn draw_ui_enforces_max_strokes_boundary() {
    use bridge_gpui_client::draw_ui::{DrawUi, Stroke, StrokePoint, Tool};
    let mut d = DrawUi::new();
    let max = DrawUi::MAX_STROKES;
    for i in 0..=max {
        d.apply_stroke(Stroke {
            id: format!("s{}", i),
            tool: Tool::Pen,
            color: "#ffffff".into(),
            width: 1,
            points: vec![StrokePoint { x: 0, y: 0 }],
            user_id: "u1".into(),
            display_name: None,
            ts: i as u64,
        });
    }
    // After max+1 insertions, len is capped at max (oldest dropped).
    assert_eq!(d.strokes.len(), max);
}

#[test]
fn draw_ui_begin_stroke_as_attributes_user() {
    let mut d = bridge_gpui_client::draw_ui::DrawUi::new();
    let id = d.begin_stroke_as("u42", 1, 2);
    assert!(!id.is_empty());
    let finished = d.end_stroke().unwrap();
    assert_eq!(finished.user_id, "u42");
    assert!(d.end_stroke().is_none());
}

#[test]
fn draw_ui_begin_stroke_as_rejects_empty_user() {
    let mut d = bridge_gpui_client::draw_ui::DrawUi::new();
    let id = d.begin_stroke_as("", 1, 2);
    assert!(id.is_empty(), "empty user must not begin a stroke");
    assert!(d.current_stroke.is_none());
    assert!(d.end_stroke().is_none());
}

#[test]
fn stroke_from_json_sanitizes_invalid_color() {
    let raw = serde_json::json!({"id":"x","tool":"pen","color":"not-a-color","width":2,"points":[{"x":0,"y":0}],"userId":"u1","ts":1});
    let s = bridge_gpui_client::draw_ui::Stroke::from_json(&raw).unwrap();
    assert_eq!(s.color, "#ffffff");
    let raw2 = serde_json::json!({"id":"x2","tool":"pen","color":"#abc","width":100,"points":[{"x":0,"y":0}],"userId":"u1","ts":1});
    let s2 = bridge_gpui_client::draw_ui::Stroke::from_json(&raw2).unwrap();
    assert_eq!(s2.width, 40);
    let raw3 = serde_json::json!({"id":"x3","tool":"bogus","color":"#abc","width":2,"points":[{"x":0,"y":0}],"userId":"u1","ts":1});
    let s3 = bridge_gpui_client::draw_ui::Stroke::from_json(&raw3).unwrap();
    assert_eq!(s3.tool, bridge_gpui_client::draw_ui::Tool::Pen);
}

#[test]
fn draw_activity_snapshot_limits_strokes_and_participants() {
    let (mut s, attempt) = connected_voice();
    refresh_activity_listing(&mut s, attempt, "draw-together", "sess-draw", "u2");
    s.join_draw_activity();
    let strokes: Vec<serde_json::Value> = (0..1005)
        .map(|i| activity_stroke_json(&format!("s{i}"), "u2", &[(i, 1)], true))
        .collect();
    let participants: Vec<serde_json::Value> = (0..60)
        .map(|i| json!({"userId": format!("p{i}"), "displayName": "P", "color": "#fff"}))
        .collect();
    s.apply(draw_ev(
        attempt,
        Some("sess-draw"),
        DrawActivityEvent::State {
            session_id: "sess-draw".into(),
            strokes,
            participants,
        },
    ));
    let panel = s.draw_activity.as_ref().unwrap();
    assert_eq!(
        panel.strokes.len(),
        1000,
        "snapshot strokes capped at the session limit"
    );
    assert_eq!(panel.participants.len(), 50, "snapshot participants capped");
}

#[test]
fn draw_activity_cursor_only_from_participants_and_error_rolls_back_preview() {
    let (mut s, attempt) = joined_draw();
    // u3 is not a listed participant: cursor must be dropped.
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Cursor {
            user_id: "u3".into(),
            x: 0.5,
            y: 0.5,
        },
    ));
    assert!(s.draw_activity.as_ref().unwrap().cursors.is_empty());
    // u2 is listed in the snapshot: cursor accepted.
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Cursor {
            user_id: "u2".into(),
            x: 0.25,
            y: 0.75,
        },
    ));
    assert_eq!(
        s.draw_activity.as_ref().unwrap().cursors.get("u2"),
        Some(&(0.25, 0.75))
    );

    // Server rejects our in-progress stroke: preview rolls back, notice kept.
    assert_eq!(s.draw_begin_stroke(3, 3).len(), 1);
    assert!(s.draw_activity.as_ref().unwrap().local_stroke.is_some());
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Error {
            message: "bad stroke".into(),
        },
    ));
    let panel = s.draw_activity.as_ref().unwrap();
    assert!(panel.local_stroke.is_none());
    assert_eq!(panel.notice.as_deref(), Some("bad stroke"));
}

#[test]
fn draw_activity_text_tool_and_opacity() {
    let (mut s, _attempt) = joined_draw();
    assert_eq!(
        s.draw_set_opacity(2.0),
        vec![],
        "out-of-range opacity refused"
    );
    let cmds = s.draw_set_opacity(0.5);
    assert!(
        matches!(cmds.as_slice(), [Command::DrawTool { opacity, .. }] if (*opacity - 0.5).abs() < f64::EPSILON)
    );

    let (color, size) = {
        let p = s.draw_activity.as_ref().unwrap();
        (p.active_color.clone(), p.active_size)
    };
    assert_eq!(s.draw_set_tool("text", &color, size).len(), 1);
    s.draw_type_text("Merhaba");
    let cmds = s.draw_commit_text(40, 50);
    assert!(
        matches!(cmds.as_slice(), [
        Command::DrawStrokeStart { tool, text: Some(t), .. },
        Command::DrawStrokeEnd { .. },
    ] if tool == "text" && t == "Merhaba"),
        "text commit must carry tool+text: {cmds:?}"
    );
    let panel = s.draw_activity.as_ref().unwrap();
    assert!(panel.text_draft.is_empty(), "draft cleared after commit");
    assert!(panel.strokes.iter().any(|st| st.tool == "text"
        && st.text.as_deref() == Some("Merhaba")
        && (st.opacity - 0.5).abs() < f64::EPSILON));
    // Backspace on an empty draft is a no-op, typing still caps at 200 chars.
    s.draw_backspace_text();
    s.draw_type_text(&"x".repeat(300));
    assert_eq!(
        s.draw_activity.as_ref().unwrap().text_draft.chars().count(),
        200
    );
}

#[test]
fn draw_activity_local_completed_strokes_are_capped() {
    let (mut s, _attempt) = joined_draw();
    for _ in 0..1001 {
        assert_eq!(s.draw_begin_stroke(1, 1).len(), 1);
        assert_eq!(s.draw_end_stroke().len(), 1);
    }
    let panel = s.draw_activity.as_ref().unwrap();
    assert!(
        panel.strokes.len() <= 1000,
        "local insertion path must enforce the cap, got {}",
        panel.strokes.len()
    );
    assert!(panel.strokes.iter().all(|st| st.points.len() <= 500));
}

#[test]
fn watch_stale_snapshot_never_rewinds_revision() {
    let (mut s, attempt) = joined_watch("u1");
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::Play {
            position_ms: 30_000,
            updated_at: 110_000,
            revision: 5,
        },
    ));
    assert_eq!(s.watch.as_ref().unwrap().revision, 5);
    // Delayed snapshot at revision 3 (sync-request reply racing the play): ignored.
    s.apply(watch_ev(
        attempt,
        Some("sess-watch"),
        WatchEvent::State {
            session_id: "sess-watch".into(),
            video_id: Some("dQw4w9WgXcQ".into()),
            playing: false,
            position_ms: 1_000,
            updated_at: 100_000,
            revision: 3,
            participants: vec!["u1".into()],
            host_user_id: Some("u1".into()),
            names: vec![],
            queue: vec![],
        },
    ));
    let panel = s.watch.as_ref().unwrap();
    assert_eq!(panel.revision, 5);
    assert!(panel.playing);
    assert_eq!(panel.position_ms, 30_000);
    // A newer snapshot applies wholesale.
    s.apply(watch_ev(
        attempt,
        Some("sess-watch"),
        WatchEvent::State {
            session_id: "sess-watch".into(),
            video_id: Some("dQw4w9WgXcQ".into()),
            playing: false,
            position_ms: 40_000,
            updated_at: 120_000,
            revision: 6,
            participants: vec!["u1".into()],
            host_user_id: Some("u1".into()),
            names: vec![],
            queue: vec![],
        },
    ));
    let panel = s.watch.as_ref().unwrap();
    assert_eq!(panel.revision, 6);
    assert!(!panel.playing);
    assert_eq!(panel.position_ms, 40_000);
}

#[test]
fn draw_and_watch_reconnect_recovery_via_listing_and_rejoin() {
    // Draw: disconnect clears the panel; stale-attempt events stay rejected;
    // voice rejoin + listing + join + snapshot restores the session.
    let (mut s, attempt) = joined_draw();
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    assert!(
        s.draw_activity.is_none(),
        "disconnect clears the draw panel"
    );
    s.leave_voice();
    reauthorize_ready_directory(&mut s);
    let attempt2 = voice_attempt(s.join_voice("v1"));
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Stroke {
            stroke: activity_stroke_json("stale", "u2", &[(0, 0)], false),
            point_offset: Some(0),
        },
    ));
    assert!(
        s.draw_activity.is_none(),
        "stale attempt must not resurrect a panel"
    );
    let cmds = s.apply(voice_status(attempt2, "v1", VoicePhase::Connected));
    let [Command::LoadVoiceActivity { query, .. }] = cmds.as_slice() else {
        panic!("{cmds:?}")
    };
    s.apply(NetEvent::VoiceActivity {
        attempt: attempt2,
        query: *query,
        channel_id: "v1".into(),
        result: Ok(None),
    });
    refresh_activity_listing(&mut s, attempt2, "draw-together", "sess-draw", "u2");
    assert_eq!(s.join_draw_activity().len(), 2);
    s.apply(draw_ev(
        attempt2,
        Some("sess-draw"),
        DrawActivityEvent::State {
            session_id: "sess-draw".into(),
            strokes: vec![],
            participants: vec![],
        },
    ));
    assert!(
        s.draw_activity.as_ref().is_some_and(|p| p.joined),
        "rejoin restores the draw session"
    );

    // Watch: same recovery shape, fresh snapshot resets the revision baseline.
    let (mut s, _attempt) = joined_watch("u1");
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    assert!(s.watch.is_none(), "disconnect clears the watch panel");
    s.leave_voice();
    reauthorize_ready_directory(&mut s);
    let attempt2 = voice_attempt(s.join_voice("v1"));
    let cmds = s.apply(voice_status(attempt2, "v1", VoicePhase::Connected));
    let [Command::LoadVoiceActivity { query, .. }] = cmds.as_slice() else {
        panic!("{cmds:?}")
    };
    s.apply(NetEvent::VoiceActivity {
        attempt: attempt2,
        query: *query,
        channel_id: "v1".into(),
        result: Ok(None),
    });
    refresh_activity_listing(&mut s, attempt2, "watch-together", "sess-watch", "u1");
    assert_eq!(s.join_watch().len(), 2);
    s.apply(watch_ev(
        attempt2,
        Some("sess-watch"),
        WatchEvent::State {
            session_id: "sess-watch".into(),
            video_id: None,
            playing: false,
            position_ms: 0,
            updated_at: 0,
            revision: 0,
            participants: vec!["u1".into()],
            host_user_id: Some("u1".into()),
            names: vec![],
            queue: vec![],
        },
    ));
    assert!(
        s.watch
            .as_ref()
            .is_some_and(|p| p.session_id == "sess-watch")
    );
}

#[test]
fn activity_buttons_follow_listing_and_activate() {
    use bridge_gpui_client::draw_ui::ActivityButton;
    let (mut s, _attempt) = connected_voice();
    assert!(ActivityButton::DrawStart.visible(&s) && ActivityButton::WatchStart.visible(&s));
    assert!(!ActivityButton::DrawJoin.visible(&s) && !ActivityButton::DrawLeave.visible(&s));
    assert_eq!(
        ActivityButton::DrawStart.activate(&mut s),
        vec![Command::ActivityStart {
            activity_id: "draw-together".into(),
            channel_id: "v1".into(),
        }]
    );

    let (mut s, attempt) = connected_voice();
    refresh_activity_listing(&mut s, attempt, "draw-together", "sess-draw", "u2");
    assert!(ActivityButton::DrawJoin.visible(&s));
    assert!(!ActivityButton::DrawStart.visible(&s));
    assert_eq!(ActivityButton::DrawJoin.activate(&mut s).len(), 2);
    s.apply(draw_ev(
        attempt,
        Some("sess-draw"),
        DrawActivityEvent::State {
            session_id: "sess-draw".into(),
            strokes: vec![],
            participants: vec![],
        },
    ));
    assert!(ActivityButton::DrawLeave.visible(&s));
    assert!(
        !ActivityButton::DrawJoin.visible(&s),
        "joined panel hides join"
    );
    assert_eq!(
        ActivityButton::DrawLeave.activate(&mut s),
        vec![Command::DrawLeave {
            channel_id: "v1".into()
        }]
    );
    assert!(s.draw_activity.is_none());
}

#[test]
fn canvas_dropped_on_account_switch() {
    let mut s = ready();
    s.apply(NetEvent::Canvas {
        channel_id: "c1".into(),
        event: CanvasEvent::StateSync {
            strokes: vec![],
            cleared_at: None,
        },
    });
    assert!(s.draw.is_some());
    s.apply(NetEvent::LoggedIn {
        user: serde_json::from_value(
            serde_json::json!({"_id":"u2","username":"other","displayName":"Other"}),
        )
        .unwrap(),
    });
    assert!(s.draw.is_none(), "canvas must be dropped on account switch");
}

// ── Native Draw Together activity (draw:* wire) ──────────────────────────────

fn refresh_activity_listing(
    s: &mut AppState,
    attempt: u64,
    activity_id: &str,
    session_id: &str,
    host: &str,
) {
    let cmds = s.apply(NetEvent::VoiceActivityChanged {
        attempt,
        channel_id: "v1".into(),
    });
    let [Command::LoadVoiceActivity { query, .. }] = cmds.as_slice() else {
        panic!("{cmds:?}")
    };
    s.apply(NetEvent::VoiceActivity {
        attempt,
        query: *query,
        channel_id: "v1".into(),
        result: Ok(Some(bridge_net::ActivitySession {
            activity_id: activity_id.into(),
            channel_id: "v1".into(),
            server_id: "s1".into(),
            session_id: session_id.into(),
            host_user_id: host.into(),
            participants: vec![host.into()],
        })),
    });
}

fn draw_ev(attempt: u64, session_id: Option<&str>, event: DrawActivityEvent) -> NetEvent {
    NetEvent::DrawActivity {
        attempt,
        channel_id: "v1".into(),
        session_id: session_id.map(str::to_string),
        event,
    }
}

fn activity_stroke_json(
    id: &str,
    user: &str,
    points: &[(i32, i32)],
    complete: bool,
) -> serde_json::Value {
    json!({
        "id": id, "tool": "pen", "color": "#ff0000", "size": 4, "opacity": 1,
        "points": points.iter().map(|(x, y)| json!({"x": x, "y": y})).collect::<Vec<_>>(),
        "userId": user, "displayName": "Ayşe", "ts": 1, "complete": complete,
    })
}

/// Connected voice, listed draw session hosted by u2, joined and snapshot-applied.
fn joined_draw() -> (AppState, u64) {
    let (mut s, attempt) = connected_voice();
    refresh_activity_listing(&mut s, attempt, "draw-together", "sess-draw", "u2");
    assert_eq!(
        s.join_draw_activity(),
        vec![
            Command::ActivityJoin {
                channel_id: "v1".into(),
                session_id: "sess-draw".into()
            },
            Command::DrawJoin {
                channel_id: "v1".into(),
                session_id: "sess-draw".into()
            },
        ]
    );
    s.apply(draw_ev(
        attempt,
        Some("sess-draw"),
        DrawActivityEvent::State {
            session_id: "sess-draw".into(),
            strokes: vec![activity_stroke_json("seed", "u2", &[(1, 1), (2, 2)], true)],
            participants: vec![json!({"userId": "u2", "displayName": "Ayşe", "color": "#f00"})],
        },
    ));
    assert!(s.draw_activity.as_ref().is_some_and(|p| p.joined));
    (s, attempt)
}

#[test]
fn draw_activity_unsolicited_stroke_creates_no_panel() {
    let (mut s, attempt) = connected_voice();
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Stroke {
            stroke: activity_stroke_json("x1", "u2", &[(0, 0)], false),
            point_offset: Some(0),
        },
    ));
    assert!(
        s.draw_activity.is_none(),
        "unsolicited stroke must not bind a panel"
    );
    s.apply(draw_ev(
        attempt + 99,
        None,
        DrawActivityEvent::Stroke {
            stroke: activity_stroke_json("x2", "u2", &[(0, 0)], false),
            point_offset: Some(0),
        },
    ));
    assert!(
        s.draw_activity.is_none(),
        "stale attempt must not bind a panel"
    );
}

#[test]
fn draw_activity_snapshot_and_streaming_windows_merge() {
    let (mut s, attempt) = joined_draw();
    let panel = s.draw_activity.as_ref().unwrap();
    assert_eq!(panel.strokes.len(), 1);
    assert_eq!(panel.strokes[0].id, "seed");
    assert_eq!(panel.participants.len(), 1);

    // Indexed window: held [seed..] plus a new stroke, then an overlapping update.
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Stroke {
            stroke: activity_stroke_json("live", "u2", &[(10, 10), (11, 11), (12, 12)], false),
            point_offset: Some(0),
        },
    ));
    // Server window for offset 2 over path [10,11,12,13] is points[2..] = [12,13];
    // the receiver drops the already-held overlap via held_len - offset.
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Stroke {
            stroke: activity_stroke_json("live", "u2", &[(12, 12), (13, 13)], false),
            point_offset: Some(2),
        },
    ));
    // Legacy window (no offset) appends after the last matching point.
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Stroke {
            stroke: activity_stroke_json("live", "u2", &[(13, 13), (14, 14)], false),
            point_offset: None,
        },
    ));
    // Our own stroke (other device) is dropped, like the web page.
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Stroke {
            stroke: activity_stroke_json("mine", "u1", &[(0, 0)], false),
            point_offset: Some(0),
        },
    ));
    let panel = s.draw_activity.as_ref().unwrap();
    let live = panel
        .strokes
        .iter()
        .find(|st| st.id == "live")
        .expect("live stroke");
    assert_eq!(
        live.points.len(),
        5,
        "windows must merge without duplicates: {:?}",
        live.points
    );
    assert!(!panel.strokes.iter().any(|st| st.id == "mine"));

    // StrokeEnd finalizes with the server's full path; late windows are ignored.
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::StrokeEnd {
            stroke_id: "live".into(),
            points: Some(vec![
                bridge_gpui_client::draw_ui::StrokePoint { x: 10, y: 10 },
                bridge_gpui_client::draw_ui::StrokePoint { x: 99, y: 99 },
            ]),
        },
    ));
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Stroke {
            stroke: activity_stroke_json("live", "u2", &[(1, 1)], false),
            point_offset: Some(0),
        },
    ));
    let live = s
        .draw_activity
        .as_ref()
        .unwrap()
        .strokes
        .iter()
        .find(|st| st.id == "live")
        .unwrap();
    assert!(live.complete);
    assert_eq!(live.points.len(), 2);
}

#[test]
fn draw_activity_undo_requires_attribution_and_clear_is_host_gated() {
    let (mut s, attempt) = joined_draw();
    // Undo by another user must not remove u2's seed stroke.
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Undo {
            stroke_id: "seed".into(),
            by_user_id: "u1".into(),
        },
    ));
    assert!(
        s.draw_activity
            .as_ref()
            .unwrap()
            .strokes
            .iter()
            .any(|st| st.id == "seed")
    );
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Undo {
            stroke_id: "seed".into(),
            by_user_id: "u2".into(),
        },
    ));
    assert!(
        !s.draw_activity
            .as_ref()
            .unwrap()
            .strokes
            .iter()
            .any(|st| st.id == "seed")
    );

    // u1 is not the host (u2 is): local clear and begin are judged by the panel.
    assert_eq!(s.draw_clear(), vec![]);
    assert_eq!(
        s.draw_begin_stroke(5, 5).len(),
        1,
        "any participant may draw"
    );

    // Host change makes u1 host; clear then applies locally and emits.
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::HostChanged {
            new_host_user_id: Some("u1".into()),
        },
    ));
    let cmds = s.draw_clear();
    assert_eq!(
        cmds,
        vec![Command::DrawClear {
            channel_id: "v1".into()
        }]
    );
    assert!(s.draw_activity.as_ref().unwrap().strokes.is_empty());
}

#[test]
fn draw_activity_participant_left_and_ended_clear_panel() {
    let (mut s, attempt) = joined_draw();
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::ParticipantJoined {
            user_id: "u3".into(),
            display_name: "Can".into(),
            color: "#0f0".into(),
        },
    ));
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::Cursor {
            user_id: "u3".into(),
            x: 0.5,
            y: 0.25,
        },
    ));
    // stillPresent: participant stays (second socket).
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::ParticipantLeft {
            user_id: "u3".into(),
            display_name: "Can".into(),
            still_present: true,
        },
    ));
    assert!(
        s.draw_activity
            .as_ref()
            .unwrap()
            .participants
            .iter()
            .any(|p| p.user_id == "u3")
    );
    s.apply(draw_ev(
        attempt,
        None,
        DrawActivityEvent::ParticipantLeft {
            user_id: "u3".into(),
            display_name: "Can".into(),
            still_present: false,
        },
    ));
    let panel = s.draw_activity.as_ref().unwrap();
    assert!(!panel.participants.iter().any(|p| p.user_id == "u3"));
    assert!(!panel.cursors.contains_key("u3"));

    s.apply(draw_ev(attempt, None, DrawActivityEvent::Ended));
    assert!(s.draw_activity.is_none());
}

#[test]
fn draw_activity_own_stroke_streaming_offsets() {
    let (mut s, _attempt) = joined_draw();
    let start = s.draw_begin_stroke(0, 0);
    assert!(
        matches!(start.as_slice(), [Command::DrawStrokeStart { stroke_id, .. }] if !stroke_id.is_empty())
    );
    let pts: Vec<bridge_gpui_client::draw_ui::StrokePoint> = (1..=6)
        .map(|i| bridge_gpui_client::draw_ui::StrokePoint { x: i, y: i })
        .collect();
    let cmds = s.draw_append_points(pts);
    // 7 points total, 1 sent: window starts at offset 0 (sent-4 saturates), carries 7.
    match cmds.as_slice() {
        [
            Command::DrawStrokePoints {
                point_offset,
                points,
                ..
            },
        ] => {
            assert_eq!(*point_offset, 0);
            assert_eq!(points.len(), 7);
        }
        other => panic!("expected one points command, got {other:?}"),
    }
    let end = s.draw_end_stroke();
    assert!(matches!(end.as_slice(), [Command::DrawStrokeEnd { points, .. }] if points.len() == 7));
    let panel = s.draw_activity.as_ref().unwrap();
    assert!(
        panel
            .strokes
            .iter()
            .any(|st| st.complete && st.user_id == "u1" && st.points.len() == 7)
    );
    // Undo removes our last completed stroke locally and emits DrawUndo.
    assert_eq!(
        s.draw_undo(),
        vec![Command::DrawUndo {
            channel_id: "v1".into()
        }]
    );
}

#[test]
fn draw_activity_start_emits_activity_start_and_autojoins() {
    let (mut s, attempt) = connected_voice();
    assert_eq!(
        s.start_draw_activity(),
        vec![Command::ActivityStart {
            activity_id: "draw-together".into(),
            channel_id: "v1".into(),
        }]
    );
    let cmds = s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityStarted {
            activity_id: "draw-together".into(),
            session_id: "sess-new".into(),
            host_user_id: "u1".into(),
        },
    ));
    assert_eq!(
        cmds,
        vec![
            Command::ActivityJoin {
                channel_id: "v1".into(),
                session_id: "sess-new".into()
            },
            Command::DrawJoin {
                channel_id: "v1".into(),
                session_id: "sess-new".into()
            },
        ]
    );
    assert!(
        s.draw_activity
            .as_ref()
            .is_some_and(|p| p.session_id == "sess-new" && !p.joined)
    );
}

#[test]
fn draw_activity_panel_cleared_on_voice_leave_and_account_switch() {
    let (mut s, _attempt) = joined_draw();
    s.leave_voice();
    assert!(
        s.draw_activity.is_none(),
        "leaving voice must clear the draw panel"
    );

    let (mut s, attempt) = joined_draw();
    s.apply(draw_ev(
        attempt,
        Some("other-session"),
        DrawActivityEvent::State {
            session_id: "other-session".into(),
            strokes: vec![],
            participants: vec![],
        },
    ));
    assert_eq!(
        s.draw_activity.as_ref().unwrap().session_id,
        "sess-draw",
        "foreign snapshot must be ignored"
    );
    s.apply(NetEvent::LoggedIn { user: me() });
    assert!(
        s.draw_activity.is_none(),
        "account switch must clear the draw panel"
    );
}

// ── Native Watch Together (wt:* wire) ────────────────────────────────────────

fn watch_ev(attempt: u64, session_id: Option<&str>, event: WatchEvent) -> NetEvent {
    NetEvent::Watch {
        attempt,
        channel_id: "v1".into(),
        session_id: session_id.map(str::to_string),
        event,
    }
}

/// Connected voice, listed watch session hosted by `host`, joined and snapshot-applied.
fn joined_watch(host: &str) -> (AppState, u64) {
    let (mut s, attempt) = connected_voice();
    refresh_activity_listing(&mut s, attempt, "watch-together", "sess-watch", host);
    assert_eq!(
        s.join_watch(),
        vec![
            Command::ActivityJoin {
                channel_id: "v1".into(),
                session_id: "sess-watch".into()
            },
            Command::WatchJoin {
                channel_id: "v1".into(),
                session_id: "sess-watch".into()
            },
        ]
    );
    s.apply(watch_ev(
        attempt,
        Some("sess-watch"),
        WatchEvent::State {
            session_id: "sess-watch".into(),
            video_id: Some("dQw4w9WgXcQ".into()),
            playing: true,
            position_ms: 10_000,
            updated_at: 100_000,
            revision: 3,
            participants: vec![host.into()],
            host_user_id: Some(host.into()),
            names: vec![],
            queue: vec![],
        },
    ));
    assert!(s.watch.is_some());
    (s, attempt)
}

#[test]
fn watch_revision_guard_and_position_extrapolation() {
    let (mut s, attempt) = joined_watch("u1");
    let panel = s.watch.as_ref().unwrap();
    assert_eq!(panel.position_at(100_000), 10_000);
    assert_eq!(
        panel.position_at(102_500),
        12_500,
        "playing position extrapolates"
    );
    assert_eq!(
        panel.position_at(99_000),
        10_000,
        "clock skew never rewinds"
    );

    // Stale revision is dropped; newer pause applies and freezes extrapolation.
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::Play {
            position_ms: 50_000,
            updated_at: 103_000,
            revision: 3,
        },
    ));
    assert_eq!(s.watch.as_ref().unwrap().position_ms, 10_000);
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::Pause {
            position_ms: 20_000,
            updated_at: 104_000,
            revision: 4,
        },
    ));
    let panel = s.watch.as_ref().unwrap();
    assert!(!panel.playing);
    assert_eq!(
        panel.position_at(200_000),
        20_000,
        "paused position is frozen"
    );

    // Load at a newer revision resets playback; stale load is dropped.
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::Load {
            video_id: "abcdefghijk".into(),
            revision: 5,
            queue: None,
        },
    ));
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::Load {
            video_id: "dQw4w9WgXcQ".into(),
            revision: 5,
            queue: None,
        },
    ));
    let panel = s.watch.as_ref().unwrap();
    assert_eq!(panel.video_id.as_deref(), Some("abcdefghijk"));
    assert_eq!(panel.position_ms, 0);
    assert_eq!(panel.revision, 5);

    s.apply(watch_ev(attempt, None, WatchEvent::Ended));
    assert!(s.watch.is_none());
}

#[test]
fn watch_controls_are_host_gated_and_validated() {
    let (mut s, _attempt) = joined_watch("u2");
    assert_eq!(
        s.watch_load("dQw4w9WgXcQ"),
        vec![],
        "non-host must not load"
    );
    assert_eq!(s.watch_play(1_000), vec![]);
    assert_eq!(
        s.watch_sync_request(),
        vec![Command::WatchSyncRequest {
            channel_id: "v1".into()
        }]
    );

    s.apply(watch_ev(
        _attempt,
        None,
        WatchEvent::HostChanged {
            new_host_user_id: Some("u1".into()),
        },
    ));
    assert_eq!(s.watch_load("short"), vec![], "invalid video id refused");
    assert_eq!(
        s.watch_load("dQw4w9WgXcQ"),
        vec![Command::WatchLoad {
            channel_id: "v1".into(),
            video_id: "dQw4w9WgXcQ".into(),
        }]
    );
    assert_eq!(
        s.watch_play(86_400_001),
        vec![],
        "overflow position refused"
    );
    assert_eq!(
        s.watch_seek(5_000),
        vec![Command::WatchSeek {
            channel_id: "v1".into(),
            position_ms: 5_000
        }]
    );
}

#[test]
fn watch_start_autojoins_and_foreign_session_is_ignored() {
    let (mut s, attempt) = connected_voice();
    assert_eq!(
        s.start_watch(),
        vec![Command::ActivityStart {
            activity_id: "watch-together".into(),
            channel_id: "v1".into(),
        }]
    );
    let cmds = s.apply(chess_event(
        attempt,
        "v1",
        ChessEvent::ActivityStarted {
            activity_id: "watch-together".into(),
            session_id: "sess-w2".into(),
            host_user_id: "u1".into(),
        },
    ));
    assert_eq!(
        cmds,
        vec![
            Command::ActivityJoin {
                channel_id: "v1".into(),
                session_id: "sess-w2".into()
            },
            Command::WatchJoin {
                channel_id: "v1".into(),
                session_id: "sess-w2".into()
            },
        ]
    );
    // A snapshot for another session must not overwrite the bound panel.
    s.apply(watch_ev(
        attempt,
        Some("sess-other"),
        WatchEvent::State {
            session_id: "sess-other".into(),
            video_id: None,
            playing: false,
            position_ms: 0,
            updated_at: 0,
            revision: 0,
            participants: vec![],
            host_user_id: None,
            names: vec![],
            queue: vec![],
        },
    ));
    assert_eq!(s.watch.as_ref().unwrap().session_id, "sess-w2");
    // Unsolicited playback before any snapshot still cannot invent a panel.
    let (mut fresh, fresh_attempt) = connected_voice();
    fresh.apply(watch_ev(
        fresh_attempt,
        None,
        WatchEvent::Play {
            position_ms: 1,
            updated_at: 1,
            revision: 1,
        },
    ));
    assert!(fresh.watch.is_none());
}

// ── Sign-in (credentials in the app, two-factor second step) ────────────────

#[test]
fn sign_in_starts_pending_and_asks_for_credentials_only_when_the_backend_needs_them() {
    let mut s = AppState::default();
    assert_eq!(
        s.sign_in,
        SignIn::Pending,
        "startup credentials may still sign in"
    );
    assert!(s.apply(NetEvent::SignInNeeded).is_empty());
    assert_eq!(s.sign_in, SignIn::Credentials { error: None });
    // Both fields are required; nothing is sent without them.
    assert_eq!(s.submit_sign_in("ben", ""), None);
    assert!(matches!(&s.sign_in, SignIn::Credentials { error: Some(_) }));
    assert_eq!(s.submit_sign_in("  ", "parola"), None);
    let cmd = s.submit_sign_in(" ben ", "parola 1").unwrap();
    assert_eq!(
        cmd,
        Command::SignIn {
            username: "ben".into(),
            password: Secret::new("parola 1"),
        },
        "the username is trimmed, the password is sent exactly as typed"
    );
    assert_eq!(s.sign_in, SignIn::Pending);
    // A second submit while one is in flight sends nothing.
    assert_eq!(s.submit_sign_in("ben", "parola 1"), None);
}

#[test]
fn a_failed_sign_in_returns_to_the_form_with_the_reason() {
    let mut s = AppState::default();
    s.apply(NetEvent::SignInNeeded);
    s.submit_sign_in("ben", "yanlış").unwrap();
    s.apply(NetEvent::LoginFailed(
        "http 401: invalid credentials".into(),
    ));
    assert_eq!(
        s.sign_in,
        SignIn::Credentials {
            error: Some("http 401: invalid credentials".into())
        }
    );
    s.apply(NetEvent::LoggedIn { user: me() });
    assert_eq!(s.sign_in, SignIn::SignedIn);
}

#[test]
fn two_factor_step_retries_a_rejected_code_and_can_be_cancelled() {
    let mut s = AppState::default();
    s.apply(NetEvent::SignInNeeded);
    s.submit_sign_in("ben", "parola").unwrap();
    s.apply(NetEvent::TwoFactorNeeded);
    assert_eq!(s.sign_in, SignIn::TwoFactor { error: None });
    // A sign-in form submit is ignored in the code step.
    assert_eq!(s.submit_sign_in("ben", "parola"), None);
    assert_eq!(s.submit_two_factor("   "), None);
    assert!(matches!(&s.sign_in, SignIn::TwoFactor { error: Some(_) }));
    let cmd = s.submit_two_factor(" 123 456 ").unwrap();
    assert_eq!(
        cmd,
        Command::TwoFactorCode {
            code: Secret::new("123 456")
        }
    );
    assert_eq!(s.sign_in, SignIn::Pending);
    s.apply(NetEvent::TwoFactorRejected("Invalid 2FA code".into()));
    assert_eq!(
        s.sign_in,
        SignIn::TwoFactor {
            error: Some("Invalid 2FA code".into())
        }
    );
    assert_eq!(s.cancel_two_factor(), Some(Command::CancelSignIn));
    assert_eq!(s.sign_in, SignIn::Credentials { error: None });
    assert_eq!(s.cancel_two_factor(), None, "only from the code step");
    // A code cannot be submitted outside the code step.
    assert_eq!(s.submit_two_factor("123456"), None);
}

#[test]
fn an_expired_two_factor_challenge_goes_back_to_the_password() {
    let mut s = AppState::default();
    s.apply(NetEvent::TwoFactorNeeded);
    s.submit_two_factor("123456").unwrap();
    s.apply(NetEvent::LoginFailed(
        "two-factor challenge expired; sign in again".into(),
    ));
    assert!(
        matches!(&s.sign_in, SignIn::Credentials { error: Some(e) } if e.to_string().contains("expired"))
    );
}

#[test]
fn secrets_never_appear_in_debug_output() {
    let cmd = Command::SignIn {
        username: "ben".into(),
        password: Secret::new("çok-gizli-parola"),
    };
    let shown = format!("{cmd:?}");
    assert!(shown.contains("ben"), "{shown}");
    assert!(!shown.contains("çok-gizli-parola"), "{shown}");
    let code = format!(
        "{:?}",
        Command::TwoFactorCode {
            code: Secret::new("987654")
        }
    );
    assert!(!code.contains("987654"), "{code}");
    assert_eq!(Secret::new("x").expose(), "x");
}

/// The backend reports the failure and then asks for the form again.
#[test]
fn a_failed_sign_in_stays_explained_when_the_form_is_asked_for_again() {
    let mut s = AppState::default();
    s.apply(NetEvent::SignInNeeded);
    assert!(s.submit_sign_in("ben", "yanlış").is_some());
    s.apply(NetEvent::LoginFailed("wrong password".into()));
    s.apply(NetEvent::SignInNeeded);
    let error = Some("wrong password".into());
    assert_eq!(s.sign_in, SignIn::Credentials { error });
    // The next attempt starts clean.
    assert!(s.submit_sign_in("ben", "doğru").is_some());
    assert_eq!(s.sign_in, SignIn::Pending);
    s.apply(NetEvent::SignInNeeded);
    assert_eq!(s.sign_in, SignIn::Credentials { error: None });
}

fn queued(id: &str, video: &str, by: &str) -> bridge_gpui_client::state::WatchQueued {
    bridge_gpui_client::state::WatchQueued {
        id: id.into(),
        video_id: video.into(),
        added_by: by.into(),
        added_by_name: format!("Name {by}"),
    }
}

#[test]
fn watch_queue_is_open_to_everyone_watching_and_ordered_by_the_host() {
    // u1 is this device's person; u2 hosts.
    let (mut s, attempt) = joined_watch("u2");
    assert_eq!(s.watch_queue_add("short"), vec![], "not a video id");
    assert_eq!(
        s.watch_queue_add("dQw4w9WgXcQ"),
        vec![Command::WatchQueueAdd {
            channel_id: "v1".into(),
            video_id: "dQw4w9WgXcQ".into()
        }],
        "anyone watching may queue"
    );
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::Queue {
            queue: vec![
                queued("a", "aaaaaaaaaaa", "u2"),
                queued("b", "bbbbbbbbbbb", "u1"),
            ],
            revision: 4,
        },
    ));
    assert_eq!(s.watch.as_ref().unwrap().queue.len(), 2);
    // A late queue that is older is dropped.
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::Queue {
            queue: vec![],
            revision: 4,
        },
    ));
    assert_eq!(s.watch.as_ref().unwrap().queue.len(), 2);

    assert_eq!(
        s.watch_queue_remove("a"),
        vec![],
        "not mine and not the host"
    );
    assert_eq!(
        s.watch_queue_remove("b"),
        vec![Command::WatchQueueRemove {
            channel_id: "v1".into(),
            item_id: "b".into()
        }]
    );
    assert_eq!(s.watch_queue_remove("gone"), vec![]);
    assert_eq!(s.watch_queue_up("b"), vec![], "only the host moves");
    assert_eq!(s.watch_next(), vec![], "only the host loads the next one");
    assert_eq!(s.watch_handover("u2"), vec![], "only the host hands over");

    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::HostChanged {
            new_host_user_id: Some("u1".into()),
        },
    ));
    assert_eq!(s.watch_queue_remove("a").len(), 1, "the host removes any");
    assert_eq!(s.watch_queue_up("a"), vec![], "already first");
    assert_eq!(
        s.watch_queue_up("b"),
        vec![Command::WatchQueueMove {
            channel_id: "v1".into(),
            item_id: "b".into(),
            to_index: 0
        }]
    );
    assert_eq!(
        s.watch_next(),
        vec![Command::WatchNext {
            channel_id: "v1".into()
        }]
    );

    // Loading from the queue leaves the rest.
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::Load {
            video_id: "aaaaaaaaaaa".into(),
            revision: 5,
            queue: Some(vec![queued("b", "bbbbbbbbbbb", "u1")]),
        },
    ));
    let panel = s.watch.as_ref().unwrap();
    assert_eq!(panel.video_id.as_deref(), Some("aaaaaaaaaaa"));
    assert_eq!(panel.queue, vec![queued("b", "bbbbbbbbbbb", "u1")]);
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::Queue {
            queue: vec![],
            revision: 6,
        },
    ));
    assert_eq!(s.watch_next(), vec![], "nothing queued");
}

#[test]
fn watch_control_is_handed_only_to_someone_watching_with_their_name() {
    let (mut s, attempt) = joined_watch("u1");
    assert_eq!(s.watch_handover("u3"), vec![], "not watching");
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::ParticipantJoined {
            user_id: "u3".into(),
            display_name: Some("Ada".into()),
        },
    ));
    assert_eq!(s.watch.as_ref().unwrap().name_of("u3"), "Ada");
    assert_eq!(s.watch.as_ref().unwrap().name_of("u9"), "u9");
    assert_eq!(s.watch_handover("u1"), vec![], "already mine");
    assert_eq!(
        s.watch_handover("u3"),
        vec![Command::WatchHandover {
            channel_id: "v1".into(),
            to_user_id: "u3".into()
        }]
    );
    s.apply(watch_ev(
        attempt,
        None,
        WatchEvent::HostChanged {
            new_host_user_id: Some("u3".into()),
        },
    ));
    assert_eq!(s.watch_load("dQw4w9WgXcQ"), vec![], "control went to Ada");
    assert_eq!(s.watch_handover("u1"), vec![]);
}
