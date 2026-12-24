use serde_json::json;

use super::*;
use crate::state::{ChannelLog, NetEvent, Row};

fn user(id: &str) -> User {
    serde_json::from_value(json!({"_id": id, "username": id, "displayName": id})).unwrap()
}

fn message(id: &str, author: &str, pinned: bool) -> Message {
    let m = json!({"_id": id, "channelId": "c1", "userId": author, "displayName": author,
        "content": id, "createdAt": 1, "pinned": pinned});
    serde_json::from_value(m).unwrap()
}

/// Signed in, channel `c1` of server `s1` open, with a message of `u2`.
fn open() -> AppState {
    let mut s = AppState::default();
    s.me = Some(user("u1"));
    s.conn = Some(ConnState::Online);
    s.servers = ["s1", "s2"]
        .map(|id| serde_json::from_value(json!({"_id": id, "name": id})).unwrap())
        .into();
    let channel = |id: &str| serde_json::from_value(json!({"_id": id, "name": id})).unwrap();
    s.channels
        .insert("s1".into(), vec![channel("c1"), channel("c2")]);
    s.selected_server = Some("s1".into());
    s.selected_channel = Some("c1".into());
    let mut log = ChannelLog::default();
    log.upsert_message(&message("m1", "u2", false));
    s.logs.insert("c1".into(), log);
    s
}

fn only(commands: Vec<Command>) -> Cmd {
    match <[Command; 1]>::try_from(commands) {
        Ok([Command::Social(cmd)]) => cmd,
        other => panic!("{other:?}"),
    }
}

fn permissions(s: &mut AppState, bits: u64) {
    let server_id = s.selected_server.clone().unwrap();
    s.social.permissions_asked = Some(server_id.clone());
    let bits = Some(bits);
    s.apply_social(Event::Permissions { server_id, bits });
}

fn friends(generation: u64, done: Option<FriendChange>, refused: Option<&str>) -> Event {
    Event::Friends {
        generation,
        done,
        refused: refused.map(str::to_string),
        lists: Ok(FriendLists {
            friends: vec![user("u2")],
            ..FriendLists::default()
        }),
    }
}

#[test]
fn only_the_newest_answer_counts_and_none_reaches_another_account() {
    let mut s = open();
    let Cmd::Friends { generation, .. } = only(s.load_friends()) else {
        panic!()
    };
    let Cmd::Friends {
        generation: newer, ..
    } = only(s.answer_friend("f1", true))
    else {
        panic!()
    };
    s.apply_social(friends(generation, None, None));
    assert!(s.social.friends.items.is_none() && s.social.friends.loading);
    s.apply_social(friends(newer, None, None));
    assert_eq!(s.social.friends.items.as_ref().unwrap().friends.len(), 1);

    let Cmd::Friends {
        generation: last, ..
    } = only(s.load_friends())
    else {
        panic!()
    };
    s.apply(NetEvent::LoggedIn { user: user("u7") });
    assert!(
        s.social.friends.items.is_none(),
        "nothing of the last account"
    );
    let Cmd::Friends {
        generation: own, ..
    } = only(s.load_friends())
    else {
        panic!()
    };
    assert_ne!(own, last);
    s.apply_social(friends(last, None, None));
    assert!(s.social.friends.items.is_none());
}

#[test]
fn nothing_overtakes_a_change() {
    let mut s = open();
    let Cmd::Friends { generation, .. } = only(s.unblock("u4")) else {
        panic!()
    };
    assert_eq!(
        s.load_friends(),
        vec![],
        "it could answer with the old list"
    );
    assert_eq!(s.answer_friend("f1", true), vec![]);
    s.social.confirm = Some(Confirm {
        change: FriendChange::Remove {
            user_id: "u2".into(),
        },
        name: "u2".into(),
    });
    assert_eq!(s.confirm_friend_change(), vec![]);
    assert!(s.social.confirm.is_some(), "the question is not lost");
    s.apply_social(friends(generation, None, None));
    assert_eq!(s.confirm_friend_change().len(), 1);
    // The answer to that one is lost with the connection.
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    assert_eq!(s.load_friends().len(), 1);
}

#[test]
fn a_request_clears_the_name_only_when_it_was_sent() {
    let mut s = open();
    assert_eq!(s.request_friend("  @ "), vec![], "no name");
    let cmd = only(s.request_friend(" @zeynep "));
    let Cmd::Friends { generation, change } = cmd else {
        panic!()
    };
    let sent = FriendChange::Request {
        username: "zeynep".into(),
    };
    assert_eq!(change, Some(sent.clone()));
    assert_eq!(s.request_friend("zeynep"), vec![], "one at a time");
    s.apply_social(friends(generation, None, Some("yok")));
    assert_eq!(s.social.friends.error.as_deref(), Some("yok"));
    assert!(
        s.social.friends.items.is_some(),
        "the lists are there still"
    );
    assert!(!s.social.name_sent, "the name stays to be corrected");

    let Cmd::Friends { generation, .. } = only(s.request_friend("zeynep")) else {
        panic!()
    };
    s.apply_social(friends(generation, Some(sent), None));
    assert!(s.social.name_sent && s.social.friends.error.is_none());
}

#[test]
fn nobody_is_removed_or_blocked_without_a_second_yes() {
    let mut s = open();
    let block = FriendChange::Block {
        user_id: "u2".into(),
    };
    let opened = only(s.ask_friend_change(block.clone(), "Zeynep"));
    assert!(matches!(opened, Cmd::Friends { change: None, .. }));
    assert!(s.is_panel_open(Panel::Friends));
    s.cancel_friend_change();
    assert_eq!(s.confirm_friend_change(), vec![], "cancelled");
    assert_eq!(s.ask_friend_change(block.clone(), "Zeynep"), vec![]);
    let made = only(s.confirm_friend_change());
    assert!(matches!(made, Cmd::Friends { change: Some(c), .. } if c == block));
    assert_eq!(s.confirm_friend_change(), vec![], "once");
}

#[test]
fn block_is_offered_on_the_other_persons_messages_in_a_direct_conversation() {
    let mut s = open();
    assert_eq!(s.blockable("m1"), None, "not in a channel");
    let mut log = ChannelLog::default();
    log.upsert_message(&message("d1", "u2", false));
    log.upsert_message(&message("d2", "u1", false));
    let key = ConvKey::Dm("u1_u2".into());
    s.inbox.logs.insert(key.clone(), log);
    s.inbox.selected = Some(key);
    assert_eq!(s.blockable("d1"), Some(("u2".into(), "u2".into())));
    assert_eq!(s.blockable("d2"), None, "not oneself");
}

#[test]
fn pin_is_offered_only_with_the_permission_for_the_open_server() {
    let mut s = open();
    assert_eq!(
        only(s.social_due()),
        Cmd::Permissions {
            server_id: "s1".into()
        }
    );
    assert_eq!(s.social_due(), vec![], "asked once");
    assert_eq!(s.set_pin("m1", true), vec![], "not known yet");
    for (bits, can) in [
        (1 << 3, false),
        (MANAGE_MESSAGES, true),
        (ADMINISTRATOR, true),
    ] {
        permissions(&mut s, bits);
        assert_eq!(s.can_pin(), can, "{bits}");
    }
    let cmd = only(s.set_pin("m1", true));
    assert!(matches!(cmd, Cmd::SetPin { pinned: true, channel_id, .. } if channel_id == "c1"));

    s.selected_server = Some("s2".into());
    assert!(!s.can_pin(), "that was the other server");
    assert_eq!(s.social_due().len(), 1);
    // The answer for the server that was left arrives late.
    s.apply_social(Event::Permissions {
        server_id: "s1".into(),
        bits: Some(ADMINISTRATOR),
    });
    assert!(!s.can_pin());
    permissions(&mut s, ADMINISTRATOR);
    assert!(s.can_pin());
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    assert!(!s.can_pin(), "they may have changed meanwhile");
}

#[test]
fn pins_follow_the_channel_and_the_changes_of_others() {
    let mut s = open();
    permissions(&mut s, 0);
    s.pin_changed("m1", true);
    assert!(s.row_meta("m1").unwrap().pinned);
    s.toggle_panel(Panel::Pins);
    let Cmd::Pins { generation, .. } = only(s.load_pins()) else {
        panic!()
    };
    let pins = vec![message("m1", "u2", true)];
    s.apply_social(Event::Pins {
        generation,
        result: Ok(pins),
    });
    assert_eq!(s.social_due(), vec![]);
    let again = only(s.pin_changed("m1", false));
    assert!(matches!(again, Cmd::Pins { .. }), "somebody unpinned it");
    assert!(s.social.pins.items.is_some(), "the list stays meanwhile");
    assert_eq!(s.pin_changed("elsewhere", false), vec![]);

    s.selected_channel = Some("c2".into());
    let cmd = only(s.social_due());
    assert!(matches!(cmd, Cmd::Pins { channel_id, .. } if channel_id == "c2"));
    assert!(s.social.pins.items.is_none(), "not the other channel's");
}

#[test]
fn a_message_is_saved_from_where_it_is_and_opened_there() {
    let mut s = open();
    let kinds = |s: &mut AppState, id: &str| match only(s.save_row(id)) {
        Cmd::Save {
            kind,
            destination_id,
            ..
        } => (kind, destination_id),
        other => panic!("{other:?}"),
    };
    assert_eq!(kinds(&mut s, "m1"), (SavedKind::Channel, "c1".into()));
    let mut log = ChannelLog::default();
    log.upsert_message(&message("g1", "u2", false));
    log.rows.push(Row {
        id: "local".into(),
        author: "u1".into(),
        content: "yolda".into(),
        created_at: 2.0,
        delivery: Delivery::Sending { ack_id: "a".into() },
    });
    let key = ConvKey::Group("grup".into());
    s.inbox.logs.insert(key.clone(), log);
    s.inbox.selected = Some(key.clone());
    assert_eq!(kinds(&mut s, "g1"), (SavedKind::Group, "grup".into()));
    assert_eq!(
        s.save_row("local"),
        vec![],
        "the server has no such message"
    );

    let items = json!([
        {"id": "v1", "destination": {"type": "gdm", "groupId": "grup", "messageId": "g1"}},
        {"id": "v2", "unavailable": true},
    ]);
    s.social.saved.items = Some(serde_json::from_value(items).unwrap());
    s.inbox.selected = None;
    assert_eq!(s.open_saved("v2"), vec![]);
    assert!(!s.open_saved("v1").is_empty());
    assert_eq!(s.inbox.selected, Some(key));
}

#[test]
fn a_failed_reading_keeps_the_last_list() {
    let mut s = open();
    let Cmd::Saved { generation, .. } = only(s.load_saved()) else {
        panic!()
    };
    s.apply_social(Event::Saved {
        generation,
        refused: false,
        result: Ok(vec![]),
    });
    let Cmd::Saved { generation, change } = only(s.remind_saved("v1", Some(5))) else {
        panic!()
    };
    assert!(matches!(
        change,
        Some(SavedChange::Remind { at: Some(5), .. })
    ));
    s.apply_social(Event::Saved {
        generation,
        refused: true,
        result: Err("503".into()),
    });
    let saved = &s.social.saved;
    assert!(saved.items.is_some() && !saved.loading);
    assert_eq!(saved.error.as_deref(), Some("503"));
    assert_eq!(s.inbox.notice.as_deref(), Some(i18n::t(Msg::ActionFailed)));
}

#[test]
fn channels_out_of_sight_let_go_of_their_messages() {
    let mut s = open();
    let log = |delivery: Option<Delivery>| {
        let mut log = ChannelLog::default();
        log.upsert_message(&message("m2", "u2", false));
        if let Some(delivery) = delivery {
            log.rows[0].delivery = delivery;
        }
        log
    };
    s.logs.insert("c2".into(), log(None));
    let ack_id = "a1".into();
    s.logs
        .insert("c3".into(), log(Some(Delivery::Sending { ack_id })));
    s.forget_quiet_channels();
    let mut left: Vec<_> = s.logs.keys().map(String::as_str).collect();
    left.sort_unstable();
    assert_eq!(left, ["c1", "c3"], "the open one, and what is not sent yet");
    let again = s.select_channel("c2");
    assert!(
        again
            .iter()
            .any(|c| matches!(c, Command::LoadHistory { .. }))
    );
}
