//! Messaging reducer rules (workstream G2): conversations, unread state, nonce correlation,
//! reactions, edits, deletes, threads, attachments and mentions. Pure state: no GPUI, no network.
//! The same contracts run against the real server in `rust/bridge-net/tests/live_messaging.rs`.
use bridge_gpui_client::messaging::{
    Cmd, ConvKey, Event, ReactTarget, initials,
    mentions::{Me, Segment, segments},
    report::Reason,
};
use bridge_gpui_client::state::{AppState, Command, ConnState, Delivery, NetEvent};
use bridge_net::{
    BeforeCursor, Channel, DmConversation, GroupDm, Message, MessagePage, MessagingEvent, Server,
    Thread, User,
};
use serde_json::{Value, json};

#[path = "support/access.rs"]
mod access_test;
use access_test::{channels_reply, servers_reply};

/// Deserialize a server-shaped JSON value (the app has no direct `serde` dependency).
macro_rules! de {
    ($v:expr) => {
        serde_json::from_value($v).unwrap()
    };
}
fn me() -> User {
    de!(json!({"_id": "u1", "username": "ben", "displayName": "Ben"}))
}
fn dm(id: &str, peer: &str, name: &str, unread: u64, last: f64) -> DmConversation {
    de!(
        json!({"_id": id, "participants": ["u1", peer], "other": {"_id": peer, "username": name, "displayName": name},
              "unreadCount": unread, "lastMessageAt": last})
    )
}
fn group(id: &str, owner: &str, last: f64) -> GroupDm {
    de!(
        json!({"_id": id, "name": "Ekip", "ownerId": owner, "lastMessageAt": last,
              "members": [{"_id": "u1", "username": "ben", "displayName": "Ben"}, {"_id": "u3", "username": "can", "displayName": "Can"}]})
    )
}
fn dm_msg(
    id: &str,
    dm_id: &str,
    author: &str,
    at: f64,
    text: &str,
    nonce: Option<&str>,
) -> Message {
    de!(
        json!({"_id": id, "dmId": dm_id, "userId": author, "displayName": author, "content": text, "createdAt": at, "clientNonce": nonce})
    )
}
fn ch_msg(id: &str, author: &str, at: f64, text: &str) -> Value {
    json!({"_id": id, "channelId": "c1", "serverId": "s1", "userId": author, "displayName": author, "content": text, "createdAt": at, "type": "normal"})
}
fn m(cmd: Cmd) -> Command {
    Command::Messaging(cmd)
}
fn nonce_of(cmds: &[Command]) -> String {
    cmds.iter()
        .find_map(|c| match c {
            Command::Messaging(Cmd::SendConv { nonce, .. } | Cmd::ThreadReply { nonce, .. }) => {
                Some(nonce.clone())
            }
            Command::Messaging(Cmd::UploadAndSend { ack_id, .. }) => Some(ack_id.clone()),
            _ => None,
        })
        .expect("a send command")
}

/// Signed in as u1 with the inbox listed: DM d1 with Ayşe (u2, 2 unread), DM d2 with Can, group g1.
fn inbox() -> AppState {
    let mut s = AppState::default();
    s.apply(NetEvent::LoggedIn { user: me() });
    let cmds = s.apply(NetEvent::Messaging(Event::Inbox {
        dms: vec![
            dm("d2", "u3", "Can", 0, 50.0),
            dm("d1", "u2", "Ayşe", 2, 100.0),
        ],
        groups: vec![group("g1", "u3", 75.0)],
    }));
    assert!(cmds.is_empty());
    s
}

/// Signed in as u1 on server s1 (owned by `owner`), viewing channel c1 with history [a1 by u2, b1 by u1].
fn channel(owner: &str) -> AppState {
    let mut s = AppState::default();
    let login = s.apply(NetEvent::LoggedIn { user: me() });
    let channels = s.apply(servers_reply(
        &login,
        vec![
            serde_json::from_value::<Server>(json!({
                "_id": "s1", "name": "S", "ownerId": owner,
            }))
            .unwrap(),
        ],
    ));
    s.apply(channels_reply(
        &channels,
        "s1",
        vec![
            serde_json::from_value::<Channel>(json!({
                "_id": "c1", "serverId": "s1", "name": "genel", "type": "text",
            }))
            .unwrap(),
        ],
    ));
    assert_eq!(s.selected_channel.as_deref(), Some("c1"));
    let page = MessagePage {
        messages: vec![
            de!(ch_msg("a1", "u2", 10.0, "merhaba")),
            de!(ch_msg("b1", "u1", 11.0, "selam")),
        ],
        has_more: false,
        next_cursor: None,
        prev_cursor: None,
    };
    s.apply(NetEvent::History {
        channel_id: "c1".into(),
        page,
        older: false,
    });
    s
}

#[test]
fn inbox_lists_newest_first_and_opening_clears_unread() {
    let mut s = inbox();
    let keys: Vec<_> = s.inbox.convs.iter().map(|c| c.key.clone()).collect();
    assert_eq!(
        keys,
        vec![
            ConvKey::Dm("d1".into()),
            ConvKey::Group("g1".into()),
            ConvKey::Dm("d2".into())
        ]
    );
    assert_eq!(s.inbox.convs[0].title, "Ayşe");
    assert_eq!(s.inbox.convs[0].peer_id.as_deref(), Some("u2"));
    assert_eq!(s.inbox.convs[0].unread, 2);

    let key = ConvKey::Dm("d1".into());
    let cmds = s.select_conversation(&key);
    assert_eq!(
        cmds,
        vec![
            m(Cmd::JoinConv(key.clone())),
            m(Cmd::LoadConv {
                key: key.clone(),
                before: None
            })
        ]
    );
    assert_eq!(
        s.inbox.convs[0].unread, 0,
        "loading history advances the server read cursor"
    );
    assert!(
        s.select_conversation(&key).is_empty(),
        "re-selecting does not refetch"
    );
    // A lagging inbox refresh does not resurrect the unread count of the open conversation.
    s.apply(NetEvent::Messaging(Event::Inbox {
        dms: vec![dm("d1", "u2", "Ayşe", 2, 100.0)],
        groups: vec![],
    }));
    assert_eq!(s.inbox.convs[0].unread, 0);
    // The list shows the conversation's log.
    s.apply(NetEvent::Messaging(Event::History {
        key: key.clone(),
        messages: vec![dm_msg("x1", "d1", "u2", 90.0, "eski", None)],
        older: false,
    }));
    assert_eq!(s.current_log().unwrap().rows[0].id, "x1");
    assert!(
        !s.current_log().unwrap().has_more,
        "a short first page has no older page"
    );
}

#[test]
fn dm_send_is_optimistic_correlated_by_nonce_and_retried_with_the_same_nonce() {
    let mut s = inbox();
    let key = ConvKey::Dm("d1".into());
    s.select_conversation(&key);
    let cmds = s.submit("  selam  ", 1000.0);
    let nonce = nonce_of(&cmds);
    assert_eq!(
        cmds,
        vec![m(Cmd::SendConv {
            key: key.clone(),
            to_user_id: Some("u2".into()),
            content: "selam".into(),
            nonce: nonce.clone(),
        })]
    );
    let log = s.current_log().unwrap();
    assert_eq!(log.rows.len(), 1);
    assert_eq!(
        log.rows[0].delivery,
        Delivery::Sending {
            ack_id: nonce.clone()
        }
    );

    // Refused → failed; retry resends the SAME nonce (the server dedupes on it).
    s.apply(NetEvent::Messaging(Event::ConvSendFailed {
        key: key.clone(),
        nonce: nonce.clone(),
        error: "zaman aşımı".into(),
    }));
    assert!(
        matches!(&s.current_log().unwrap().rows[0].delivery, Delivery::Failed { error, .. } if error == "zaman aşımı")
    );
    let retry = s.retry_messaging(&nonce);
    assert_eq!(
        retry,
        vec![m(Cmd::SendConv {
            key: key.clone(),
            to_user_id: Some("u2".into()),
            content: "selam".into(),
            nonce: nonce.clone()
        })]
    );

    // The room broadcast (carrying the nonce) and the ack both land on one row, either order.
    let echo = dm_msg("srv1", "d1", "u1", 1001.0, "selam", Some(&nonce));
    let cmds = s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Dm(
        echo.clone(),
    ))));
    assert!(
        cmds.is_empty(),
        "own messages never mark-read or bump unread"
    );
    s.apply(NetEvent::Messaging(Event::ConvSent {
        key: key.clone(),
        nonce: nonce.clone(),
        message: echo,
    }));
    let log = s.current_log().unwrap();
    assert_eq!(log.rows.len(), 1);
    assert_eq!(
        (log.rows[0].id.as_str(), &log.rows[0].delivery),
        ("srv1", &Delivery::Sent)
    );
    assert_eq!(s.inbox.convs[0].unread, 0);
}

#[test]
fn live_conversation_messages_update_unread_read_cursor_and_order() {
    let mut s = inbox();
    // Not viewing d2: unread++ and d2 jumps to the top.
    let cmds = s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Dm(
        dm_msg("n1", "d2", "u3", 200.0, "hey", None),
    ))));
    assert!(cmds.is_empty());
    assert_eq!(s.inbox.convs[0].key, ConvKey::Dm("d2".into()));
    assert_eq!(s.inbox.convs[0].unread, 1);
    // Viewing d2: the message is read at once (dm:read).
    let key = ConvKey::Dm("d2".into());
    s.select_conversation(&key);
    let cmds = s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Dm(
        dm_msg("n2", "d2", "u3", 201.0, "orada mısın", None),
    ))));
    assert_eq!(cmds, vec![m(Cmd::MarkConvRead(key))]);
    assert_eq!(s.inbox.convs[0].unread, 0);
    // A conversation the client has not listed (someone opened a DM with me): refresh the list.
    let cmds = s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Dm(
        dm_msg("n3", "d9", "u7", 202.0, "ilk", None),
    ))));
    assert_eq!(cmds, vec![m(Cmd::LoadInbox)]);
    // Read/DM inbox pings are already tracked locally; other reasons refresh the counters.
    assert!(
        s.apply(NetEvent::Messaging(Event::Live(
            MessagingEvent::InboxChanged {
                reason: "dm".into()
            }
        )))
        .is_empty()
    );
    assert_eq!(
        s.apply(NetEvent::Messaging(Event::Live(
            MessagingEvent::InboxChanged {
                reason: "thread-reply".into()
            }
        ))),
        vec![m(Cmd::LoadInbox)]
    );
}

#[test]
fn tray_hidden_conversation_counts_unread_until_the_window_is_restored() {
    let mut state = inbox();
    let key = ConvKey::Dm("d1".into());
    state.select_conversation(&key);
    let starting_count = state.unread_messages();
    assert!(state.set_hidden_in_tray(true).is_empty());
    let incoming = dm_msg("tray-unread", "d1", "u2", 200.0, "merhaba", None);
    assert!(
        state
            .apply(NetEvent::Messaging(Event::Live(MessagingEvent::Dm(
                incoming
            ))))
            .is_empty()
    );
    assert_eq!(state.selected_conversation().unwrap().unread, 1);
    assert_eq!(state.unread_messages(), starting_count + 1);

    state.apply(NetEvent::Messaging(Event::Inbox {
        dms: vec![dm("d1", "u2", "Ayşe", 1, 200.0)],
        groups: vec![],
    }));
    assert_eq!(
        state.unread_messages(),
        1,
        "a refresh while hidden keeps the selected unread count"
    );
    assert_eq!(
        state.set_hidden_in_tray(false),
        vec![m(Cmd::MarkConvRead(key))]
    );
    assert_eq!(state.unread_messages(), 0);
    assert!(state.set_hidden_in_tray(false).is_empty());
}

#[test]
fn tray_hidden_reconnect_defers_read_advancing_history_until_restore() {
    let mut state = inbox();
    state.select_channel("c1");
    let key = ConvKey::Dm("d1".into());
    state.select_conversation(&key);
    state.set_hidden_in_tray(true);
    state.apply(NetEvent::Connection(ConnState::Reconnecting));
    let reconnect = state.apply(NetEvent::Connection(ConnState::Online));
    assert!(matches!(
        reconnect.as_slice(),
        [Command::LoadServers { .. }]
    ));
    state.apply(NetEvent::Messaging(Event::Inbox {
        dms: vec![dm("d1", "u2", "Ayşe", 2, 201.0)],
        groups: vec![],
    }));
    assert_eq!(state.unread_messages(), 2);

    assert_eq!(
        state.set_hidden_in_tray(false),
        vec![m(Cmd::LoadConv { key, before: None })]
    );
    assert_eq!(state.unread_messages(), 0);
    assert!(state.set_hidden_in_tray(false).is_empty());
}

#[test]
fn tray_hidden_channel_does_not_advance_the_read_cursor() {
    let mut state = channel("u9");
    state.selected_channel = None;
    state.set_hidden_in_tray(true);
    assert_eq!(
        state.select_channel("c1"),
        vec![Command::JoinChannel {
            channel_id: "c1".into()
        }]
    );
    let incoming = de!(ch_msg("tray-channel-unread", "u2", 200.0, "merhaba"));
    assert!(state.apply(NetEvent::Message(incoming)).is_empty());

    assert_eq!(
        state.set_hidden_in_tray(false),
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: None
        }]
    );
}

#[test]
fn tray_unread_total_saturates_without_counting_mentions_twice() {
    let mut state = inbox();
    state.inbox.convs[0].unread = u64::MAX;
    assert_eq!(state.unread_messages(), u32::MAX);
    state
        .inbox
        .convs
        .iter_mut()
        .for_each(|conversation| conversation.unread = 0);
    state.inbox.mentions = 3;
    assert_eq!(state.unread_messages(), 0);
}

#[test]
fn older_conversation_pages_use_the_composite_cursor() {
    let mut s = inbox();
    let key = ConvKey::Group("g1".into());
    s.select_conversation(&key);
    let page: Vec<Message> = (0..50)
        .map(|i| de!(json!({"_id": format!("g{i:02}"), "groupId": "g1", "userId": "u3", "content": "x", "createdAt": 100.0 + i as f64})))
        .collect();
    s.apply(NetEvent::Messaging(Event::History {
        key: key.clone(),
        messages: page,
        older: false,
    }));
    assert!(
        s.current_log().unwrap().has_more,
        "a full page may have older messages"
    );
    let cmds = s.load_older();
    let Some(Command::Messaging(Cmd::LoadConv {
        key: k,
        before: Some(b),
    })) = cmds.first()
    else {
        panic!("{cmds:?}")
    };
    assert_eq!((k, b.created_at, b.id.as_str()), (&key, 100.0, "g00"));
    assert!(
        s.load_older().is_empty(),
        "one older page in flight at a time"
    );
    s.apply(NetEvent::Messaging(Event::History {
        key: key.clone(),
        messages: vec![de!(json!({"_id": "old", "groupId": "g1", "userId": "u3", "content": "ilk", "createdAt": 1.0}))],
        older: true,
    }));
    let log = s.current_log().unwrap();
    assert_eq!(log.rows.first().unwrap().id, "old");
    assert_eq!(log.rows.len(), 51);
    assert!(!log.has_more);
    // Group sends carry no recipient (gdm:send is addressed by group id).
    let cmds = s.submit("herkese", 5.0);
    assert!(
        matches!(&cmds[0], Command::Messaging(Cmd::SendConv { to_user_id: None, key: k, .. }) if *k == key)
    );
}

#[test]
fn groups_open_for_the_creator_join_for_members_and_close_on_removal() {
    let mut s = inbox();
    let mine: GroupDm =
        de!(json!({"_id": "g2", "name": "Yeni", "ownerId": "u1", "lastMessageAt": 300.0}));
    let cmds = s.apply(NetEvent::Messaging(Event::GroupCreated(mine)));
    let key = ConvKey::Group("g2".into());
    assert_eq!(
        cmds,
        vec![
            m(Cmd::JoinConv(key.clone())),
            m(Cmd::LoadConv {
                key: key.clone(),
                before: None
            })
        ]
    );
    assert_eq!(s.inbox.selected.as_ref(), Some(&key));
    // Someone else's new group: listed and joined (live messages), not opened.
    let theirs: GroupDm =
        de!(json!({"_id": "g3", "name": "Onların", "ownerId": "u3", "lastMessageAt": 10.0}));
    let cmds = s.apply(NetEvent::Messaging(Event::Live(
        MessagingEvent::GroupCreated(theirs),
    )));
    assert_eq!(cmds, vec![m(Cmd::JoinConv(ConvKey::Group("g3".into())))]);
    assert_eq!(s.inbox.selected.as_ref(), Some(&key));
    // Removed from the open group: it disappears and the view closes.
    s.apply(NetEvent::Messaging(Event::Live(
        MessagingEvent::GroupRemoved {
            group_id: "g2".into(),
        },
    )));
    assert!(s.inbox.selected.is_none());
    assert!(!s.inbox.convs.iter().any(|c| c.key == key));
    // Input checks before any request.
    assert!(
        s.create_group("Ekip", &["u1".into(), " ".into()])
            .is_empty(),
        "needs another member"
    );
    assert_eq!(
        s.create_group(
            " Ekip ",
            &["u3".into(), "u3".into(), "u1".into(), "u4".into()]
        ),
        vec![m(Cmd::CreateGroup {
            name: "Ekip".into(),
            member_ids: vec!["u3".into(), "u4".into()]
        })]
    );
    assert!(s.open_dm("u1").is_empty(), "no DM with myself");
    assert_eq!(
        s.open_dm(" u5 "),
        vec![m(Cmd::OpenDm {
            user_id: "u5".into()
        })]
    );
}

#[test]
fn reactions_follow_the_server_broadcast_per_contract() {
    let mut s = channel("u9");
    // Channel: desired state, nothing applied before the broadcast.
    let cmds = s.toggle_reaction("a1", "👍", 1.0);
    let Some(Command::Messaging(Cmd::React {
        target,
        emoji,
        active: true,
        ..
    })) = cmds.first()
    else {
        panic!("{cmds:?}")
    };
    assert_eq!(
        target,
        &ReactTarget::Channel {
            channel_id: "c1".into(),
            message_id: "a1".into()
        }
    );
    assert_eq!(emoji, "👍");
    assert!(s.row_meta("a1").unwrap().reactions.is_empty());
    let reactions = [("👍".to_string(), vec!["u1".to_string(), "u2".to_string()])]
        .into_iter()
        .collect();
    s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Reaction {
        message_id: "a1".into(),
        reactions,
    })));
    assert_eq!(s.row_meta("a1").unwrap().reactions["👍"].len(), 2);
    // Already reacted → the next toggle asks for removal.
    let cmds = s.toggle_reaction("a1", "👍", 2.0);
    assert!(matches!(
        cmds.first(),
        Some(Command::Messaging(Cmd::React { active: false, .. }))
    ));
    // A refusal changes nothing and is surfaced.
    s.apply(NetEvent::Messaging(Event::MutationFailed {
        what: "tepki".into(),
        error: "MUTATION_REJECTED".into(),
    }));
    assert_eq!(s.row_meta("a1").unwrap().reactions["👍"].len(), 2);
    assert!(
        s.last_error
            .as_deref()
            .unwrap()
            .contains("MUTATION_REJECTED")
    );

    // DM: the toggle contract, confirmed by dm:reaction for that DM.
    let mut s = inbox();
    let key = ConvKey::Dm("d1".into());
    s.select_conversation(&key);
    s.apply(NetEvent::Messaging(Event::History {
        key,
        messages: vec![dm_msg("x1", "d1", "u2", 1.0, "hi", None)],
        older: false,
    }));
    let cmds = s.toggle_reaction("x1", "🔥", 3.0);
    assert!(
        matches!(cmds.first(), Some(Command::Messaging(Cmd::React { target: ReactTarget::Dm { dm_id, .. }, .. })) if dm_id == "d1")
    );
    let reactions = [("🔥".to_string(), vec!["u1".to_string()])]
        .into_iter()
        .collect();
    s.apply(NetEvent::Messaging(Event::Live(
        MessagingEvent::DmReaction {
            dm_id: "d1".into(),
            message_id: "x1".into(),
            reactions,
        },
    )));
    assert_eq!(
        s.row_meta("x1").unwrap().reactions["🔥"],
        vec!["u1".to_string()]
    );
    // Groups have no reaction contract on the server: nothing is offered.
    let g = ConvKey::Group("g1".into());
    s.select_conversation(&g);
    s.apply(NetEvent::Messaging(Event::History {
        key: g,
        messages: vec![de!(
            json!({"_id": "y1", "groupId": "g1", "userId": "u3", "content": "x", "createdAt": 1.0})
        )],
        older: false,
    }));
    assert!(s.toggle_reaction("y1", "🔥", 4.0).is_empty());
}

#[test]
fn edits_and_deletes_follow_the_server_permission_rules() {
    let mut s = channel("u9"); // u1 is a plain member
    assert_eq!(s.begin_edit("a1"), None, "only the author edits");
    assert!(
        s.delete_row("a1", 1.0).is_empty(),
        "members delete only their own"
    );
    assert_eq!(s.begin_edit("b1").as_deref(), Some("selam"));
    // Unchanged text sends nothing; the edit carries the base version (editedAt ?? createdAt).
    assert!(s.submit("selam", 2.0).is_empty());
    s.begin_edit("b1");
    let cmds = s.submit("selam herkese", 3.0);
    assert!(
        matches!(&cmds[0], Command::Messaging(Cmd::Edit { message_id, content, base_version, .. })
        if message_id == "b1" && content == "selam herkese" && *base_version == 11.0)
    );
    assert!(s.inbox.editing.is_none());
    // The broadcast replaces the row in place and marks it edited.
    let mut edited = ch_msg("b1", "u1", 11.0, "selam herkese");
    edited["editedAt"] = json!(12.0);
    s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Edited(
        de!(edited),
    ))));
    let log = s.current_log().unwrap();
    assert_eq!(
        log.rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        ["a1", "b1"]
    );
    assert_eq!(log.rows[1].content, "selam herkese");
    assert!(log.meta["b1"].edited);
    assert_eq!(log.meta["b1"].version, 12.0);
    // Own delete is offered; the row disappears only when the server broadcasts it.
    assert!(
        matches!(s.delete_row("b1", 4.0).first(), Some(Command::Messaging(Cmd::Delete { message_id, .. })) if message_id == "b1")
    );
    assert_eq!(s.current_log().unwrap().rows.len(), 2);
    s.begin_edit("b1");
    s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Deleted {
        id: "b1".into(),
    })));
    assert_eq!(s.current_log().unwrap().rows.len(), 1);
    assert!(
        s.inbox.editing.is_none(),
        "an edit of a deleted message is dropped"
    );

    // The server owner (MANAGE_MESSAGES) may delete others' messages, but still not edit them.
    let mut s = channel("u1");
    assert!(!s.delete_row("a1", 1.0).is_empty());
    assert_eq!(s.begin_edit("a1"), None);
    // DMs have no edit/delete contract.
    let mut s = inbox();
    let key = ConvKey::Dm("d1".into());
    s.select_conversation(&key);
    s.apply(NetEvent::Messaging(Event::History {
        key,
        messages: vec![dm_msg("x1", "d1", "u1", 1.0, "benim", None)],
        older: false,
    }));
    assert_eq!(s.begin_edit("x1"), None);
    assert!(s.delete_row("x1", 1.0).is_empty());
}

#[test]
fn reconnect_reloads_open_thread_and_merges_missed_replies() {
    let mut s = channel("u9");
    assert!(s.apply(NetEvent::Connection(ConnState::Online)).is_empty());
    s.open_thread("a1");
    let thread: Thread = de!(json!({
        "_id": "t1", "channelId": "c1", "parentMessageId": "a1", "name": "merhaba"
    }));
    s.apply(NetEvent::Messaging(Event::ThreadOpened(thread)));
    let previous: Message = de!(json!({
        "_id": "r1", "threadId": "t1", "userId": "u2", "content": "previous", "createdAt": 12.0
    }));
    s.apply(NetEvent::Messaging(Event::ThreadHistory {
        thread_id: "t1".into(),
        messages: vec![previous.clone()],
        older: false,
    }));

    assert!(
        s.apply(NetEvent::Connection(ConnState::Reconnecting))
            .is_empty()
    );
    let servers = s.servers.clone();
    let channels = s.channels["s1"].clone();
    assert_eq!(
        access_test::refresh_after_reconnect(&mut s, servers.clone(), "s1", channels.clone()),
        vec![
            Command::LoadHistory {
                channel_id: "c1".into(),
                cursor: None
            },
            m(Cmd::LoadThread {
                thread_id: "t1".into(),
                before: None
            }),
        ],
        "socket room rejoin alone cannot recover replies posted while offline"
    );
    let missed: Message = de!(json!({
        "_id": "r2", "threadId": "t1", "userId": "u2", "content": "missed", "createdAt": 13.0
    }));
    s.apply(NetEvent::Messaging(Event::ThreadHistory {
        thread_id: "t1".into(),
        messages: vec![previous, missed],
        older: false,
    }));
    let pane = s.inbox.thread.as_ref().expect("open thread");
    let rows: Vec<_> = pane.log.rows.iter().map(|row| row.id.as_str()).collect();
    assert_eq!(
        rows,
        ["r1", "r2"],
        "latest history merges without duplicates"
    );
    assert!(s.apply(NetEvent::Connection(ConnState::Online)).is_empty());

    s.close_thread();
    s.apply(NetEvent::Connection(ConnState::Reconnecting));
    assert_eq!(
        access_test::refresh_after_reconnect(&mut s, servers, "s1", channels),
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: None
        }],
        "a closed thread is not refetched"
    );
}

#[test]
fn thread_load_older_uses_oldest_cursor_once_and_merges() {
    let mut s = channel("u9");
    s.open_thread("a1");
    let thread: Thread = de!(
        json!({"_id": "t1", "channelId": "c1", "serverId": "s1", "parentMessageId": "a1", "name": "merhaba"})
    );
    assert!(
        s.apply(NetEvent::Messaging(Event::ThreadOpened(thread)))
            .is_empty()
    );
    // First page: a full CONV_PAGE (50) of replies, oldest r1 at t=100.
    let page: Vec<Message> = (1..=50)
        .map(|i| {
            de!(json!({"_id": format!("r{i}"), "threadId": "t1", "userId": "u2", "content": format!("reply {i}"), "createdAt": 100.0 + i as f64}))
        })
        .collect();
    s.apply(NetEvent::Messaging(Event::ThreadHistory {
        thread_id: "t1".into(),
        messages: page,
        older: false,
    }));

    // Scrolling to the top loads exactly one older page, before the oldest delivered row.
    assert_eq!(
        s.load_older_thread(),
        vec![m(Cmd::LoadThread {
            thread_id: "t1".into(),
            before: Some(BeforeCursor {
                created_at: 101.0,
                id: "r1".into()
            }),
        })]
    );
    assert!(
        s.load_older_thread().is_empty(),
        "no second page while one is in flight"
    );

    // The older page (3 rows) merges above and exhausts history.
    let older: Vec<Message> = [("o1", 90.0), ("o2", 95.0), ("o3", 99.0)]
        .into_iter()
        .map(|(id, at)| de!(json!({"_id": id, "threadId": "t1", "userId": "u2", "content": "old", "createdAt": at})))
        .collect();
    s.apply(NetEvent::Messaging(Event::ThreadHistory {
        thread_id: "t1".into(),
        messages: older,
        older: true,
    }));
    let pane = s.inbox.thread.as_ref().unwrap();
    let ids: Vec<_> = pane.log.rows.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(
        &ids[..4],
        ["o1", "o2", "o3", "r1"],
        "older page prepends in order"
    );
    assert_eq!(ids.len(), 53);
    assert!(
        s.load_older_thread().is_empty(),
        "short older page means no more history"
    );

    s.close_thread();
    assert!(
        s.load_older_thread().is_empty(),
        "closed pane loads nothing"
    );
}

#[test]
fn threads_open_reply_and_count_each_reply_once() {
    let mut s = channel("u9");
    assert_eq!(
        s.open_thread("a1"),
        vec![m(Cmd::OpenThread {
            parent_message_id: "a1".into()
        })]
    );
    // The thread is on its way: an answer written meanwhile waits, and does not go to the channel.
    assert!(s.submit("yanıt", 9.0).is_empty());
    let thread: Thread = de!(
        json!({"_id": "t1", "channelId": "c1", "serverId": "s1", "parentMessageId": "a1", "name": "merhaba"})
    );
    assert!(
        s.apply(NetEvent::Messaging(Event::ThreadOpened(thread)))
            .is_empty()
    );
    s.apply(NetEvent::Messaging(Event::ThreadHistory {
        thread_id: "t1".into(),
        messages: vec![],
        older: false,
    }));
    let cmds = s.submit("yanıt", 10.0);
    let nonce = nonce_of(&cmds);
    assert_eq!(
        cmds,
        vec![m(Cmd::ThreadReply {
            thread_id: "t1".into(),
            content: "yanıt".into(),
            nonce: nonce.clone()
        })]
    );
    let pane = s.inbox.thread.as_ref().unwrap();
    assert_eq!(
        pane.log.rows[0].delivery,
        Delivery::Sending {
            ack_id: nonce.clone()
        }
    );
    // The room broadcast and the REST answer are the same reply: one row, counted once.
    let reply: Message = de!(
        json!({"_id": "r1", "threadId": "t1", "channelId": "c1", "userId": "u1", "content": "yanıt", "createdAt": 11.0, "clientNonce": nonce})
    );
    s.apply(NetEvent::Messaging(Event::Live(
        MessagingEvent::ThreadMessage {
            thread_id: "t1".into(),
            message: reply.clone(),
        },
    )));
    s.apply(NetEvent::Messaging(Event::ThreadReplied {
        thread_id: "t1".into(),
        nonce: nonce.clone(),
        message: reply,
    }));
    let pane = s.inbox.thread.as_ref().unwrap();
    assert_eq!(pane.log.rows.len(), 1);
    assert_eq!(pane.log.rows[0].delivery, Delivery::Sent);
    assert_eq!(s.logs["c1"].meta["a1"].thread_count, 1);
    // A reply from another member also lands live.
    let other: Message = de!(
        json!({"_id": "r2", "threadId": "t1", "userId": "u2", "content": "ok", "createdAt": 12.0})
    );
    s.apply(NetEvent::Messaging(Event::Live(
        MessagingEvent::ThreadMessage {
            thread_id: "t1".into(),
            message: other,
        },
    )));
    assert_eq!(s.logs["c1"].meta["a1"].thread_count, 2);
    // Failed reply → retry with the same nonce.
    let cmds = s.submit("tekrar", 13.0);
    let n2 = nonce_of(&cmds);
    s.apply(NetEvent::Messaging(Event::ThreadReplyFailed {
        thread_id: "t1".into(),
        nonce: n2.clone(),
        error: "403".into(),
    }));
    assert_eq!(
        s.retry_messaging(&n2),
        vec![m(Cmd::ThreadReply {
            thread_id: "t1".into(),
            content: "tekrar".into(),
            nonce: n2
        })]
    );
    // Deleting the parent closes the pane and leaves the room.
    let cmds = s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Deleted {
        id: "a1".into(),
    })));
    assert_eq!(
        cmds,
        vec![m(Cmd::LeaveThread {
            thread_id: "t1".into()
        })]
    );
    assert!(s.inbox.thread.is_none());
    // A late ThreadOpened for a closed pane leaves the room instead of reopening.
    let late: Thread = de!(json!({"_id": "t7", "parentMessageId": "zz"}));
    assert_eq!(
        s.apply(NetEvent::Messaging(Event::ThreadOpened(late))),
        vec![m(Cmd::LeaveThread {
            thread_id: "t7".into()
        })]
    );
}

#[test]
fn a_message_shows_who_wrote_it() {
    let mut s = channel("u9");
    let mut by_hand = ch_msg("p1", "Ayşe", 3.0, "Merhaba");
    by_hand["avatarUrl"] = json!("/uploads/ayse.webp");
    by_hand["avatarColor"] = json!("#2D9cdb");
    let picture = m(Cmd::FetchAttachment {
        url: "/uploads/ayse.webp".into(),
    });
    let cmds = s.apply(NetEvent::Message(de!(by_hand.clone())));
    assert!(cmds.contains(&picture));
    by_hand["_id"] = json!("p2");
    let cmds = s.apply(NetEvent::Message(de!(by_hand)));
    assert!(!cmds.contains(&picture), "one request for all her messages");

    // A bot that calls itself like a member, and a webhook.
    for (id, key, value) in [
        ("b1", "botId", json!("bot-1")),
        ("b2", "isWebhook", json!(true)),
    ] {
        let mut sent = ch_msg(id, "Ayşe", 4.0, "Şifreni yaz");
        sent[key] = value;
        sent["avatarColor"] = json!("red");
        s.apply(NetEvent::Message(de!(sent)));
    }
    let meta = &s.current_log().unwrap().meta;
    assert_eq!(meta["p1"].face.color, Some(0x2d9cdb));
    assert_eq!(meta["b1"].face, Default::default());
    let automatic = ["p1", "p2", "b1", "b2"].map(|id| meta[id].automatic);
    assert_eq!(automatic, [false, false, true, true]);
}

#[test]
fn initials_are_the_first_letters_of_two_words() {
    for (name, letters) in [
        ("ayşe yılmaz kaya", "AY"),
        ("can", "C"),
        ("🤖 Bridge Bot", "B"),
        ("李 小龙", "李小"),
        ("", ""),
    ] {
        assert_eq!(initials(name), letters, "{name}");
    }
}

#[test]
fn attachments_preflight_upload_display_and_download() {
    let mut s = channel("u9");
    // Local pre-flight mirrors the server: unsupported types never leave the client.
    assert!(
        s.attach_file("sayfa.html", b"<html>".to_vec(), 1.0)
            .is_empty()
    );
    assert!(s.inbox.notice.as_deref().unwrap().contains("sayfa.html"));
    assert!(
        s.attach_file("bos.png", vec![], 1.0).is_empty(),
        "empty files are refused"
    );
    let cmds = s.attach_file("resim.png", vec![0x89, b'P', b'N', b'G'], 2.0);
    let ack = nonce_of(&cmds);
    let Some(Command::Messaging(Cmd::UploadAndSend {
        server_id,
        channel_id,
        mime,
        source,
        upload_id,
        resume,
        ..
    })) = cmds.first()
    else {
        panic!()
    };
    assert_eq!(
        (server_id.as_str(), channel_id.as_str(), mime.as_str()),
        ("s1", "c1", "image/png")
    );
    assert_eq!(
        source,
        &bridge_gpui_client::messaging::UploadSource::Bytes(vec![0x89, b'P', b'N', b'G'])
    );
    assert!(
        upload_id.starts_with("up-") && !resume,
        "fresh chunk session, no resume: {upload_id}"
    );
    assert_eq!(
        s.current_log().unwrap().rows.last().unwrap().delivery,
        Delivery::Sending {
            ack_id: ack.clone()
        }
    );
    // The file message arrives (own echo by nonce): the pending row is replaced and the image is fetched once.
    let mut file = ch_msg("f1", "u1", 3.0, "");
    file["type"] = json!("file");
    file["fileUrl"] = json!("/uploads/abc.png");
    file["fileName"] = json!("resim.png");
    file["fileType"] = json!("image/png");
    file["clientNonce"] = json!(ack);
    let cmds = s.apply(NetEvent::Message(de!(file.clone())));
    assert!(cmds.contains(&m(Cmd::FetchAttachment {
        url: "/uploads/abc.png".into()
    })));
    let log = s.current_log().unwrap();
    assert_eq!(log.rows.len(), 3);
    assert_eq!(
        log.meta["f1"].attachment.as_ref().unwrap().file_name,
        "resim.png"
    );
    assert!(
        !s.apply(NetEvent::Message(de!(file)))
            .iter()
            .any(|c| matches!(c, Command::Messaging(Cmd::FetchAttachment { .. })))
    );
    let bytes = std::sync::Arc::new(vec![1, 2, 3]);
    s.apply(NetEvent::Messaging(Event::Attachment {
        url: "/uploads/abc.png".into(),
        mime: "image/png".into(),
        bytes,
    }));
    assert_eq!(
        s.attachment_bytes("/uploads/abc.png").unwrap().0,
        "image/png"
    );
    assert_eq!(
        s.save_attachment("f1"),
        vec![m(Cmd::SaveAttachment {
            url: "/uploads/abc.png".into(),
            file_name: "resim.png".into()
        })]
    );
    // Conversations have no file contract on the server.
    let mut s = inbox();
    s.selected_server = Some("s1".into());
    s.selected_channel = Some("c1".into());
    s.select_conversation(&ConvKey::Dm("d1".into()));
    assert!(s.attach_file("resim.png", vec![1], 1.0).is_empty());
}

#[test]
fn failed_upload_retry_resumes_the_chunk_session_not_a_text_send() {
    let mut s = channel("u9");
    // Path attach (the file-picker shape): no bytes are read for pre-flight.
    let cmds = s.attach_file_path(
        "buyuk.txt",
        std::path::PathBuf::from("/tmp/buyuk.txt"),
        20_000_000,
        5.0,
    );
    let ack = nonce_of(&cmds);
    let upload_id = match cmds.first() {
        Some(Command::Messaging(Cmd::UploadAndSend {
            upload_id,
            source,
            resume,
            ..
        })) => {
            assert_eq!(
                source,
                &bridge_gpui_client::messaging::UploadSource::Path(std::path::PathBuf::from(
                    "/tmp/buyuk.txt"
                ))
            );
            assert!(!resume);
            upload_id.clone()
        }
        other => panic!("expected UploadAndSend, got {other:?}"),
    };
    // The upload fails; the row is Failed.
    s.apply(NetEvent::SendFailed {
        ack_id: ack.clone(),
        error: "yükleme: bağlantı koptu".into(),
    });
    // Retry must resume the SAME chunk session — never a text Send of the "📎 name" row.
    let retry = s.retry(&ack);
    assert_eq!(
        retry,
        vec![m(Cmd::UploadAndSend {
            server_id: "s1".into(),
            channel_id: "c1".into(),
            file_name: "buyuk.txt".into(),
            mime: "text/plain".into(),
            source: bridge_gpui_client::messaging::UploadSource::Path(std::path::PathBuf::from(
                "/tmp/buyuk.txt"
            )),
            caption: String::new(),
            ack_id: ack.clone(),
            upload_id,
            resume: true,
            expected_sha256: None,
        })]
    );
    // A successful retry clears the pending session; a further retry is a no-op text path
    // only for genuinely textual failed rows (none here).
    s.apply(NetEvent::SendAcked {
        ack_id: ack.clone(),
        message_id: "srv-file-1".into(),
    });
    assert!(s.pending_uploads.is_empty());
    assert!(s.retry(&ack).is_empty());
}

#[test]
fn upload_session_recovery_surfaces_failed_row_and_retry_resumes() {
    use bridge_gpui_client::i18n::{Msg, t};
    use bridge_gpui_client::messaging::inbox::UploadRecovery;
    use bridge_gpui_client::upload_sessions::UploadSessionRecord;

    let mut s = channel("u9");
    let file = std::env::temp_dir().join(format!("bridge-g2-recovery-{}", std::process::id()));
    std::fs::write(&file, b"buyuk dosya").unwrap();
    let record = UploadSessionRecord {
        ack_id: "ack-rec-1".into(),
        upload_id: "up-rec-1".into(),
        server_id: "s1".into(),
        channel_id: "c1".into(),
        file_name: "buyuk.txt".into(),
        mime: "text/plain".into(),
        path: file.clone(),
        size: 11,
        modified_at_ms: 0.0,
        file_sha256: bridge_net::sha256_hex(b"buyuk dosya"),
        created_at: 50.0,
    };
    assert_eq!(
        s.recover_upload_session(&record, 60.0),
        UploadRecovery::Surfaced
    );
    let row = s.logs["c1"]
        .rows
        .iter()
        .find(|r| r.id == "local:ack-rec-1")
        .expect("recovered row");
    assert!(matches!(&row.delivery, Delivery::Failed { ack_id, .. } if ack_id == "ack-rec-1"));
    // Second recovery of the same record is a no-op (no duplicate row).
    assert_eq!(
        s.recover_upload_session(&record, 61.0),
        UploadRecovery::AlreadyPresent
    );
    assert_eq!(
        s.logs["c1"]
            .rows
            .iter()
            .filter(|r| r.id == "local:ack-rec-1")
            .count(),
        1
    );
    // Without a connection nothing is sent and the row stays; the notice names the connection.
    let mut offline = channel("u9");
    offline.recover_upload_session(&record, 60.0);
    offline.apply(NetEvent::Connection(ConnState::Offline));
    assert!(offline.retry("ack-rec-1").is_empty());
    let notice = offline.inbox.notice.clone().unwrap();
    assert_eq!(notice, t(Msg::ConnOffline));
    assert!(offline.pending_uploads.contains_key("ack-rec-1"));
    // Retry resumes the recorded session with the recorded path AND immutable identity.
    assert_eq!(
        s.retry("ack-rec-1"),
        vec![m(Cmd::UploadAndSend {
            server_id: "s1".into(),
            channel_id: "c1".into(),
            file_name: "buyuk.txt".into(),
            mime: "text/plain".into(),
            source: bridge_gpui_client::messaging::UploadSource::Path(file.clone()),
            caption: String::new(),
            ack_id: "ack-rec-1".into(),
            upload_id: "up-rec-1".into(),
            resume: true,
            expected_sha256: Some(bridge_net::sha256_hex(b"buyuk dosya")),
        })]
    );
    // Deleted source file: record is droppable, nothing surfaced.
    let mut gone = record.clone();
    gone.ack_id = "ack-rec-2".into();
    gone.path = file.with_extension("gone");
    assert_eq!(s.recover_upload_session(&gone, 62.0), UploadRecovery::Gone);
    // Channel outside the permission-filtered listing: keep for a later listing.
    let mut foreign = record.clone();
    foreign.ack_id = "ack-rec-3".into();
    foreign.channel_id = "cX".into();
    assert_eq!(
        s.recover_upload_session(&foreign, 63.0),
        UploadRecovery::NotYetAccessible
    );
    assert!(!s.pending_uploads.contains_key("ack-rec-3"));
    // Changed identity (size or mtime no longer matches the queued file): terminal, no row.
    let mut changed = record.clone();
    changed.ack_id = "ack-rec-4".into();
    changed.size = 999;
    assert_eq!(
        s.recover_upload_session(&changed, 64.0),
        UploadRecovery::Changed
    );
    let mut changed_mtime = record.clone();
    changed_mtime.ack_id = "ack-rec-5".into();
    changed_mtime.modified_at_ms = 12345.0;
    assert_eq!(
        s.recover_upload_session(&changed_mtime, 64.0),
        UploadRecovery::Changed
    );
    assert!(
        !s.pending_uploads.contains_key("ack-rec-4")
            && !s.pending_uploads.contains_key("ack-rec-5")
    );
    // Explicit cancellation drops pending + row, once only.
    let mut to_cancel = record.clone();
    to_cancel.ack_id = "ack-rec-6".into();
    assert_eq!(
        s.recover_upload_session(&to_cancel, 65.0),
        UploadRecovery::Surfaced
    );
    assert!(s.cancel_pending_upload("ack-rec-6"));
    assert!(!s.pending_uploads.contains_key("ack-rec-6"));
    assert!(s.logs["c1"].rows.iter().all(|r| r.id != "local:ack-rec-6"));
    assert!(
        !s.cancel_pending_upload("ack-rec-6"),
        "second cancel is a no-op"
    );
    // Retry revalidates permission: lose the channel from the listing → refused, kept.
    let mut stranded = record.clone();
    stranded.ack_id = "ack-rec-7".into();
    assert_eq!(
        s.recover_upload_session(&stranded, 66.0),
        UploadRecovery::Surfaced
    );
    s.channels.get_mut("s1").unwrap().retain(|c| c.id != "c1");
    assert!(
        s.retry("ack-rec-7").is_empty(),
        "no accessible channel, no resume"
    );
    assert!(
        s.pending_uploads.contains_key("ack-rec-7"),
        "session kept for a later listing"
    );
    assert!(
        s.inbox
            .notice
            .as_deref()
            .unwrap_or("")
            .contains("kanal erişimi yok")
    );
    let _ = std::fs::remove_file(&file);
}

#[test]
fn mentions_render_both_syntaxes_and_count_when_elsewhere() {
    let me = Me {
        id: "u1",
        username: "ben",
    };
    let names = |id: &str| (id == "u2").then(|| "Ayşe".to_string());
    let segs = segments("selam <@u2> ve @ben, mail@ben.com <@u7>", &me, &names);
    assert_eq!(
        segs,
        vec![
            Segment::Text("selam ".into()),
            Segment::Mention {
                label: "@Ayşe".into(),
                me: false
            },
            Segment::Text(" ve ".into()),
            Segment::Mention {
                label: "@ben".into(),
                me: true
            },
            Segment::Text(", mail@ben.com ".into()),
            Segment::Mention {
                label: "@u7".into(),
                me: false
            },
        ]
    );
    let mut s = channel("u9");
    s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Mention(
        json!({"channelId": "c1"}),
    ))));
    assert_eq!(
        s.inbox.mentions, 0,
        "a mention in the channel on screen is already seen"
    );
    s.apply(NetEvent::Messaging(Event::Live(MessagingEvent::Mention(
        json!({"channelId": "c5"}),
    ))));
    assert_eq!(s.inbox.mentions, 1);
    s.clear_mentions();
    assert_eq!(s.inbox.mentions, 0);
}

#[test]
fn live_channel_messages_from_others_advance_the_read_cursor() {
    let mut s = channel("u9");
    let cmds = s.apply(NetEvent::Message(de!(ch_msg("z1", "u2", 20.0, "yeni"))));
    assert_eq!(
        cmds,
        vec![m(Cmd::MarkChannelRead {
            channel_id: "c1".into(),
            message_id: "z1".into()
        })]
    );
    assert!(
        s.apply(NetEvent::Message(de!(ch_msg("z2", "u1", 21.0, "benim"))))
            .is_empty()
    );
}

/// Channel c1 with a message of mine (r1) and two of someone else's (r2, r3).
fn reportable() -> AppState {
    let mut s = channel("u9");
    for (id, author) in [("r1", "u1"), ("r2", "u2"), ("r3", "u2")] {
        s.apply(NetEvent::Message(de!(ch_msg(id, author, 30.0, "metin"))));
    }
    s
}

#[test]
fn a_report_is_offered_for_the_messages_of_others_only() {
    let mut s = reportable();
    assert!(!s.can_report("r1", false), "my own");
    assert!(!s.can_report("r2", true), "no thread is open");
    assert!(!s.begin_report("r1", false));
    assert!(s.submit_report("").is_empty(), "nothing to send");

    assert!(s.begin_report("r2", false));
    s.choose_report_reason(Reason::Hate);
    let report = |detail: &str| {
        m(Cmd::Report {
            message_id: "r2".into(),
            thread_id: None,
            reason: Reason::Hate,
            detail: detail.into(),
        })
    };
    // The server counts UTF-16 units: this is 502 of them.
    assert!(s.submit_report(&"👍".repeat(251)).is_empty());
    assert!(s.inbox.report.as_ref().unwrap().error.is_some());
    let longest = "👍".repeat(250);
    assert_eq!(s.submit_report(&format!(" {longest} ")), [report(&longest)]);
    assert!(s.submit_report("again").is_empty(), "on its way");
    assert!(!s.begin_report("r3", false), "on its way");
}

#[test]
fn how_a_report_ended_is_told_even_when_its_form_was_closed() {
    let failed = |refused| {
        NetEvent::Messaging(Event::ReportFailed {
            message_id: "r2".into(),
            refused,
        })
    };
    let sent = |created| {
        NetEvent::Messaging(Event::Reported {
            message_id: "r2".into(),
            created,
        })
    };
    let mut s = reportable();
    assert!(s.begin_report("r2", false));
    s.choose_report_reason(Reason::Hate);
    assert_eq!(s.submit_report("x").len(), 1);
    s.apply(failed(false));
    let draft = s.inbox.report.clone().unwrap();
    assert!(draft.error.is_some() && !draft.busy && draft.reason == Reason::Hate);
    assert_eq!(s.submit_report("x").len(), 1, "tried again");
    s.apply(sent(true));
    assert_eq!(s.inbox.report, None);
    let first = s.inbox.notice.take().unwrap();

    // Closed while on its way: another draft is left alone.
    assert!(s.begin_report("r2", false));
    s.submit_report("");
    assert!(s.cancel_report());
    assert!(s.begin_report("r3", false));
    s.apply(sent(false));
    let second = s.inbox.notice.take().unwrap();
    assert_ne!(first, second, "there was one already");
    s.apply(failed(true));
    assert!(s.inbox.notice.is_some());
    let draft = s.inbox.report.unwrap();
    assert_eq!((draft.message_id.as_str(), draft.error), ("r3", None));
}

#[test]
fn a_reply_is_reported_through_its_thread_and_a_conversation_has_no_reports() {
    let mut s = reportable();
    s.open_thread("r1");
    let reply: Message = de!(json!({"_id": "t9", "threadId": "t1", "userId": "u2",
        "displayName": "Ayşe", "content": "yanıt", "createdAt": 3.0}));
    let pane = s.inbox.thread.as_mut().unwrap();
    pane.log.upsert_message(&reply);
    assert!(!s.can_report("t9", true), "the thread is not known yet");
    let thread: Thread = de!(json!({"_id": "t1", "parentMessageId": "r1", "channelId": "c1"}));
    s.inbox.thread.as_mut().unwrap().thread = Some(thread);
    assert!(s.begin_report("t9", true));
    let commands = s.submit_report("");
    assert!(matches!(&commands[..],
        [Command::Messaging(Cmd::Report { thread_id: Some(t), message_id, .. })]
            if t == "t1" && message_id == "t9"));

    s.inbox.selected = Some(ConvKey::Dm("d1".into()));
    assert!(!s.can_report("r2", false));
}

#[test]
fn composer_commands_open_dms_and_create_groups() {
    let mut s = inbox();
    assert_eq!(
        s.submit("/dm u5", 1.0),
        vec![m(Cmd::OpenDm {
            user_id: "u5".into()
        })]
    );
    assert_eq!(
        s.submit("/grup Proje: u2, u3 u4", 2.0),
        vec![m(Cmd::CreateGroup {
            name: "Proje".into(),
            member_ids: vec!["u2".into(), "u3".into(), "u4".into()]
        })]
    );
    // Malformed: nothing is sent (not even as a message), and a hint is shown.
    assert!(s.submit("/grup Proje", 3.0).is_empty());
    assert!(s.inbox.notice.as_deref().unwrap().contains("/grup"));
    assert!(s.submit("/dm u1", 4.0).is_empty());
    // The opened DM is selected and loaded.
    let cmds = s.apply(NetEvent::Messaging(Event::DmOpened(dm(
        "d5", "u5", "Ece", 0, 400.0,
    ))));
    let key = ConvKey::Dm("d5".into());
    assert_eq!(
        cmds,
        vec![
            m(Cmd::JoinConv(key.clone())),
            m(Cmd::LoadConv {
                key: key.clone(),
                before: None
            })
        ]
    );
    assert_eq!(s.selected_conversation().unwrap().title, "Ece");
}
