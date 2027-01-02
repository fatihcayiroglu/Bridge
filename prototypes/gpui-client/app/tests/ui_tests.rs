//! Headless GPUI tests: real views, real key bindings, real AccessKit tree builder; the network is
//! replaced by a scripted backend peer (commands out / events in), so these run without a server.

use bridge_net::{
    Channel, ChannelList, ChannelSetting, Message, MessagePage, Server, User, VoiceInfo, VoiceTo,
};
use std::sync::Arc;

#[path = "support/access.rs"]
mod access_test;
use access_test::{channels_reply, servers_reply};

use bridge_core::{
    crypto::LocalKey,
    store::{KeyProvider, MemoryKeyProvider},
};
use bridge_gpui_client::{
    a11y,
    backend::{BackendPeer, link},
    calls::{Call, Cmd as CallCmd, Event as CallEvent, Group, Person, Phase, Whom},
    drafts::{DraftOpener, Drafts},
    social::{
        CategoryChange, Cmd as SocialCmd, Event as SocialEvent, ForumChange, FriendChange,
        FriendLists, GroupChange, LaterChange, PollChange, ProfileChange, SavedChange,
        ServerChange,
    },
    spawn_event_pump,
    state::{Command, ConnState, Delivery, NetEvent, Panel, Secret, SignIn},
    ui::{self, ClientView},
};
use bridge_voice::video::VideoKind;
use gpui::{
    Entity, Focusable, TestAppContext, VisualTestContext,
    accessibility::accesskit::{Action, ActionRequest, Live, Role, TreeId},
};
use serde_json::json;

fn server(id: &str) -> Server {
    serde_json::from_value(json!({"_id": id, "name": format!("Sunucu {id}")})).unwrap()
}
fn channel(id: &str, name: &str) -> Channel {
    serde_json::from_value(json!({"_id": id, "serverId": "s1", "name": name, "type": "text"}))
        .unwrap()
}
fn msg(id: &str, cid: &str, at: f64, text: &str) -> Message {
    serde_json::from_value(json!({"_id": id, "channelId": cid, "userId": "u2", "displayName": "Ayşe", "content": text, "createdAt": at})).unwrap()
}

struct Harness<'a> {
    view: Entity<ClientView>,
    peer: BackendPeer,
    cx: &'a mut VisualTestContext,
}

impl Harness<'_> {
    fn feed(&mut self, ev: NetEvent) {
        self.peer.events.send(ev).unwrap();
        self.cx.run_until_parked();
    }
    fn drain(&mut self) -> Vec<Command> {
        let mut out = vec![];
        while let Ok(c) = self.peer.commands.try_recv() {
            out.push(c);
        }
        out
    }
    fn composer_text(&mut self) -> String {
        self.view
            .read_with(self.cx, |v, cx| v.composer.read(cx).text().to_string())
    }
}

fn setup(cx: &mut TestAppContext) -> Harness<'_> {
    setup_with(cx, None)
}

fn setup_with(cx: &mut TestAppContext, drafts: Option<DraftOpener>) -> Harness<'_> {
    setup_channels(
        cx,
        drafts,
        vec![channel("c1", "genel"), channel("c2", "oyun")],
    )
}

fn setup_channels(
    cx: &mut TestAppContext,
    drafts: Option<DraftOpener>,
    channels: Vec<Channel>,
) -> Harness<'_> {
    cx.update(ui::bind_keys);
    let (ui_link, peer) = link();
    let commands = ui_link.commands.clone();
    let (view, cx) = cx.add_window_view(move |window, cx| {
        let mut view = ClientView::new(commands, window, cx);
        if let Some(opener) = drafts {
            view.set_draft_opener(opener);
        }
        view
    });
    let weak = view.downgrade();
    cx.update(|_, cx| spawn_event_pump(weak, ui_link.events, cx));
    cx.run_until_parked();
    let mut h = Harness { view, peer, cx };
    let me: User =
        serde_json::from_value(json!({"_id": "u1", "username": "ben", "displayName": "Ben"}))
            .unwrap();
    h.feed(NetEvent::LoggedIn { user: me });
    h.feed(NetEvent::Connection(ConnState::Online));
    let load_servers = h.drain();
    h.feed(servers_reply(&load_servers, vec![server("s1")]));
    let load_channels = h.drain();
    h.feed(channels_reply(&load_channels, "s1", channels));
    assert_eq!(
        h.drain(),
        vec![
            Command::JoinChannel {
                channel_id: "c1".into()
            },
            Command::LoadHistory {
                channel_id: "c1".into(),
                cursor: None
            },
            Command::Social(SocialCmd::Permissions {
                server_id: "s1".into()
            }),
        ]
    );
    h
}

/// Where a node of the accessibility tree is drawn: left, top, right, bottom.
fn drawn(h: &mut Harness, id: u64) -> (f64, f64, f64, f64) {
    let view = h.view.clone();
    let tree = h.cx.update(|w, cx| a11y::build_tree(view.read(cx), w, cx));
    let (_, node) = tree
        .nodes
        .iter()
        .find(|(n, _)| n.0 == id)
        .unwrap_or_else(|| panic!("node {id} is in the tree"));
    let b = node
        .bounds()
        .unwrap_or_else(|| panic!("node {id} is drawn"));
    (b.x0, b.y0, b.x1, b.y1)
}

/// Long names stay inside their columns (D12-07-08, D12-07-09): a channel whose name runs to a hundred letters, and a
/// message from somebody with a long name and a word longer than the conversation is wide, push neither the channel
/// list nor the conversation wider than short names do, nor past the window.
#[gpui::test]
fn long_names_stay_inside_their_columns(cx: &mut TestAppContext) {
    let short_cx = cx.clone();
    let short = {
        let mut cx = short_cx;
        let mut h = setup(&mut cx);
        h.feed(NetEvent::Message(msg("m1", "c1", 1.0, "merhaba")));
        h.drain();
        (
            drawn(&mut h, a11y::CHANNELS.0),
            drawn(&mut h, a11y::MESSAGES.0),
        )
    };
    let long_channel = "çokuzunbirkanaladı".repeat(6);
    let mut h = setup_channels(
        cx,
        None,
        vec![channel("c1", &long_channel), channel("c2", "oyun")],
    );
    let author = "Şükrü Ağaoğlu Çelikkayalar Yıldırımtepe Öztürkmenoğlu";
    let word = "ı".repeat(400);
    let long: Message = serde_json::from_value(json!({
        "_id": "m1", "channelId": "c1", "userId": "u2", "displayName": author,
        "username": "sukru_agaoglu_celikkayalar_y", "content": word, "createdAt": 1.0,
    }))
    .unwrap();
    h.feed(NetEvent::Message(long));
    h.drain();
    let window = h.cx.update(|w, _| w.viewport_size());
    let (window_w, window_h) = (f64::from(window.width), f64::from(window.height));
    let channels = drawn(&mut h, a11y::CHANNELS.0);
    let messages = drawn(&mut h, a11y::MESSAGES.0);
    assert_eq!(
        channels, short.0,
        "the channel list keeps its place with a long name in it"
    );
    assert_eq!(
        messages, short.1,
        "the conversation keeps its place with a long name and word in it"
    );
    let item = drawn(&mut h, a11y::channel_id(0));
    assert!(
        item.0 >= channels.0 && item.2 <= channels.2,
        "the long channel stays inside the list: {item:?} in {channels:?}"
    );
    let row = drawn(&mut h, a11y::message_id(0));
    assert!(
        row.0 >= messages.0 - 0.5 && row.2 <= messages.2 + 0.5,
        "the long message stays inside the conversation: {row:?} in {messages:?}"
    );
    for (what, b) in [
        ("channels", channels),
        ("messages", messages),
        ("message", row),
    ] {
        assert!(
            b.2 <= window_w + 0.5 && b.0 >= -0.5,
            "{what} inside the window: {b:?}, {window_w}x{window_h}"
        );
    }
}

#[gpui::test]
fn history_fills_the_virtual_list_and_enter_sends(cx: &mut TestAppContext) {
    let mut h = setup(cx);
    let page = MessagePage {
        messages: (0..120)
            .map(|i| {
                msg(
                    &format!("m{i:03}"),
                    "c1",
                    i as f64,
                    &format!("mesaj {i} ığüşöç"),
                )
            })
            .collect(),
        has_more: true,
        next_cursor: Some(json!("newer")),
        prev_cursor: Some(json!("older")),
    };
    h.feed(NetEvent::History {
        channel_id: "c1".into(),
        page,
        older: false,
    });
    h.view
        .read_with(h.cx, |v, _| assert_eq!(v.list_state.item_count(), 120));

    h.cx.simulate_input("Merhaba İstanbul 👋");
    h.cx.simulate_keystrokes("enter");
    let cmds = h.drain();
    assert!(
        matches!(&cmds[..], [Command::Send { content, channel_id, .. }] if content == "Merhaba İstanbul 👋" && channel_id == "c1"),
        "{cmds:?}"
    );
    assert_eq!(h.composer_text(), "");
    h.view.read_with(h.cx, |v, _| {
        assert_eq!(
            v.list_state.item_count(),
            121,
            "optimistic row appended to the list"
        );
        assert!(matches!(
            v.state.current_log().unwrap().rows.last().unwrap().delivery,
            Delivery::Sending { .. }
        ));
    });
    let Command::Send { ack_id, .. } = cmds[0].clone() else {
        unreachable!()
    };
    h.feed(NetEvent::SendAcked {
        ack_id,
        message_id: "srv-1".into(),
    });
    h.feed(NetEvent::Message(msg(
        "srv-1",
        "c1",
        500.0,
        "Merhaba İstanbul 👋",
    )));
    h.view.read_with(h.cx, |v, _| {
        let rows = &v.state.current_log().unwrap().rows;
        assert_eq!(rows.len(), 121);
        assert_eq!(rows.last().unwrap().id, "srv-1");
        assert_eq!(v.list_state.item_count(), 121);
    });
}

#[gpui::test]
fn channel_switch_keeps_encrypted_drafts_per_channel(cx: &mut TestAppContext) {
    let mut h = setup(cx);
    h.cx.simulate_input("yarım kalan taslak ç");
    h.cx.simulate_keystrokes("alt-down");
    assert_eq!(
        h.drain(),
        vec![
            Command::LeaveChannel {
                channel_id: "c1".into()
            },
            Command::JoinChannel {
                channel_id: "c2".into()
            },
            Command::LoadHistory {
                channel_id: "c2".into(),
                cursor: None
            },
        ]
    );
    assert_eq!(h.composer_text(), "", "c2 has no draft");
    h.cx.simulate_input("ikinci");
    h.cx.simulate_keystrokes("alt-up");
    assert_eq!(
        h.composer_text(),
        "yarım kalan taslak ç",
        "draft restored from bridge-core"
    );
    h.cx.simulate_keystrokes("secondary-z");
    assert_eq!(
        h.composer_text(),
        "yarım kalan taslak ç",
        "no undo history across channels"
    );
    h.cx.simulate_keystrokes("alt-down");
    assert_eq!(h.composer_text(), "ikinci");
    h.view.read_with(h.cx, |v, _| {
        assert!(
            !v.drafts.as_ref().unwrap().is_durable(),
            "prototype store is in-memory"
        )
    });
}

#[gpui::test]
fn keyboard_focus_cycle_and_channel_list_navigation(cx: &mut TestAppContext) {
    let mut h = setup(cx);
    let (composer, channels, messages) = h.view.read_with(h.cx, |v, cx| {
        (
            v.composer.read(cx).focus_handle(cx),
            v.channels_focus.clone(),
            v.messages_focus.clone(),
        )
    });
    h.cx.update(|w, _| assert!(composer.is_focused(w)));
    h.cx.simulate_keystrokes("tab");
    h.cx.update(|w, _| assert!(channels.is_focused(w), "composer → channel list"));
    h.cx.simulate_keystrokes("down");
    h.view.read_with(h.cx, |v, _| {
        assert_eq!(v.state.selected_channel.as_deref(), Some("c2"))
    });
    h.cx.simulate_keystrokes("tab");
    h.cx.update(|w, _| assert!(messages.is_focused(w), "channel list → message list"));
    h.feed(NetEvent::History {
        channel_id: "c2".into(),
        page: MessagePage {
            messages: vec![msg("x1", "c2", 1.0, "a")],
            has_more: true,
            next_cursor: Some(json!("newer")),
            prev_cursor: Some(json!("cur")),
        },
        older: false,
    });
    h.drain();
    h.cx.simulate_keystrokes("home");
    assert_eq!(
        h.drain(),
        vec![Command::LoadHistory {
            channel_id: "c2".into(),
            cursor: Some("cur".into())
        }],
        "Home loads older history"
    );
    h.cx.simulate_keystrokes("escape");
    h.cx.update(|w, _| assert!(composer.is_focused(w), "Escape returns to the composer"));
    h.cx.simulate_keystrokes("shift-tab");
    h.cx.update(|w, _| assert!(!composer.is_focused(w), "Shift+Tab leaves the composer"));
    // Backwards the buttons come first, then the lists.
    let mut back = 1;
    while h.cx.update(|w, _| !messages.is_focused(w)) {
        h.cx.simulate_keystrokes("shift-tab");
        back += 1;
        assert!(back < 40, "Shift+Tab never reaches the message list");
    }
    h.cx.simulate_keystrokes("shift-tab");
    h.cx.update(|w, _| assert!(channels.is_focused(w)));
    h.cx.simulate_keystrokes("shift-tab");
    h.cx.update(|w, _| assert!(composer.is_focused(w)));
}

#[gpui::test]
fn single_letter_shortcuts_never_eat_composer_text_but_still_work_in_lists(
    cx: &mut TestAppContext,
) {
    let mut h = setup(cx);
    // Every letter, including all 14 shortcut keys, plus Turkish characters, typed into the
    // focused composer arrives as text; no shortcut fires.
    let typed = "abcdefghijklmnopqrstuvwxyz ığüşöç ABC";
    h.cx.simulate_input(typed);
    assert_eq!(h.composer_text(), typed);
    h.view.read_with(h.cx, |v, _| {
        assert_ne!(v.state.active_panel, Some(Panel::Notifications))
    });
    // With focus on the channel list, "n" is still the notifications shortcut.
    h.cx.simulate_keystrokes("tab");
    h.cx.simulate_keystrokes("n");
    h.view.read_with(h.cx, |v, _| {
        assert_eq!(v.state.active_panel, Some(Panel::Notifications))
    });
}

#[gpui::test]
fn channel_list_is_virtualised_and_keyboard_stepping_still_selects(cx: &mut TestAppContext) {
    let mut h = setup(cx);
    // 120 text channels in a second server: the list state must mirror all of them
    // (virtualisation renders only visible rows, but the model count is exact).
    h.cx.update(|_, cx| {
        h.view.update(cx, |v, cx| {
            let cmds = vec![v.state.reload_servers()];
            v.dispatch(cmds, cx);
        })
    });
    let load_servers = h.drain();
    h.feed(servers_reply(
        &load_servers,
        vec![server("s1"), server("s2")],
    ));
    h.cx.update(|_, cx| h.view.update(cx, |v, cx| v.select_server("s2", cx)));
    let load: Vec<Command> = h
        .drain()
        .into_iter()
        .filter(|c| matches!(c, Command::LoadChannels { .. }))
        .collect();
    let many: Vec<Channel> = (0..120)
        .map(|i| {
            serde_json::from_value(json!({"_id": format!("ch{i}"), "serverId": "s2", "name": format!("kanal-{i}"), "type": "text"})).unwrap()
        })
        .collect();
    h.feed(channels_reply(&load, "s2", many));
    h.drain();
    h.view.read_with(h.cx, |v, _| {
        assert_eq!(
            v.channel_list_item_count(),
            120,
            "virtual list mirrors every channel"
        );
    });
    // Keyboard: focus channel list, step down twice → third channel selected + revealed.
    let channels_focus = h.view.read_with(h.cx, |v, _| v.channels_focus.clone());
    h.cx.update(|w, _| w.focus(&channels_focus));
    h.cx.simulate_keystrokes("down down");
    h.view.read_with(h.cx, |v, _| {
        assert_eq!(v.state.selected_channel.as_deref(), Some("ch2"));
    });
}

#[gpui::test]
fn thread_pane_home_key_loads_the_older_page_once(cx: &mut TestAppContext) {
    use bridge_gpui_client::messaging::{Cmd as MsgCmd, Event as MsgEvent};
    use bridge_net::{BeforeCursor, Thread};

    let mut h = setup(cx);
    h.feed(NetEvent::History {
        channel_id: "c1".into(),
        page: MessagePage {
            messages: vec![msg("a1", "c1", 10.0, "konu")],
            has_more: false,
            next_cursor: None,
            prev_cursor: None,
        },
        older: false,
    });
    h.drain();
    h.cx.update(|_, cx| {
        h.view.update(cx, |v, cx| {
            let cmds = v.state.open_thread("a1");
            v.dispatch(cmds, cx);
        })
    });
    assert_eq!(
        h.drain(),
        vec![Command::Messaging(MsgCmd::OpenThread {
            parent_message_id: "a1".into()
        })]
    );
    let thread: Thread = serde_json::from_value(json!({
        "_id": "t1", "channelId": "c1", "serverId": "s1", "parentMessageId": "a1", "name": "konu"
    }))
    .unwrap();
    h.feed(NetEvent::Messaging(MsgEvent::ThreadOpened(thread)));
    let replies: Vec<Message> = (1..=50)
        .map(|i| {
            msg(
                &format!("r{i}"),
                "c1",
                100.0 + i as f64,
                &format!("yanıt {i}"),
            )
        })
        .collect();
    h.feed(NetEvent::Messaging(MsgEvent::ThreadHistory {
        thread_id: "t1".into(),
        messages: replies,
        older: false,
    }));

    let thread_focus = h.view.read_with(h.cx, |v, _| v.thread_focus.clone());
    h.cx.update(|w, _| w.focus(&thread_focus));
    h.cx.update(|w, _| {
        assert!(
            thread_focus.is_focused(w),
            "thread list takes keyboard focus"
        )
    });
    h.cx.simulate_keystrokes("home");
    assert_eq!(
        h.drain(),
        vec![Command::Messaging(MsgCmd::LoadThread {
            thread_id: "t1".into(),
            before: Some(BeforeCursor {
                created_at: 101.0,
                id: "r1".into()
            }),
        })],
        "Home in the thread pane loads the page before the oldest reply"
    );
    h.cx.simulate_keystrokes("home");
    assert!(
        h.drain().is_empty(),
        "no second page while one is in flight"
    );

    let older: Vec<Message> = [("o1", 90.0), ("o2", 95.0)]
        .into_iter()
        .map(|(id, at)| msg(id, "c1", at, "eski"))
        .collect();
    h.feed(NetEvent::Messaging(MsgEvent::ThreadHistory {
        thread_id: "t1".into(),
        messages: older,
        older: true,
    }));
    h.view.read_with(h.cx, |v, _| {
        let pane = v.state.inbox.thread.as_ref().unwrap();
        let ids: Vec<_> = pane.log.rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(
            &ids[..3],
            ["o1", "o2", "r1"],
            "older page prepends in the pane"
        );
    });
    h.cx.simulate_keystrokes("home");
    assert!(
        h.drain().is_empty(),
        "short older page exhausts thread history"
    );

    // AccessKit: the pane is a List node with one item per reply, Focus + ScrollIntoView
    // map to thread intents (out-of-range indexes are refused).
    let view = h.view.clone();
    let tree = h.cx.update(|w, cx| a11y::build_tree(view.read(cx), w, cx));
    let tlist = tree
        .nodes
        .iter()
        .find(|(n, _)| *n == a11y::THREAD_LIST)
        .map(|(_, n)| n.clone())
        .expect("THREAD_LIST node");
    assert_eq!(tlist.role(), Role::List);
    assert_eq!(tlist.label(), Some("konu"));
    assert_eq!(tlist.children().len(), 52);
    let first = tree
        .nodes
        .iter()
        .find(|(n, _)| *n == gpui::accessibility::accesskit::NodeId(a11y::thread_message_id(0)))
        .map(|(_, n)| n.clone())
        .expect("first thread item");
    assert!(
        first.label().unwrap_or("").contains("eski"),
        "oldest prepended reply: {:?}",
        first.label()
    );
    let focus_req = ActionRequest {
        action: Action::Focus,
        target_tree: TreeId::ROOT,
        target_node: a11y::THREAD_LIST,
        data: None,
    };
    let intent = h
        .view
        .read_with(h.cx, |v, _| a11y::interpret(&focus_req, v));
    assert!(matches!(intent, a11y::Intent::FocusThread));
    let mut scroll_req = ActionRequest {
        action: Action::ScrollIntoView,
        target_tree: TreeId::ROOT,
        target_node: gpui::accessibility::accesskit::NodeId(a11y::thread_message_id(51)),
        data: None,
    };
    let intent = h
        .view
        .read_with(h.cx, |v, _| a11y::interpret(&scroll_req, v));
    assert!(matches!(intent, a11y::Intent::ScrollToThreadMessage(51)));
    scroll_req.target_node = gpui::accessibility::accesskit::NodeId(a11y::thread_message_id(52));
    let intent = h
        .view
        .read_with(h.cx, |v, _| a11y::interpret(&scroll_req, v));
    assert!(
        matches!(intent, a11y::Intent::None),
        "out-of-range thread index refused"
    );
}

#[gpui::test]
fn recovered_upload_record_survives_until_ack(cx: &mut TestAppContext) {
    use bridge_gpui_client::upload_sessions::UploadSessionRecord;

    let mut h = setup(cx);
    h.cx.update(|_, cx| {
        h.view.update(cx, |v, cx| {
            v.enable_channel_outbox("http://localhost:3901", cx)
        })
    });
    let file = std::env::temp_dir().join(format!("bridge-g2-recover-ui-{}", std::process::id()));
    std::fs::write(&file, b"yarim kalan yukleme").unwrap();
    let record = UploadSessionRecord {
        ack_id: "ack-ui-rec".into(),
        upload_id: "up-ui-rec".into(),
        server_id: "s1".into(),
        channel_id: "c1".into(),
        file_name: "buyuk.txt".into(),
        mime: "text/plain".into(),
        path: file.clone(),
        size: 19,
        modified_at_ms: 0.0,
        file_sha256: String::new(),
        created_at: 10.0,
    };
    h.view.read_with(h.cx, |v, _| {
        v.upload_sessions()
            .expect("sessions open")
            .put(&record)
            .unwrap()
    });

    // A fresh online transition recovers the interrupted upload as a failed row…
    h.feed(NetEvent::Connection(ConnState::Online));
    h.view.read_with(h.cx, |v, _| {
        let row = v
            .state
            .logs
            .get("c1")
            .and_then(|log| log.rows.iter().find(|r| r.id == "local:ack-ui-rec"))
            .expect("recovered row surfaced");
        assert!(matches!(&row.delivery, Delivery::Failed { ack_id, .. } if ack_id == "ack-ui-rec"));
        // …but the durable record must SURVIVE recovery: a crash before retry must not
        // lose the session (premature-deletion regression).
        let left = v.upload_sessions().unwrap().list().unwrap();
        assert_eq!(
            left.len(),
            1,
            "record deleted at recovery — a second crash would lose it"
        );
        assert_eq!(left[0].ack_id, "ack-ui-rec");
    });

    // Retry resumes the chunk session; the ack finally clears the durable record.
    h.cx.update(|_, cx| {
        h.view.update(cx, |v, cx| {
            let cmds = v.state.retry("ack-ui-rec");
            v.dispatch(cmds, cx);
        })
    });
    let cmds = h.drain();
    assert!(
        cmds.iter().any(|c| matches!(c, Command::Messaging(bridge_gpui_client::messaging::Cmd::UploadAndSend { upload_id, resume: true, .. }) if upload_id == "up-ui-rec")),
        "retry must resume the chunk session: {cmds:?}"
    );
    h.feed(NetEvent::SendAcked {
        ack_id: "ack-ui-rec".into(),
        message_id: "srv-up-1".into(),
    });
    h.view.read_with(h.cx, |v, _| {
        assert!(
            v.upload_sessions().unwrap().list().unwrap().is_empty(),
            "ack clears the record"
        );
    });
    let _ = std::fs::remove_file(&file);
}

#[gpui::test]
fn account_switch_invalidates_pending_uploads(cx: &mut TestAppContext) {
    let mut h = setup(cx);
    h.cx.update(|_, cx| {
        h.view.update(cx, |v, cx| {
            let cmds = v.state.attach_file_path(
                "buyuk.txt",
                std::path::PathBuf::from("/tmp/buyuk.txt"),
                20_000_000,
                5.0,
            );
            v.dispatch(cmds, cx);
        })
    });
    h.drain();
    h.view.read_with(h.cx, |v, _| {
        assert_eq!(v.state.pending_uploads.len(), 1, "u1's upload is pending")
    });

    // Signing in as a different account resets the state: u1's pending upload must not
    // be resumable (or retryable) under u2.
    let u2: User =
        serde_json::from_value(json!({"_id": "u2", "username": "iki", "displayName": "İki"}))
            .unwrap();
    h.feed(NetEvent::LoggedIn { user: u2 });
    let ack = h
        .view
        .read_with(h.cx, |v, _| v.state.pending_uploads.keys().next().cloned());
    assert!(ack.is_none(), "pending uploads do not cross accounts");
    h.view
        .read_with(h.cx, |v, _| assert!(v.state.pending_uploads.is_empty()));
}

#[gpui::test]
fn accessibility_tree_reflects_state_and_maps_actions(cx: &mut TestAppContext) {
    let mut h = setup(cx);
    let voice_channel = |id: &str, name: &str| {
        serde_json::from_value(
            json!({ "_id": id, "serverId": "s1", "name": name, "type": "voice" }),
        )
        .unwrap()
    };
    let query = h.view.update(h.cx, |v, _| v.state.reload_servers());
    h.feed(servers_reply(&[query], vec![server("s1"), server("s2")]));
    h.feed(NetEvent::AccessChanged(
        bridge_gpui_client::state::AccessChange::PermissionsChanged {
            server_id: "s1".into(),
        },
    ));
    let refresh = h.drain();
    h.feed(channels_reply(
        &refresh,
        "s1",
        vec![
            channel("c1", "genel"),
            channel("c2", "oyun"),
            voice_channel("v1", "Sohbet"),
            voice_channel("v2", "Toplantı"),
        ],
    ));
    assert_eq!(
        h.drain(),
        vec![
            Command::LoadHistory {
                channel_id: "c1".into(),
                cursor: None
            },
            // They may have changed.
            Command::Social(SocialCmd::Permissions {
                server_id: "s1".into()
            }),
        ]
    );
    let view = h.view.clone();
    h.cx.update(|_, cx| {
        view.update(cx, |v, cx| {
            let commands = v.state.join_voice("v2");
            v.dispatch(commands, cx);
        })
    });
    assert!(
        matches!(&h.drain()[..], [Command::JoinVoice { channel_id, .. }] if channel_id == "v2")
    );
    h.feed(NetEvent::History {
        channel_id: "c1".into(),
        page: MessagePage {
            messages: vec![msg("m1", "c1", 1.0, "Günaydın")],
            has_more: false,
            next_cursor: None,
            prev_cursor: None,
        },
        older: false,
    });
    h.cx.simulate_input("taslak");
    let tree = h.cx.update(|w, cx| a11y::build_tree(view.read(cx), w, cx));
    let node = |id| {
        tree.nodes
            .iter()
            .find(|(n, _)| *n == id)
            .map(|(_, n)| n.clone())
            .unwrap()
    };
    assert_eq!(node(a11y::ROOT).label().unwrap(), "Bridge — #genel");
    for (id, label, options) in [
        (
            a11y::SERVERS,
            "Sunucular",
            [("Sunucu s1", true), ("Sunucu s2", false)],
        ),
        (
            a11y::CHANNELS,
            "Kanallar",
            [("#genel", true), ("#oyun", false)],
        ),
        (
            a11y::VOICE_CHANNELS,
            "Sesli Kanallar",
            [("🔊 Sohbet", false), ("🔊 Toplantı", true)],
        ),
    ] {
        let list = node(id);
        assert_eq!(list.role(), Role::ListBox);
        assert_eq!(list.label(), Some(label));
        assert!(!list.is_multiselectable());
        assert_eq!(list.children().len(), options.len());
        for (index, (child_id, (name, selected))) in list.children().iter().zip(options).enumerate()
        {
            let item = node(*child_id);
            assert_eq!(item.role(), Role::ListBoxOption);
            assert_eq!(item.label(), Some(name));
            assert_eq!(item.is_selected(), Some(selected));
            assert_eq!(item.position_in_set(), Some(index));
            assert!(item.supports_action(Action::Click));
        }
    }
    assert_eq!(node(a11y::MESSAGES).role(), Role::List);
    let m1 = node(gpui::accessibility::accesskit::NodeId(a11y::message_id(0)));
    assert_eq!(m1.role(), Role::ListItem);
    assert_eq!(m1.label().unwrap(), "Ayşe: Günaydın");
    assert!(m1.supports_action(Action::ScrollIntoView));
    assert_eq!(node(a11y::COMPOSER).value().unwrap(), "taslak");
    assert_eq!(node(a11y::STATUS).role(), Role::Status);
    assert_eq!(tree.focus, a11y::COMPOSER);

    // A screen reader activating the second channel item selects that channel.
    let req = ActionRequest {
        action: Action::Click,
        target_tree: TreeId::ROOT,
        target_node: gpui::accessibility::accesskit::NodeId(a11y::channel_id(1)),
        data: None,
    };
    let intent = h.view.read_with(h.cx, |v, _| a11y::interpret(&req, v));
    assert!(matches!(intent, a11y::Intent::SelectChannel(ref id) if id == "c2"));

    let mut scroll = ActionRequest {
        action: Action::ScrollIntoView,
        target_tree: TreeId::ROOT,
        target_node: gpui::accessibility::accesskit::NodeId(a11y::message_id(0)),
        data: None,
    };
    let intent = h.view.read_with(h.cx, |v, _| a11y::interpret(&scroll, v));
    assert!(matches!(intent, a11y::Intent::ScrollToMessage(0)));
    scroll.target_node = gpui::accessibility::accesskit::NodeId(a11y::message_id(1));
    let intent = h.view.read_with(h.cx, |v, _| a11y::interpret(&scroll, v));
    assert!(matches!(intent, a11y::Intent::None));
}

#[gpui::test]
fn home_in_message_list_pages_older_history_through_prev_cursor(cx: &mut TestAppContext) {
    let mut h = setup(cx);
    let seed = |n: usize| msg(&format!("s{n:03}"), "c1", n as f64, &format!("seed {n:03}"));
    // Newest page: seeds 10..60, more history exists before it.
    let newest = MessagePage {
        messages: (10..60).map(seed).collect(),
        has_more: true,
        next_cursor: None,
        prev_cursor: Some(json!("before-s010")),
    };
    h.feed(NetEvent::History {
        channel_id: "c1".into(),
        page: newest,
        older: false,
    });
    h.drain();
    h.view
        .read_with(h.cx, |v, _| assert_eq!(v.list_state.item_count(), 50));
    h.cx.simulate_keystrokes("tab tab"); // composer -> channel list -> message list
    h.cx.simulate_keystrokes("home");
    assert_eq!(
        h.drain(),
        vec![Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: Some("before-s010".into())
        }]
    );
    // Older page (the oldest 10); the server says nothing older remains.
    let older = MessagePage {
        messages: (0..10).map(seed).collect(),
        has_more: false,
        next_cursor: Some(json!("after-s009")),
        prev_cursor: Some(json!("before-s000")),
    };
    h.feed(NetEvent::History {
        channel_id: "c1".into(),
        page: older,
        older: true,
    });
    h.view.read_with(h.cx, |v, _| {
        assert_eq!(
            v.list_state.item_count(),
            60,
            "older page spliced in front, nothing dropped"
        );
        let rows = &v.state.current_log().unwrap().rows;
        assert_eq!(rows.first().unwrap().content, "seed 000");
        assert_eq!(rows.last().unwrap().content, "seed 059");
        assert!(rows.windows(2).all(|w| w[0].created_at <= w[1].created_at));
    });
    h.cx.simulate_keystrokes("home");
    assert!(
        h.drain().is_empty(),
        "history exhausted: no further request"
    );
}

/// Stands in for the OS credential store across a simulated restart: keys outlive the view,
/// and the provider reports itself durable (the real binding is covered by durable_drafts.rs).
struct PersistentTestKeys(MemoryKeyProvider);

impl KeyProvider for PersistentTestKeys {
    fn kind(&self) -> &str {
        "test-persistent"
    }
    fn durable(&self) -> bool {
        true
    }
    fn get_existing(&self, user_id: &str) -> bridge_core::Result<Option<Arc<LocalKey>>> {
        self.0.get_existing(user_id)
    }
    fn get_or_create(&self, user_id: &str) -> bridge_core::Result<Arc<LocalKey>> {
        self.0.get_or_create(user_id)
    }
    fn delete(&self, user_id: &str) -> bridge_core::Result<()> {
        self.0.delete(user_id)
    }
}

#[gpui::test]
fn typed_draft_is_restored_after_an_app_restart(cx: &mut TestAppContext) {
    let dir = std::env::temp_dir().join(format!("bridge-gpui-ui-restart-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let keys: Arc<dyn KeyProvider> = Arc::new(PersistentTestKeys(MemoryKeyProvider::new()));
    let opener = |keys: Arc<dyn KeyProvider>, path: std::path::PathBuf| -> DraftOpener {
        Arc::new(move |user: &str| Some(Drafts::durable_with(user, &path, keys.clone()).unwrap()))
    };
    let path = dir.join("drafts.sqlite");
    {
        let mut h = setup_with(cx, Some(opener(keys.clone(), path.clone())));
        // Typed only: no channel switch and no explicit save before the "restart".
        h.cx.simulate_input("yeniden başlatmada kalan taslak ğüş 👍");
        h.view.read_with(h.cx, |v, _| {
            assert!(v.drafts.as_ref().unwrap().is_durable())
        });
        let _ = h.drain();
    }
    let bytes = std::fs::read(&path).unwrap();
    assert!(
        !bytes.windows("taslak".len()).any(|w| w == b"taslak"),
        "plaintext draft in the database"
    );
    let mut h = setup_with(cx, Some(opener(keys, path)));
    assert_eq!(
        h.composer_text(),
        "yeniden başlatmada kalan taslak ğüş 👍",
        "restored for the startup channel"
    );
    h.cx.simulate_keystrokes("enter");
    assert!(h.drain().iter().any(|c| matches!(c, Command::Send { .. })));
    assert_eq!(h.composer_text(), "");
    h.view.read_with(h.cx, |v, _| {
        assert_eq!(
            v.drafts
                .as_ref()
                .unwrap()
                .load("s1", "c1", ui::now_ms())
                .unwrap(),
            None,
            "sent draft cleared"
        );
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui::test]
fn voice_shortcuts_toggle_mute_deafen_and_push_to_talk_with_f8(cx: &mut TestAppContext) {
    use bridge_gpui_client::state::{VoicePhase, VoicePrefs, VoiceUi};
    let mut h = setup(cx);
    h.cx.simulate_keystrokes("ctrl-shift-m");
    assert_eq!(
        h.drain(),
        vec![Command::VoicePrefs(VoicePrefs {
            muted: true,
            ..VoicePrefs::default()
        })]
    );
    h.cx.simulate_keystrokes("ctrl-shift-d");
    assert_eq!(
        h.drain(),
        vec![Command::VoicePrefs(VoicePrefs {
            muted: true,
            deafened: true,
            ..VoicePrefs::default()
        })]
    );
    h.cx.simulate_keystrokes("f8");
    assert_eq!(h.drain(), vec![], "F8 does nothing with an open microphone");
    h.cx.simulate_keystrokes("ctrl-shift-t");
    assert_eq!(
        h.drain(),
        vec![
            Command::VoicePrefs(VoicePrefs {
                muted: true,
                deafened: true,
                push_to_talk: true,
                ..VoicePrefs::default()
            }),
            Command::TalkKey(false),
        ]
    );
    h.cx.simulate_keystrokes("f8");
    assert!(
        h.drain().is_empty(),
        "PTT while disconnected never arms a later call"
    );
    let voice: Channel =
        serde_json::from_value(json!({"_id":"v1","serverId":"s1","name":"Ses","type":"voice"}))
            .unwrap();
    h.feed(NetEvent::AccessChanged(
        bridge_gpui_client::state::AccessChange::PermissionsChanged {
            server_id: "s1".into(),
        },
    ));
    let refresh = h.drain();
    h.feed(channels_reply(
        &refresh,
        "s1",
        vec![channel("c1", "genel"), voice],
    ));
    assert_eq!(
        h.drain(),
        vec![
            Command::LoadHistory {
                channel_id: "c1".into(),
                cursor: None
            },
            // They may have changed.
            Command::Social(SocialCmd::Permissions {
                server_id: "s1".into()
            }),
        ]
    );
    h.view.update(h.cx, |view, cx| {
        let commands = view.state.join_voice("v1");
        view.dispatch(commands, cx);
    });
    let commands = h.drain();
    let [Command::JoinVoice { attempt, .. }] = commands.as_slice() else {
        panic!("{commands:?}")
    };
    h.feed(NetEvent::Voice {
        attempt: *attempt,
        status: VoiceUi {
            channel_id: "v1".into(),
            phase: VoicePhase::Connected,
            sent_frames: 0,
            peers: 0,
            received_rtp: 0,
            lost_rtp: 0,
        },
    });
    assert!(matches!(
        h.drain().as_slice(),
        [Command::LoadVoiceActivity { .. }]
    ));
    h.cx.simulate_keystrokes("ctrl-alt-f8");
    assert!(
        h.drain().is_empty(),
        "modified chord does not trigger the local F8 action"
    );
    h.cx.simulate_keystrokes("f8");
    assert_eq!(h.drain(), vec![Command::TalkKey(true)], "press");
    h.cx.simulate_event(gpui::KeyUpEvent {
        keystroke: gpui::Keystroke::parse("f8").unwrap(),
    });
    assert_eq!(h.drain(), vec![Command::TalkKey(false)], "release");

    h.cx.update(|window, _| window.activate_window());
    h.cx.run_until_parked();
    h.cx.simulate_keystrokes("f8");
    assert_eq!(h.drain(), vec![Command::TalkKey(true)]);
    h.cx.deactivate_window();
    assert_eq!(
        h.drain(),
        vec![Command::TalkKey(false)],
        "focus loss releases without a key-up"
    );
    assert_eq!(h.composer_text(), "", "F8 types nothing into the composer");
}

#[gpui::test]
fn chess_board_routes_keyboard_moves_and_exposes_the_current_seat_to_accesskit(
    cx: &mut TestAppContext,
) {
    use bridge_gpui_client::{
        a11y::{ChessControl, Intent},
        i18n::{self, Msg},
        state::{AccessChange, ChessEvent, ChessState, VoicePhase, VoiceUi},
    };

    let mut h = setup(cx);
    let voice = serde_json::from_value(json!({
        "_id": "v1", "serverId": "s1", "name": "Ses", "type": "voice"
    }))
    .unwrap();
    h.feed(NetEvent::AccessChanged(AccessChange::PermissionsChanged {
        server_id: "s1".into(),
    }));
    let refresh = h.drain();
    h.feed(channels_reply(
        &refresh,
        "s1",
        vec![channel("c1", "genel"), voice],
    ));
    assert_eq!(
        h.drain(),
        vec![
            Command::LoadHistory {
                channel_id: "c1".into(),
                cursor: None
            },
            // They may have changed.
            Command::Social(SocialCmd::Permissions {
                server_id: "s1".into()
            }),
        ]
    );
    h.view.update(h.cx, |view, cx| {
        let commands = view.state.join_voice("v1");
        view.dispatch(commands, cx);
    });
    let commands = h.drain();
    let [Command::JoinVoice { attempt, .. }] = commands.as_slice() else {
        panic!("{commands:?}")
    };
    let attempt = *attempt;
    h.feed(NetEvent::Voice {
        attempt,
        status: VoiceUi {
            channel_id: "v1".into(),
            phase: VoicePhase::Connected,
            sent_frames: 0,
            peers: 0,
            received_rtp: 0,
            lost_rtp: 0,
        },
    });
    assert!(matches!(
        h.drain().as_slice(),
        [Command::LoadVoiceActivity { .. }]
    ));

    // The room offers it among its activities; `presses` does the same with the keyboard.
    for key in ["room-activities", "activity-chess"] {
        let there = h
            .view
            .update_in(h.cx, |v, window, cx| v.press_named(key, window, cx));
        assert!(there, "{key}");
        h.cx.run_until_parked();
    }
    assert_eq!(
        h.drain(),
        vec![Command::ChessStart {
            channel_id: "v1".into()
        }]
    );
    h.feed(NetEvent::Chess {
        attempt,
        channel_id: "v1".into(),
        session_id: None,
        event: ChessEvent::ActivityStarted {
            activity_id: "chess".into(),
            session_id: "match".into(),
            host_user_id: "u1".into(),
        },
    });
    assert_eq!(
        h.drain(),
        vec![Command::ChessJoin {
            channel_id: "v1".into(),
            session_id: "match".into()
        }]
    );
    let mut board = vec![vec![None::<&str>; 8]; 8];
    board[0][4] = Some("bK");
    board[6][4] = Some("wP");
    board[7][4] = Some("wK");
    let position = ChessState::from_json(&json!({
        "board": board, "turn": "w", "whiteUserId": "u1", "blackUserId": "u2"
    }))
    .unwrap();
    h.feed(NetEvent::Chess {
        attempt,
        channel_id: "v1".into(),
        session_id: Some("match".into()),
        event: ChessEvent::Joined {
            color: Some("w".into()),
            state: position.clone(),
        },
    });
    let view = h.view.clone();
    h.cx.simulate_keystrokes("escape tab tab tab");
    let focus =
        h.cx.update(|window, cx| a11y::build_tree(view.read(cx), window, cx).focus);
    assert_eq!(
        focus,
        a11y::chess_square_id(56),
        "Tab reaches the Chess grid"
    );
    h.cx.simulate_keystrokes("up right right right right");
    let e2 = a11y::chess_square_id(52);
    let focus =
        h.cx.update(|window, cx| a11y::build_tree(view.read(cx), window, cx).focus);
    assert_eq!(focus, e2, "Arrow keys move the Chess grid cursor to e2");
    h.cx.simulate_keystrokes("enter");
    assert!(h.drain().is_empty(), "piece selection produces no command");
    let tree =
        h.cx.update(|window, cx| a11y::build_tree(view.read(cx), window, cx));
    let node = |key| &tree.nodes.iter().find(|(id, _)| *id == key).unwrap().1;
    assert!(node(a11y::ROOT).children().contains(&a11y::CHESS_BOARD));
    assert!(node(a11y::ROOT).children().contains(&a11y::CHESS_STATUS));
    assert_eq!(node(a11y::CHESS_BOARD).role(), Role::Grid);
    assert_eq!(node(e2).role(), Role::GridCell);
    assert!(node(e2).label().unwrap().contains("e2"));
    assert_eq!(node(e2).is_selected(), Some(true));
    assert_eq!(tree.focus, e2);
    assert_eq!(
        node(a11y::chess_control_id(ChessControl::Resign)).label(),
        Some(i18n::text(i18n::locale(), Msg::ChessResign))
    );

    h.cx.simulate_keystrokes("up up enter");
    assert_eq!(
        h.drain(),
        vec![Command::ChessMove {
            channel_id: "v1".into(),
            session_id: "match".into(),
            from: "e2".into(),
            to: "e4".into(),
            promote_to: None,
        }]
    );
    assert_eq!(h.composer_text(), "");

    let mut spectator_position = position;
    spectator_position.white_user_id = Some("other".into());
    h.feed(NetEvent::Chess {
        attempt,
        channel_id: "v1".into(),
        session_id: Some("match".into()),
        event: ChessEvent::State {
            color: None,
            state: spectator_position,
        },
    });
    let request = |action, target_node| ActionRequest {
        action,
        target_tree: TreeId::ROOT,
        target_node,
        data: None,
    };
    h.view.read_with(h.cx, |view, _| {
        assert!(matches!(
            a11y::interpret(&request(Action::Focus, e2), view),
            Intent::FocusChessSquare(52)
        ));
        assert!(matches!(
            a11y::interpret(&request(Action::Click, e2), view),
            Intent::None
        ));
        assert!(matches!(
            a11y::interpret(
                &request(Action::Click, a11y::chess_control_id(ChessControl::Resign)),
                view
            ),
            Intent::None
        ));
    });
    h.cx.simulate_keystrokes("down down enter");
    assert!(
        h.drain().is_empty(),
        "the spectator can inspect the board without moving"
    );
    h.feed(NetEvent::Chess {
        attempt,
        channel_id: "v1".into(),
        session_id: None,
        event: ChessEvent::ActivityEnded {
            session_id: "match".into(),
        },
    });
    h.cx.simulate_input("a");
    assert_eq!(
        h.composer_text(),
        "a",
        "ending the focused game restores keyboard input to the composer"
    );
}

#[gpui::test]
fn sign_in_form_and_two_factor_step_drive_the_backend(cx: &mut TestAppContext) {
    cx.update(ui::bind_keys);
    let (ui_link, peer) = link();
    let commands = ui_link.commands.clone();
    let (view, cx) = cx.add_window_view(move |window, cx| ClientView::new(commands, window, cx));
    let weak = view.downgrade();
    cx.update(|_, cx| spawn_event_pump(weak, ui_link.events, cx));
    cx.run_until_parked();
    let mut h = Harness { view, peer, cx };
    h.feed(NetEvent::SignInNeeded);

    // The username field takes the keyboard; Enter moves to the (masked) password field.
    h.cx.simulate_input("ben");
    h.cx.simulate_keystrokes("enter");
    h.cx.simulate_input("gizli parola");
    h.view.read_with(h.cx, |v, cx| {
        let pw = v.sign_in_password.read(cx);
        assert!(pw.is_masked());
        assert!(!pw.display_text().contains("gizli"), "drawn masked");
        assert_eq!(v.composer.read(cx).text(), "", "the composer got nothing");
    });
    h.cx.simulate_keystrokes("enter");
    assert_eq!(
        h.drain(),
        vec![Command::SignIn {
            username: "ben".into(),
            password: Secret::new("gizli parola"),
        }]
    );
    h.view.read_with(h.cx, |v, cx| {
        assert_eq!(v.sign_in_password.read(cx).text(), "", "cleared once sent");
        assert_eq!(v.sign_in_user.read(cx).text(), "ben");
        assert_eq!(v.state.sign_in, SignIn::Pending);
    });

    // Second factor: a rejected code keeps the step; the next code goes to the same challenge.
    h.feed(NetEvent::TwoFactorNeeded);
    h.cx.simulate_input("123456");
    h.cx.simulate_keystrokes("enter");
    assert_eq!(
        h.drain(),
        vec![Command::TwoFactorCode {
            code: Secret::new("123456")
        }]
    );
    h.feed(NetEvent::TwoFactorRejected("Invalid 2FA code".into()));
    h.cx.simulate_input("654321");
    h.cx.simulate_keystrokes("enter");
    assert_eq!(
        h.drain(),
        vec![Command::TwoFactorCode {
            code: Secret::new("654321")
        }]
    );

    // Signed in: the main window takes over and loads the servers.
    let me: User =
        serde_json::from_value(json!({"_id": "u1", "username": "ben", "displayName": "Ben"}))
            .unwrap();
    h.feed(NetEvent::LoggedIn { user: me });
    let cmds = h.drain();
    assert!(
        matches!(cmds.as_slice(), [Command::LoadServers { .. }]),
        "{cmds:?}"
    );
    h.view.read_with(h.cx, |v, cx| {
        assert_eq!(v.state.sign_in, SignIn::SignedIn);
        assert_eq!(v.sign_in_code.read(cx).text(), "");
    });
}

mod forms {
    use super::*;
    use bridge_gpui_client::{
        forms::{self, Button, Field},
        messaging::{Cmd as MsgCmd, Event as MsgEvent, report::Reason},
        moderation::{Cmd, StepUpPrompt},
    };
    use gpui::accessibility::accesskit::{
        ActionData, ActionRequest, Node, NodeId, Toggled, TreeId, TreeUpdate,
    };

    #[gpui::test]
    fn a_message_is_reported_with_the_keyboard_or_a_screen_reader(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        h.feed(NetEvent::Message(msg("m1", "c1", 1.0, "kötü söz")));
        h.drain();
        let open = |h: &mut Harness| {
            h.view.update(h.cx, |v, cx| {
                assert!(v.state.begin_report("m1", false));
                cx.notify();
            });
            h.cx.run_until_parked();
        };
        open(&mut h);
        let first = Button::ReasonSpam.id();
        assert_eq!(h.tree().focus, first, "ready to choose");
        let node = h.form_node(first);
        assert_eq!(node.role(), Role::RadioButton);
        assert_eq!(node.toggled(), Some(Toggled::True));
        assert!(node.bounds().is_some());
        assert!(h.form_node(forms::FORM).label().unwrap().contains("Ayşe"));

        h.cx.simulate_keystrokes("tab tab enter");
        h.cx.simulate_event(gpui::KeyUpEvent {
            keystroke: gpui::Keystroke::parse("enter").unwrap(),
        });
        let hate = h.form_node(Button::ReasonHate.id());
        assert_eq!(hate.toggled(), Some(Toggled::True));
        assert_eq!(h.form_node(first).toggled(), Some(Toggled::False));
        let detail = Field::ReportDetail.id();
        assert!(h.assist(detail, Action::SetValue, Some("üç kez")));
        assert!(h.assist(Button::SendReport.id(), Action::Focus, None));
        assert!(h.assist(Button::SendReport.id(), Action::Click, None));
        assert!(matches!(
            &h.drain()[..],
            [Command::Messaging(MsgCmd::Report { message_id, reason: Reason::Hate, detail, .. })]
                if message_id == "m1" && detail == "üç kez"
        ));
        // Nothing to press twice, and the keyboard is on what is left.
        assert!(!h.assist(Button::SendReport.id(), Action::Click, None));
        assert_eq!(h.tree().focus, Button::CancelReport.id());

        let failed = MsgEvent::ReportFailed {
            message_id: "m1".into(),
            refused: false,
        };
        h.feed(NetEvent::Messaging(failed));
        assert!(h.form_node(forms::ERROR).label().is_some());
        assert_eq!(h.form_node(detail).value(), Some("üç kez"), "kept");
        assert!(h.assist(Button::SendReport.id(), Action::Click, None));
        let sent = MsgEvent::Reported {
            message_id: "m1".into(),
            created: true,
        };
        h.feed(NetEvent::Messaging(sent));
        assert!(!h.form_node(a11y::ROOT).children().contains(&forms::FORM));
        assert_eq!(h.tree().focus, a11y::COMPOSER, "typing works again");

        open(&mut h);
        h.cx.simulate_keystrokes("escape");
        assert!(!h.form_node(a11y::ROOT).children().contains(&forms::FORM));
        assert_eq!(h.tree().focus, a11y::COMPOSER);
    }

    impl Harness<'_> {
        fn tree(&mut self) -> TreeUpdate {
            let view = self.view.clone();
            self.cx
                .update(|w, cx| a11y::build_tree(view.read(cx), w, cx))
        }

        fn form_node(&mut self, id: NodeId) -> Node {
            let tree = self.tree();
            let node = tree.nodes.into_iter().find(|(n, _)| *n == id);
            node.unwrap_or_else(|| panic!("no node {id:?}")).1
        }

        /// As a screen reader or a password manager does it.
        fn assist(&mut self, id: NodeId, action: Action, value: Option<&str>) -> bool {
            let request = ActionRequest {
                action,
                target_tree: TreeId::ROOT,
                target_node: id,
                data: value.map(|v| ActionData::Value(v.into())),
            };
            let view = self.view.clone();
            let done = self.cx.update(|window, cx| {
                view.update(cx, |v, cx| match a11y::interpret(&request, v) {
                    a11y::Intent::Form(intent) => {
                        v.form_intent(intent, window, cx);
                        true
                    }
                    a11y::Intent::None => false,
                    _ => panic!("not a form's"),
                })
            });
            self.cx.run_until_parked();
            done
        }
    }

    fn signed_out(cx: &mut TestAppContext) -> Harness<'_> {
        cx.update(ui::bind_keys);
        let (ui_link, peer) = link();
        let commands = ui_link.commands.clone();
        let (view, cx) =
            cx.add_window_view(move |window, cx| ClientView::new(commands, window, cx));
        let weak = view.downgrade();
        cx.update(|_, cx| spawn_event_pump(weak, ui_link.events, cx));
        cx.run_until_parked();
        Harness { view, peer, cx }
    }

    #[gpui::test]
    fn signing_in_works_through_the_accessibility_tree_alone(cx: &mut TestAppContext) {
        let mut h = signed_out(cx);
        // The form, and the buttons for language and theme, each with a name.
        let shown = h.form_node(a11y::ROOT).children().to_vec();
        assert_eq!(shown[0], forms::FORM);
        for id in &shown[1..] {
            let button = h.form_node(*id);
            assert_eq!(button.role(), Role::Button);
            assert!(button.label().is_some_and(|l| !l.is_empty()));
        }
        let waiting = h.tree();
        assert_eq!(waiting.focus, a11y::ROOT);
        h.feed(NetEvent::SignInNeeded);

        assert_eq!(h.form_node(forms::FORM).label(), Some("Giriş Yap"));
        assert_eq!(h.tree().focus, Field::User.id(), "ready to type");
        assert_eq!(h.form_node(Field::User.id()).label(), Some("Kullanıcı Adı"));
        for id in [Field::User.id(), Field::Password.id(), Button::SignIn.id()] {
            assert!(h.form_node(id).bounds().is_some(), "{id:?} has a place");
        }
        // Nothing that is not on screen is offered or does anything.
        let tree = h.tree();
        assert!(!tree.nodes.iter().any(|(id, _)| *id == a11y::COMPOSER));
        assert!(!h.assist(a11y::COMPOSER, Action::SetValue, Some("x")));
        assert!(!h.assist(Button::Verify.id(), Action::Click, None));

        assert!(h.assist(Field::User.id(), Action::SetValue, Some("ben")));
        assert!(h.assist(Field::Password.id(), Action::SetValue, Some("gizli parola")));
        assert_eq!(h.form_node(Field::User.id()).value(), Some("ben"));
        let password = h.form_node(Field::Password.id());
        assert_eq!(password.role(), Role::PasswordInput);
        assert_eq!(password.value(), None);
        assert!(!format!("{:?}", h.tree()).contains("gizli"));
        assert!(h.assist(Button::SignIn.id(), Action::Click, None));
        assert_eq!(
            h.drain(),
            [Command::SignIn {
                username: "ben".into(),
                password: Secret::new("gizli parola"),
            }]
        );

        h.feed(NetEvent::TwoFactorNeeded);
        assert_eq!(h.tree().focus, Field::Code.id());
        assert_eq!(h.form_node(forms::ERROR).label(), None);
        assert!(h.assist(Field::Code.id(), Action::SetValue, Some("123456")));
        assert!(h.assist(Button::Verify.id(), Action::Click, None));
        let code = Secret::new("123456");
        assert_eq!(h.drain(), [Command::TwoFactorCode { code }]);
        h.feed(NetEvent::TwoFactorRejected("Invalid 2FA code".into()));
        let error = h.form_node(forms::ERROR);
        assert_eq!(error.role(), Role::Alert);
        assert!(error.label().is_some_and(|l| l.contains("Invalid 2FA")));
    }

    #[gpui::test]
    fn the_sign_in_form_is_usable_with_the_keyboard(cx: &mut TestAppContext) {
        let mut h = signed_out(cx);
        h.feed(NetEvent::SignInNeeded);
        for id in [Field::Password.id(), Button::SignIn.id()] {
            h.cx.simulate_keystrokes("tab");
            assert_eq!(h.tree().focus, id);
        }
        // Then every other button once, and round to the first field.
        let others = h.form_node(a11y::ROOT).children()[1..].to_vec();
        let mut reached = vec![];
        for _ in &others {
            h.cx.simulate_keystrokes("tab");
            reached.push(h.tree().focus);
        }
        assert_eq!(reached, others);
        h.cx.simulate_keystrokes("tab");
        assert_eq!(h.tree().focus, Field::User.id());
        h.cx.simulate_input("ben");
        h.cx.simulate_keystrokes("tab");
        h.cx.simulate_input("parola");
        h.cx.simulate_keystrokes("tab enter");
        h.cx.simulate_event(gpui::KeyUpEvent {
            keystroke: gpui::Keystroke::parse("enter").unwrap(),
        });
        assert!(matches!(&h.drain()[..], [Command::SignIn { username, .. }] if username == "ben"));
    }

    /// Whatever the window and the theme, nothing of the sign-in screen is drawn past the window's sides, and the
    /// fields and the button to sign in are in it from top to bottom (D21-01-14, D22-02-01, D22-02-04, D23-01-02,
    /// D23-03-02, D23-07-02, D29-03-02): from a small window to one of 8K, in each of the nine themes, chosen as a
    /// person chooses them, by name, on the screen itself. The test window draws at a scale of 2, as a HiDPI screen.
    #[gpui::test]
    fn the_sign_in_screen_fits_every_window_in_every_theme(cx: &mut TestAppContext) {
        use bridge_gpui_client::{
            i18n::{self, Msg},
            theme::Theme,
        };
        let mut h = signed_out(cx);
        h.feed(NetEvent::SignInNeeded);
        let sizes = [
            (420., 560.),
            (800., 600.),
            (1280., 800.),
            (600., 1000.),
            (3440., 1440.),
            (3840., 2160.),
            (7680., 4320.),
        ];
        let press = |h: &mut Harness, label: &str| {
            let tree = h.tree();
            let found = tree.nodes.iter().find(|(_, n)| {
                n.role() == Role::Button && n.label().is_some_and(|l| l.starts_with(label))
            });
            let id = found.map(|(id, _)| *id);
            let id = id.unwrap_or_else(|| panic!("no button {label:?}"));
            let request = ActionRequest {
                action: Action::Click,
                target_tree: TreeId::ROOT,
                target_node: id,
                data: None,
            };
            let view = h.view.clone();
            h.cx.update(|window, cx| view.update(cx, |v, cx| v.handle_a11y(request, window, cx)));
            h.cx.run_until_parked();
        };
        for (theme, _, name) in Theme::ALL {
            press(&mut h, &format!("{}: ", i18n::t(Msg::Theme)));
            press(&mut h, i18n::t(name));
            let worn = h.view.read_with(h.cx, |v, _| v.state.looks.edited().theme);
            assert_eq!(worn, Some(theme), "{name:?} is worn");
            // The list of themes is closed again, as a person leaves it.
            press(&mut h, &format!("{}: ", i18n::t(Msg::Theme)));
            for (wide, high) in sizes {
                h.cx.simulate_resize(gpui::size(gpui::px(wide), gpui::px(high)));
                h.cx.run_until_parked();
                let tree = h.tree();
                let mut drawn = 0;
                for (id, node) in &tree.nodes {
                    let Some(b) = node.bounds() else { continue };
                    drawn += 1;
                    assert!(
                        b.x0 >= -0.5 && b.x1 <= f64::from(wide) + 0.5,
                        "{theme:?} at {wide}x{high}: {:?} ({id:?}) runs from {} to {}",
                        node.label(),
                        b.x0,
                        b.x1
                    );
                }
                assert!(drawn > 3, "{theme:?} at {wide}x{high}: the screen is drawn");
                for id in [Field::User.id(), Field::Password.id(), Button::SignIn.id()] {
                    let b = h.form_node(id).bounds().expect("drawn");
                    assert!(
                        b.y0 >= -0.5 && b.y1 <= f64::from(high) + 0.5 && b.x1 - b.x0 > 40.,
                        "{theme:?} at {wide}x{high}: {id:?} at {b:?} is not wholly in the window"
                    );
                }
            }
        }
    }

    /// Signed in, every panel, those of the settings and of the account first, keeps within the window's sides,
    /// from a small window, a tall one and an ultrawide one to one of 8K (D22-02-01, D22-02-04, D23-03-03, D23-03-07, D23-03-08, D24-05-03, D29-03-02).
    #[gpui::test]
    fn every_panel_fits_every_window(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        let sizes = [
            (640., 480.),
            (900., 640.),
            (1280., 800.),
            (600., 1000.),
            (3440., 1440.),
            (3840., 2160.),
            (7680., 4320.),
        ];
        let panels = [
            Panel::Appearance,
            Panel::Security,
            Panel::Profile,
            Panel::NotificationPrefs,
            Panel::Portability,
            Panel::Center,
            Panel::Friends,
            Panel::Servers,
            Panel::Search,
            Panel::Notifications,
            Panel::Moderation,
            Panel::Roles,
            Panel::AutoMod,
            Panel::Community,
            Panel::Pins,
            Panel::Saved,
            Panel::Games,
            Panel::Pages,
            Panel::Polls,
            Panel::Later,
            Panel::Events,
            Panel::Groups,
            Panel::Stickers,
            Panel::Sounds,
            Panel::Bots,
            Panel::Marketplace,
            Panel::Appeals,
            Panel::Members,
            Panel::Sealed,
        ];
        for panel in panels {
            h.view.update(h.cx, |v, cx| v.toggle_panel(panel, cx));
            h.cx.run_until_parked();
            assert_eq!(
                h.view.read_with(h.cx, |v, _| v.state.active_panel),
                Some(panel)
            );
            for (wide, high) in sizes {
                h.cx.simulate_resize(gpui::size(gpui::px(wide), gpui::px(high)));
                h.cx.run_until_parked();
                let tree = h.tree();
                let mut drawn = 0;
                for (id, node) in &tree.nodes {
                    let Some(b) = node.bounds() else { continue };
                    drawn += 1;
                    assert!(
                        b.x0 >= -0.5 && b.x1 <= f64::from(wide) + 0.5,
                        "{panel:?} at {wide}x{high}: {:?} ({id:?}) runs from {} to {}",
                        node.label(),
                        b.x0,
                        b.x1
                    );
                }
                assert!(drawn > 3, "{panel:?} at {wide}x{high}: drawn");
            }
            h.view.update(h.cx, |v, cx| v.toggle_panel(panel, cx));
            h.cx.run_until_parked();
        }
    }

    /// Text made as small or as large as the look allows, 80 to 160 %, keeps every panel within the window's
    /// sides (D29-10-07), in a small window and a common one.
    #[gpui::test]
    fn text_from_80_to_160_percent_keeps_every_panel_within_the_window(cx: &mut TestAppContext) {
        use bridge_gpui_client::appearance::{Dial, dial};
        let mut h = setup(cx);
        let panels = [
            Panel::Appearance,
            Panel::Security,
            Panel::Profile,
            Panel::NotificationPrefs,
            Panel::Portability,
            Panel::Center,
            Panel::Friends,
            Panel::Servers,
            Panel::Search,
            Panel::Notifications,
            Panel::Moderation,
            Panel::Roles,
            Panel::AutoMod,
            Panel::Community,
            Panel::Pins,
            Panel::Saved,
            Panel::Games,
            Panel::Pages,
            Panel::Polls,
            Panel::Later,
            Panel::Events,
            Panel::Groups,
            Panel::Stickers,
            Panel::Sounds,
            Panel::Bots,
            Panel::Marketplace,
            Panel::Appeals,
            Panel::Members,
            Panel::Sealed,
        ];
        for size in [80., 160.] {
            h.view.update(h.cx, |v, cx| {
                v.state.change_look(|l| l.turn(Dial::TEXT, size));
                cx.notify();
            });
            h.cx.run_until_parked();
            assert_eq!(dial(Dial::TEXT), size, "the text is at {size} %");
            for panel in panels {
                h.view.update(h.cx, |v, cx| v.toggle_panel(panel, cx));
                h.cx.run_until_parked();
                for (wide, high) in [(640., 480.), (1280., 800.)] {
                    h.cx.simulate_resize(gpui::size(gpui::px(wide), gpui::px(high)));
                    h.cx.run_until_parked();
                    let tree = h.tree();
                    let at: std::collections::HashMap<_, _> =
                        tree.nodes.iter().map(|(id, n)| (*id, n)).collect();
                    for (id, node) in &tree.nodes {
                        let Some(b) = node.bounds() else { continue };
                        // Nor past the sides of what holds it: a word is not cut off at its box's edge.
                        for child in node.children() {
                            let Some(c) = at.get(child).and_then(|n| n.bounds()) else {
                                continue;
                            };
                            assert!(
                                c.x0 >= b.x0 - 0.5 && c.x1 <= b.x1 + 0.5,
                                "{panel:?} at {size} % in {wide}x{high}: {:?} runs from {} to {}, out of {:?} from {} to {}",
                                at[child].label(),
                                c.x0,
                                c.x1,
                                node.label(),
                                b.x0,
                                b.x1
                            );
                        }
                        assert!(
                            b.x0 >= -0.5 && b.x1 <= f64::from(wide) + 0.5,
                            "{panel:?} at {size} % in {wide}x{high}: {:?} ({id:?}) runs from {} to {}",
                            node.label(),
                            b.x0,
                            b.x1
                        );
                    }
                }
                h.view.update(h.cx, |v, cx| v.toggle_panel(panel, cx));
                h.cx.run_until_parked();
            }
        }
    }

    /// What a panel only says, its headings and lines, is in the tree too, where it is drawn, and words that a button
    /// already holds are not said twice (D10-34-03): the games panel, which has nothing to press when games are off,
    /// says so, and the encryption panel, opened in a channel, says under its heading that the server can read it.
    #[gpui::test]
    fn what_a_panel_only_says_is_read_too(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        let read = |h: &mut Harness, panel: Panel| {
            h.view.update(h.cx, |v, cx| v.toggle_panel(panel, cx));
            h.cx.run_until_parked();
            let tree = h.tree();
            let said: Vec<(Role, String)> = tree
                .nodes
                .iter()
                .filter(|(_, n)| matches!(n.role(), Role::Label | Role::Heading))
                .map(|(_, n)| (n.role(), n.label().unwrap_or_default().to_string()))
                .collect();
            let root = tree
                .nodes
                .iter()
                .find(|(id, _)| *id == a11y::ROOT)
                .unwrap()
                .1
                .clone();
            for (id, node) in &tree.nodes {
                if matches!(node.role(), Role::Label | Role::Heading) {
                    assert!(
                        root.children().contains(id),
                        "{:?} is reachable",
                        node.label()
                    );
                    assert!(node.bounds().is_some(), "{:?} has a place", node.label());
                }
            }
            let buttons: Vec<_> = tree
                .nodes
                .iter()
                .filter(|(_, n)| n.role() == Role::Button)
                .filter_map(|(_, n)| n.bounds())
                .collect();
            for (_, node) in &tree.nodes {
                let Some(b) = node.bounds().filter(|_| node.role() == Role::Label) else {
                    continue;
                };
                let inside = buttons
                    .iter()
                    .any(|o| b.x0 >= o.x0 && b.x1 <= o.x1 && b.y0 >= o.y0 && b.y1 <= o.y1);
                assert!(!inside, "{:?} is said by its button already", node.label());
            }
            h.view.update(h.cx, |v, cx| v.toggle_panel(panel, cx));
            h.cx.run_until_parked();
            said
        };
        let games = read(&mut h, Panel::Games);
        assert!(!games.is_empty(), "the games panel says nothing: {games:?}");
        let sealed = read(&mut h, Panel::Sealed);
        assert!(
            !sealed.is_empty(),
            "the encryption panel says nothing: {sealed:?}"
        );
        let roles =
            |said: &[(Role, String)], role: Role| said.iter().filter(|(r, _)| *r == role).count();
        assert!(
            roles(&sealed, Role::Heading) >= 1 && roles(&sealed, Role::Label) >= 1,
            "{sealed:?}"
        );
        assert!(
            sealed.iter().any(|(_, w)| w
                == bridge_gpui_client::i18n::t(bridge_gpui_client::i18n::Msg::SealedPlain)),
            "a channel is said not to be encrypted end to end: {sealed:?}"
        );
        // The groups of the look are headings, as they are drawn.
        let look = read(&mut h, Panel::Appearance);
        assert!(roles(&look, Role::Heading) >= 3, "{look:?}");
    }

    #[gpui::test]
    fn a_password_asked_again_is_part_of_the_tree(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        assert!(!h.assist(Button::StepUp.id(), Action::Click, None));
        h.view.update(h.cx, |v, cx| {
            let moderation = v.state.moderation.get_or_insert_default();
            moderation.step_up_prompt = Some(StepUpPrompt {
                code: false,
                action: "account.export".into(),
                scope: "sensitive-export".into(),
                busy: false,
                error: None,
                retry: None,
            });
            cx.notify();
        });
        h.cx.run_until_parked();
        let root = h.form_node(a11y::ROOT);
        assert!(
            root.children().contains(&forms::FORM) && root.children().contains(&a11y::COMPOSER)
        );
        let field = Field::StepUpPassword.id();
        assert_eq!(h.form_node(field).role(), Role::PasswordInput);
        assert!(h.assist(field, Action::Focus, None));
        assert_eq!(h.tree().focus, field);
        assert!(h.assist(Button::StepUp.id(), Action::Click, None));
        assert!(h.form_node(forms::ERROR).label().is_some(), "empty");
        assert!(h.assist(field, Action::SetValue, Some("gizli parola")));
        assert!(!format!("{:?}", h.tree()).contains("gizli"));
        assert!(h.assist(Button::StepUp.id(), Action::Click, None));
        assert!(matches!(
            &h.drain()[..],
            [Command::Moderation(Cmd::SubmitStepUp { password, .. })]
                if password == "gizli parola"
        ));
        assert!(!h.assist(Button::StepUp.id(), Action::Click, None), "busy");
        // With a second factor the password proves too little: its code is asked for instead.
        h.view.update(h.cx, |v, cx| {
            let moderation = v.state.moderation.as_mut().unwrap();
            let prompt = moderation.step_up_prompt.as_mut().unwrap();
            (prompt.busy, prompt.code) = (false, true);
            cx.notify();
        });
        h.cx.run_until_parked();
        assert!(h.assist(Field::ProofCode.id(), Action::SetValue, Some("123456")));
        assert!(h.assist(Button::StepUp.id(), Action::Click, None));
        assert!(matches!(
            &h.drain()[..],
            [Command::Moderation(Cmd::SubmitStepUp { password, code: true, .. })]
                if password == "123456"
        ));
        assert!(h.assist(Button::CancelStepUp.id(), Action::Click, None));
        assert!(!h.form_node(a11y::ROOT).children().contains(&forms::FORM));
    }
}

mod control {
    use super::*;
    use bridge_controller_pass::{GameInput, GameTarget, MouseButton as GameButton};
    use bridge_gpui_client::{
        control::{ControlCommand, ControlUi, HostUi, Pass, Person, STOP_KEY_LABEL, ViewerUi},
        control_ui,
        state::{Features, VoicePhase, VoiceUi},
    };
    use gpui::{Modifiers, MouseButton, Pixels, Point, point, px};

    fn person(id: &str, name: &str) -> Person {
        Person {
            id: id.into(),
            name: name.into(),
        }
    }
    fn pass() -> Pass {
        Pass {
            grant_id: "g1".into(),
            with: person("u2", "Ayşe"),
            code: Some("123456".into()),
            seconds_left: 42,
        }
    }
    fn game(name: &str) -> GameTarget {
        GameTarget {
            process_id: 7,
            process_started: "1".into(),
            executable_path: format!("/games/{name}"),
        }
    }

    impl Harness<'_> {
        /// In a voice room, with this Controller Pass state.
        fn control(&mut self, ui: ControlUi) -> u64 {
            // GPUI reports focus changes only in the active window.
            self.cx.update(|window, _| window.activate_window());
            let room: Channel = serde_json::from_value(
                json!({"_id": "v1", "serverId": "s1", "name": "ses", "type": "voice"}),
            )
            .unwrap();
            let join = self.view.update(self.cx, |v, _| {
                v.state.channels.get_mut("s1").unwrap().push(room);
                v.state.join_voice("v1")
            });
            let [Command::JoinVoice { attempt, .. }] = join[..] else {
                panic!("{join:?}")
            };
            self.feed(NetEvent::Voice {
                attempt,
                status: VoiceUi {
                    channel_id: "v1".into(),
                    phase: VoicePhase::Connected,
                    sent_frames: 0,
                    peers: 1,
                    received_rtp: 0,
                    lost_rtp: 0,
                },
            });
            self.feed(NetEvent::Features(Features {
                controller_pass: true,
                social_world: false,
            }));
            self.feed(NetEvent::Control {
                attempt: Some(attempt),
                ui,
            });
            self.drain();
            attempt
        }

        fn sent(&mut self) -> Vec<ControlCommand> {
            let control = |c| match c {
                Command::Control(c) => Some(c),
                _ => None,
            };
            self.drain().into_iter().filter_map(control).collect()
        }

        pub(super) fn node(
            &mut self,
            find: impl Fn(&gpui::accessibility::accesskit::Node) -> bool,
        ) -> u64 {
            let view = self.view.clone();
            let tree = self
                .cx
                .update(|w, cx| a11y::build_tree(view.read(cx), w, cx));
            let mut found = tree.nodes.iter().filter(|(_, n)| find(n));
            let id = found.next().expect("no such node").0.0;
            assert!(found.next().is_none(), "ambiguous");
            id
        }

        pub(super) fn centre(&mut self, id: u64) -> Point<Pixels> {
            let view = self.view.clone();
            let tree = self
                .cx
                .update(|w, cx| a11y::build_tree(view.read(cx), w, cx));
            let (_, node) = tree.nodes.iter().find(|(n, _)| n.0 == id).unwrap();
            let b = node.bounds().expect("drawn");
            point(
                px(((b.x0 + b.x1) / 2.) as f32),
                px(((b.y0 + b.y1) / 2.) as f32),
            )
        }

        pub(super) fn click(&mut self, label: &str) {
            let id = self.node(|n| n.role() == Role::Button && n.label() == Some(label));
            let at = self.centre(id);
            self.cx.simulate_click(at, Modifiers::default());
            self.cx.run_until_parked();
        }

        fn key_up(&mut self, key: &str) {
            self.cx.simulate_event(gpui::KeyUpEvent {
                keystroke: gpui::Keystroke::parse(key).unwrap(),
            });
        }
    }

    fn key(code: &str, pressed: bool) -> ControlCommand {
        ControlCommand::Input(GameInput::Key {
            code: code.into(),
            pressed,
        })
    }

    fn viewer(viewer: ViewerUi) -> ControlUi {
        ControlUi {
            viewer,
            ..Default::default()
        }
    }

    #[gpui::test]
    fn the_host_chooses_program_and_time_and_approves_with_mouse_or_keyboard(
        cx: &mut TestAppContext,
    ) {
        let mut h = setup(cx);
        h.control(ControlUi {
            host: HostUi::Asked {
                request_id: "r1".into(),
                viewer: person("u2", "Ayşe"),
                games: vec![game("one"), game("two")],
            },
            ..Default::default()
        });
        let two = |minutes| ControlCommand::Approve {
            request_id: "r1".into(),
            game: game("two"),
            minutes,
        };
        let label = |name: &str| format!("\u{2068}{name}\u{2069}");
        h.click(&label("two"));
        h.click("3 dakika");
        assert_eq!(h.sent(), [], "choosing grants nothing");
        h.click(&format!("{} için izin ver", label("two")));
        assert_eq!(h.sent(), [two(3)]);
        // The clicked button has the keyboard now.
        h.cx.simulate_keystrokes("enter");
        h.key_up("enter");
        assert_eq!(h.sent(), [two(3)]);
        h.click("Reddet");
        assert_eq!(
            h.sent(),
            [ControlCommand::Reject {
                request_id: "r1".into()
            }]
        );
    }

    #[gpui::test]
    fn a_running_grant_shows_who_and_can_be_stopped(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        h.control(ControlUi {
            host: HostUi::Active {
                pass: pass(),
                game: game("one"),
            },
            ..Default::default()
        });
        let status = h.node(|n| {
            n.role() == Role::Status
                && n.label()
                    .is_some_and(|l| l.contains("Ayşe") && l.contains("one") && !l.contains("0:42"))
        });
        assert_eq!(status, a11y::CONTROL_STATUS.0);
        h.click("Kontrolü geri al");
        h.click(&format!("Acil durdur ({STOP_KEY_LABEL})"));
        h.click("Duraklat");
        let grant_id = || "g1".to_owned();
        assert_eq!(
            h.sent(),
            [
                ControlCommand::End {
                    grant_id: grant_id()
                },
                ControlCommand::EmergencyStop,
                ControlCommand::Pause {
                    grant_id: grant_id()
                },
            ]
        );
    }

    #[gpui::test]
    fn leaving_the_room_clears_the_panel_and_late_news_is_ignored(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        let ui = viewer(ViewerUi::Active(pass()));
        let attempt = h.control(ui.clone());
        h.view.update(h.cx, |v, _| drop(v.state.leave_voice()));
        let empty = |h: &mut Harness| {
            h.view
                .read_with(h.cx, |v, _| v.state.control == ControlUi::default())
        };
        assert!(empty(&mut h));
        h.feed(NetEvent::Control {
            attempt: Some(attempt),
            ui,
        });
        assert!(empty(&mut h));
    }

    #[gpui::test]
    fn the_pad_takes_input_only_while_focused(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        h.control(viewer(ViewerUi::Active(pass())));
        h.cx.simulate_input("w");
        assert_eq!(h.sent(), [], "typed into the composer");
        let pad = h.centre(a11y::CONTROL_PAD.0);
        h.cx.simulate_mouse_move(pad, None, Modifiers::default());
        h.cx.simulate_click(pad, Modifiers::default());
        let button = |pressed| {
            ControlCommand::Input(GameInput::MouseButton {
                button: GameButton::Left,
                pressed,
            })
        };
        assert!(!h.sent().contains(&button(true)), "the first click focuses");
        h.cx.simulate_click(pad, Modifiers::default());
        assert_eq!(h.sent(), [button(true), button(false)]);
        let next = pad + point(px(12.), px(-4.));
        h.cx.simulate_mouse_move(pad, None, Modifiers::default());
        h.cx.simulate_mouse_move(next, None, Modifiers::default());
        assert_eq!(
            h.sent(),
            [ControlCommand::Input(GameInput::MouseMove {
                dx: 12,
                dy: -4
            })]
        );
        h.cx.simulate_keystrokes("w");
        h.key_up("w");
        // A key of the game here, not "back to the composer".
        h.cx.simulate_keystrokes("escape");
        h.key_up("escape");
        assert_eq!(
            h.sent(),
            [
                key("KeyW", true),
                key("KeyW", false),
                key("Escape", true),
                key("Escape", false)
            ]
        );
        // Shortcuts stay on this computer.
        h.cx.simulate_keystrokes("ctrl-c alt-x");
        assert_eq!(h.sent(), []);
        h.cx.simulate_mouse_down(pad, MouseButton::Right, Modifiers::default());
        h.drain();
        h.cx.simulate_keystrokes("tab");
        assert_eq!(h.sent(), [ControlCommand::PadLeft], "Tab leaves");
        h.cx.simulate_keystrokes("w");
        assert_eq!(h.sent(), []);
    }

    #[gpui::test]
    fn shift_is_sent_and_a_digit_released_under_shift_does_not_stick(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        h.control(viewer(ViewerUi::Active(pass())));
        let pad = h.centre(a11y::CONTROL_PAD.0);
        h.cx.simulate_click(pad, Modifiers::default());
        h.drain();
        h.cx.simulate_keystrokes("1");
        h.cx.simulate_modifiers_change(Modifiers::shift());
        h.key_up("!");
        h.cx.simulate_modifiers_change(Modifiers::default());
        assert_eq!(
            h.sent(),
            [
                key("Digit1", true),
                key("ShiftLeft", true),
                key("Digit1", false),
                key("ShiftLeft", false)
            ]
        );
    }

    #[gpui::test]
    fn a_window_that_goes_to_the_back_releases_everything(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        h.control(viewer(ViewerUi::Active(pass())));
        let pad = h.centre(a11y::CONTROL_PAD.0);
        h.cx.simulate_click(pad, Modifiers::default());
        h.cx.simulate_keystrokes("w");
        h.drain();
        h.cx.deactivate_window();
        h.cx.run_until_parked();
        assert!(h.sent().contains(&ControlCommand::PadLeft));
        h.cx.simulate_keystrokes("w");
        assert_eq!(h.sent(), []);
    }

    #[gpui::test]
    fn assistive_technology_can_use_only_what_is_offered(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        h.control(viewer(ViewerUi::Compare(pass())));
        h.node(|n| n.label().is_some_and(|l| l.contains("123 456")));
        let id = h.node(|n| n.label() == Some("Kodlar aynı"));
        let request = |id| ActionRequest {
            action: Action::Click,
            target_tree: TreeId::ROOT,
            target_node: gpui::accessibility::accesskit::NodeId(id),
            data: None,
        };
        let ask = |h: &mut Harness, id| {
            h.view
                .read_with(h.cx, |v, _| a11y::interpret(&request(id), v))
        };
        assert!(matches!(ask(&mut h, id), a11y::Intent::ActivateControl(_)));
        for id in (0..control_ui::SLOTS).map(|s| a11y::control_pass_id(s).0) {
            let intent = ask(&mut h, id);
            let offered = h.view.read_with(h.cx, |v, _| {
                control_ui::items(bridge_gpui_client::i18n::locale(), &v.state)
                    .iter()
                    .any(|i| a11y::control_pass_id(i.slot).0 == id)
            });
            assert_eq!(!matches!(intent, a11y::Intent::None), offered);
        }
        assert!(matches!(
            ask(&mut h, a11y::CONTROL_PAD.0),
            a11y::Intent::None
        ));
    }
}

/// The 3D social world: offered only where the server has it, walked with the keyboard, and every
/// action reachable without seeing the picture.
mod world {
    use super::*;
    use bridge_game_core::{
        avatar::{Appearance, Emote, Part},
        kit::Vec2,
    };
    use bridge_gpui_client::{
        control::{ControlUi, Person},
        state::{Features, VoicePhase, VoiceUi},
        world::{AvatarState, Reason, WorldCommand, WorldEvent},
        world_ui,
    };
    use std::time::Duration;

    fn avatar(id: &str, x: f64) -> AvatarState {
        AvatarState {
            user_id: id.into(),
            name: "Ayşe".into(),
            look: Appearance::default(),
            emote: Emote::None,
            at: Vec2::new(x, 0.0),
            sequence: 0,
        }
    }

    impl Harness<'_> {
        fn voice_room(&mut self, features: Features) -> u64 {
            self.cx.update(|window, _| window.activate_window());
            let room: Channel = serde_json::from_value(
                json!({"_id": "v1", "serverId": "s1", "name": "ses", "type": "voice"}),
            )
            .unwrap();
            let join = self.view.update(self.cx, |v, _| {
                v.state.channels.get_mut("s1").unwrap().push(room);
                v.state.join_voice("v1")
            });
            let [Command::JoinVoice { attempt, .. }] = join[..] else {
                panic!("{join:?}")
            };
            self.feed(NetEvent::Voice {
                attempt,
                status: VoiceUi {
                    channel_id: "v1".into(),
                    phase: VoicePhase::Connected,
                    sent_frames: 0,
                    peers: 1,
                    received_rtp: 0,
                    lost_rtp: 0,
                },
            });
            self.feed(NetEvent::Features(features));
            self.drain();
            attempt
        }

        fn world(&mut self, event: WorldEvent) {
            let channel_id = "v1".into();
            self.feed(NetEvent::World { channel_id, event });
        }

        /// In the world with somebody else.
        fn enter(&mut self, can_remove: bool) -> u64 {
            let attempt = self.voice_room(WORLD);
            self.click("3B dünyaya gir");
            self.world(WorldEvent::State {
                you: "me".into(),
                revision: 1,
                can_remove,
                avatars: vec![avatar("me", -14.0), avatar("user-u2ab", 0.0)],
                room: Default::default(),
            });
            self.world_sent();
            attempt
        }

        fn world_sent(&mut self) -> Vec<WorldCommand> {
            let world = |c| match c {
                Command::World {
                    channel_id,
                    command,
                } => {
                    assert_eq!(channel_id, "v1");
                    Some(command)
                }
                _ => None,
            };
            self.drain().into_iter().filter_map(world).collect()
        }

        fn labels(&mut self) -> Vec<(u64, String)> {
            let view = self.view.clone();
            let tree = self
                .cx
                .update(|w, cx| a11y::build_tree(view.read(cx), w, cx));
            let label = |(id, n): &(_, gpui::accessibility::accesskit::Node)| {
                let id: &gpui::accessibility::accesskit::NodeId = id;
                n.label().map(|l| (id.0, l.to_owned()))
            };
            tree.nodes.iter().filter_map(label).collect()
        }

        pub(super) fn has(&mut self, label: &str) -> bool {
            self.labels().iter().any(|(_, l)| l == label)
        }

        fn wait(&mut self, ms: u64) {
            for _ in 0..ms / 33 {
                self.cx.executor().advance_clock(Duration::from_millis(33));
                self.cx.run_until_parked();
            }
        }
    }

    pub(super) const WORLD: Features = Features {
        controller_pass: false,
        social_world: true,
    };

    #[gpui::test]
    fn experimental_features_are_offered_only_when_the_server_announces_them(
        cx: &mut TestAppContext,
    ) {
        let mut h = setup(cx);
        let attempt = h.voice_room(Features::default());
        assert!(!h.has("3B dünyaya gir"));
        let can_ask = |h: &mut Harness| {
            h.feed(NetEvent::Control {
                attempt: Some(attempt),
                ui: ControlUi {
                    can_ask: vec![Person {
                        id: "user-u2ab".into(),
                        name: "Ayşe".into(),
                    }],
                    ..Default::default()
                },
            });
            h.view.read_with(h.cx, |v, _| v.state.control.can_ask.len())
        };
        assert_eq!(can_ask(&mut h), 0, "Controller Pass is off by default");
        h.feed(NetEvent::Features(Features {
            controller_pass: true,
            social_world: true,
        }));
        assert_eq!(can_ask(&mut h), 1);
        assert!(h.has("3B dünyaya gir"));
        h.feed(NetEvent::Connection(ConnState::Reconnecting));
        assert!(!h.has("3B dünyaya gir"));
        assert_eq!(
            h.view.read_with(h.cx, |v, _| v.state.features),
            Features::default()
        );
    }

    #[gpui::test]
    fn results_and_achievements_are_what_the_server_counted(cx: &mut TestAppContext) {
        use bridge_gpui_client::social::{Cmd, Event};
        use bridge_net::{Achievement, GameRecord, GameResults, Standing};
        let mut h = setup(cx);
        h.enter(false);
        let asked = |h: &mut Harness| {
            let ask = |c| match c {
                Command::Social(Cmd::Games {
                    generation,
                    server_id,
                }) => {
                    assert_eq!(server_id, "s1");
                    Some(generation)
                }
                _ => None,
            };
            h.drain().into_iter().filter_map(ask).collect::<Vec<_>>()
        };
        let answer = |h: &mut Harness, generation, result| {
            h.feed(NetEvent::Social(Event::Games { generation, result }));
        };
        h.click("Sonuçlar ve başarımlar");
        let first = asked(&mut h);
        assert_eq!(first.len(), 1);
        assert!(h.has("Yükleniyor…"), "{:?}", h.labels());
        answer(&mut h, first[0], Err("503".into()));
        assert!(h.has("Sonuçlar şu anda okunamadı."), "{:?}", h.labels());

        // Put away: an answer that comes now opens nothing.
        h.click("Sonuçlar ve başarımlar");
        assert!(asked(&mut h).is_empty());
        h.click("Sonuçlar ve başarımlar");
        let second = asked(&mut h);
        let achievement = |id: &str, have, need| Achievement {
            id: id.into(),
            have,
            need,
            reached: have == need,
        };
        let results = GameResults {
            standings: vec![Standing {
                user_id: "user-u2ab".into(),
                name: "Ayşe".into(),
                played: 4,
                won: 3,
            }],
            games: vec![
                GameRecord {
                    game: "mini-golf".into(),
                    played: 4,
                    won: 1,
                },
                GameRecord {
                    game: "of-a-later-version".into(),
                    played: 1,
                    won: 1,
                },
            ],
            achievements: vec![
                achievement("first_win", 1, 1),
                achievement("wins_10", 1, 10),
            ],
        };
        answer(&mut h, first[0], Ok(GameResults::default()));
        assert!(h.has("Yükleniyor…"), "an old answer: {:?}", h.labels());
        answer(&mut h, second[0], Ok(results));
        assert!(
            h.has(
                "Bu topluluğun sıralaması · 1. Ayşe: 4 turda 3 galibiyet · Senin oyunların · \
                 Mini Golf 3D: 4 turda 1 galibiyet · ✓ İlk galibiyet · 10 galibiyet (1/10)"
            ),
            "{:?}",
            h.labels()
        );
        h.click("Sonuçlar ve başarımlar");
        assert!(!h.has("10 galibiyet (1/10)"));
    }

    #[gpui::test]
    fn somebody_to_play_with_is_looked_for_and_a_match_is_accepted(cx: &mut TestAppContext) {
        use bridge_gpui_client::social::{Cmd, Found, How, SeekEvent};
        use bridge_gpui_client::state::{Panel, SeekOf};
        let mut h = setup(cx);
        let room: Channel = serde_json::from_value(
            json!({"_id": "v1", "serverId": "s1", "name": "ses", "type": "voice"}),
        )
        .unwrap();
        h.view.update(h.cx, |v, _| {
            v.state.channels.get_mut("s1").unwrap().push(room);
        });
        h.feed(NetEvent::Features(Features::default()));
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Games, cx));
        h.cx.run_until_parked();
        assert!(!h.has("Oyuncu bul: Mini Golf 3D"), "the server has none");
        h.drain();
        h.feed(NetEvent::Features(WORLD));
        let asks = |c: &Command| matches!(c, Command::Social(Cmd::Games { .. }));
        assert_eq!(h.drain().iter().filter(|c| asks(c)).count(), 1);

        let sought = |h: &mut Harness| {
            let of = |c| match c {
                Command::Seek(of) => Some(of.map(|of| (of.server_id, of.game))),
                _ => None,
            };
            h.drain().into_iter().filter_map(of).collect::<Vec<_>>()
        };
        let golf = || Some(("s1".to_string(), "mini-golf"));
        h.click("Oyuncu bul: Mini Golf 3D");
        assert_eq!(sought(&mut h), [golf()]);
        assert!(!h.has("Oyuncu bul: Mini Golf 3D"));
        h.feed(NetEvent::Seek(SeekEvent::Seeking {
            server_id: "s1".into(),
            game: "mini-golf",
            waiting: 0,
        }));
        h.click("Aramayı bırak: Mini Golf 3D");
        assert_eq!(sought(&mut h), [None]);

        let found = |game| {
            let player = |id: &str, name: &str| (id.to_string(), name.to_string());
            NetEvent::Seek(SeekEvent::Found(Found {
                server_id: "s1".into(),
                game,
                channel_id: "v1".into(),
                how: How::Sought,
                players: vec![player("u1", "Ben"), player("user-u2ab", "Ayşe")],
            }))
        };
        let join = "Katıl ve oyna: Mini Golf 3D, Ayşe, 🔊 ses";
        h.feed(found("mini-golf"));
        assert!(!h.has(join), "nobody is asked who stopped looking");

        // Refused with a reason; the search is over then.
        h.click("Oyuncu bul: Mini Golf 3D");
        h.feed(NetEvent::Seek(SeekEvent::Refused {
            server_id: "s1".into(),
            game: "mini-golf",
            code: "NO_CHANNEL".into(),
        }));
        assert_eq!(sought(&mut h), [golf(), None]);
        let notice = |h: &mut Harness| {
            h.view
                .read_with(h.cx, |v, _| v.state.inbox.notice.clone().unwrap())
        };
        assert!(notice(&mut h).contains("ses kanalı yok"));

        h.click("Oyuncu bul: Mini Golf 3D");
        h.feed(found("tower-chaos"));
        assert!(!h.has(join), "another game than the one looked for");
        h.feed(found("mini-golf"));
        assert!(notice(&mut h).contains("Mini Golf 3D"));
        assert_eq!(sought(&mut h), [golf(), None]);
        h.click("Şimdi değil: Mini Golf 3D");
        assert!(!h.has(join));

        // Accepted: into the voice channel, from there into the world, and to the game.
        h.click("Oyuncu bul: Mini Golf 3D");
        h.feed(found("mini-golf"));
        h.drain();
        h.click(join);
        assert!(!h.has(join));
        let attempt = h.drain().into_iter().find_map(|c| match c {
            Command::JoinVoice {
                attempt,
                channel_id,
                ..
            } => {
                assert_eq!(channel_id, "v1");
                Some(attempt)
            }
            _ => None,
        });
        h.feed(NetEvent::Voice {
            attempt: attempt.expect("joins the voice channel"),
            status: VoiceUi {
                channel_id: "v1".into(),
                phase: VoicePhase::Connected,
                sent_frames: 0,
                peers: 1,
                received_rtp: 0,
                lost_rtp: 0,
            },
        });
        assert!(matches!(h.world_sent()[..], [WorldCommand::Join(_)]));
        h.world(WorldEvent::State {
            you: "me".into(),
            revision: 1,
            can_remove: false,
            avatars: vec![avatar("me", 0.0)],
            room: Default::default(),
        });
        assert_eq!(h.world_sent(), [WorldCommand::Portal("mini-golf")]);

        // Whoever is in that world already goes straight to the game.
        let wanted = SeekOf {
            server_id: "s1".into(),
            game: "mini-golf",
        };
        h.view.update(h.cx, |v, _| {
            v.state.social.games.seeking = Some((wanted, None));
        });
        h.feed(found("mini-golf"));
        h.click(join);
        assert_eq!(h.world_sent(), [WorldCommand::Portal("mini-golf")]);
    }

    #[gpui::test]
    fn walking_uses_the_keys_only_while_the_picture_has_them(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        h.enter(false);
        assert!(
            h.has("3B dünya · Merkez Meydan · 2 kişi burada"),
            "{:?}",
            h.labels()
        );
        h.cx.simulate_keystrokes("d");
        h.wait(400);
        assert_eq!(h.world_sent(), [], "the picture is not focused");
        h.click("Yürümek için buraya tıkla");
        h.cx.simulate_event(gpui::KeyDownEvent {
            keystroke: gpui::Keystroke::parse("d").unwrap(),
            is_held: false,
        });
        h.wait(400);
        let sent = h.world_sent();
        let [WorldCommand::Move { sequence: 1, to }] = sent[..] else {
            panic!("one step until it is answered: {sent:?}")
        };
        assert!(to.x > -14.0 && to.z == 0.0, "right is +x: {to:?}");
        // Leaving the picture stops the walk even though the key was never released.
        h.cx.simulate_keystrokes("tab");
        let mut there = avatar("me", to.x);
        there.sequence = 1;
        h.world(WorldEvent::Avatar {
            revision: 2,
            avatar: there,
        });
        h.wait(400);
        h.world_sent();
        let place = |h: &mut Harness| {
            h.view
                .read_with(h.cx, |v, _| v.state.world.as_ref().unwrap().position())
        };
        let before = place(&mut h);
        h.wait(400);
        assert_eq!(place(&mut h), before);
    }

    #[gpui::test]
    fn the_avatar_is_changed_sent_and_kept_for_the_next_run(cx: &mut TestAppContext) {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("avatar.json");
        let mut h = setup(cx);
        h.view.update(h.cx, |v, _| {
            v.set_avatar_file(file.clone());
            v.state.world_look = Appearance::random(5);
        });
        h.enter(false);
        let kept = h.view.read_with(h.cx, |v, _| v.state.world_look);
        assert_eq!(kept, Appearance::default(), "the account's look counts");
        assert!(!h.has("Şapka: 1/6"));
        h.click("Avatarımı değiştir");
        h.click("Şapka: 1/6");
        assert!(h.has("Şapka: 2/6"));
        let mut want = Appearance::default();
        want.cycle(Part::Hat, true);
        assert_eq!(h.world_sent(), [WorldCommand::Look(want)]);
        let look = |h: &mut Harness| h.view.read_with(h.cx, |v, _| v.state.world_look);
        h.view.update(h.cx, |v, _| {
            v.state.world_look = Appearance::default();
            v.set_avatar_file(file.clone());
        });
        assert_eq!(look(&mut h), want);
        std::fs::write(&file, r#"{"hat": 200}"#).unwrap();
        h.view.update(h.cx, |v, _| v.set_avatar_file(file));
        assert_eq!(look(&mut h), want, "a broken file changes nothing");
    }

    #[gpui::test]
    fn a_lost_connection_returns_to_the_world_and_its_match_but_never_against_the_persons_will(
        cx: &mut TestAppContext,
    ) {
        use bridge_gpui_client::world::game::{GameState, Phase};
        let mut h = setup(cx);
        let attempt = h.enter(false);
        let game = || {
            WorldEvent::Game(Box::new(GameState {
                info: bridge_game_core::games::lookup("mini-golf").unwrap(),
                phase: Phase::Lobby,
                round: 1,
                host: None,
                you: "me".into(),
                players: vec![],
                view: None,
                result: None,
                watching: false,
                watchers: 0,
            }))
        };
        let here = || WorldEvent::State {
            you: "me".into(),
            revision: 9,
            can_remove: false,
            avatars: vec![avatar("me", 0.0)],
            room: Default::default(),
        };
        let voice = |phase| NetEvent::Voice {
            attempt,
            status: VoiceUi {
                channel_id: "v1".into(),
                phase,
                sent_frames: 0,
                peers: 1,
                received_rtp: 0,
                lost_rtp: 0,
            },
        };
        let lose = |h: &mut Harness| {
            h.feed(NetEvent::Connection(ConnState::Reconnecting));
            h.feed(voice(VoicePhase::Joining));
            h.feed(NetEvent::Connection(ConnState::Online));
            assert!(h.view.read_with(h.cx, |v, _| v.state.world.is_none()));
            assert_eq!(h.world_sent(), []);
        };
        let joined = |h: &mut Harness| matches!(h.world_sent()[..], [WorldCommand::Join(_)]);

        // Both have to be there again, in either order.
        h.world(game());
        lose(&mut h);
        h.feed(voice(VoicePhase::Connected));
        assert_eq!(h.world_sent(), []);
        h.feed(NetEvent::Features(WORLD));
        assert!(joined(&mut h));
        h.world(here());
        assert_eq!(h.world_sent(), [WorldCommand::Portal("mini-golf")]);
        // The round is over without them: no error about a portal they never walked to.
        h.world(WorldEvent::Refused {
            op: "portal".into(),
            code: "TOO_FAR".into(),
            at: None,
        });
        assert!(h.view.read_with(h.cx, |v, _| {
            v.state.world.as_ref().is_some_and(|w| w.notice.is_none())
        }));

        // Without a match, only the world.
        lose(&mut h);
        h.feed(NetEvent::Features(WORLD));
        assert_eq!(h.world_sent(), []);
        h.feed(voice(VoicePhase::Connected));
        assert!(joined(&mut h));
        h.world(here());
        assert_eq!(h.world_sent(), []);

        // Who left by choice stays out, also when they left while the connection was gone.
        lose(&mut h);
        h.view.update(h.cx, |v, _| v.state.leave_world());
        h.feed(NetEvent::Features(WORLD));
        h.feed(voice(VoicePhase::Connected));
        assert_eq!(h.world_sent(), []);
        assert!(h.has("3B dünyaya gir"));
    }

    #[gpui::test]
    fn a_waiting_update_is_one_button_away_and_asks_for_a_restart(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        let name = "Bridge 1.2.0 hazır: yeniden başlat";
        assert!(!h.has(name));
        h.view.update(h.cx, |v, cx| {
            v.state.update_ready = Some("1.2.0".into());
            cx.notify();
        });
        h.cx.run_until_parked();
        assert!(h.has(name));
        h.click(name);
        assert!(h.view.read_with(h.cx, |v, _| v.state.restart_wanted));
    }

    #[gpui::test]
    fn people_can_be_hidden_reported_and_removed_by_moderators(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        h.enter(true);
        let bob = "\u{2068}Ayşe (#u2ab)\u{2069}";
        assert!(!h.has("Bildir: taciz"));
        h.click(bob);
        h.click(&format!("{bob} adlı kişiyi gizle"));
        assert_eq!(h.world_sent(), [], "hiding is local");
        assert!(h.has(&format!("{bob} adlı kişiyi göster")));
        h.click("Bildir: taciz");
        h.click(&format!("{bob} adlı kişiyi dünyadan çıkar"));
        let user_id = || "user-u2ab".to_owned();
        assert_eq!(
            h.world_sent(),
            [
                WorldCommand::Report {
                    user_id: user_id(),
                    reason: Reason::Harassment
                },
                WorldCommand::Remove { user_id: user_id() }
            ]
        );
        h.world(WorldEvent::Left {
            revision: 3,
            user_id: user_id(),
            reason: "removed".into(),
        });
        assert!(!h.has(bob) && !h.has("Bildir: taciz"));
        // Hidden people stay hidden when either side comes back.
        h.click("Dünyadan çık");
        assert_eq!(h.world_sent(), [WorldCommand::Leave]);
        let hidden = h
            .view
            .read_with(h.cx, |v, _| v.state.world_hidden.contains("user-u2ab"));
        assert!(hidden);
    }

    #[gpui::test]
    fn members_cannot_remove_and_removal_or_leaving_voice_closes_the_world(
        cx: &mut TestAppContext,
    ) {
        let mut h = setup(cx);
        h.enter(false);
        let bob = "\u{2068}Ayşe (#u2ab)\u{2069}";
        h.click(bob);
        assert!(!h.has(&format!("{bob} adlı kişiyi dünyadan çıkar")));
        let ids: Vec<u64> = h.labels().into_iter().map(|(id, _)| id).collect();
        // A slot that is not offered does nothing, whoever asks.
        for slot in 0..world_ui::SLOTS {
            let id = a11y::world_id(slot);
            let request = ActionRequest {
                action: Action::Click,
                target_tree: TreeId::ROOT,
                target_node: id,
                data: None,
            };
            let intent = h.view.read_with(h.cx, |v, _| a11y::interpret(&request, v));
            let refused = matches!(intent, a11y::Intent::None);
            assert_eq!(refused, !ids.contains(&id.0), "slot {slot}");
        }
        assert_eq!(h.world_sent(), []);
        h.world(WorldEvent::Left {
            revision: 3,
            user_id: "me".into(),
            reason: "removed".into(),
        });
        assert!(
            h.labels()
                .iter()
                .any(|(_, l)| l.contains("Bir moderatör seni"))
        );
        assert!(h.has("3B dünyaya gir"));
        h.click("3B dünyaya gir");
        h.world(WorldEvent::Refused {
            op: "join".into(),
            code: "FULL".into(),
            at: None,
        });
        assert!(h.labels().iter().any(|(_, l)| l.contains("Dünya dolu")));
        h.view.update(h.cx, |v, cx| {
            let commands = v.state.leave_voice();
            v.dispatch(commands, cx);
        });
        assert!(!h.labels().iter().any(|(_, l)| l.contains("3B dünya")));
    }
    #[gpui::test]
    fn the_map_leads_to_every_district_and_game(cx: &mut TestAppContext) {
        let mut h = setup(cx);
        h.enter(false);
        h.cx.simulate_resize(gpui::size(gpui::px(1200.), gpui::px(2000.)));
        h.cx.run_until_parked();
        assert!(!h.has("Oraya yürü: Park"));
        h.click("Harita");
        let places = h.labels().into_iter();
        let places = places.filter(|(_, l)| l.starts_with("Oraya yürü: "));
        assert_eq!(places.count(), 14);
        h.click("Oraya yürü: Mini Golf 3D");
        h.wait(1_000);
        let walked = |sent: &[WorldCommand]| {
            let step = |c: &WorldCommand| matches!(c, WorldCommand::Move { .. });
            sent.iter().any(step)
        };
        assert!(walked(&h.world_sent()), "without a key held");
        let goes = |h: &mut Harness| {
            let to = |v: &ClientView| v.state.world.as_ref().unwrap().walks_to();
            h.view.read_with(h.cx, |v, _| to(v))
        };
        assert_eq!(goes(&mut h), Some(Vec2::new(-12.0, 23.0)));

        // A point on the picture: three quarters to the right and a quarter down is the park.
        let all = h.view.read_with(h.cx, |v, _| v.bounds.borrow()[&9_000_103]);
        let at = gpui::point(
            all.left() + all.size.width * 0.75,
            all.top() + all.size.height * 0.25,
        );
        h.cx.simulate_click(at, gpui::Modifiers::default());
        let to = goes(&mut h).unwrap();
        assert!((to.x - 32.0).abs() < 0.5 && to.z.abs() < 0.5, "{to:?}");
        h.click("Harita");
        assert!(!h.has("Oraya yürü: Park"));
    }

    #[gpui::test]
    fn a_portal_opens_a_game_that_takes_the_keys(cx: &mut TestAppContext) {
        use bridge_game_core::{games::View, golf, kit::Rng, protocol::Intent};
        use bridge_gpui_client::world::game::{GameResult, GameState, Phase, Player, Press};
        use bridge_gpui_client::world::pad::Tap;
        let mut h = setup(cx);
        h.enter(false);
        assert!(!h.has("Mini Golf 3D oyna"), "not at the portal");
        let mut there = avatar("me", 0.0);
        there.at = Vec2::new(-12.0, 23.0);
        h.world(WorldEvent::Avatar {
            revision: 2,
            avatar: there,
        });
        h.click("Mini Golf 3D oyna");
        assert_eq!(h.world_sent(), [WorldCommand::Portal("mini-golf")]);
        // The same from a gamepad; what belongs to a game does nothing outside of one.
        let tap = |h: &mut Harness, tap| {
            h.view.update(h.cx, |v, cx| v.tap(tap, cx));
            h.cx.run_until_parked();
        };
        for idle in [Press::Action, Press::Place] {
            tap(&mut h, Tap::Game(idle));
        }
        tap(&mut h, Tap::Out);
        assert_eq!(h.world_sent(), []);
        tap(&mut h, Tap::Game(Press::Main));
        assert_eq!(h.world_sent(), [WorldCommand::Portal("mini-golf")]);

        let player = |id: &str, name: &str| Player {
            id: id.into(),
            name: name.into(),
            connected: true,
        };
        let mut golf = golf::Golf::new(&["me", "bob"], &mut Rng::new(1));
        golf.order = vec!["me".into(), "bob".into()];
        let state = |phase, golf: Option<&golf::Golf>, result| {
            WorldEvent::Game(Box::new(GameState {
                info: bridge_game_core::games::lookup("mini-golf").unwrap(),
                phase,
                round: 1,
                host: Some("me".into()),
                you: "me".into(),
                players: vec![player("me", "Ben"), player("bob", "Barış")],
                view: golf.map(|g| View::Golf(g.view("me"))),
                result,
                watching: false,
                watchers: 2,
            }))
        };
        h.world(state(Phase::Lobby, None, None));
        assert!(!h.has("Dans et"), "emotes are not seen here");
        assert!(!h.has("Vur"));
        h.click("Oyunu başlat");
        assert_eq!(h.world_sent(), [WorldCommand::GameStart]);
        tap(&mut h, Tap::Go);
        assert_eq!(h.world_sent(), [WorldCommand::GameStart]);

        h.world(state(Phase::Playing, Some(&golf), None));
        assert!(!h.has("Oyunu başlat"));
        h.click("Oynamak için buraya tıkla");
        let view = h.view.clone();
        let tree = h.cx.update(|w, cx| a11y::build_tree(view.read(cx), w, cx));
        assert_eq!(tree.focus, a11y::WORLD_WALK);
        let key = |h: &mut Harness, key: &str| {
            h.cx.simulate_event(gpui::KeyDownEvent {
                keystroke: gpui::Keystroke::parse(key).unwrap(),
                is_held: false,
            });
        };
        key(&mut h, "d");
        h.wait(400);
        key(&mut h, "space");
        h.wait(100);
        let sent = h.world_sent();
        let [
            WorldCommand::GameInput {
                sequence: 1,
                intent: Intent::Shot { angle, .. },
            },
        ] = sent[..]
        else {
            panic!("the avatar does not walk meanwhile: {sent:?}")
        };
        assert!(angle > 0.2, "aimed to the right: {angle}");
        h.click("Vur");
        h.wait(100);
        assert_eq!(h.world_sent().len(), 1, "the button does the same");
        tap(&mut h, Tap::Game(Press::Main));
        h.wait(100);
        assert_eq!(h.world_sent().len(), 1, "and so does the gamepad");

        golf.order.reverse();
        h.world(state(Phase::Playing, Some(&golf), None));
        assert!(!h.has("Vur"), "Barış's turn");
        let result = GameResult {
            winners: vec!["bob".into()],
        };
        h.world(state(Phase::Finished, Some(&golf), Some(result)));
        assert!(
            h.labels()
                .iter()
                .any(|(_, l)| l.contains("Kazanan: Barış") && l.contains("2 kişi izliyor")),
            "{:?}",
            h.labels()
        );
        assert!(h.has("Yeniden oyna"));
        h.click("Oyundan çık");
        assert_eq!(h.world_sent(), [WorldCommand::GameLeave]);
        h.world(WorldEvent::GameClosed {
            game: "mini-golf".into(),
            reason: "left".into(),
        });
        assert!(h.has("Mini Golf 3D oyna") && h.has("Dans et"));
    }

    #[gpui::test]
    fn voices_by_distance_are_a_choice_that_is_kept(cx: &mut TestAppContext) {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sound.json");
        let mut h = setup(cx);
        h.cx.simulate_resize(gpui::size(gpui::px(1400.), gpui::px(3000.)));
        h.view
            .update(h.cx, |v, _| v.state.keep_sound_in(file.clone()));
        h.enter(false);
        let near = |h: &mut Harness| h.view.read_with(h.cx, |v, _| v.state.world_near);
        assert!(
            !near(&mut h),
            "nobody goes silent without having asked for it"
        );
        h.click("Sesleri uzaklığa göre duy");
        assert!(near(&mut h));
        let kept: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(kept["worldNear"], true);
        h.click("Sesleri uzaklığa göre duy");
        assert!(!near(&mut h));
        assert_eq!(h.world_sent(), [], "it is nobody else's business");
    }

    #[gpui::test]
    fn everybody_chooses_their_own_keys_and_buttons(cx: &mut TestAppContext) {
        use bridge_gpui_client::world::controls::{Controls, Does};
        use gilrs::Button;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("controls.json");
        let mut h = setup(cx);
        h.cx.simulate_resize(gpui::size(gpui::px(1400.), gpui::px(3000.)));
        h.view
            .update(h.cx, |v, _| v.set_controls_file(file.clone()));
        h.enter(false);
        assert!(!h.has("İleri: W"));
        h.click("Tuşlar");
        assert!(!h.has("Oyun kolu, Kullan: X / □"), "there is no gamepad");
        let press = |h: &mut Harness, key: &str| {
            let keystroke = gpui::Keystroke::parse(key).unwrap();
            h.cx.simulate_event(gpui::KeyDownEvent {
                keystroke: keystroke.clone(),
                is_held: false,
            });
            h.cx.simulate_event(gpui::KeyUpEvent { keystroke });
            h.cx.run_until_parked();
        };
        h.click("İleri: W");
        assert!(h.has("İleri: yeni tuşa bas"));
        press(&mut h, "z");
        assert!(h.has("İleri: Z"));
        // The keyboard alone: Space opens the question, and Space is an answer.
        press(&mut h, "space");
        assert!(h.has("İleri: yeni tuşa bas"));
        press(&mut h, "space");
        assert!(
            h.has("İleri: Boşluk") && h.has("Oyna ya da zıpla: Z"),
            "traded"
        );
        // Tab and Escape stay what they are, and nothing typed elsewhere is taken.
        for away in ["tab", "escape"] {
            h.click("Sola: A");
            press(&mut h, away);
            h.wait(100);
            press(&mut h, "k");
            assert!(h.has("Sola: A"), "{away}");
        }
        h.click("Sola: A");
        h.click("Sola: yeni tuşa bas");
        assert!(h.has("Sola: A"), "pressed again, it asks no more");

        // The chosen key walks, the old one does not.
        h.click("Yürümek için buraya tıkla");
        let label = "Boşluk A S D veya yön tuşlarıyla yürü. Çıkmak için Tab.";
        assert!(h.has(label), "{:?}", h.labels());
        let walks = |h: &mut Harness, key: &str| {
            h.world_sent();
            let keystroke = gpui::Keystroke::parse(key).unwrap();
            h.cx.simulate_event(gpui::KeyDownEvent {
                keystroke: keystroke.clone(),
                is_held: false,
            });
            h.wait(400);
            h.cx.simulate_event(gpui::KeyUpEvent { keystroke });
            let sent = h.world_sent();
            sent.iter().any(|c| matches!(c, WorldCommand::Move { .. }))
        };
        assert!(!walks(&mut h, "w"));
        assert!(walks(&mut h, "space"));

        // A gamepad: the button that is asked for does not do what it did.
        let pad = |h: &mut Harness, button| {
            h.view.update(h.cx, |v, cx| {
                v.state.world.as_mut().unwrap().padded = true;
                v.gamepad_button(button, cx);
                cx.notify();
            });
            h.cx.run_until_parked();
        };
        pad(&mut h, Button::Mode);
        h.world_sent();
        h.click("Oyun kolu, Oyundan çık: Select");
        pad(&mut h, Button::East);
        assert!(h.has("Oyun kolu, Oyundan çık: B / ○"));
        h.click("Oyun kolu, Kullan: X / □");
        pad(&mut h, Button::DPadUp);
        assert!(h.has("Oyun kolu, Kullan: X / □"), "the cross walks");
        assert_eq!(h.world_sent(), []);

        // Kept for the next run; and back to how it was.
        let controls = |h: &mut Harness| {
            h.view
                .read_with(h.cx, |v, _| v.state.world_controls.clone())
        };
        let mine = controls(&mut h);
        h.view.update(h.cx, |v, _| {
            v.state.world_controls = Controls::default();
            v.set_controls_file(file.clone());
        });
        assert_eq!(controls(&mut h), mine);
        assert_eq!(mine.key("z"), Some(Does::Main));
        h.click("Tuşları ilk hâline döndür");
        assert_eq!(controls(&mut h), Controls::default());
        assert!(!h.has("Tuşları ilk hâline döndür"));
        let kept = std::fs::read(&file).unwrap();
        let kept = serde_json::from_slice(&kept).unwrap();
        assert_eq!(Controls::from_json(&kept), Some(Controls::default()));
    }

    #[gpui::test]
    fn a_match_can_be_watched_from_its_portal(cx: &mut TestAppContext) {
        use bridge_game_core::games::Game;
        use bridge_gpui_client::world::game::{GameState, Phase, Player, Press};
        use bridge_gpui_client::world::pad::Tap;
        let mut h = setup(cx);
        h.enter(false);
        let stand = |h: &mut Harness, revision, game: &str| {
            let portal = bridge_game_core::world::PORTALS
                .iter()
                .find(|p| p.game == game);
            let mut there = avatar("me", 0.0);
            there.at = Vec2::new(portal.unwrap().x, portal.unwrap().z);
            h.world(WorldEvent::Avatar {
                revision,
                avatar: there,
            });
        };
        stand(&mut h, 2, "hide-and-seek");
        assert!(!h.has("İzle"), "it would give the hiding places away");
        stand(&mut h, 3, "parkour-party");
        h.click("İzle");
        assert_eq!(h.world_sent(), [WorldCommand::Watch("parkour-party")]);
        let says = |h: &mut Harness, what: &str| h.labels().iter().any(|(_, l)| l.contains(what));
        h.world(WorldEvent::Refused {
            op: "game-watch".into(),
            code: "NOBODY_PLAYS".into(),
            at: None,
        });
        assert!(says(&mut h, "Burada şu anda kimse oynamıyor"));

        let player = |id: &str, name: &str| Player {
            id: id.into(),
            name: name.into(),
            connected: true,
        };
        let game = Game::new("parkour-party", &["ada", "bob"], 1).unwrap();
        let state = |phase| {
            WorldEvent::Game(Box::new(GameState {
                info: game.info(),
                phase,
                round: 1,
                host: Some("ada".into()),
                you: "me".into(),
                players: vec![player("ada", "Ada"), player("bob", "Barış")],
                view: Some(game.view("")),
                result: None,
                watching: true,
                watchers: 1,
            }))
        };
        h.world(state(Phase::Playing));
        assert!(says(&mut h, "İzliyorsun") && says(&mut h, "Görüntü Ada ile gidiyor"));
        assert!(!says(&mut h, "Burada şu anda") && !h.has("Oyuna katıl"));
        h.click("Sonraki oyuncuyu izle");
        assert!(says(&mut h, "Görüntü Barış ile gidiyor"));
        // The gamepad reaches the same buttons, and nothing in the round.
        h.view
            .update(h.cx, |v, cx| v.tap(Tap::Game(Press::Main), cx));
        h.cx.run_until_parked();
        assert!(says(&mut h, "Görüntü Ada ile gidiyor"));
        h.wait(300);
        assert_eq!(h.world_sent(), []);

        h.world(state(Phase::Finished));
        h.click("Oyuna katıl");
        assert_eq!(h.world_sent(), [WorldCommand::Portal("parkour-party")]);
        h.click("İzlemeyi bırak");
        assert_eq!(h.world_sent(), [WorldCommand::GameLeave]);
        h.world(WorldEvent::GameClosed {
            game: "parkour-party".into(),
            reason: "ended".into(),
        });
        assert!(says(&mut h, "herkes ayrıldı") && h.has("İzle"));
    }
}

/// Whatever can be pressed works with the keyboard and through assistive technology too.
mod presses {
    use super::*;
    use bridge_gpui_client::{
        i18n::{self, Locale, Msg},
        messaging::{Cmd as MsgCmd, ConvKey, Event as MsgEvent},
        notifications,
        state::Panel,
    };
    use bridge_net::MessagingEvent;
    use gpui::accessibility::accesskit::{Action, ActionRequest, Node, NodeId, TreeId};
    use std::collections::BTreeSet;

    impl Harness<'_> {
        fn nodes(&mut self) -> (Vec<(NodeId, Node)>, NodeId) {
            let view = self.view.clone();
            let tree = self
                .cx
                .update(|w, cx| a11y::build_tree(view.read(cx), w, cx));
            (tree.nodes, tree.focus)
        }

        fn focused(&mut self) -> String {
            let (nodes, focus) = self.nodes();
            let node = nodes.into_iter().find(|(id, _)| *id == focus);
            node.and_then(|(_, n)| n.label().map(str::to_string))
                .unwrap_or_default()
        }

        fn button(&mut self, label: &str) -> Option<NodeId> {
            let (nodes, _) = self.nodes();
            let found = nodes
                .iter()
                .find(|(_, n)| n.role() == Role::Button && n.label() == Some(label));
            found.map(|(id, _)| *id)
        }

        /// The first button whose label begins like this.
        fn button_like(&mut self, start: &str) -> Option<NodeId> {
            let (nodes, _) = self.nodes();
            let begins = |n: &Node| n.label().is_some_and(|l| l.starts_with(start));
            let found = nodes
                .iter()
                .find(|(_, n)| n.role() == Role::Button && begins(n));
            found.map(|(id, _)| *id)
        }

        fn ask(&mut self, id: NodeId, action: Action) {
            let request = ActionRequest {
                action,
                target_tree: TreeId::ROOT,
                target_node: id,
                data: None,
            };
            let view = self.view.clone();
            self.cx
                .update(|window, cx| view.update(cx, |v, cx| v.handle_a11y(request, window, cx)));
            self.cx.run_until_parked();
        }

        /// Open the menu of a message.
        fn menu_of(&mut self, id: &str) {
            let key = format!("row-more-{id}");
            self.view.update_in(self.cx, |v, window, cx| {
                assert!(v.press_named(&key, window, cx));
            });
            self.cx.run_until_parked();
        }

        fn keys(&mut self, keys: &str) {
            self.cx.simulate_keystrokes(keys);
        }

        /// The button whose label begins like this, as assistive technology presses it.
        fn press_button(&mut self, label: &str) {
            let Some(id) = self.button_like(label) else {
                let (nodes, _) = self.nodes();
                let there: Vec<_> = nodes.iter().filter_map(|(_, n)| n.label()).collect();
                panic!("no {label:?} among {there:?}");
            };
            self.ask(id, Action::Click);
        }

        /// Enter on a button, which acts when the key is let go.
        fn enter_on(&mut self) {
            self.keys("enter");
            self.cx.simulate_event(gpui::KeyUpEvent {
                keystroke: gpui::Keystroke::parse("enter").unwrap(),
            });
        }
    }

    fn with_messages(cx: &mut TestAppContext) -> Harness<'_> {
        let mut h = setup(cx);
        let mine: Message = serde_json::from_value(json!({"_id": "m2", "channelId": "c1",
            "userId": "u1", "displayName": "Ben", "content": "benimki", "createdAt": 2.0,
            "type": "text"}))
        .unwrap();
        h.feed(NetEvent::Message(msg("m1", "c1", 1.0, "merhaba")));
        h.feed(NetEvent::Message(mine));
        h.feed(NetEvent::Message(msg("m3", "c1", 3.0, "sonuncu")));
        h.drain();
        h.view.update_in(h.cx, |v, window, cx| {
            window.focus(&v.messages_focus);
            cx.notify();
        });
        h.cx.run_until_parked();
        h
    }

    #[gpui::test]
    fn the_buttons_of_a_message_work_from_the_keyboard(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        assert_eq!(h.focused(), "Mesajlar", "no message is chosen yet");
        h.keys("up");
        assert_eq!(h.focused(), "Ayşe: sonuncu", "the newest one first");
        h.keys("enter");
        assert_eq!(h.focused(), "Tepki ekle 👍");
        h.keys("enter");
        assert!(matches!(
            &h.drain()[..],
            [Command::Messaging(MsgCmd::React { emoji, .. })] if emoji == "👍"
        ));
        h.keys("down down");
        assert_eq!(h.focused(), "Ayşe: sonuncu", "there is none after it");
        h.keys("left");
        assert_eq!(h.focused(), "Ayşe: sonuncu");
        h.keys("up right right right right right right right right right");
        assert_eq!(
            h.focused(),
            "Diğer eylemler",
            "the last button stays chosen"
        );
        // Its menu has the rest, and gives the keyboard back.
        h.keys("enter");
        assert_eq!(h.focused(), "Yanıtla");
        h.keys("up");
        assert_eq!(h.focused(), "Sil", "the last one is before the first");
        h.keys("up");
        assert_eq!(h.focused(), "Sonra oku");
        h.keys("escape");
        assert_eq!(h.drain(), vec![], "nothing was done");
        assert_eq!(h.focused(), "Diğer eylemler");
        h.keys("left");
        assert_eq!(h.focused(), "Düzenle");
        h.keys("enter");
        assert_eq!(h.composer_text(), "benimki");
        assert_eq!(h.focused(), "Mesaj", "ready to type");
        h.keys("escape");

        // A report opens its form, and the message list can be gone back to.
        let view = h.view.clone();
        let list = view.read_with(h.cx, |v, _| v.messages_focus.clone());
        h.cx.update(|window, _| window.focus(&list));
        h.keys("up");
        assert_eq!(h.focused(), "Ayşe: merhaba");
        for _ in 0..10 {
            h.keys("right");
        }
        h.keys("enter");
        for _ in 0..10 {
            if h.focused() != "Mesajı raporla" {
                h.keys("down");
            }
        }
        assert_eq!(h.focused(), "Mesajı raporla");
        h.keys("enter");
        assert!(view.read_with(h.cx, |v, _| v.state.inbox.report.is_some()));
    }

    #[gpui::test]
    fn a_button_that_is_gone_cannot_be_pressed(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.keys("up up");
        assert_eq!(h.focused(), "Ben: benimki");
        assert!(h.button("Sil").is_none(), "it is in the menu");
        h.menu_of("m2");
        let delete = h.button("Sil").expect("my own message can be deleted");
        h.ask(delete, Action::Focus);
        assert_eq!(h.focused(), "Sil");
        h.feed(NetEvent::Messaging(MsgEvent::Live(
            bridge_net::MessagingEvent::Deleted { id: "m2".into() },
        )));
        h.drain();
        // The request was on its way when the message went: no other message is deleted.
        h.ask(delete, Action::Click);
        assert_eq!(h.drain(), vec![]);
        h.keys("enter");
        assert_eq!(h.drain(), vec![], "nor from the keyboard");
        h.keys("down");
        assert_eq!(h.focused(), "Ayşe: sonuncu", "the one that took its place");
    }

    fn social(commands: Vec<Command>) -> SocialCmd {
        match <[Command; 1]>::try_from(commands) {
            Ok([Command::Social(cmd)]) => cmd,
            other => panic!("{other:?}"),
        }
    }

    #[gpui::test]
    fn a_forum_is_used_without_a_mouse(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.feed(NetEvent::Connection(ConnState::Reconnecting));
        h.drain();
        h.feed(NetEvent::Connection(ConnState::Online));
        let servers = h.drain();
        h.feed(servers_reply(&servers, vec![server("s1")]));
        let forum = json!({"_id": "f1", "name": "öneriler", "type": "forum"});
        let forum = serde_json::from_value(forum).unwrap();
        let channels = h.drain();
        h.feed(channels_reply(
            &channels,
            "s1",
            vec![channel("c1", "genel"), forum],
        ));
        h.drain();
        h.view.update(h.cx, |v, cx| v.select_channel("f1", cx));
        h.cx.run_until_parked();
        let asked = |commands: Vec<Command>| {
            let mut commands = commands.into_iter();
            commands.find_map(|c| match c {
                Command::Social(SocialCmd::Forum {
                    generation, change, ..
                }) => Some((generation, change)),
                _ => None,
            })
        };
        let (generation, _) = asked(h.drain()).expect("the posts are asked for");
        let post = json!({"_id": "t1", "channelId": "f1", "name": "Koyu tema", "tags": ["fikir"],
            "firstMessage": "lütfen", "messageCount": 2, "pinned": 1, "locked": 0});
        let answer = |generation, refused: Option<&str>| {
            NetEvent::Social(SocialEvent::Forum {
                generation,
                created: None,
                refused: refused.map(str::to_string),
                result: Ok(bridge_net::ForumPosts {
                    posts: vec![serde_json::from_value(post.clone()).unwrap()],
                    can_manage: true,
                }),
            })
        };
        h.feed(answer(generation, None));
        let labels = |h: &mut Harness| {
            let (nodes, _) = h.nodes();
            let label = |(_, n): &(_, Node)| n.label().unwrap_or_default().to_string();
            nodes.iter().map(label).collect::<Vec<_>>()
        };
        let row = labels(&mut h);
        let row = row.iter().find(|l| l.starts_with("Koyu tema, "));
        let row = row.expect("a post is one button").clone();
        assert!(
            row.starts_with("Koyu tema, Sabitlenmiş, lütfen, fikir, 2 yanıt"),
            "{row}"
        );

        // Writing: the form takes the place of the search, and keeps the text when refused.
        let write = h.button("Yeni ileti").unwrap();
        h.ask(write, Action::Click);
        let field = |h: &mut Harness, label: &str| {
            let (nodes, _) = h.nodes();
            let mut fields = nodes.iter().filter(|(_, n)| n.role() == Role::TextInput);
            fields.find(|(_, n)| n.label() == Some(label)).map(|n| n.0)
        };
        assert!(field(&mut h, "Forumda ara").is_none());
        let title = field(&mut h, "İleti başlığı").expect("in the tree");
        h.ask(title, Action::Focus);
        h.cx.simulate_input("Yeni");
        h.keys("enter");
        let (generation, change) = asked(h.drain()).unwrap();
        assert!(
            matches!(&change, Some(ForumChange::Create(new)) if new.title == "Yeni"),
            "{change:?}"
        );
        h.feed(answer(generation, Some("yavaşla")));
        let typed = |h: &Harness| {
            let v = h.view.clone();
            v.read_with(h.cx, |v, cx| v.post_fields[0].read(cx).text().to_string())
        };
        assert_eq!(typed(&h), "Yeni");
        assert!(labels(&mut h).contains(&"yavaşla".to_string()));
        let cancel = h.button("İptal").unwrap();
        h.ask(cancel, Action::Focus);
        h.ask(cancel, Action::Click);
        let search = field(&mut h, "Forumda ara").expect("the search is back");
        assert_ne!(h.focused(), "", "the keyboard is not lost with the form");
        h.ask(search, Action::Focus);

        let unpin = h.button("Sabitlemeyi Kaldır: Koyu tema").unwrap();
        h.ask(unpin, Action::Click);
        let (_, change) = asked(h.drain()).unwrap();
        assert!(matches!(change, Some(ForumChange::Flag { on: false, .. })));
        // Enough posts to need the page keys.
        let many = (0..60).map(|i| {
            let mut post = post.clone();
            post["_id"] = json!(format!("t{i}"));
            serde_json::from_value(post).unwrap()
        });
        h.view.update(h.cx, |v, cx| {
            let list = v.state.social.forum.posts.items.as_mut().unwrap();
            list.posts = many.collect();
            cx.notify();
        });
        h.cx.run_until_parked();
        let at = |h: &Harness| {
            let v = h.view.clone();
            v.read_with(h.cx, |v, _| v.forum_scroll.offset().y)
        };
        h.keys("pagedown");
        assert!(at(&h) < gpui::px(0.));
        h.keys("pageup pageup");
        assert_eq!(at(&h), gpui::px(0.));

        let open = h.button(&row).unwrap();
        h.ask(open, Action::Click);
        assert!(h.drain().contains(&Command::Messaging(
            bridge_gpui_client::messaging::Cmd::OpenPost {
                thread_id: "t0".into()
            }
        )));
    }

    fn field(h: &mut Harness, label: &str) -> Option<NodeId> {
        let (nodes, _) = h.nodes();
        let mut fields = nodes
            .iter()
            .filter(|(_, n)| matches!(n.role(), Role::TextInput | Role::PasswordInput));
        fields.find(|(_, n)| n.label() == Some(label)).map(|n| n.0)
    }

    fn alerts(h: &mut Harness) -> Vec<String> {
        let (nodes, _) = h.nodes();
        let alerts = nodes.iter().filter(|(_, n)| n.role() == Role::Alert);
        alerts
            .filter_map(|(_, n)| n.label().map(str::to_string))
            .collect()
    }

    #[gpui::test]
    fn a_tournament_is_made_and_the_opponent_invited(cx: &mut TestAppContext) {
        use bridge_gpui_client::social::{Cmd, CupChange, Found, How, SeekEvent};
        use bridge_gpui_client::state::{Panel, SeekOf};
        let mut h = setup(cx);
        h.feed(NetEvent::Features(super::world::WORLD));
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Games, cx));
        h.cx.run_until_parked();
        let press = |h: &mut Harness, label: &str| {
            let button = h.button_like(label).unwrap_or_else(|| panic!("{label}"));
            h.ask(button, Action::Click);
        };
        // What was asked, answered with `cups`.
        let answer = |h: &mut Harness, cups: serde_json::Value, refused: Option<&str>| {
            let asked = h.drain().into_iter().find_map(|c| match c {
                Command::Social(Cmd::Cups {
                    generation, change, ..
                }) => Some((generation, change)),
                _ => None,
            });
            let (generation, change) = asked.expect("the server is asked");
            h.feed(NetEvent::Social(SocialEvent::Cups {
                generation,
                change: change.clone(),
                refused: refused.map(str::to_string),
                result: Ok(serde_json::from_value(cups).unwrap()),
            }));
            change
        };
        let cup = |state: &str, players: &[&str], pairings: serde_json::Value| {
            let name = |id: &str| if id == "u1" { "Ben" } else { "Ayşe" };
            let players: Vec<_> = (players.iter())
                .map(|id| json!({"userId": id, "name": name(id), "inIt": true}))
                .collect();
            json!({"manages": true, "tournaments": [{"id": "t1", "name": "Kupa",
                "game": "mini-golf", "places": 4, "state": state, "winnerId": null,
                "players": players, "pairings": pairings}]})
        };

        // Whoever does not manage the community cannot make one.
        answer(&mut h, json!({"manages": false, "tournaments": []}), None);
        assert!(!h.has("Turnuva aç"));
        let news = |server_id: &str| {
            let server_id = server_id.into();
            NetEvent::Social(SocialEvent::CupsChanged { server_id })
        };
        h.feed(news("elsewhere"));
        assert!(h.drain().is_empty(), "of another community");
        h.feed(news("s1"));
        answer(&mut h, json!({"manages": true, "tournaments": []}), None);

        press(&mut h, "Turnuva aç");
        press(&mut h, "Turnuva aç");
        assert!(h.has("Turnuvaya en çok 60 karakterlik bir ad ver."));
        let name = field(&mut h, "Turnuvanın adı").unwrap();
        h.ask(name, Action::Focus);
        h.cx.simulate_input("Kupa");
        press(&mut h, "4 yer");
        press(&mut h, "Turnuva aç");
        let made = answer(&mut h, cup("open", &[], json!([])), None);
        let create = CupChange::Create {
            name: "Kupa".into(),
            game: "mini-golf",
            places: 4,
        };
        assert_eq!(made, Some(create));
        assert!(field(&mut h, "Turnuvanın adı").is_none(), "it was made");

        press(&mut h, "Katıl: Kupa");
        let joined = answer(&mut h, cup("open", &["u1"], json!([])), None);
        assert_eq!(joined, Some(CupChange::Join("t1".into())));
        assert!(!h.has("Turnuvayı başlat: Kupa"), "one is too few");
        // Somebody else joined; the server says that something is different.
        h.feed(news("s1"));
        answer(&mut h, cup("open", &["u1", "u9"], json!([])), None);
        press(&mut h, "Turnuvayı başlat: Kupa");
        let ready = json!([{"round": 0, "slot": 0, "a": "u1", "b": "u9", "winner": null,
            "state": "ready"}]);
        let running = cup("running", &["u1", "u9"], ready);
        let started = answer(&mut h, running.clone(), None);
        assert_eq!(started, Some(CupChange::Start("t1".into())));
        let card = "Kupa, Mini Golf 3D · sürüyor, 1. tur: Ben – Ayşe, Rakibin: Ayşe";
        assert!(h.button(card).is_some());
        press(&mut h, "Davet et: Ayşe");
        let of = SeekOf {
            server_id: "s1".into(),
            game: "mini-golf",
        };
        let invited = h.drain().into_iter().any(|c| match c {
            Command::Invite { of: to, user_id } => to == of && user_id == "u9",
            _ => false,
        });
        assert!(invited);
        // Of somebody else there is nothing to accept.
        let told = |user_id: &str| {
            NetEvent::Seek(SeekEvent::Invited {
                server_id: "s1".into(),
                game: "mini-golf",
                channel_id: "v1".into(),
                user_id: user_id.into(),
            })
        };
        h.feed(told("u8"));
        let met = "Katıl ve oyna: Ayşe, Mini Golf 3D için davet edildi.";
        assert!(h.button_like(met).is_none());
        h.feed(told("u9"));
        assert!(h.button_like(met).is_some());
        press(&mut h, "Şimdi değil: Mini Golf 3D");

        // Who manages it sees whom they take out before they are asked.
        press(&mut h, "Çıkar: Ayşe");
        press(&mut h, "Çıkar: Turnuvadan çıkarılsın mı?");
        let out = CupChange::Leave {
            id: "t1".into(),
            user_id: "u9".into(),
        };
        assert_eq!(answer(&mut h, running.clone(), None), Some(out));

        // To leave is asked about, and a refusal is said.
        press(&mut h, "Ayrıl: Kupa");
        assert!(
            !h.drain()
                .iter()
                .any(|c| matches!(c, Command::Social(Cmd::Cups { .. })))
        );
        press(&mut h, "Ayrıl: Turnuvadan ayrılıyor musun?");
        let left = answer(&mut h, running, Some("olmadı"));
        let leave = CupChange::Leave {
            id: "t1".into(),
            user_id: "u1".into(),
        };
        assert_eq!(left, Some(leave));

        // Asked by somebody, in a community this person is in or in another one.
        let asked = |server: &str| {
            NetEvent::Seek(SeekEvent::Found(Found {
                server_id: server.into(),
                game: "tower-chaos",
                channel_id: "v1".into(),
                how: How::AskedBy("Can".into()),
                players: vec![],
            }))
        };
        h.feed(asked("elsewhere"));
        let found = |h: &mut Harness| {
            h.view
                .read_with(h.cx, |v, _| v.state.social.games.found.clone())
        };
        assert!(found(&mut h).is_none());
        h.feed(asked("s1"));
        assert!(found(&mut h).is_some());
    }

    #[gpui::test]
    fn polls_are_used_without_a_mouse(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Polls, cx));
        h.cx.run_until_parked();
        let asked = |h: &mut Harness| match social(h.drain()) {
            SocialCmd::Polls {
                generation, change, ..
            } => (generation, change),
            other => panic!("{other:?}"),
        };
        let poll = |fixed: bool, mine: bool| {
            json!({"_id": "p1", "question": "Ne zaman?", "createdBy": "u1",
                "allowVoteChange": !fixed, "options": [
                    {"id": "0", "text": "bugün", "voteCount": 2, "votedByMe": mine},
                    {"id": "1", "text": "yarın", "voteCount": 1, "votedByMe": false}]})
        };
        let answer = |generation, change, refused: Option<&str>, polls: serde_json::Value| {
            NetEvent::Social(SocialEvent::Polls {
                generation,
                change,
                refused: refused.map(str::to_string),
                result: Ok(serde_json::from_value(polls).unwrap()),
            })
        };
        let (generation, _) = asked(&mut h);
        h.feed(answer(generation, None, None, json!([poll(true, false)])));

        // An option is picked, then the vote is saved: it cannot be changed later.
        assert!(h.button("Oyu kaydet: Ne zaman?").is_none());
        let option = h
            .button("bugün — 67% · 2 oy")
            .expect("an option is a button");
        h.ask(option, Action::Click);
        assert!(h.drain().is_empty(), "nothing is sent yet");
        let save = h.button("Oyu kaydet: Ne zaman?").unwrap();
        h.ask(save, Action::Click);
        let (generation, change) = asked(&mut h);
        let vote = PollChange::Vote {
            poll_id: "p1".into(),
            options: vec!["0".into()],
        };
        assert_eq!(change, Some(vote));
        h.feed(answer(generation, change, None, json!([poll(true, true)])));
        assert!(h.button("bugün — 67% · 2 oy").is_none());
        let read =
            "Ne zaman?, Oylama açık, 3 oy, bugün — 67% · 2 oy (senin oyun), yarın — 33% · 1 oy";
        assert!(h.button(read).is_some(), "the result is read aloud");

        let delete = h.button("Anketi sil: Ne zaman?").unwrap();
        h.ask(delete, Action::Click);
        assert!(h.drain().is_empty(), "asked first");
        let cancel = h.button("İptal: Ne zaman?").unwrap();
        h.ask(cancel, Action::Click);
        assert!(h.button("İptal: Ne zaman?").is_none());

        let write = h.button("Yeni anket").unwrap();
        h.ask(write, Action::Click);
        let hour = h.button("1 saat").unwrap();
        h.ask(hour, Action::Click);
        let question = field(&mut h, "Anket sorusu").expect("in the tree");
        h.ask(question, Action::Focus);
        h.cx.simulate_input("Nerede?");
        h.keys("enter");
        assert!(h.drain().is_empty());
        let needed = i18n::text(Locale::Tr, Msg::PollOptionsNeeded);
        assert!(alerts(&mut h).contains(&needed.to_string()));
        let options = field(&mut h, "Seçenekler, her satırda bir tane (Shift+Enter)").unwrap();
        h.ask(options, Action::Focus);
        h.cx.simulate_input("ev");
        h.keys("shift-enter");
        h.cx.simulate_input("iş");
        h.keys("enter");
        let (generation, change) = asked(&mut h);
        let Some(PollChange::Create(new)) = &change else {
            panic!("{change:?}")
        };
        assert_eq!((new.question.as_str(), new.minutes), ("Nerede?", 60));
        assert_eq!(new.options, ["ev", "iş"]);
        let typed = |h: &Harness| {
            let v = h.view.clone();
            v.read_with(h.cx, |v, cx| {
                v.poll_fields
                    .each_ref()
                    .map(|f| f.read(cx).text().to_string())
            })
        };
        h.feed(answer(generation, change.clone(), Some("olmaz"), json!([])));
        assert_eq!(typed(&h), ["Nerede?", "ev\niş"], "kept, to be corrected");
        assert!(alerts(&mut h).contains(&"olmaz".to_string()));
        h.keys("enter");
        let (generation, _) = asked(&mut h);
        h.feed(answer(generation, change, None, json!([])));
        assert_eq!(typed(&h), ["", ""]);
        assert!(field(&mut h, "Anket sorusu").is_none());
        assert_ne!(h.focused(), "", "the keyboard is not lost with the form");
    }

    #[gpui::test]
    fn pages_and_tasks_are_used_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::social::{PageAsk, PageDone, PageRefused, PageWhy};
        use bridge_net::{ChannelNotes, ChannelPage, TaskPart};
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Pages, cx));
        h.cx.run_until_parked();
        let asked = |h: &mut Harness| {
            let pages = h.drain().into_iter().find_map(|c| match c {
                Command::Social(SocialCmd::Pages {
                    generation, ask, ..
                }) => Some((generation, ask)),
                _ => None,
            });
            pages.expect("the pages are asked for")
        };
        let page = |version: u32, body: &str| -> ChannelPage {
            serde_json::from_value(json!({"id": "p1", "title": "Kurallar", "body": body,
                "version": version, "updatedAt": 0, "createdBy": "u1"}))
            .unwrap()
        };
        let answer = |generation, ask, done: Result<PageDone, PageRefused>| {
            NetEvent::Social(SocialEvent::Pages {
                generation,
                ask,
                done,
                result: Ok(ChannelNotes {
                    pages: serde_json::from_value(json!([
                        {"id": "p1", "title": "Kurallar", "version": 1, "updatedAt": 0}]))
                    .unwrap(),
                    tasks: serde_json::from_value(json!([{"id": "t1", "title": "süpür",
                        "done": false, "assigneeId": null, "dueAt": null, "version": 3,
                        "createdBy": "u1"}]))
                    .unwrap(),
                    may: serde_json::from_value(json!({"write": true, "moderate": true})).unwrap(),
                }),
            })
        };
        let press = |h: &mut Harness, name: &str| {
            let button = h.button(name).unwrap_or_else(|| panic!("{name}"));
            h.ask(button, Action::Click);
        };
        let (generation, ask) = asked(&mut h);
        h.feed(answer(generation, ask, Ok(PageDone::Nothing)));

        // A page is opened, changed, and somebody else was faster.
        let (nodes, _) = h.nodes();
        let row = nodes
            .iter()
            .find(|(_, n)| n.label().is_some_and(|l| l.starts_with("Kurallar, ")));
        let row = row.expect("a page is a button").0;
        h.ask(row, Action::Click);
        let (generation, ask) = asked(&mut h);
        assert_eq!(ask, Some(PageAsk::Open("p1".into())));
        let old = page(1, "# Baş\nbak: [[Plan]]");
        h.feed(answer(generation, ask, Ok(PageDone::Page(old))));
        assert!(h.button("+ Plan").is_some(), "a page that is not there yet");
        press(&mut h, "Düzenle: Kurallar");
        let text = field(&mut h, "Metin").expect("in the tree");
        h.ask(text, Action::Focus);
        h.keys("end enter");
        h.cx.simulate_input("benim");
        assert!(h.drain().is_empty(), "Enter is a new line in a page");
        press(&mut h, "Kaydet");
        let (generation, ask) = asked(&mut h);
        let Some(PageAsk::Save { from, text, .. }) = &ask else {
            panic!("{ask:?}")
        };
        assert_eq!(from, &Some(("p1".to_string(), 1)));
        assert!(text.contains("\nbenim"), "{text}");
        let faster = PageRefused {
            words: "Bu sayfa bu arada değişti.".into(),
            now: Some(page(2, "onların")),
            why: PageWhy::Other,
        };
        h.feed(answer(generation, ask, Err(faster)));
        assert!(alerts(&mut h).contains(&"Bu sayfa bu arada değişti.".to_string()));
        press(&mut h, "Benimkini kaydet");
        let (generation, ask) = asked(&mut h);
        let Some(PageAsk::Save { from, text, .. }) = &ask else {
            panic!("{ask:?}")
        };
        assert_eq!(from, &Some(("p1".to_string(), 2)), "what was shown");
        assert!(text.contains("benim"));
        h.feed(answer(
            generation,
            ask,
            Ok(PageDone::Page(page(3, "benim"))),
        ));
        assert!(field(&mut h, "Metin").is_none());
        assert_ne!(h.focused(), "", "the keyboard is not lost with the form");

        press(&mut h, "Sil: Kurallar");
        assert!(h.drain().is_empty(), "asked first");
        press(&mut h, "İptal: Kurallar");

        // Tasks: made, ticked, given to somebody.
        press(&mut h, "Görevler");
        let title = field(&mut h, "Ne yapılacak?").unwrap();
        h.ask(title, Action::Focus);
        h.cx.simulate_input("paspasla");
        press(&mut h, "Ekle");
        let (generation, ask) = asked(&mut h);
        assert_eq!(ask, Some(PageAsk::AddTask("paspasla".into())));
        h.feed(answer(generation, ask, Ok(PageDone::Nothing)));
        press(&mut h, "süpür");
        let (generation, ask) = asked(&mut h);
        let change = |part| {
            Some(PageAsk::ChangeTask {
                id: "t1".into(),
                version: 3,
                part,
            })
        };
        assert_eq!(ask, change(TaskPart::Done(true)));
        h.feed(answer(generation, ask, Ok(PageDone::Nothing)));
        press(&mut h, "Düzenle: süpür");
        press(&mut h, "Süresiz: Son gün");
        let (generation, ask) = asked(&mut h);
        assert_eq!(ask, change(TaskPart::Due(None)));
        h.feed(answer(generation, ask, Ok(PageDone::Nothing)));

        // Its words and its day are changed with the keyboard; a day that is none is said.
        let day = field(&mut h, "Son gün").expect("in the tree");
        h.ask(day, Action::Focus);
        h.cx.simulate_input("yarın");
        h.keys("enter");
        assert!(h.drain().is_empty());
        assert!(
            alerts(&mut h)
                .iter()
                .any(|a| a.contains("Zamanı şöyle yaz"))
        );
        h.keys("secondary-a");
        h.cx.simulate_input("2027-02-03");
        h.keys("enter");
        let (generation, ask) = asked(&mut h);
        let Some(PageAsk::ChangeTask {
            part: TaskPart::Written { title, due_at },
            ..
        }) = &ask
        else {
            panic!("{ask:?}")
        };
        assert_eq!((&title[..], due_at.is_some()), ("süpür", true));
        h.feed(answer(generation, ask, Ok(PageDone::Nothing)));
        assert!(field(&mut h, "Son gün").is_none());
    }

    #[gpui::test]
    fn a_long_page_goes_with_the_caret(cx: &mut TestAppContext) {
        use bridge_gpui_client::social::PageDone;
        use bridge_net::ChannelNotes;
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Pages, cx));
        h.cx.run_until_parked();
        let asked = h.drain().into_iter().find_map(|c| match c {
            Command::Social(SocialCmd::Pages {
                generation, ask, ..
            }) => Some((generation, ask)),
            _ => None,
        });
        let (generation, ask) = asked.unwrap();
        h.feed(NetEvent::Social(SocialEvent::Pages {
            generation,
            ask,
            done: Ok(PageDone::Nothing),
            result: Ok(ChannelNotes {
                pages: vec![],
                tasks: vec![],
                may: serde_json::from_value(json!({"write": true, "moderate": true})).unwrap(),
            }),
        }));
        h.cx.simulate_resize(gpui::size(gpui::px(1280.), gpui::px(800.)));
        let new = h.button("Yeni sayfa").unwrap();
        h.ask(new, Action::Click);
        let text = field(&mut h, "Metin").unwrap();
        h.ask(text, Action::Focus);
        h.cx.simulate_input("a");
        for _ in 0..120 {
            h.keys("enter");
        }
        h.cx.run_until_parked();
        let seen = |h: &mut Harness| {
            h.view.read_with(h.cx, |v, cx| {
                let field = v.page_fields[1].read(cx);
                let layout = field.layout().unwrap();
                let caret = layout.position_for_offset(field.cursor()).unwrap();
                caret.y > gpui::px(0.) && caret.y + layout.line_height < gpui::px(800.)
            })
        };
        assert!(seen(&mut h), "the end is on the screen");
        h.keys("secondary-home");
        h.cx.run_until_parked();
        assert!(seen(&mut h), "and so is the beginning");
    }

    #[gpui::test]
    fn a_voice_message_is_made_and_heard_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::notes::{Cmd, Event, To};
        use std::time::Duration;
        let mut h = with_messages(cx);
        let note = |event| NetEvent::Note(event);
        let status = |h: &mut Harness| {
            let (nodes, _) = h.nodes();
            let node = nodes.iter().find(|(id, _)| *id == a11y::NOTE_STATUS);
            node.and_then(|(_, n)| n.label().map(str::to_string))
        };
        let press = |h: &mut Harness, name: &str| {
            let button = h.button(name).unwrap_or_else(|| panic!("{name}"));
            h.ask(button, Action::Click);
            h.drain()
        };

        let record = press(&mut h, "Sesli mesaj kaydet");
        assert_eq!(record, [Command::Note(Cmd::Record)]);
        assert!(h.button("Sesli mesaj kaydet").is_none(), "one at a time");
        assert!(
            h.button("Kaydı gönder").is_none(),
            "nothing is recorded yet"
        );
        h.feed(note(Event::Recording {
            length: Duration::from_secs(3),
            level: 0.4,
        }));
        assert_eq!(status(&mut h).unwrap(), "#genel · Kaydediliyor");
        let sent = press(&mut h, "Kaydı gönder");
        let [Command::Note(Cmd::Send(To::Server(to)))] = &sent[..] else {
            panic!("{sent:?}")
        };
        let VoiceTo::Channel { channel_id, .. } = to else {
            panic!("{to:?}")
        };
        assert_eq!(channel_id, "c1");
        assert!(h.button("Kaydı sil").is_none(), "it is on its way");
        h.feed(note(Event::Failed("bağlantı yok".into())));
        let failed = "#genel · Gönderilemedi: bağlantı yok. Kayıt duruyor.";
        assert_eq!(status(&mut h).unwrap(), failed);
        assert_eq!(press(&mut h, "Yeniden dene"), sent);
        h.feed(note(Event::Sent));
        assert_eq!(status(&mut h), None);
        press(&mut h, "Sesli mesaj kaydet");
        h.feed(note(Event::Lost("mikrofon yok".into())));
        assert_eq!(status(&mut h), None);

        let voice = json!({
            "_id": "v1", "channelId": "c1", "userId": "u2", "displayName": "Can", "content": "",
            "type": "voice_message", "createdAt": 9e12, "fileUrl": "/uploads/vm_1.webm",
            "fileName": "vm_1.webm", "fileType": "audio/webm",
        });
        h.feed(NetEvent::Message(serde_json::from_value(voice).unwrap()));
        let ask = Command::Note(Cmd::Ask(vec!["v1".into()]));
        assert_eq!(h.drain().last(), Some(&ask));
        h.feed(note(Event::Info {
            message: "v1".into(),
            info: VoiceInfo {
                seconds: 12,
                bars: vec![9; 64],
            },
        }));
        let (nodes, _) = h.nodes();
        let labels: Vec<_> = nodes.iter().filter_map(|(_, n)| n.label()).collect();
        assert!(labels.contains(&"Can: Sesli mesaj, 0:12"), "{labels:?}");
        // Said when it came, before its length was known.
        let said =
            |l: &&str| l.trim_end_matches('\u{200B}') == "Can yeni mesaj gönderdi: Sesli mesaj";
        assert!(labels.iter().any(said), "{labels:?}");
        let play = |from| {
            [Command::Note(Cmd::Play {
                message: "v1".into(),
                url: "/uploads/vm_1.webm".into(),
                from: Duration::from_secs(from),
            })]
        };
        assert_eq!(press(&mut h, "Oynat"), play(0));
        h.feed(note(Event::Playing {
            message: "v1".into(),
            at: Duration::from_secs(4),
            length: Duration::from_secs(12),
        }));
        assert_eq!(press(&mut h, "5 saniye ileri"), play(9));
        assert_eq!(press(&mut h, "5 saniye ileri"), play(12));
        assert_eq!(press(&mut h, "5 saniye geri"), play(7));
        assert_eq!(press(&mut h, "Duraklat"), [Command::Note(Cmd::Quiet)]);
        assert_eq!(press(&mut h, "Oynat"), play(7), "from where it was");
        h.feed(note(Event::Ended {
            message: "v1".into(),
        }));
        assert_eq!(press(&mut h, "Oynat"), play(0));
        h.feed(note(Event::Unplayable {
            message: "v1".into(),
            error: "bozuk".into(),
        }));
        assert!(h.button("Duraklat").is_none());
    }

    #[gpui::test]
    fn a_call_is_taken_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::messaging::{ConvKey, ConvSummary};
        let mut h = with_messages(cx);
        let now = |phase| {
            NetEvent::Call(CallEvent::Now(Some(Call {
                number: 1,
                user_id: "u2".into(),
                name: "Can".into(),
                incoming: true,
                video: false,
                phase,
                showing: None,
                group: None,
            })))
        };
        let status = |h: &mut Harness| {
            let (nodes, _) = h.nodes();
            let call = nodes.iter().find(|(id, _)| *id == a11y::CALL_STATUS);
            call.map(|(_, n)| (n.label().unwrap().to_string(), n.live().unwrap()))
        };
        assert!(status(&mut h).is_none());
        h.feed(now(Phase::Incoming));
        let (text, live) = status(&mut h).expect("read aloud");
        assert!(text.contains("Can"), "{text}");
        assert_eq!(live, Live::Assertive);
        let accept = h.button("Aramayı kabul et").unwrap();
        h.ask(accept, Action::Focus);
        h.keys("enter");
        h.cx.simulate_event(gpui::KeyUpEvent {
            keystroke: gpui::Keystroke::parse("enter").unwrap(),
        });
        let call = |cmd| vec![Command::Call(cmd)];
        assert_eq!(h.drain(), call(CallCmd::Accept { number: 1 }));

        h.feed(now(Phase::Active));
        let (text, live) = status(&mut h).unwrap();
        assert_eq!((&text[..], live), ("Can ile görüşüyorsun", Live::Polite));
        h.feed(NetEvent::Call(CallEvent::Tick {
            number: 1,
            seconds: 5,
            levels: Default::default(),
        }));
        assert_eq!(status(&mut h).unwrap().0, text, "not read every second");
        assert!(h.button("Aramayı kabul et").is_none());
        let end = h.button("Aramayı sonlandır").unwrap();
        h.ask(end, Action::Click);
        assert_eq!(h.drain(), call(CallCmd::End { number: 1 }));
        h.feed(NetEvent::Call(CallEvent::Now(None)));
        assert!(status(&mut h).is_none());

        assert!(h.button("Can kişisini ara").is_none(), "a channel is open");
        h.view.update(h.cx, |v, cx| {
            let key = ConvKey::Dm("u1_u2".into());
            v.state.inbox.convs = vec![ConvSummary {
                face: Default::default(),
                key: key.clone(),
                title: "Can".into(),
                peer_id: Some("u2".into()),
                unread: 0,
                last_at: 1.0,
                encrypted: false,
            }];
            v.state.select_conversation(&key);
            cx.notify();
        });
        h.cx.run_until_parked();
        h.drain();
        let start = h.button("Can kişisini ara").unwrap();
        h.ask(start, Action::Click);
        let to = CallCmd::Start {
            whom: Whom::Person {
                user_id: "u2".into(),
                name: "Can".into(),
            },
            video: false,
        };
        assert_eq!(h.drain(), call(to));
    }

    #[gpui::test]
    fn a_conversation_is_encrypted_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_e2ee::Trust;
        use bridge_gpui_client::messaging::ConvSummary;
        use bridge_gpui_client::sealed::{Cmd, Event, Person, Standing, View};
        let mut h = with_messages(cx);
        let key = ConvKey::Dm("u1_u2".into());
        h.view.update(h.cx, |v, cx| {
            v.state.inbox.convs = vec![ConvSummary {
                face: Default::default(),
                key: key.clone(),
                title: "Can".into(),
                peer_id: Some("u2".into()),
                unread: 0,
                last_at: 1.0,
                encrypted: false,
            }];
            v.state.inbox.names.insert("u2".into(), "Can".into());
            v.state.select_conversation(&key);
            cx.notify();
        });
        h.feed(NetEvent::Sealed(Event::On {
            code: "11111 22222 33333 44444 55555 66666".into(),
        }));
        let state = |standing, people| {
            NetEvent::Sealed(Event::State {
                key: key.clone(),
                view: View {
                    standing,
                    ready: true,
                    people,
                    devices: vec![],
                },
            })
        };
        h.feed(state(Standing::Plain, vec![]));
        h.drain();
        // The button says how the conversation stands, not only what it opens.
        let plain = "Uçtan uca şifreleme: Şifreli değil: sunucu bu mesajları okuyabilir";
        let lock = h.button(plain).unwrap();
        h.ask(lock, Action::Click);
        assert_eq!(h.drain(), [Command::Sealed(Cmd::Open(key.clone()))]);
        let begin = h.button("Şifrelemeyi aç").unwrap();
        h.ask(begin, Action::Click);
        assert!(h.drain().is_empty(), "it cannot be undone and is asked for");
        let yes = h.button("Kalıcı olarak aç").unwrap();
        h.ask(yes, Action::Click);
        assert_eq!(h.drain(), [Command::Sealed(Cmd::Begin(key.clone()))]);

        let person = |trust| Person {
            user: "u2".into(),
            trust,
            code: "12345".into(),
        };
        let written = |h: &mut Harness| {
            let view = &h.view;
            h.cx.read(|cx| view.read(cx).composer.read(cx).placeholder.to_string())
        };
        assert_eq!(written(&mut h), "Mesaj gönder");
        h.feed(state(Standing::Active, vec![person(Trust::Changed)]));
        assert_eq!(written(&mut h), "Şifreli mesaj gönder");
        assert!(h.button("Şifrelemeyi aç").is_none());
        let same = h.button("Kodlar aynı: Can").unwrap();
        assert!(h.button("Karşılaştırmadan devam et: Can").is_some());
        h.ask(same, Action::Click);
        let verify = Cmd::Verify {
            key: key.clone(),
            user: "u2".into(),
            code: "12345".into(),
        };
        assert_eq!(h.drain(), [Command::Sealed(verify)]);
        h.feed(state(Standing::Active, vec![person(Trust::Verified)]));
        assert!(h.button("Kodlar aynı: Can").is_none());
        let on = "Uçtan uca şifreleme: Yeni mesajlar uçtan uca şifreli";
        assert!(h.button(on).is_some());
    }

    #[gpui::test]
    fn a_stage_is_run_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::stage::{Act, Cmd, Event as StageEvent};
        let mut h = with_messages(cx);
        let mut stage = channel("st", "Panel");
        stage.kind = "stage".into();
        h.feed(NetEvent::AccessChanged(
            bridge_gpui_client::state::AccessChange::PermissionsChanged {
                server_id: "s1".into(),
            },
        ));
        let refresh = h.drain();
        h.feed(channels_reply(
            &refresh,
            "s1",
            vec![channel("c1", "genel"), stage],
        ));
        h.drain();
        h.view.update(h.cx, |v, cx| {
            let commands = v.state.join_voice("st");
            v.dispatch(commands, cx);
        });
        assert!(matches!(&h.drain()[..], [Command::Stage(Cmd::Enter(id))] if id == "st"));
        h.feed(NetEvent::Stage(StageEvent::Entered {
            channel_id: "st".into(),
            manages: true,
        }));
        assert!(matches!(
            h.drain()[..],
            [Command::JoinVoice { listen: true, .. }]
        ));
        let me = h
            .view
            .read_with(h.cx, |v, _| v.state.me.clone().unwrap().id);
        let room = json!({"speakers": [], "topic": "", "live": false, "listeners": [
            {"userId": me, "displayName": "Ben"},
            {"userId": "u9", "displayName": "Ayşe", "handRaised": true}]});
        h.feed(NetEvent::Stage(StageEvent::Room(
            "st".into(),
            serde_json::from_value(room).unwrap(),
        )));
        let done = |h: &mut Harness, name: &str| {
            let button = h.button(name).unwrap_or_else(|| panic!("no {name}"));
            h.ask(button, Action::Click);
            let sent = h.drain();
            let [Command::Stage(Cmd::Act { channel_id, act })] = &sent[..] else {
                panic!("{sent:?}")
            };
            h.feed(NetEvent::Stage(StageEvent::Done {
                channel_id: channel_id.clone(),
                refused: None,
            }));
            act.clone()
        };
        assert_eq!(
            done(&mut h, "Konuşmacı yap: Ayşe"),
            Act::Promote("u9".into())
        );
        assert!(h.button("Konuşmacı yap: Ben").is_none(), "oneself");
        assert_eq!(done(&mut h, "El kaldır"), Act::Hand(true));
        assert_eq!(done(&mut h, "Canlı olarak işaretle"), Act::Live(true));
        let write = h.button("Konuyu değiştir").unwrap();
        h.ask(write, Action::Click);
        let topic = field(&mut h, "Konu").unwrap();
        h.ask(topic, Action::Focus);
        h.cx.simulate_input("Yenilikler");
        assert_eq!(done(&mut h, "Kaydet"), Act::Topic("Yenilikler".into()));
        h.feed(NetEvent::Stage(StageEvent::Topic(
            "st".into(),
            "Yenilikler".into(),
        )));
        assert!(field(&mut h, "Konu").is_none(), "it was saved");
        let leave = h.button_like("Sahneden ayrıl").unwrap();
        h.ask(leave, Action::Click);
        assert!(matches!(
            &h.drain()[..],
            [Command::LeaveVoice, Command::Stage(Cmd::Leave(_))]
        ));
        assert!(h.button_like("Sahneden ayrıl").is_none());
    }

    fn is_owner(h: &mut Harness) {
        h.feed(NetEvent::Social(SocialEvent::Permissions {
            server_id: "s1".into(),
            bits: Some(1 << 30),
        }));
        h.drain();
    }

    /// Answer what a panel asked about the members.
    fn members_arrive(h: &mut Harness) {
        let asked = h.drain().into_iter().find_map(|c| match c {
            Command::Social(SocialCmd::Members { generation, .. }) => Some(generation),
            _ => None,
        });
        let user = |id: &str, name: &str, status: &str| {
            let user = json!({"_id": id, "username": name.to_lowercase(), "displayName": name,
                "status": status});
            serde_json::from_value::<bridge_net::User>(user).unwrap()
        };
        h.feed(NetEvent::Social(SocialEvent::Members {
            generation: asked.expect("the members are asked for"),
            first: true,
            result: Ok((
                vec![user("u7", "Zeynep", "offline"), user("u8", "Can", "online")],
                None,
            )),
        }));
    }

    /// In the voice channel `v1`, with nothing going on.
    fn in_a_room(
        cx: &mut TestAppContext,
        now: Option<bridge_net::ActivitySession>,
    ) -> (Harness<'_>, u64) {
        use bridge_gpui_client::state::{VoicePhase, VoiceUi};
        let mut h = with_messages(cx);
        let voice = serde_json::from_value(json!({
            "_id": "v1", "serverId": "s1", "name": "Ses", "type": "voice"
        }))
        .unwrap();
        h.feed(NetEvent::AccessChanged(
            bridge_gpui_client::state::AccessChange::PermissionsChanged {
                server_id: "s1".into(),
            },
        ));
        let refresh = h.drain();
        h.feed(channels_reply(
            &refresh,
            "s1",
            vec![channel("c1", "genel"), voice],
        ));
        let commands = h.view.update(h.cx, |v, _| v.state.join_voice("v1"));
        let Some(Command::JoinVoice { attempt, .. }) = commands.first() else {
            panic!("{commands:?}")
        };
        let attempt = *attempt;
        h.feed(NetEvent::Voice {
            attempt,
            status: VoiceUi {
                channel_id: "v1".into(),
                phase: VoicePhase::Connected,
                sent_frames: 41,
                peers: 1,
                received_rtp: 0,
                lost_rtp: 0,
            },
        });
        let asked = h.drain();
        let [.., Command::LoadVoiceActivity { query, .. }] = asked.as_slice() else {
            panic!("{asked:?}")
        };
        h.feed(NetEvent::VoiceActivity {
            attempt,
            query: *query,
            channel_id: "v1".into(),
            result: Ok(now),
        });
        (h, attempt)
    }

    #[gpui::test]
    fn a_room_offers_its_activities_and_devices_without_a_mouse(cx: &mut TestAppContext) {
        let (mut h, _) = in_a_room(cx, None);
        let status = |h: &mut Harness| {
            let (nodes, _) = h.nodes();
            let status = nodes.iter().find(|(id, _)| *id == a11y::VOICE_STATUS);
            status.unwrap().1.label().unwrap().to_string()
        };
        assert!(status(&mut h).contains("Sese bağlı"));
        assert!(
            !status(&mut h).contains("41"),
            "figures are not for everybody"
        );
        assert!(h.button("Satranç Başlat").is_none(), "one step further");
        let activities = h.button("Etkinlikler").unwrap();
        h.ask(activities, Action::Focus);
        assert_eq!(h.focused(), "Etkinlikler");
        h.enter_on();
        assert!(h.button("Satranç Başlat").is_some());
        h.keys("tab");
        assert_eq!(h.focused(), "Medya aygıtları");
        h.keys("tab");
        assert_eq!(h.focused(), "Satranç Başlat");
        h.enter_on();
        assert!(
            matches!(&h.drain()[..], [Command::ChessStart { channel_id }] if channel_id == "v1")
        );
        let devices = h.button("Medya aygıtları").unwrap();
        h.ask(devices, Action::Click);
        assert_eq!(h.drain(), vec![Command::ListAudioDevices]);
        assert!(h.button("Varsayılan").is_some());
        assert!(h.button("Satranç Başlat").is_none(), "one at a time");
        h.ask(devices, Action::Click);
        assert!(h.button("Varsayılan").is_none());
    }

    #[gpui::test]
    fn the_palette_begins_an_activity_or_says_what_it_needs(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.keys("secondary-k");
        h.cx.simulate_input("satranç");
        h.keys("enter");
        assert!(h.drain().is_empty());
        let notice = h.view.read_with(h.cx, |v, _| v.state.inbox.notice.clone());
        assert!(notice.unwrap().contains("ses kanalına"));
        let (mut h, _) = in_a_room(cx, None);
        h.keys("secondary-k");
        h.cx.simulate_input("satranç");
        h.keys("enter");
        assert!(matches!(&h.drain()[..], [Command::ChessStart { .. }]));
    }

    #[gpui::test]
    fn a_room_that_could_not_be_entered_can_be_tried_again(cx: &mut TestAppContext) {
        use bridge_gpui_client::state::{VoicePhase, VoiceUi};
        let (mut h, attempt) = in_a_room(cx, None);
        assert!(h.button("Yeniden dene").is_none());
        h.feed(NetEvent::Voice {
            attempt,
            status: VoiceUi {
                channel_id: "v1".into(),
                phase: VoicePhase::Failed("timed out".into()),
                sent_frames: 0,
                peers: 0,
                received_rtp: 0,
                lost_rtp: 0,
            },
        });
        h.drain();
        let again = h.button("Yeniden dene").unwrap();
        h.ask(again, Action::Click);
        assert!(matches!(&h.drain()[..],
            [Command::JoinVoice { channel_id, .. }] if channel_id == "v1"));
    }

    #[gpui::test]
    fn a_line_and_a_word_are_drawn_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::state::DrawActivityEvent;
        let session = bridge_net::ActivitySession {
            activity_id: "draw-together".into(),
            channel_id: "v1".into(),
            server_id: "s1".into(),
            session_id: "sheet".into(),
            host_user_id: "u1".into(),
            participants: vec!["u1".into()],
        };
        let (mut h, attempt) = in_a_room(cx, Some(session));
        let join = h.button("Birlikte Çiz'e katıl").unwrap();
        h.ask(join, Action::Click);
        h.feed(NetEvent::DrawActivity {
            attempt,
            channel_id: "v1".into(),
            session_id: Some("sheet".into()),
            event: DrawActivityEvent::State {
                session_id: "sheet".into(),
                strokes: vec![],
                participants: vec![],
            },
        });
        h.drain();
        h.ask(a11y::DRAW_ACTIVITY_BOARD, Action::Focus);
        h.keys("right up enter right right down enter");
        let sent = h.drain();
        let Some(Command::DrawStrokeStart { points, .. }) = sent.first() else {
            panic!("{sent:?}")
        };
        assert_eq!((points[0].x, points[0].y), (328, 232));
        let Some(Command::DrawStrokeEnd { points, .. }) = sent.last() else {
            panic!("{sent:?}")
        };
        let at: Vec<_> = points.iter().map(|p| (p.x, p.y)).collect();
        assert_eq!(at, [(328, 232), (336, 232), (344, 232), (344, 240)]);
        h.keys("left");
        assert!(h.drain().is_empty(), "the pen is up");
        h.keys("t");
        h.drain();
        h.keys("a space shift-b enter");
        assert!(matches!(&h.drain()[..],
            [Command::DrawStrokeStart { text: Some(text), .. }, ..] if text == "a B"));
    }

    #[gpui::test]
    fn a_film_is_chosen_by_its_link_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::state::WatchEvent;
        let film = bridge_net::ActivitySession {
            activity_id: "watch-together".into(),
            channel_id: "v1".into(),
            server_id: "s1".into(),
            session_id: "film".into(),
            host_user_id: "u1".into(),
            participants: vec!["u1".into()],
        };
        let (mut h, attempt) = in_a_room(cx, Some(film));
        let join = h.button("Birlikte İzle'ye katıl").unwrap();
        h.ask(join, Action::Click);
        let state = |video: Option<&str>| NetEvent::Watch {
            attempt,
            channel_id: "v1".into(),
            session_id: Some("film".into()),
            event: WatchEvent::State {
                session_id: "film".into(),
                video_id: video.map(String::from),
                playing: false,
                position_ms: 0,
                updated_at: 1,
                revision: 1,
                participants: vec!["u1".into()],
                host_user_id: Some("u1".into()),
                names: vec![],
                queue: vec![],
            },
        };
        h.feed(state(None));
        h.drain();
        // A panel with a form of its own does not take the field away.
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Friends, cx));
        h.drain();
        let link = field(&mut h, "YouTube bağlantısı ya da video kimliği").expect("in the tree");
        h.ask(link, Action::Focus);
        assert_eq!(h.focused(), "YouTube bağlantısı ya da video kimliği");
        h.cx.simulate_input("kedi");
        h.keys("enter");
        assert!(h.drain().is_empty(), "no film");
        h.keys("secondary-a");
        h.cx.simulate_input("https://youtu.be/dQw4w9WgXcQ?si=1");
        h.keys("enter");
        assert!(matches!(&h.drain()[..],
            [Command::WatchLoad { video_id, .. }] if video_id == "dQw4w9WgXcQ"));
        h.feed(state(Some("dQw4w9WgXcQ")));
        assert!(h.button("Duraklat").is_none(), "it stands still");
        let play = h.button("Oynat").unwrap();
        h.ask(play, Action::Click);
        assert!(matches!(&h.drain()[..], [Command::WatchPlay { .. }]));
    }

    #[gpui::test]
    fn a_film_is_queued_played_next_and_control_handed_over(cx: &mut TestAppContext) {
        use bridge_gpui_client::state::{WatchEvent, WatchQueued};
        let film = bridge_net::ActivitySession {
            activity_id: "watch-together".into(),
            channel_id: "v1".into(),
            server_id: "s1".into(),
            session_id: "film".into(),
            host_user_id: "u2".into(),
            participants: vec!["u2".into()],
        };
        let (mut h, attempt) = in_a_room(cx, Some(film));
        let join = h.button("Birlikte İzle'ye katıl").unwrap();
        h.ask(join, Action::Click);
        let item = |id: &str, by: &str| WatchQueued {
            id: id.into(),
            video_id: format!("{id}{}", "x".repeat(10)),
            added_by: by.into(),
            added_by_name: if by == "u1" {
                "Ben".into()
            } else {
                "Ada".into()
            },
        };
        let watch = |event| NetEvent::Watch {
            attempt,
            channel_id: "v1".into(),
            session_id: Some("film".into()),
            event,
        };
        h.feed(watch(WatchEvent::State {
            session_id: "film".into(),
            video_id: None,
            playing: false,
            position_ms: 0,
            updated_at: 1,
            revision: 1,
            participants: vec!["u1".into(), "u2".into()],
            host_user_id: Some("u2".into()),
            names: vec![("u2".into(), "Ada".into())],
            queue: vec![],
        }));
        h.drain();
        let shown = |h: &mut Harness<'_>, what: &str| {
            h.nodes()
                .0
                .iter()
                .any(|(_, n)| format!("{n:?}").contains(what))
        };
        assert!(shown(&mut h, "Sırada video yok."));
        assert!(
            shown(&mut h, "Denetim Ada kişisinde"),
            "who controls it is told by name"
        );
        assert!(h.button("Yükle").is_none(), "only the host loads");
        // Anyone may queue; Enter queues too when someone else controls it.
        let link = field(&mut h, "YouTube bağlantısı ya da video kimliği").expect("in the tree");
        h.ask(link, Action::Focus);
        h.cx.simulate_input("https://youtu.be/dQw4w9WgXcQ");
        h.keys("enter");
        assert!(matches!(&h.drain()[..],
            [Command::WatchQueueAdd { video_id, .. }] if video_id == "dQw4w9WgXcQ"));
        h.feed(watch(WatchEvent::Queue {
            queue: vec![item("a", "u2"), item("b", "u1")],
            revision: 2,
        }));
        assert!(h.button("Sıradan çıkar: axxxxxxxxxx").is_none(), "not mine");
        let mine = h.button("Sıradan çıkar: bxxxxxxxxxx").expect("mine");
        h.ask(mine, Action::Click);
        assert!(
            matches!(&h.drain()[..], [Command::WatchQueueRemove { item_id, .. }] if item_id == "b")
        );
        assert!(h.button("Sıradakini aç").is_none() && h.button("Öne al: bxxxxxxxxxx").is_none());

        h.feed(watch(WatchEvent::HostChanged {
            new_host_user_id: Some("u1".into()),
        }));
        let up = h.button("Öne al: bxxxxxxxxxx").expect("the host moves");
        h.ask(up, Action::Click);
        assert!(
            matches!(&h.drain()[..], [Command::WatchQueueMove { item_id, to_index: 0, .. }] if item_id == "b")
        );
        let next = h
            .button("Sıradakini aç")
            .expect("the host loads the next one");
        h.ask(next, Action::Click);
        assert!(matches!(&h.drain()[..], [Command::WatchNext { .. }]));
        let give = h
            .button("Denetimi Ada kişisine ver")
            .expect("hand over to someone watching");
        h.ask(give, Action::Click);
        assert!(
            matches!(&h.drain()[..], [Command::WatchHandover { to_user_id, .. }] if to_user_id == "u2")
        );
    }

    #[gpui::test]
    fn a_member_is_found_and_given_a_role_by_name(cx: &mut TestAppContext) {
        use bridge_gpui_client::moderation::{Cmd as ModCmd, Event as ModEvent};
        let mut h = with_messages(cx);
        is_owner(&mut h);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Members, cx));
        members_arrive(&mut h);
        assert!(h.button("Can, Çevrimiçi").is_some());
        let find = field(&mut h, "Üye ara").unwrap();
        h.ask(find, Action::Focus);
        h.cx.simulate_input("zey");
        assert!(h.button("Can, Çevrimiçi").is_none());
        let found = h.button("Zeynep, Çevrimdışı").unwrap();
        h.ask(found, Action::Click);
        assert!(h.button("Mesaj: Zeynep").is_some());
        let roles = h.button("Roller: Zeynep").expect("an owner gives roles");
        h.ask(roles, Action::Click);
        let commands = h.drain();
        let asked = commands.iter().find_map(|c| match c {
            Command::Moderation(ModCmd::LoadRoles { generation, .. }) => Some(*generation),
            _ => None,
        });
        let role = json!({"_id": "r1", "serverId": "s1", "name": "Bahçıvan", "color": "#00ff00",
            "permissions": 1, "position": 1});
        h.feed(NetEvent::Moderation(ModEvent::Roles {
            server_id: "s1".into(),
            roles: vec![serde_json::from_value(role).unwrap()],
            generation: asked.expect("the roles are asked for"),
        }));
        let give = h.button("Rol ata: Bahçıvan").expect("a role to give");
        h.ask(give, Action::Click);
        let told = h.nodes().0;
        let told = |what: &str| told.iter().any(|(_, n)| format!("{n:?}").contains(what));
        assert!(!told("not connected") && !told("henüz bağlı değil"));
        let pending = h.view.read_with(h.cx, |v, _| {
            let pending = v.state.confirm_action.clone().expect("asked first");
            (v.state.meant_by(&pending), pending)
        });
        assert_eq!(pending.0, ["Zeynep (@zeynep)", "Bahçıvan"]);
        assert_eq!((&*pending.1.target, &*pending.1.details), ("u7", "r1"));
    }

    #[gpui::test]
    fn a_rule_of_automod_is_written_without_knowing_json(cx: &mut TestAppContext) {
        use bridge_gpui_client::moderation::Cmd as ModCmd;
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::AutoMod, cx));
        h.drain();
        let press = |h: &mut Harness, name: &str| {
            let button = h.button(name).unwrap_or_else(|| panic!("no {name}"));
            h.ask(button, Action::Click);
        };
        press(&mut h, "OtoMod kuralı ekle");
        press(&mut h, "Çok sayıda bahsetme");
        press(&mut h, "Sil ve sustur");
        let limit = field(&mut h, "Sınır").unwrap();
        h.ask(limit, Action::Focus);
        h.keys("secondary-a");
        h.cx.simulate_input("99");
        press(&mut h, "Kaydet");
        assert!(h.drain().is_empty(), "the server takes 20 at most");
        h.keys("secondary-a");
        let limit = field(&mut h, "Sınır").unwrap();
        h.ask(limit, Action::Focus);
        h.keys("secondary-a");
        h.cx.simulate_input("4");
        press(&mut h, "Kaydet");
        let sent = h.drain();
        let wanted = json!({"action": "delete_and_timeout", "timeoutMs": 60_000,
            "logChannelId": null, "exemptRoles": [], "maxMentions": 4});
        assert!(
            matches!(&sent[..], [Command::Moderation(ModCmd::CreateAutoModRule {
                rule_type, config, enabled: true, .. })]
                if rule_type == "mention_spam" && *config == wanted),
            "{sent:?}"
        );
        assert!(field(&mut h, "Sınır").is_none(), "it is closed");
    }

    #[gpui::test]
    fn what_is_typed_after_opening_the_search_is_not_sent_as_a_message(cx: &mut TestAppContext) {
        use bridge_gpui_client::search::Cmd as SearchCmd;
        let mut h = with_messages(cx);
        let composer = field(&mut h, "Mesaj");
        let written = |h: &mut Harness| {
            h.view
                .read_with(h.cx, |v, cx| v.composer.read(cx).text().to_string())
        };
        if let Some(composer) = composer {
            h.ask(composer, Action::Focus);
        }
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Search, cx));
        h.cx.run_until_parked();
        h.cx.simulate_input("gizli");
        h.keys("enter");
        let sent = h.drain();
        assert!(
            matches!(&sent[..], [Command::Search(SearchCmd::Search { query, channel_id: Some(c), .. })]
                if query == "gizli" && c == "c1"),
            "{sent:?}"
        );
        assert_eq!(written(&mut h), "");
        let (nodes, _) = h.nodes();
        let mut choices = nodes.iter().filter(|(_, n)| n.role() == Role::RadioButton);
        let wide = choices.find(|(_, n)| n.label() == Some("Tüm sunucuda"));
        let wide = wide.unwrap().0;
        h.ask(wide, Action::Click);
        let sent = h.drain();
        assert!(
            matches!(&sent[..], [Command::Search(SearchCmd::Search { query, channel_id: None, .. })]
                if query == "gizli"),
            "{sent:?}"
        );
        // Neither does the message behind the settings hear what is typed.
        h.view.update_in(h.cx, |v, window, cx| {
            v.toggle_panel(Panel::Search, cx);
            window.focus(&gpui::Focusable::focus_handle(v.composer.read(cx), cx));
        });
        h.cx.run_until_parked();
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Profile, cx));
        h.cx.run_until_parked();
        h.cx.simulate_input("x");
        assert_eq!(written(&mut h), "");
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Profile, cx));
        h.cx.run_until_parked();
        h.cx.simulate_input("y");
        assert_eq!(written(&mut h), "y", "and then writing goes on");
    }

    #[gpui::test]
    fn what_a_role_may_do_is_chosen_by_name(cx: &mut TestAppContext) {
        use bridge_gpui_client::moderation::Cmd as ModCmd;
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Roles, cx));
        h.drain();
        let save = h.button("Kaydet").unwrap();
        h.ask(save, Action::Click);
        assert!(h.drain().is_empty(), "it has no name yet");
        let bots = h.button("Bot komutlarını kullan").unwrap();
        h.ask(bots, Action::Click);
        let name = field(&mut h, "Ad").unwrap();
        h.ask(name, Action::Focus);
        h.cx.simulate_input("Botçu");
        let save = h.button("Kaydet").unwrap();
        h.ask(save, Action::Click);
        let sent = h.drain();
        assert!(
            matches!(&sent[..], [Command::Moderation(ModCmd::CreateRole { name, permissions, .. })]
                if name == "Botçu" && *permissions == 0x3_9D01 | 1 << 21),
            "{sent:?}"
        );
    }

    #[gpui::test]
    fn the_account_is_secured_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::social::{SecurityChange, SecurityDone, SecurityPage};
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Security, cx));
        let asked = |h: &mut Harness| match social(h.drain()) {
            SocialCmd::Security { generation, change } => (generation, change),
            other => panic!("{other:?}"),
        };
        let answer = |h: &mut Harness, generation, made| {
            h.feed(NetEvent::Social(SocialEvent::Security {
                generation,
                made: Ok(made),
                me: None,
                result: Ok(SecurityPage::default()),
            }))
        };
        let (generation, _) = asked(&mut h);
        answer(&mut h, generation, SecurityDone::Nothing);

        let press = |h: &mut Harness, name: &str| {
            let button = h.button(name).unwrap_or_else(|| panic!("no {name}"));
            h.ask(button, Action::Click);
        };
        let write = |h: &mut Harness, name: &str, text: &str| {
            let node = field(h, name).unwrap_or_else(|| panic!("no {name}"));
            h.ask(node, Action::Focus);
            h.cx.simulate_input(text);
        };
        press(&mut h, "İki adımlı doğrulamayı aç");
        write(&mut h, "Parolanız", "eski-parola");
        press(&mut h, "Devam et");
        let (generation, change) = asked(&mut h);
        assert!(
            matches!(change, Some(SecurityChange::TwoFactorOn(p)) if p.password == "eski-parola")
        );
        let enrolment = bridge_net::Enrolment {
            secret: "JBSWY3DP".into(),
            picture: None,
        };
        answer(&mut h, generation, SecurityDone::Enrolment(enrolment));
        let told = |h: &mut Harness, what: &str| {
            let nodes = h.nodes().0;
            nodes.iter().any(|(_, n)| format!("{n:?}").contains(what))
        };
        assert!(
            told(&mut h, "JBSWY3DP"),
            "typed where nothing can be scanned"
        );
        write(&mut h, "İki adımlı doğrulama kodu", "123456");
        press(&mut h, "Devam et");
        let (generation, change) = asked(&mut h);
        assert!(
            matches!(change, Some(SecurityChange::TwoFactorConfirm(c)) if c.expose() == "123456")
        );
        let codes = SecurityDone::Codes(vec![Secret::new("aa-1"), Secret::new("bb-2")]);
        answer(&mut h, generation, codes);
        press(&mut h, "Gizli değeri kopyala");
        let copied = h.cx.read_from_clipboard().and_then(|c| c.text());
        assert_eq!(copied.as_deref(), Some("aa-1\nbb-2"));

        press(&mut h, "Parolayı değiştir");
        let gone = h.view.read_with(h.cx, |v, cx| {
            v.security_fields[0].read(cx).text().is_empty()
        });
        assert!(gone, "a password does not stay in its field");
        press(&mut h, "İptal");
        press(&mut h, "Çıkış yap");
        assert_eq!(h.drain(), [Command::SignOut]);
        // The words of the last account are gone, and the form is there for the next.
        h.feed(NetEvent::SignedOut { error: None });
        assert!(
            h.view
                .read_with(h.cx, |v, _| v.state.me.is_none() && v.drafts.is_none())
        );
        write(&mut h, "Kullanıcı Adı", "ben");
        write(&mut h, "Şifre", "x");
        press(&mut h, "Giriş Yap");
        assert!(matches!(&h.drain()[..], [Command::SignIn { username, .. }] if username == "ben"));
    }

    #[gpui::test]
    fn bots_are_managed_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::social::{BotChange, BotPage};
        let mut h = with_messages(cx);
        h.feed(NetEvent::Social(SocialEvent::Permissions {
            server_id: "s1".into(),
            bits: Some(1 << 30),
        }));
        h.view.update(h.cx, |v, cx| v.toggle_panel(Panel::Bots, cx));
        let asked = |h: &mut Harness| match social(h.drain()) {
            SocialCmd::Bots {
                generation, change, ..
            } => (generation, change),
            other => panic!("{other:?}"),
        };
        let answer = |h: &mut Harness, generation, secret: Option<&str>| {
            let listed = json!([{"id": "l1", "name": "Müzik", "installable": true,
                "requestedScopes": ["commands", "messages:reply"]}]);
            let page = BotPage {
                commands: serde_json::from_value(json!([{"name": "zar", "botName": "Z"}])).unwrap(),
                listed: serde_json::from_value(listed).unwrap(),
                feeds: serde_json::from_value(json!([{"_id": "f1", "name": "CI"}])).unwrap(),
                ..BotPage::default()
            };
            h.feed(NetEvent::Social(SocialEvent::Bots {
                generation,
                made: Ok(secret.map(Secret::new)),
                result: Ok(page),
            }));
        };
        let (generation, _) = asked(&mut h);
        answer(&mut h, generation, None);
        let new = h.button("Bot oluştur").unwrap();
        h.ask(new, Action::Click);
        let name = field(&mut h, "Ad").unwrap();
        h.ask(name, Action::Focus);
        h.cx.simulate_input("Zar");
        let save = h.button("Kaydet").unwrap();
        h.ask(save, Action::Click);
        let (generation, change) = asked(&mut h);
        assert!(matches!(change, Some(BotChange::Create { name, .. }) if name == "Zar"));
        answer(&mut h, generation, Some("çok-gizli"));
        let shown = h.nodes().0;
        let told = shown
            .iter()
            .any(|(_, n)| format!("{n:?}").contains("çok-gizli"));
        assert!(!told, "the token stays off the screen");
        let copy = h.button("Gizli değeri kopyala").unwrap();
        h.ask(copy, Action::Click);
        let copied = h.cx.read_from_clipboard().and_then(|c| c.text());
        assert_eq!(copied.as_deref(), Some("çok-gizli"));
        let done = h.button("Kapat").unwrap();
        h.ask(done, Action::Click);
        assert!(h.button("Gizli değeri kopyala").is_none());

        let new = h.button("Olayları başka programa bildir").unwrap();
        h.ask(new, Action::Click);
        for (label, text) in [("Ad", "CI"), ("Adres", "https://ci.example/gizli")] {
            let field = field(&mut h, label).unwrap();
            h.ask(field, Action::Focus);
            h.cx.simulate_input(text);
        }
        assert!(field(&mut h, "İmza anahtarı (isteğe bağlı)").is_some());
        let join = h.button("Katılan üye").unwrap();
        h.ask(join, Action::Click);
        let save = h.button("Kaydet").unwrap();
        h.ask(save, Action::Click);
        let (generation, change) = asked(&mut h);
        let Some(BotChange::Feed { id: None, draft }) = change else {
            panic!("{change:?}")
        };
        assert_eq!(draft.url.as_deref(), Some("https://ci.example/gizli"));
        assert_eq!(draft.events.unwrap(), ["message:new", "member:join"]);
        answer(&mut h, generation, None);
        let button = h.button_like("Dene: CI").unwrap();
        h.ask(button, Action::Click);
        let (generation, change) = asked(&mut h);
        assert!(matches!(change, Some(BotChange::TryFeed(id)) if id == "f1"));
        answer(&mut h, generation, None);

        let add = h.button_like("Sunucuya ekle: Müzik").unwrap();
        h.ask(add, Action::Click);
        assert!(h.drain().is_empty(), "asked first");
        let add = h.button("Sunucuya ekle: Müzik").unwrap();
        h.ask(add, Action::Click);
        assert!(
            matches!(asked(&mut h).1, Some(BotChange::Install { scopes, .. }) if scopes.len() == 2)
        );
        let write = h.button("/zar komutunu yaz").unwrap();
        h.ask(write, Action::Click);
        let text = h
            .view
            .read_with(h.cx, |v, cx| v.composer.read(cx).text().to_string());
        assert_eq!(text, "/zar ");
    }

    #[gpui::test]
    fn stickers_and_sounds_are_used_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::{notes, social::StickerChange};
        let mut h = with_messages(cx);
        let server = h
            .view
            .read_with(h.cx, |v, _| v.state.selected_server.clone());
        h.feed(NetEvent::Social(SocialEvent::Permissions {
            server_id: server.unwrap(),
            bits: Some(1 << 3),
        }));
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Stickers, cx));
        let stickers = |h: &mut Harness| match social(h.drain()) {
            SocialCmd::Stickers {
                generation, change, ..
            } => (generation, change),
            other => panic!("{other:?}"),
        };
        let packs = |h: &mut Harness, generation| {
            let packs = json!([{ "_id": "p1", "name": "Kediler",
                "stickers": [{ "id": "k1", "name": "mır", "url": "/uploads/stickers/a.png" }] }]);
            h.feed(NetEvent::Social(SocialEvent::Stickers {
                generation,
                refused: None,
                result: Ok(serde_json::from_value(packs).unwrap()),
            }));
        };
        let (generation, _) = stickers(&mut h);
        packs(&mut h, generation);
        assert!(h.drain().iter().any(|c| matches!(c,
            Command::Messaging(MsgCmd::FetchAttachment { url }) if url.ends_with("a.png"))));
        let send = h.button_like("Çıkartma: mır").unwrap();
        h.ask(send, Action::Click);
        assert!(matches!(social(h.drain()),
            SocialCmd::SendSticker { pack, sticker, .. } if pack == "p1" && sticker == "k1"));
        let rename = h.button("Yeniden adlandır: mır").unwrap();
        h.ask(rename, Action::Click);
        let name = field(&mut h, "Ad").unwrap();
        h.ask(name, Action::Focus);
        h.cx.simulate_input("!");
        let save = h.button("Kaydet").unwrap();
        h.ask(save, Action::Click);
        let (generation, change) = stickers(&mut h);
        assert!(
            matches!(&change, Some(StickerChange::Rename { name, .. }) if name == "mır!"),
            "{change:?}"
        );
        packs(&mut h, generation);
        assert!(field(&mut h, "Ad").is_none(), "it was saved");
        let delete = h.button_like("Sil: Kediler").unwrap();
        h.ask(delete, Action::Click);
        assert!(h.drain().is_empty(), "asked first");
        let yes = h.button("Sil: Kediler").unwrap();
        h.ask(yes, Action::Click);
        assert_eq!(stickers(&mut h).1, Some(StickerChange::Delete("p1".into())));

        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Sounds, cx));
        let SocialCmd::Sounds { generation, .. } = social(h.drain()) else {
            panic!()
        };
        let sound = json!([{ "_id": "global:pop", "name": "Pop", "emoji": "🪩", "scope": "global",
            "url": "bridge-sound:pop", "favorite": false }]);
        h.feed(NetEvent::Social(SocialEvent::Sounds {
            generation,
            refused: None,
            result: Ok(serde_json::from_value(sound).unwrap()),
        }));
        assert!(h.button("Yeniden adlandır: Pop").is_none(), "built in");
        let play = h.button("Çal: Pop").unwrap();
        h.ask(play, Action::Click);
        assert!(matches!(&h.drain()[..],
            [Command::Note(notes::Cmd::Sound { url, percent: 80, mine: true })] if url == "bridge-sound:pop"));
        // Every collection the web app has, and a search that sorts at once.
        for name in ["Tümü", "Favoriler", "Son çalınanlar", "Sık", "Sunucu"] {
            assert!(h.button(name).is_some(), "{name}");
        }
        let search = |h: &mut Harness, text: &str| {
            h.view.update(h.cx, |v, cx| {
                v.sound_search.update(cx, |f, cx| f.set_text(text, cx));
                let _ = v.state.sort_sounds(text);
            });
            h.cx.run_until_parked();
        };
        assert!(field(&mut h, "Ses ara").is_some());
        search(&mut h, "korna");
        assert!(h.button("Çal: Pop").is_none());
        search(&mut h, "");
        let star = h.button("Favori: Pop").unwrap();
        h.ask(star, Action::Click);
        assert!(matches!(
            social(h.drain()),
            SocialCmd::Sounds {
                change: Some(_),
                ..
            }
        ));
    }

    #[gpui::test]
    fn an_event_is_planned_and_answered_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::social::{EventChange, EventPage};
        let mut h = with_messages(cx);
        let events = |h: &mut Harness| {
            let asked = social(h.drain());
            let SocialCmd::Events {
                generation, change, ..
            } = asked
            else {
                panic!("{asked:?}");
            };
            (generation, change)
        };
        let answer = |h: &mut Harness, generation, change, mine: Option<&str>| {
            let event = json!({"id": "e1", "server_id": "s1", "title": "Turnuva",
                "starts_at": "2099-01-31T18:00:00.000Z", "rsvp_count": 2, "my_rsvp": mine,
                "next_occurrence_at": "2099-01-31T18:00:00.000Z", "my_invitation": "pending",
                "recurrence_freq": "weekly", "recurrence_count": 3, "recurrence_skips": [1]});
            h.feed(NetEvent::Social(SocialEvent::Events {
                generation,
                change,
                made: Ok(true),
                result: Ok(EventPage {
                    events: vec![serde_json::from_value(event).unwrap()],
                    people: None,
                }),
            }));
        };
        let server = h
            .view
            .read_with(h.cx, |v, _| v.state.selected_server.clone());
        h.feed(NetEvent::Social(SocialEvent::Permissions {
            server_id: server.unwrap(),
            bits: Some(1 << 3),
        }));
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Events, cx));
        let (generation, _) = events(&mut h);
        answer(&mut h, generation, None, None);
        let new = h.button("Etkinlik planla").unwrap();
        h.ask(new, Action::Click);
        let title = field(&mut h, "Etkinliğin adı").unwrap();
        h.ask(title, Action::Focus);
        h.cx.simulate_input("Turnuva");
        let start = field(&mut h, "Başlangıç (yıl-ay-gün saat:dakika)").unwrap();
        h.ask(start, Action::Focus);
        h.cx.simulate_input("2099-01-31 18:00");
        assert!(field(&mut h, "Kaç kez (2–52)").is_none());
        let weekly = h
            .nodes()
            .0
            .into_iter()
            .find(|(_, n)| n.role() == Role::RadioButton && n.label() == Some("Her hafta"));
        let weekly = weekly.unwrap().0;
        h.ask(weekly, Action::Click);
        assert!(field(&mut h, "Kaç kez (2–52)").is_some());
        let make = h.button("Etkinlik planla").unwrap();
        h.ask(make, Action::Click);
        let (generation, change) = events(&mut h);
        assert!(
            matches!(&change, Some(EventChange::Create { draft, .. })
                if draft.title == "Turnuva" && draft.repeat.is_some_and(|(_, n)| n == 4)),
            "{change:?}"
        );
        answer(&mut h, generation, change, None);
        assert!(field(&mut h, "Etkinliğin adı").is_none(), "it was made");

        for (label, wanted) in [
            ("Kabul: Turnuva", "Invitation"),
            ("Katılıyorum: Turnuva", "Answer"),
            ("Bu tarihi iptal et: Turnuva, 31.01.2099", "cancelled: true"),
            ("Yeniden yapılsın: Turnuva, 07.02.2099", "cancelled: false"),
        ] {
            let button = h.button_like(label).unwrap_or_else(|| panic!("{label}"));
            h.ask(button, Action::Click);
            let (generation, change) = events(&mut h);
            assert!(format!("{change:?}").contains(wanted), "{change:?}");
            answer(&mut h, generation, change, Some("going"));
        }
        let delete = h.button("Sil: Turnuva").unwrap();
        h.ask(delete, Action::Click);
        assert!(h.drain().is_empty(), "asked first");
        let yes = h.button("Etkinliği sil: Turnuva").unwrap();
        h.ask(yes, Action::Click);
        let (_, change) = events(&mut h);
        assert!(matches!(change, Some(EventChange::Delete(_))));
    }

    #[gpui::test]
    fn a_group_is_made_and_changed_without_a_mouse(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Groups, cx));
        let asked = social(h.drain());
        let SocialCmd::Friends { generation, .. } = asked else {
            panic!("{asked:?}");
        };
        let friend = |id: &str, name: &str| json!({"_id": id, "username": id, "displayName": name});
        let friends = [friend("u2", "Can"), friend("u3", "Ece")];
        h.feed(NetEvent::Social(SocialEvent::Friends {
            generation,
            done: None,
            refused: None,
            lists: Ok(FriendLists {
                friends: serde_json::from_value(json!(friends)).unwrap(),
                ..FriendLists::default()
            }),
        }));
        let new = h.button("Grup kur").unwrap();
        h.ask(new, Action::Click);
        let name = field(&mut h, "Grubun adı").unwrap();
        h.ask(name, Action::Focus);
        h.cx.simulate_input("Ekip");
        let pick = h.button("Can").unwrap();
        h.ask(pick, Action::Click);
        let make = h.button("Grup kur").unwrap();
        h.ask(make, Action::Click);
        let sent = social(h.drain());
        let SocialCmd::Group { generation, change } = sent.clone() else {
            panic!("{sent:?}");
        };
        let made = GroupChange::Create {
            name: "Ekip".into(),
            icon: String::new(),
            members: vec!["u2".into()],
        };
        assert_eq!(change, made);
        let me = h
            .view
            .read_with(h.cx, |v, _| v.state.me.clone())
            .unwrap()
            .id;
        let group = json!({"_id": "g1", "name": "Ekip", "ownerId": me,
            "members": [friend(&me, "Ben"), friend("u2", "Can")]});
        h.feed(NetEvent::Social(SocialEvent::Group {
            generation,
            change: made,
            result: Ok(Some(serde_json::from_value(group).unwrap())),
        }));
        h.drain();
        let add = h.button("Gruba ekle: Ece").unwrap();
        assert!(h.button("Gruptan çıkar: Ben…").is_none());
        h.ask(add, Action::Click);
        let sent = social(h.drain());
        let SocialCmd::Group { generation, change } = sent else {
            panic!("{sent:?}");
        };
        h.feed(NetEvent::Social(SocialEvent::Group {
            generation,
            change,
            result: Err("dolu".into()),
        }));
        let remove = h.button("Gruptan çıkar: Can…").unwrap();
        h.ask(remove, Action::Click);
        assert!(h.drain().is_empty(), "asked first");
        let yes = h.button("Gruptan çıkar: Can").unwrap();
        h.ask(yes, Action::Click);
        let sent = social(h.drain());
        let out = |c: &SocialCmd| {
            matches!(c, SocialCmd::Group { change: GroupChange::Remove { user_id, .. }, .. }
                if user_id == "u2")
        };
        assert!(out(&sent), "{sent:?}");
    }

    #[gpui::test]
    fn a_group_is_called_with_pictures_without_a_mouse(cx: &mut TestAppContext) {
        use bridge_gpui_client::media::CaptureTarget;
        use bridge_gpui_client::messaging::{ConvKey, ConvSummary};
        let mut h = with_messages(cx);
        h.view.update(h.cx, |v, cx| {
            let key = ConvKey::Group("g1".into());
            v.state.inbox.convs = vec![ConvSummary {
                face: Default::default(),
                key: key.clone(),
                title: "Ekip".into(),
                peer_id: None,
                unread: 0,
                last_at: 1.0,
                encrypted: false,
            }];
            v.state.select_conversation(&key);
            cx.notify();
        });
        h.cx.run_until_parked();
        h.drain();
        // Without a codec for pictures only a call with sound is offered.
        let video = bridge_voice::video::VIDEO_CODEC_BUILT;
        let pictures = h.button("Ekip ile görüntülü arama başlat");
        assert_eq!(pictures.is_some(), video);
        let start = pictures.or_else(|| h.button("Ekip kişisini ara")).unwrap();
        h.ask(start, Action::Click);
        let whom = Whom::Group {
            id: "g1".into(),
            name: "Ekip".into(),
        };
        let start = CallCmd::Start { whom, video };
        assert_eq!(h.drain(), vec![Command::Call(start)]);

        let now = |names: &[&str], showing| {
            let people = names.iter().map(|name| Person {
                id: format!("s-{name}"),
                user_id: name.to_string(),
                name: name.to_string(),
                connected: true,
                muted: false,
            });
            NetEvent::Call(CallEvent::Now(Some(Call {
                number: 1,
                user_id: "u1".into(),
                name: "Ekip".into(),
                incoming: false,
                video,
                phase: Phase::Active,
                showing,
                group: Some(Group {
                    id: "g1".into(),
                    name: String::new(),
                    people: people.collect(),
                }),
            })))
        };
        let status = |h: &mut Harness| {
            let (nodes, _) = h.nodes();
            let call = nodes.iter().find(|(id, _)| *id == a11y::CALL_STATUS);
            call.unwrap().1.label().unwrap().to_string()
        };
        h.feed(now(&[], None));
        assert_eq!(status(&mut h), "Ekip grup araması · Henüz kimse katılmadı");
        assert!(h.button("Ekip kişisini ara").is_none(), "one at a time");
        h.feed(now(&["Can", "Ece"], None));
        assert_eq!(status(&mut h), "Ekip grup araması · Can, Ece");
        let show = |target| vec![Command::Call(CallCmd::Show { number: 1, target })];
        assert_eq!(h.button("Kamera").is_some(), video);
        if let Some(camera) = h.button("Kamera") {
            h.ask(camera, Action::Click);
            assert_eq!(h.drain(), show(Some(CaptureTarget::AnyCamera.into())));
            h.feed(now(&["Can"], Some(VideoKind::Camera)));
            let camera = h.button("Kamerayı kapat").unwrap();
            h.ask(camera, Action::Click);
            assert_eq!(h.drain(), show(None));
        }
        h.feed(NetEvent::Call(CallEvent::NoPictures("kamera yok".into())));
        assert!(
            h.view
                .read_with(h.cx, |v, _| v.state.capture_error.is_some())
        );
        // The microphone can be chosen in a call as well.
        assert!(h.button("Medya aygıtları").is_some());
        h.feed(NetEvent::Call(CallEvent::Now(None)));
        assert!(
            h.view
                .read_with(h.cx, |v, _| v.state.capture_error.is_none())
        );
    }

    /// The share picker with its advanced settings open keeps within the window from a small one to 4K: nothing past
    /// its sides, the start and the way out always in sight, and no two buttons drawn over each other (D18-03-04,
    /// D19-11-01, D21-01-14). It is a modal dialog to assistive technology, which is not offered what it covers.
    #[gpui::test]
    fn the_share_picker_keeps_its_place_in_every_window(cx: &mut TestAppContext) {
        use bridge_gpui_client::media::{CaptureChoice, CaptureChoices, CaptureTarget};
        if !bridge_voice::video::VIDEO_CODEC_BUILT {
            return;
        }
        let mut h = with_messages(cx);
        in_room(&mut h);
        let open = h.button("Kamera ve ekran").expect("the button");
        h.ask(open, Action::Click);
        let camera = CaptureChoice::new(
            CaptureTarget::AnyCamera,
            "Masa kamerası ve adı uzun olan bir aygıt",
            None,
        );
        h.feed(NetEvent::CaptureTargets(CaptureChoices {
            choices: vec![camera],
            errors: vec![],
        }));
        let advanced = h.button("Gelişmiş ayarlar").expect("the switch");
        h.ask(advanced, Action::Click);
        assert!(
            h.button("1080p").is_some(),
            "the advanced settings are open"
        );
        // A modal dialog: it holds its own buttons, and what it covers is hidden from assistive technology.
        let (nodes, _) = h.nodes();
        let (_, dialog) = nodes
            .iter()
            .find(|(id, _)| *id == a11y::SHARE_DIALOG)
            .expect("the picker is a dialog");
        assert!(dialog.role() == Role::Dialog && dialog.is_modal());
        let start = h.button("Paylaşmaya başla").unwrap();
        assert!(dialog.children().contains(&start));
        let covered = h
            .button("Bildirimler")
            .expect("the header is still drawn under it");
        let (_, covered) = nodes.iter().find(|(id, _)| *id == covered).unwrap();
        assert!(covered.is_hidden(), "what the picker covers is not offered");
        for (wide, high) in [
            (560., 600.),
            (800., 600.),
            (1280., 800.),
            (1920., 1080.),
            (3840., 2160.),
        ] {
            h.cx.simulate_resize(gpui::size(gpui::px(wide), gpui::px(high)));
            h.cx.run_until_parked();
            let (nodes, _) = h.nodes();
            let (wide, high) = (f64::from(wide), f64::from(high));
            for (id, node) in &nodes {
                let Some(b) = node.bounds() else { continue };
                assert!(
                    b.x0 >= -0.5 && b.x1 <= wide + 0.5,
                    "{wide}x{high}: {:?} ({id:?}) runs from {} to {}",
                    node.label(),
                    b.x0,
                    b.x1
                );
            }
            for name in ["Paylaşmaya başla", "Vazgeç"] {
                let id = h
                    .button(name)
                    .unwrap_or_else(|| panic!("{name} at {wide}x{high}"));
                let (_, node) = nodes.iter().find(|(n, _)| *n == id).unwrap();
                let b = node.bounds().expect("drawn");
                assert!(
                    b.y0 >= -0.5 && b.y1 <= high + 0.5,
                    "{name} at {wide}x{high} is out of sight: {b:?}"
                );
            }
            // The picker's own buttons wholly in the window are never drawn over one another.
            let own = [
                "Paylaşmaya başla",
                "Vazgeç",
                "Gelişmiş ayarlar",
                "1080p",
                "4320p",
                "Kaynak boyutu",
                "240",
                "Otomatik",
                "İşlemci",
                "Bridge seçsin",
                "Ekran kartı",
            ];
            let shown: Vec<_> = nodes
                .iter()
                .filter(|(_, n)| {
                    n.role() == Role::Button && n.label().is_some_and(|l| own.contains(&l))
                })
                .filter_map(|(_, n)| {
                    n.bounds()
                        .map(|b| (n.label().unwrap_or_default().to_string(), b))
                })
                .filter(|(_, b)| b.y0 >= 0. && b.y1 <= high && b.x1 - b.x0 > 1. && b.y1 - b.y0 > 1.)
                .collect();
            for (i, (a, x)) in shown.iter().enumerate() {
                for (b, y) in &shown[i + 1..] {
                    let over = x.x0 < y.x1 - 0.5
                        && y.x0 < x.x1 - 0.5
                        && x.y0 < y.y1 - 0.5
                        && y.y0 < x.y1 - 0.5;
                    let inside = (x.x0 <= y.x0 && x.x1 >= y.x1 && x.y0 <= y.y0 && x.y1 >= y.y1)
                        || (y.x0 <= x.x0 && y.x1 >= x.x1 && y.y0 <= x.y0 && y.y1 >= x.y1);
                    assert!(
                        !over || inside,
                        "{wide}x{high}: {a:?} {x:?} and {b:?} {y:?} overlap"
                    );
                }
            }
        }
    }

    #[gpui::test]
    fn what_is_shared_is_chosen_first_and_looked_for_by_name(cx: &mut TestAppContext) {
        use bridge_gpui_client::media::{
            CaptureAction, CaptureChoice, CaptureChoices, CaptureTarget,
        };
        if !bridge_voice::video::VIDEO_CODEC_BUILT {
            return;
        }
        let mut h = with_messages(cx);
        let attempt = in_room(&mut h);
        let open = h.button("Kamera ve ekran").expect("the button");
        h.ask(open, Action::Click);
        let camera = CaptureChoice::new(CaptureTarget::AnyCamera, "Masa", None);
        h.feed(NetEvent::CaptureTargets(CaptureChoices {
            choices: vec![camera],
            errors: vec![],
        }));
        let start = h.button("Paylaşmaya başla").expect("always in sight");
        let (nodes, _) = h.nodes();
        let (_, node) = nodes.iter().find(|(id, _)| *id == start).unwrap();
        assert!(
            node.is_disabled() && node.description().is_some(),
            "says why"
        );
        h.drain();
        h.ask(start, Action::Click);
        assert!(h.drain().is_empty(), "nothing is chosen");
        assert!(h.button("Vazgeç").is_some());
        // How it is shared is set before, and each on its own only where that is asked for.
        assert!(h.button("1080p").is_none());
        let advanced = h.button("Gelişmiş ayarlar").expect("the switch");
        h.ask(advanced, Action::Click);
        for name in ["1080p", "4320p", "Kaynak boyutu", "240", "Otomatik"] {
            assert!(h.button(name).is_some(), "{name}");
        }
        // D15-05-10: who writes the pictures, kept as chosen; a chip that is not there cannot be chosen.
        use bridge_voice::video::Processing;
        let processor = h.button("İşlemci").expect("the processor");
        h.ask(processor, Action::Click);
        assert_eq!(Processing::chosen(), Processing::Processor);
        if !bridge_voice::video::Codec::H264.by_chip() {
            let chip = h.button("Ekran kartı").expect("the chip");
            let (nodes, _) = h.nodes();
            let (_, node) = nodes.iter().find(|(id, _)| *id == chip).unwrap();
            assert!(
                node.is_disabled() && node.description().is_some(),
                "says why"
            );
        }
        let decides = h.button("Bridge seçsin").expect("Bridge decides");
        h.ask(decides, Action::Click);
        assert_eq!(Processing::chosen(), Processing::Automatic);
        let kbps = |h: &Harness| {
            let v = h.view.clone();
            v.read_with(h.cx, |v, _| v.state.share_how.screen.kbps)
        };
        let (nodes, _) = h.nodes();
        let rate = nodes
            .iter()
            .find(|(_, n)| n.role() == Role::Slider && n.label() == Some("Bit hızı (Mbit/s): yaz"));
        let rate = rate.expect("the number").0;
        h.ask(rate, Action::Click);
        h.keys("secondary-a 1 , 5 enter");
        assert_eq!(kbps(&h), Some(1500), "it is typed");
        assert!(h.button("Vazgeç").is_some(), "and nothing closes");
        let auto = h.button("Otomatik").unwrap();
        h.ask(auto, Action::Click);
        assert_eq!(kbps(&h), None);
        let advanced = h.button("Gelişmiş ayarlar").unwrap();
        h.ask(advanced, Action::Click);
        // Where there is little room the kinds stand in a list of their own.
        h.cx.simulate_resize(gpui::size(gpui::px(560.), gpui::px(760.)));
        h.cx.run_until_parked();
        assert!(h.button("Kameralar (1)").is_none());
        let kinds = h.button("Kaynak türü: Ekranlar").expect("the list");
        h.ask(kinds, Action::Click);
        assert!(h.button("Kameralar (1)").is_some());
        h.cx.simulate_resize(gpui::size(gpui::px(1280.), gpui::px(800.)));
        h.cx.run_until_parked();
        let cameras = h.button("Kameralar (1)").expect("the cameras");
        h.ask(cameras, Action::Click);
        h.keys("x y z");
        assert!(
            h.button_like("Masa").is_none(),
            "it does not answer the search"
        );
        h.keys("backspace backspace backspace m a s");
        // Where there is little room, what is chosen takes the place of the list, and back.
        h.cx.simulate_resize(gpui::size(gpui::px(560.), gpui::px(760.)));
        h.cx.run_until_parked();
        let camera = h.button("Masa, Kamera").expect("it answers the search");
        h.ask(camera, Action::Click);
        assert!(h.button("Masa, Kamera").is_none());
        for name in ["Vazgeç", "Paylaşmaya başla", "Kameramı önizle"] {
            assert!(h.button(name).is_some(), "{name}");
        }
        let large = h.button("Önizlemeyi büyüt").expect("the picture alone");
        h.ask(large, Action::Click);
        h.keys("escape");
        assert!(h.button("Önizlemeyi büyüt").is_some(), "one step back");
        let back = h.button("Kaynaklar").expect("the way back");
        h.ask(back, Action::Click);
        h.cx.simulate_resize(gpui::size(gpui::px(1280.), gpui::px(800.)));
        h.cx.run_until_parked();
        let cameras = h.button("Kameralar (1)").unwrap();
        h.ask(cameras, Action::Click);
        let camera = h.button("Masa, Kamera").expect("the choice is let go");
        h.drain();
        h.ask(camera, Action::Click);
        assert!(h.button("Kameramı önizle").is_some(), "it is still off");
        let sent = h.drain();
        let started = |c: &Command| matches!(c, Command::Capture { .. });
        assert!(!sent.iter().any(started), "choosing is not sharing");
        let start = h.button("Paylaşmaya başla").expect("the start");
        h.ask(start, Action::Click);
        let sent = h.drain();
        // Each size is the nearest to what is liked that this computer can send (the rate set
        // above, and its Automatic, are kept with the screen's size as it can be sent here): a
        // computer whose measured speed is low (a busy CI runner) sends smaller pictures, or fewer
        // a second. Everything else is as it was chosen.
        let shared = sent.iter().find_map(|c| match c {
            Command::Capture {
                attempt: a,
                action: CaptureAction::Start(share),
            } if *a == attempt => Some(share.clone()),
            _ => None,
        });
        let shared = shared.unwrap_or_else(|| panic!("sent: {sent:?}"));
        let liked = bridge_gpui_client::media::How::default();
        let (camera, screen) = (shared.how.camera, shared.how.screen);
        for (size, liked) in [(camera, liked.camera), (screen, liked.screen)] {
            assert!(
                size.high <= liked.high && size.fps <= liked.fps && size.kbps.is_none(),
                "{size:?}"
            );
        }
        let expected = bridge_gpui_client::media::Share {
            name: "Masa".into(),
            how: bridge_gpui_client::media::How {
                camera,
                screen,
                ..liked
            },
            ..CaptureTarget::AnyCamera.into()
        };
        assert_eq!(shared, expected);
        assert!(h.button("Paylaşmaya başla").is_none(), "it closes itself");
        h.view
            .read_with(h.cx, |v, _| assert!(v.state.capture_error.is_none()));
        // What goes on is named, and can be changed and ended where it is named.
        let share = bridge_gpui_client::media::Share {
            name: "Tahta".into(),
            ..CaptureTarget::AnyCamera.into()
        };
        let running = bridge_gpui_client::media::Running {
            share,
            paused: false,
            real: None,
        };
        h.feed(NetEvent::CaptureStatus {
            attempt,
            status: bridge_gpui_client::media::CaptureStatus {
                codec: Default::default(),
                camera: true,
                screen: false,
                running: vec![running],
                most_kbps: None,
            },
        });
        assert!(h.button("Kaynağı veya kaliteyi değiştir").is_some());
        let stop = h.button("Kamerayı kapat").expect("the end");
        h.drain();
        h.ask(stop, Action::Click);
        let kind = bridge_voice::video::VideoKind::Camera;
        let action = CaptureAction::Stop(kind);
        assert!(h.drain().contains(&Command::Capture { attempt, action }));
    }

    /// In a voice channel, connected.
    fn in_room(h: &mut Harness) -> u64 {
        use bridge_gpui_client::state::{VoicePhase, VoiceUi};
        let room = json!({"_id": "v1", "serverId": "s1", "name": "ses", "type": "voice"});
        let room: Channel = serde_json::from_value(room).unwrap();
        let joined = h.view.update(h.cx, |v, _| {
            v.state.channels.get_mut("s1").unwrap().push(room);
            v.state.join_voice("v1")
        });
        let attempt = joined.iter().find_map(|c| match c {
            Command::JoinVoice { attempt, .. } => Some(*attempt),
            _ => None,
        });
        let attempt = attempt.expect("there is a voice channel");
        h.feed(NetEvent::Voice {
            attempt,
            status: VoiceUi {
                channel_id: "v1".into(),
                phase: VoicePhase::Connected,
                sent_frames: 0,
                peers: 1,
                received_rtp: 0,
                lost_rtp: 0,
            },
        });
        attempt
    }

    #[cfg(all(target_os = "macos", feature = "macos-vp8"))]
    #[gpui::test]
    fn a_part_of_a_screen_is_chosen_moved_and_held_to_a_shape_without_a_mouse(
        cx: &mut TestAppContext,
    ) {
        use bridge_gpui_client::media::{CaptureChoice, CaptureChoices, CaptureTarget};
        use bridge_voice::video::macos::Which;
        let mut h = with_messages(cx);
        in_room(&mut h);
        let open = h.button("Kamera ve ekran").expect("the button");
        h.ask(open, Action::Click);
        let mut screen =
            CaptureChoice::new(CaptureTarget::MacScreen(Which::Display(9)), "Ekran 1", None);
        screen.size = Some((2000, 1000));
        h.feed(NetEvent::CaptureTargets(CaptureChoices {
            choices: vec![screen],
            errors: vec![],
        }));
        let screen = h.button_like("Ekran 1").expect("the screen");
        h.ask(screen, Action::Click);
        let left = h.button("Sol yarı").expect("the places");
        h.ask(left, Action::Click);
        let region = |h: &mut Harness| h.button_like("Bölge ").expect("the picture");
        let says = |h: &mut Harness, size: &str| {
            assert!(h.button_like(&format!("Bölge {size}.")).is_some(), "{size}");
        };
        says(&mut h, "1000×1000");
        let picture = region(&mut h);
        h.ask(picture, Action::Focus);
        h.keys("shift-left shift-left shift-up alt-shift-left");
        says(&mut h, "988×999");
        let wide = h.button("En-boy oranı: 16:9").expect("the shapes");
        h.ask(wide, Action::Click);
        says(&mut h, "988×556");
        let picture = region(&mut h);
        h.ask(picture, Action::Focus);
        h.keys("right right down");
        says(&mut h, "988×556");
        let middle = h.button("Ortala").expect("the middle");
        h.ask(middle, Action::Click);
        let reset = h.button("Sıfırla").expect("the way back");
        h.ask(reset, Action::Click);
        says(&mut h, "2000×1000");
    }

    #[gpui::test]
    fn servers_are_made_and_joined_without_a_mouse(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.feed(NetEvent::Social(SocialEvent::Permissions {
            server_id: "s1".into(),
            bits: Some(1 << 1),
        }));
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Servers, cx));
        h.cx.run_until_parked();
        let asked = |h: &mut Harness| match social(h.drain()) {
            SocialCmd::Server { generation, change } => (generation, change),
            other => panic!("{other:?}"),
        };
        let answer = |generation, change, result: Result<&str, &str>| {
            NetEvent::Social(SocialEvent::Server {
                generation,
                change,
                result: result.map(String::from).map_err(String::from),
            })
        };
        let create = h.button("Kanal Oluştur").unwrap();
        h.ask(create, Action::Click);
        let name = field(&mut h, "Kanal adı").expect("in the tree");
        h.ask(name, Action::Focus);
        h.cx.simulate_input("lobi");
        let (nodes, _) = h.nodes();
        let kind = |(_, n): &&(NodeId, _)| {
            let n: &gpui::accessibility::accesskit::Node = n;
            n.role() == Role::RadioButton && n.label() == Some("Ses Kanalı")
        };
        let voice = nodes.iter().find(kind).unwrap().0;
        h.ask(voice, Action::Focus);
        assert_eq!(h.focused(), "Ses Kanalı", "a choice keeps the keyboard");
        h.ask(voice, Action::Click);
        h.ask(name, Action::Focus);
        h.keys("enter");
        let (generation, change) = asked(&mut h);
        assert!(
            matches!(&change, ServerChange::Channel { name, kind, .. }
                if name == "lobi" && kind.code() == "voice"),
            "{change:?}"
        );
        h.feed(answer(generation, change, Ok("lobi")));
        assert!(matches!(&h.drain()[..], [Command::LoadChannels { .. }]));
        assert!(field(&mut h, "Kanal adı").is_none());
        assert_ne!(h.focused(), "", "the keyboard is not lost with the form");

        let join = h.button("Sunucuya katıl").unwrap();
        h.ask(join, Action::Click);
        let code = field(&mut h, "Davet Kodu").expect("in the tree");
        h.ask(code, Action::Focus);
        h.cx.simulate_input("bu kod değil");
        h.keys("enter");
        assert!(h.drain().is_empty());
        assert_eq!(alerts(&mut h).len(), 1, "said why");
        let cancel = h.button("İptal").unwrap();
        h.ask(cancel, Action::Click);

        let invite = h.button("Kişileri Davet Et: Sunucu s1").unwrap();
        h.ask(invite, Action::Click);
        let (generation, change) = asked(&mut h);
        h.feed(answer(generation, change, Ok("https://b/invite/x1")));
        let copy = h.button("Bağlantıyı kopyala: https://b/invite/x1").unwrap();
        h.ask(copy, Action::Click);
        let copied = h.cx.read_from_clipboard().and_then(|c| c.text());
        assert_eq!(copied.as_deref(), Some("https://b/invite/x1"));

        let leave = h.button("Sunucudan ayrıl: Sunucu s1…").unwrap();
        h.ask(leave, Action::Click);
        assert!(h.drain().is_empty(), "asked first");
        let yes = h.button("Sunucudan ayrıl: Sunucu s1").unwrap();
        h.ask(yes, Action::Click);
        assert!(matches!(asked(&mut h).1, ServerChange::Leave { .. }));
    }

    #[gpui::test]
    fn a_server_and_its_channels_are_changed_without_a_mouse(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.feed(NetEvent::Social(SocialEvent::Permissions {
            server_id: "s1".into(),
            bits: Some(1 << 1),
        }));
        h.view.update(h.cx, |v, cx| {
            v.state.servers[0].owner_id = Some("u1".into());
            v.toggle_panel(Panel::Servers, cx);
        });
        h.cx.run_until_parked();
        let changed = |h: &mut Harness| match social(h.drain()) {
            SocialCmd::Server { change, generation } => (generation, change),
            other => panic!("{other:?}"),
        };
        let done = |generation, change| {
            NetEvent::Social(SocialEvent::Server {
                generation,
                change,
                result: Ok("s1".into()),
            })
        };
        let typed = |h: &Harness| {
            let v = h.view.clone();
            v.read_with(h.cx, |v, cx| {
                [&v.server_field, &v.topic_field].map(|f| f.read(cx).text().to_string())
            })
        };
        let rename = h.button("Sunucu Adı: Sunucu s1").unwrap();
        h.ask(rename, Action::Click);
        assert_eq!(typed(&h)[0], "Sunucu s1", "what it is called now");
        let name = field(&mut h, "Sunucu adı").expect("in the tree");
        h.ask(name, Action::Focus);
        h.cx.simulate_input("!");
        h.keys("enter");
        let (generation, change) = changed(&mut h);
        assert!(matches!(&change, ServerChange::Rename { name, .. } if name.ends_with('!')));
        h.feed(done(generation, change));
        h.drain();

        let edit = h.button("Kanal ayarları: genel").unwrap();
        h.ask(edit, Action::Click);
        assert!(matches!(social(h.drain()), SocialCmd::Rules { .. }));
        let topic = field(&mut h, "Konu").expect("in the tree");
        h.ask(topic, Action::Focus);
        h.cx.simulate_input("her şey");
        let slow = h.button("Yavaş mod: 30 saniye").unwrap();
        h.ask(slow, Action::Click);
        let (generation, change) = changed(&mut h);
        let slowed = ChannelSetting::Slow(30);
        assert!(matches!(&change, ServerChange::Set { setting, .. } if *setting == slowed));
        h.feed(done(generation, change));
        h.drain();
        assert_eq!(typed(&h), ["genel", "her şey"], "what was typed stays");
        h.ask(topic, Action::Focus);
        h.keys("enter");
        let (generation, change) = changed(&mut h);
        assert!(matches!(&change, ServerChange::Edit { name, topic, .. }
            if name == "genel" && topic == "her şey"));
        h.feed(done(generation, change));
        h.drain();

        let delete = h.button("Kanalı sil: oyun…").unwrap();
        h.ask(delete, Action::Click);
        assert!(h.drain().is_empty(), "asked first");
        let yes = h.button("Kanalı sil: oyun").unwrap();
        h.ask(yes, Action::Click);
        let (generation, change) = changed(&mut h);
        h.feed(NetEvent::Social(SocialEvent::ServerPassword {
            generation,
            change,
            action: "channel.delete".into(),
            scope: "destructive-admin".into(),
        }));
        let (nodes, _) = h.nodes();
        let password = nodes.iter().any(|(_, n)| n.role() == Role::PasswordInput);
        assert!(password, "the password is asked for");
    }

    #[gpui::test]
    fn channels_are_arranged_and_restricted_without_a_mouse(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.feed(NetEvent::Social(SocialEvent::Permissions {
            server_id: "s1".into(),
            bits: Some(1 << 1),
        }));
        h.view.update(h.cx, |v, cx| {
            let channels = json!([
                {"_id": "c1", "serverId": "s1", "name": "genel", "position": 0, "categoryId": "k1"},
                {"_id": "c2", "serverId": "s1", "name": "oyun", "position": 1, "categoryId": "k1",
                    "nsfw": 1},
                {"_id": "v1", "serverId": "s1", "name": "lobi", "type": "voice", "position": 2},
            ]);
            let categories = json!([{"_id": "k1", "name": "EV"}]);
            let list = ChannelList::new(
                serde_json::from_value(channels).unwrap(),
                serde_json::from_value(categories).unwrap(),
            );
            v.state.channels.insert("s1".into(), list.channels);
            v.state.categories.insert("s1".into(), list.categories);
            v.toggle_panel(Panel::Servers, cx);
        });
        h.cx.run_until_parked();
        let (nodes, _) = h.nodes();
        let game = nodes.iter().find(|(_, n)| n.label() == Some("#oyun"));
        let about = game.unwrap().1.description();
        assert_eq!(about, Some("EV · Yaş sınırı (18+)"));

        let changed = |h: &mut Harness| match social(h.drain()) {
            SocialCmd::Server { change, generation } => (generation, change),
            other => panic!("{other:?}"),
        };
        let done = |generation, change| {
            NetEvent::Social(SocialEvent::Server {
                generation,
                change,
                result: Ok(String::new()),
            })
        };
        assert!(h.button("Yukarı taşı: genel").is_none(), "already first");
        let down = h.button("Aşağı taşı: genel").unwrap();
        h.ask(down, Action::Click);
        let (generation, change) = changed(&mut h);
        assert!(matches!(&change, ServerChange::Arrange { places, .. } if places.len() == 2));
        h.feed(done(generation, change));
        h.drain();

        let new = h.button("Kategori oluştur").unwrap();
        h.ask(new, Action::Click);
        let name = field(&mut h, "Kategori adı").expect("in the tree");
        h.ask(name, Action::Focus);
        h.cx.simulate_input("oyunlar");
        h.keys("enter");
        let (generation, change) = changed(&mut h);
        assert!(matches!(&change, ServerChange::Category {
            change: CategoryChange::Create(name), .. } if name == "oyunlar"));
        h.feed(done(generation, change));
        h.drain();
        assert!(field(&mut h, "Kategori adı").is_none());

        let delete = h.button("Kategoriyi sil: EV…").unwrap();
        h.ask(delete, Action::Click);
        assert!(h.drain().is_empty(), "asked first");
        let yes = h.button("Kategoriyi sil: EV").unwrap();
        h.ask(yes, Action::Click);
        let (generation, change) = changed(&mut h);
        h.feed(done(generation, change));
        h.drain();

        let edit = h.button("Kanal ayarları: genel").unwrap();
        h.ask(edit, Action::Click);
        let SocialCmd::Rules { generation, .. } = social(h.drain()) else {
            panic!("the rules are read")
        };
        let rules = json!({"roles": [{"_id": "r1", "serverId": "s1", "name": "Konuk",
            "color": "#fff", "permissions": 0, "position": 1}], "overrides": []});
        h.feed(NetEvent::Social(SocialEvent::Rules {
            generation,
            refused: None,
            result: Ok(serde_json::from_value(rules).unwrap()),
        }));
        let role = h.button("Konuk").unwrap();
        h.ask(role, Action::Click);
        let deny = h.button("Reddet: Mesaj gönder").unwrap();
        h.ask(deny, Action::Click);
        match social(h.drain()) {
            SocialCmd::Rules { change, .. } => {
                let rule = change.unwrap();
                assert_eq!((&rule.role_id[..], rule.allow, rule.deny), ("r1", 0, 256));
            }
            other => panic!("{other:?}"),
        }
        for (button, setting) in [
            ("Yaş sınırı (18+)", ChannelSetting::AgeLimit(true)),
            ("Kategoriler: Kategorisiz", ChannelSetting::Category(None)),
        ] {
            let button = h.button(button).unwrap();
            h.ask(button, Action::Click);
            let (generation, change) = changed(&mut h);
            assert!(matches!(&change, ServerChange::Set { setting: s, .. } if *s == setting));
            h.feed(done(generation, change));
            h.drain();
        }
    }

    #[gpui::test]
    fn the_own_profile_is_changed_without_a_mouse(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Profile, cx));
        h.cx.run_until_parked();
        let asked = |h: &mut Harness| match social(h.drain()) {
            SocialCmd::Profile { generation, change } => (generation, change),
            other => panic!("{other:?}"),
        };
        let answer = |generation, change, refused: Option<&str>| {
            let me = json!({"_id": "u1", "username": "ben", "displayName": "Ben",
                "bio": "eski", "presenceStatus": "idle"});
            NetEvent::Social(SocialEvent::Profile {
                generation,
                change,
                refused: refused.map(str::to_string),
                me: Some(serde_json::from_value(me).unwrap()),
            })
        };
        let typed = |h: &Harness| {
            let v = h.view.clone();
            v.read_with(h.cx, |v, cx| {
                v.profile_fields
                    .each_ref()
                    .map(|f| f.read(cx).text().to_string())
            })
        };
        let (generation, _) = asked(&mut h);
        h.feed(answer(generation, None, None));
        assert_eq!(typed(&h), ["Ben", "eski", "", ""]);
        let pronouns = field(&mut h, "Zamirler").expect("in the tree");
        h.ask(pronouns, Action::Focus);
        h.cx.simulate_input("o");
        let dnd = h.button("Varlık durumu: Rahatsız etmeyin").unwrap();
        h.ask(dnd, Action::Click);
        let (generation, change) = asked(&mut h);
        assert!(matches!(&change, Some(ProfileChange::Presence { status, .. }) if status == "dnd"));
        h.feed(answer(generation, change, None));
        assert_eq!(typed(&h)[2], "o", "what was typed stays");

        h.ask(pronouns, Action::Focus);
        h.keys("enter");
        let (generation, change) = asked(&mut h);
        assert!(matches!(&change, Some(ProfileChange::Save { pronouns, .. }) if pronouns == "o"));
        h.feed(answer(generation, change, Some("olmaz")));
        assert!(alerts(&mut h).contains(&"olmaz".to_string()));
        assert_eq!(typed(&h)[2], "o", "kept, to be corrected");
        let status = field(&mut h, "Durum yazısı").unwrap();
        h.ask(status, Action::Focus);
        h.cx.simulate_input("kahve");
        h.keys("enter");
        let (_, change) = asked(&mut h);
        assert!(
            matches!(change, Some(ProfileChange::Presence { status, text, .. })
            if status == "idle" && text == "kahve")
        );
    }

    #[gpui::test]
    fn what_is_typed_in_the_profile_waits_until_it_is_taken_back(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        let toggle = |h: &mut Harness| {
            h.view
                .update(h.cx, |v, cx| v.toggle_panel(Panel::Profile, cx));
            h.cx.run_until_parked();
            h.drain();
        };
        let about = |h: &Harness| {
            let v = h.view.clone();
            v.read_with(h.cx, |v, cx| {
                v.profile_fields[1].read(cx).text().to_string()
            })
        };
        toggle(&mut h);
        assert!(h.button("Değişiklikleri geri al").is_none());
        let bio = field(&mut h, "Hakkımda").expect("in the tree");
        h.ask(bio, Action::Focus);
        h.cx.simulate_input("yarım");
        toggle(&mut h);
        toggle(&mut h);
        assert_eq!(about(&h), "yarım");
        let undo = h.button("Değişiklikleri geri al").expect("offered");
        h.ask(undo, Action::Click);
        assert_eq!(about(&h), "");
        assert!(h.button("Değişiklikleri geri al").is_none());

        // The name was changed on another device.
        h.feed(NetEvent::Social(SocialEvent::OwnChanged(
            json!({"displayName": "Başka yerden", "presenceStatus": "dnd"}),
        )));
        let v = h.view.clone();
        let name = v.read_with(h.cx, |v, cx| {
            v.profile_fields[0].read(cx).text().to_string()
        });
        assert_eq!(name, "Başka yerden");
    }

    #[gpui::test]
    fn a_message_is_sent_later_without_a_mouse(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Later, cx));
        h.cx.run_until_parked();
        let asked = |h: &mut Harness| match social(h.drain()) {
            SocialCmd::Later { generation, change } => (generation, change),
            other => panic!("{other:?}"),
        };
        let at = 4_000_000_000_000_i64;
        let answer = |generation, change, refused: Option<&str>| {
            let waiting = json!([{"_id": "m9", "channelId": "c1", "content": "günaydın",
                "sendAt": at}]);
            NetEvent::Social(SocialEvent::Later {
                generation,
                change,
                refused: refused.map(str::to_string),
                result: Ok(serde_json::from_value(waiting).unwrap()),
            })
        };
        let (generation, _) = asked(&mut h);
        h.feed(answer(generation, None, None));
        let typed = |h: &Harness| {
            let v = h.view.clone();
            v.read_with(h.cx, |v, cx| {
                v.later_fields
                    .each_ref()
                    .map(|f| f.read(cx).text().to_string())
            })
        };
        let offered = typed(&h)[1].clone();
        assert_eq!(offered.len(), "2026-12-24 09:30".len(), "{offered}");
        let day = h.button("24 saat: Mesaj gönderim zamanı").unwrap();
        h.ask(day, Action::Click);
        assert!(typed(&h)[1] > offered);

        let text = field(&mut h, "Mesaj metni").expect("in the tree");
        h.ask(text, Action::Focus);
        h.cx.simulate_input("iyi geceler");
        h.keys("enter");
        let (generation, change) = asked(&mut h);
        assert!(
            matches!(&change, Some(LaterChange::Add { text, channel_id, .. })
                if text == "iyi geceler" && channel_id == "c1"),
            "{change:?}"
        );
        h.feed(answer(generation, change.clone(), Some("susturuldun")));
        assert_eq!(typed(&h)[0], "iyi geceler", "kept, to be sent again");
        assert!(alerts(&mut h).contains(&"susturuldun".to_string()));
        h.keys("enter");
        let (generation, _) = asked(&mut h);
        h.feed(answer(generation, change, None));
        assert_eq!(typed(&h)[0], "");

        let (nodes, _) = h.nodes();
        let mut labels = nodes.iter().filter_map(|(_, n)| n.label());
        let cancel = labels.find(|l| l.starts_with("İptal: ") && l.ends_with(": günaydın"));
        let cancel = cancel.expect("what is cancelled is named").to_string();
        let button = h.button(&cancel).unwrap();
        h.ask(button, Action::Click);
        assert!(h.drain().is_empty(), "asked first");
        let no = h.button("İptal").unwrap();
        h.ask(no, Action::Click);
        assert!(h.drain().is_empty(), "the answer was no");
        let button = h.button(&cancel).unwrap();
        h.ask(button, Action::Click);
        let yes = cancel.replacen("İptal", "Sil", 1);
        let yes = h.button(&yes).unwrap();
        h.ask(yes, Action::Click);
        let (_, change) = asked(&mut h);
        assert_eq!(change, Some(LaterChange::Cancel { id: "m9".into() }));
    }

    #[gpui::test]
    fn friends_are_managed_without_a_mouse(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Friends, cx));
        h.cx.run_until_parked();
        let SocialCmd::Friends { generation, .. } = social(h.drain()) else {
            panic!()
        };
        let person = |id: &str, name: &str| json!({"_id": id, "username": id, "displayName": name});
        let lists = |friends: serde_json::Value| FriendLists {
            friends: serde_json::from_value(friends).unwrap(),
            requests: serde_json::from_value(
                json!([{"_id": "f1", "userId": "u3", "sender": person("u3", "Can")}]),
            )
            .unwrap(),
            blocked: serde_json::from_value(json!([{"userId": "u4", "user": null}])).unwrap(),
        };
        let answer = |generation, done, refused| {
            NetEvent::Social(SocialEvent::Friends {
                generation,
                done,
                refused,
                lists: Ok(lists(json!([person("u2", "Zeynep")]))),
            })
        };
        h.feed(answer(generation, None, None));

        // The name is typed into a field that assistive technology knows.
        let (nodes, _) = h.nodes();
        let field = nodes
            .iter()
            .find(|(_, n)| n.role() == Role::TextInput && n.label() == Some("Kullanıcı adı"));
        let field = field.expect("the field is in the tree").0;
        h.ask(field, Action::Focus);
        assert_eq!(h.focused(), "Kullanıcı adı");
        h.cx.simulate_input("yeni");
        h.keys("enter");
        let SocialCmd::Friends { generation, change } = social(h.drain()) else {
            panic!()
        };
        let sent = FriendChange::Request {
            username: "yeni".into(),
        };
        assert_eq!(change, Some(sent.clone()));
        h.feed(answer(generation, None, Some("böyle biri yok".into())));
        let name = |h: &Harness| {
            let v = h.view.clone();
            v.read_with(h.cx, |v, cx| v.friend_name.read(cx).text().to_string())
        };
        assert_eq!(name(&h), "yeni", "kept, to be corrected");
        let (nodes, _) = h.nodes();
        let mut alerts = nodes.iter().filter(|(_, n)| n.role() == Role::Alert);
        assert!(alerts.any(|(_, n)| n.label() == Some("böyle biri yok")));
        h.keys("enter");
        let SocialCmd::Friends { generation, .. } = social(h.drain()) else {
            panic!()
        };
        h.feed(answer(generation, Some(sent), None));
        assert_eq!(name(&h), "", "sent");

        let accept = h.button("Kabul: Can").expect("a request can be accepted");
        h.ask(accept, Action::Click);
        assert!(
            matches!(social(h.drain()), SocialCmd::Friends { change: Some(FriendChange::Answer { accept: true, request_id }), .. } if request_id == "f1")
        );
        assert!(h.button("Engeli kaldır: Bilinmeyen").is_some());

        // Removing somebody is asked about first.
        let remove = h.button("Arkadaşlıktan çıkar: Zeynep").unwrap();
        h.ask(remove, Action::Click);
        assert_eq!(h.drain(), vec![], "nothing yet");
        let cancel = h.button("İptal").expect("the question can be refused");
        h.ask(cancel, Action::Click);
        assert_eq!(h.drain(), vec![]);
        assert!(h.button("İptal").is_none());
    }

    #[gpui::test]
    fn a_message_is_pinned_only_by_whoever_may(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.menu_of("m1");
        assert!(h.button("Metni kopyala").is_some());
        assert!(h.button("Sabitle").is_none());
        h.feed(NetEvent::Social(SocialEvent::Permissions {
            server_id: "s1".into(),
            bits: Some(1 << 9),
        }));
        h.view.update_in(h.cx, |v, window, cx| {
            assert!(v.press_named("pin-m1", window, cx));
        });
        h.cx.run_until_parked();
        assert!(
            matches!(social(h.drain()), SocialCmd::SetPin { pinned: true, message_id, .. } if message_id == "m1")
        );

        h.view.update(h.cx, |v, cx| v.toggle_panel(Panel::Pins, cx));
        h.cx.run_until_parked();
        let SocialCmd::Pins { generation, .. } = social(h.drain()) else {
            panic!()
        };
        h.feed(NetEvent::Social(SocialEvent::Pins {
            generation,
            result: Ok(vec![
                msg("m1", "c1", 1.0, "merhaba"),
                msg("old", "c1", 0.0, "eski"),
            ]),
        }));
        assert!(h.button("Sabitlemeyi Kaldır: Ayşe: merhaba").is_some());
        let old = h.button("Ayşe: eski").expect("a pin can be gone to");
        h.ask(old, Action::Click);
        assert!(h.drain().is_empty(), "the history is not here yet");
        let page = |messages: Vec<Message>, cursor: Option<&str>| bridge_net::MessagePage {
            has_more: cursor.is_some(),
            next_cursor: None,
            prev_cursor: cursor.map(Into::into),
            messages,
        };
        let history = |page, older| NetEvent::History {
            channel_id: "c1".into(),
            page,
            older,
        };
        h.feed(history(
            page(vec![msg("m1", "c1", 1.0, "merhaba")], Some("k1")),
            false,
        ));
        let asked = |h: &mut Harness| match &h.drain()[..] {
            [Command::LoadHistory { cursor, .. }] => cursor.clone(),
            other => panic!("{other:?}"),
        };
        assert_eq!(asked(&mut h).as_deref(), Some("k1"), "older ones are read");
        h.feed(history(
            page(vec![msg("m0", "c1", 0.5, "ara")], Some("k0")),
            true,
        ));
        assert_eq!(asked(&mut h).as_deref(), Some("k0"), "and older ones");
        h.feed(history(
            page(vec![msg("old", "c1", 0.0, "eski")], None),
            true,
        ));
        assert!(h.drain().is_empty());
        let shown = |h: &mut Harness| h.view.read_with(h.cx, |v, _| v.state.shown.clone());
        assert_eq!(shown(&mut h).as_deref(), Some("old"));
        // One that is nowhere is said, not ignored.
        h.view
            .update(h.cx, |v, cx| v.show_message("c1", "gone", cx));
        h.feed(NetEvent::Message(msg("m9", "c1", 9.0, "yeni")));
        let notice = h.view.read_with(h.cx, |v, _| v.state.inbox.notice.clone());
        assert!(notice.unwrap().contains("bulunamadı"));
    }

    #[gpui::test]
    fn a_saved_message_can_be_reminded_of(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Saved, cx));
        h.cx.run_until_parked();
        let SocialCmd::Saved { generation, .. } = social(h.drain()) else {
            panic!()
        };
        let items = json!([
            {"id": "v1", "preview": "selam", "sender": {"displayName": "Zeynep"},
             "destination": {"type": "dm", "user": {"_id": "u2"}}},
            {"id": "v2", "unavailable": true, "remindAt": 1}]);
        h.feed(NetEvent::Social(SocialEvent::Saved {
            generation,
            refused: false,
            result: Ok(serde_json::from_value(items).unwrap()),
        }));
        let before = ui::now_ms() as i64;
        let hour = h.button("1 saat: Zeynep: selam").expect("a reminder");
        h.ask(hour, Action::Click);
        let SocialCmd::Saved {
            change: Some(SavedChange::Remind { id, at: Some(at) }),
            ..
        } = social(h.drain())
        else {
            panic!()
        };
        let ahead = at - before;
        assert!(
            id == "v1" && (3_600_000..3_660_000).contains(&ahead),
            "{ahead}"
        );
        let gone = "Artık erişilemeyen kaydedilmiş mesaj";
        assert!(h.button(&format!("1 saat: {gone}")).is_none());
        assert!(h.button(&format!("Hatırlatıcıyı kaldır: {gone}")).is_some());
    }

    /// What the server says waits: a mention in `c1` and a private message.
    fn notices(filter: &str) -> NetEvent {
        let response = serde_json::from_value(json!({
            "items": [
                {"id": "n1", "kind": "mention", "unreadCount": 1, "createdAt": 5.0,
                 "sender": {"_id": "u2", "displayName": "Ayşe"}, "preview": "bakar mısın",
                 "destination": {"type": "channel", "messageId": "m1", "channelId": "c1",
                    "serverId": "s1", "channel": {"_id": "c1", "name": "genel"},
                    "server": {"_id": "s1", "name": "Ekip"}}},
                {"id": "dm:d9", "kind": "dm", "unreadCount": 3, "createdAt": 4.0,
                 "sender": {"_id": "u3", "displayName": "Mert"}, "preview": "selam",
                 "destination": {"type": "dm", "dmId": "d9"}}
            ],
            "counts": {"all": 4, "mentions": 1, "dms": 3}, "filter": filter
        }))
        .unwrap();
        NetEvent::Notifications(notifications::Event::Inbox {
            generation: 1,
            response,
        })
    }

    #[gpui::test]
    fn a_notice_leads_to_what_it_is_about(cx: &mut TestAppContext) {
        use notifications::Cmd;
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Notifications, cx));
        h.feed(notices("all"));
        h.drain();
        assert!(h.button("Tümü 4").is_some());

        // Narrowed down: an answer to the earlier question comes too late.
        h.press_button("Özel mesajlar 3");
        let asked = h.drain();
        assert!(
            asked.iter().any(|c| matches!(
                c,
                Command::Notifications(Cmd::LoadInbox { filter, .. }) if filter == "dms"
            )),
            "{asked:?}"
        );
        h.feed(notices("mentions"));
        h.view.read_with(h.cx, |v, _| {
            assert!(v.state.notifications.as_ref().unwrap().loading);
        });
        h.feed(notices("dms"));

        // A new one asks again while the list is on screen.
        h.feed(NetEvent::Messaging(MsgEvent::Live(MessagingEvent::Dm(
            serde_json::from_value(json!({
                "_id": "x1", "dmId": "d9", "userId": "u3", "displayName": "Mert",
                "content": "orada mısın", "createdAt": 6.0
            }))
            .unwrap(),
        ))));
        let asked = h.drain();
        assert!(
            asked
                .iter()
                .any(|c| matches!(c, Command::Notifications(Cmd::LoadInbox { .. }))),
            "{asked:?}"
        );
        h.feed(notices("dms"));

        let (nodes, _) = h.nodes();
        let named = |start: &str| {
            let names = nodes.iter().filter_map(|(_, n)| n.label());
            let mut names = names.filter(|name| name.starts_with(start));
            names.next().map(str::to_string).expect("shown")
        };
        let private = named("Mert mesaj gönderdi, selam");
        let mention = named("Ayşe senden bahsetti, Ekip · #genel, bakar mısın");
        h.press_button(&private);
        let asked = h.drain();
        assert!(
            asked.iter().any(|c| matches!(
                c,
                Command::Notifications(Cmd::MarkRead { id, filter, .. })
                    if id == "dm:d9" && filter == "dms"
            )),
            "{asked:?}"
        );
        h.view.read_with(h.cx, |v, _| {
            assert_eq!(v.state.inbox.selected, Some(ConvKey::Dm("d9".into())));
        });
        h.press_button(&mention);
        h.view.read_with(h.cx, |v, _| {
            assert_eq!(v.state.inbox.selected, None);
            assert_eq!(v.state.selected_channel.as_deref(), Some("c1"));
        });
        // Read without being opened.
        h.drain();
        h.press_button("Okundu say: Mert mesaj gönderdi");
        assert!(matches!(
            h.drain().as_slice(),
            [Command::Notifications(Cmd::MarkRead { .. })]
        ));
    }

    #[gpui::test]
    fn a_channel_is_kept_silent_for_a_while(cx: &mut TestAppContext) {
        use notifications::Cmd;
        let mut h = with_messages(cx);
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::NotificationPrefs, cx));
        let answer = |h: &mut Harness<'_>, prefs: serde_json::Value| {
            let asked = h.drain();
            let generation = asked.iter().find_map(|c| match c {
                Command::Notifications(
                    Cmd::LoadPrefs { generation, .. }
                    | Cmd::PutChannelPref { generation, .. }
                    | Cmd::PutWatchWords { generation, .. },
                ) => Some(*generation),
                _ => None,
            });
            h.feed(NetEvent::Notifications(notifications::Event::Prefs {
                generation: generation.expect("asked"),
                prefs: serde_json::from_value(prefs).unwrap(),
            }));
            asked
        };
        answer(
            &mut h,
            json!({"serverLevel": "default", "watchWords": ["köprü", "yayın"]}),
        );
        assert!(h.button("#genel kanalında bildir: 1 saat").is_none());
        h.press_button("#genel kanalında bildir: Sessiz");
        let silent = json!({"serverLevel": "default", "watchWords": ["köprü", "yayın"],
            "channels": [{"channelId": "c1", "level": "mute", "muteUntil": null}]});
        answer(&mut h, silent.clone());
        let before = chrono::Utc::now().timestamp_millis() as u64;
        h.press_button("#genel kanalında bildir: 1 saat");
        let asked = answer(&mut h, silent);
        let until = asked.iter().find_map(|c| match c {
            Command::Notifications(Cmd::PutChannelPref {
                channel_id,
                level,
                mute_until,
                ..
            }) if channel_id == "c1" && level == "mute" => *mute_until,
            _ => None,
        });
        let ahead = until.expect("an end") - before;
        assert!((3_600_000..3_660_000).contains(&ahead), "{ahead}");

        // A watched word is corrected in place, with the keyboard.
        h.press_button("Düzenle: yayın");
        h.view.read_with(h.cx, |v, cx| {
            assert_eq!(v.watch_words_text_field.read(cx).text(), "yayın");
        });
        h.view.update(h.cx, |v, cx| {
            v.watch_words_text_field
                .update(cx, |f, cx| f.set_text("sürüm", cx))
        });
        h.keys("enter");
        let asked = h.drain();
        assert!(
            asked.iter().any(|c| matches!(
                c,
                Command::Notifications(Cmd::PutWatchWords { keywords, .. })
                    if keywords == &["köprü", "sürüm"]
            )),
            "{asked:?}"
        );
    }

    #[gpui::test]
    fn tab_reaches_every_button_of_every_panel(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        for panel in [
            Panel::Search,
            Panel::Notifications,
            Panel::NotificationPrefs,
            Panel::Moderation,
            Panel::Roles,
            Panel::AutoMod,
            Panel::Community,
            Panel::Portability,
            Panel::Center,
            Panel::Friends,
            Panel::Pins,
            Panel::Saved,
            Panel::Appeals,
        ] {
            h.view.update(h.cx, |v, cx| v.toggle_panel(panel, cx));
            h.cx.run_until_parked();
            h.drain();
            let (nodes, _) = h.nodes();
            let ids: BTreeSet<u64> = nodes.iter().map(|(id, _)| id.0).collect();
            assert_eq!(ids.len(), nodes.len(), "no two nodes share an id");
            let root = nodes.iter().find(|(id, _)| *id == a11y::ROOT).unwrap();
            let mut left: BTreeSet<(u64, String)> = nodes
                .iter()
                .filter(|(id, n)| n.role() == Role::Button && root.1.children().contains(id))
                .map(|(id, n)| (id.0, n.label().unwrap_or_default().to_string()))
                .collect();
            assert!(left.len() >= 9, "{panel:?}: {left:?}");
            assert!(left.iter().all(|(_, label)| !label.trim().is_empty()));
            for _ in 0..nodes.len() {
                h.keys("tab");
                let (_, focus) = h.nodes();
                left.retain(|(id, _)| *id != focus.0);
            }
            assert!(left.is_empty(), "{panel:?}, out of reach: {left:?}");
        }
    }

    #[gpui::test]
    fn a_ban_is_appealed_and_the_appeal_of_somebody_else_decided(cx: &mut TestAppContext) {
        use bridge_gpui_client::social::{AppealChange, AppealPage, Cmd, Event};
        let sent = |h: &mut Harness| {
            h.drain().into_iter().find_map(|c| match c {
                Command::Social(Cmd::Appeals {
                    generation, change, ..
                }) => Some((generation, change)),
                _ => None,
            })
        };
        let mut h = with_messages(cx);
        h.drain();
        h.view
            .update(h.cx, |v, cx| v.toggle_panel(Panel::Appeals, cx));
        h.cx.run_until_parked();
        let (generation, _) = sent(&mut h).expect("the list is asked for");
        let far = 4_000_000_000_000_i64;
        let decision = serde_json::json!({"id": "d1", "serverId": "s7", "serverName": "Bahçe",
            "action": "ban", "reason": "spam", "at": 1, "until": far, "appeal": null});
        let open = serde_json::json!({"id": "a1", "serverId": "s1", "serverName": "Orman",
            "action": "timeout", "reason": "", "statement": "neden?", "appellantName": "Cem",
            "decidedAt": 1});
        let page = AppealPage {
            mine: vec![serde_json::from_value(decision).unwrap()],
            open: vec![serde_json::from_value(open).unwrap()],
            for_others: 0,
        };
        let answer = |h: &mut Harness, generation, change, page: &AppealPage| {
            h.feed(NetEvent::Social(Event::Appeals {
                generation,
                change,
                refused: None,
                result: Ok(page.clone()),
            }));
        };
        answer(&mut h, generation, None, &page);

        let write = h.button("İtiraz et: Yasaklama · Bahçe").unwrap();
        h.ask(write, Action::Click);
        let send = h.button("İtirazı gönder").expect("the form is there");
        h.view.update(h.cx, |v, cx| {
            v.appeal_field
                .update(cx, |f, cx| f.set_text("Ben değildim.", cx))
        });
        h.ask(send, Action::Click);
        let (generation, change) = sent(&mut h).unwrap();
        let expected = AppealChange::Send {
            decision_id: "d1".into(),
            text: "Ben değildim.".into(),
        };
        assert_eq!(change, Some(expected));
        answer(&mut h, generation, change, &page);

        let review = h.button("İtirazı karara bağla: Cem · Susturma").unwrap();
        h.ask(review, Action::Click);
        let written = h
            .view
            .read_with(h.cx, |v, cx| v.appeal_field.read(cx).text().to_string());
        assert_eq!(written, "", "the appeal is not the answer to another one");
        let mistaken = h.button("Kararda hata var").unwrap();
        h.ask(mistaken, Action::Click);
        let (_, change) = sent(&mut h).unwrap();
        assert!(matches!(change, Some(AppealChange::Decide { id, .. }) if id == "a1"));
    }

    #[gpui::test]
    fn the_keyboard_is_never_left_on_a_button_that_is_gone(cx: &mut TestAppContext) {
        let mut h = with_messages(cx);
        h.view.update(h.cx, |v, cx| {
            v.state.open_thread("m1");
            cx.notify();
        });
        h.cx.run_until_parked();
        let close = h.button("Kapat").expect("the thread can be closed");
        h.ask(close, Action::Focus);
        assert_eq!(h.focused(), "Kapat");
        h.keys("enter");
        h.cx.simulate_event(gpui::KeyUpEvent {
            keystroke: gpui::Keystroke::parse("enter").unwrap(),
        });
        h.cx.run_until_parked();
        let open = |v: &ClientView, _: &gpui::App| v.state.inbox.thread.is_some();
        assert!(!h.view.read_with(h.cx, open));
        assert_eq!(h.focused(), "Mesaj", "typing works again");
    }
}

/// The keys that fold the navigation away and bring it back (D12-04-08): the sidebar with Ctrl+B (Cmd on a Mac), the
/// rail of servers and modules with Ctrl+Shift+B; each again brings it back.
#[gpui::test]
fn the_navigation_folds_away_and_comes_back_by_its_keys(cx: &mut TestAppContext) {
    let mut h = setup(cx);
    let folded = |h: &mut Harness| {
        h.view.read_with(h.cx, |v, _| {
            (v.state.layout.sidebar_hidden, v.state.layout.rail_hidden)
        })
    };
    assert_eq!(folded(&mut h), (false, false));
    h.cx.simulate_keystrokes("secondary-b");
    assert_eq!(folded(&mut h), (true, false), "the sidebar folds away");
    h.cx.simulate_keystrokes("secondary-shift-b");
    assert_eq!(folded(&mut h), (true, true), "the rail too");
    h.cx.simulate_keystrokes("secondary-b");
    h.cx.simulate_keystrokes("secondary-shift-b");
    assert_eq!(folded(&mut h), (false, false), "and both come back");
}

/// The command key with a number opens the modules from anywhere, in the order of their list (D12-04-07): the
/// community's, the workspace's, the knowledge's, the media's and the automation's first panel; a module that needs a
/// voice room says so rather than opening.
#[gpui::test]
fn the_number_keys_open_the_modules_from_anywhere(cx: &mut TestAppContext) {
    let mut h = setup(cx);
    let panel = |h: &mut Harness| h.view.read_with(h.cx, |v, _| v.state.active_panel);
    for (key, opened) in [
        ("secondary-2", Panel::Servers),
        ("secondary-5", Panel::Events),
        ("secondary-6", Panel::Pages),
        ("secondary-7", Panel::Sounds),
        ("secondary-8", Panel::Bots),
    ] {
        h.cx.simulate_keystrokes(key);
        assert_eq!(panel(&mut h), Some(opened), "{key}");
    }
    h.view.update(h.cx, |v, _| v.state.inbox.notice = None);
    h.cx.simulate_keystrokes("secondary-3");
    let notice = h.view.read_with(h.cx, |v, _| v.state.inbox.notice.clone());
    assert!(
        notice.is_some(),
        "Play needs a voice room first, and says so"
    );
}
