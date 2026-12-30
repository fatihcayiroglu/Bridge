//! Headless GPUI regression tests for the durable encrypted channel outbox (G8).
//!
//! Real views, real key bindings, real encrypted stores (bridge-core); the network is a
//! scripted backend peer (commands out / events in), so these run without a server. They
//! verify, at the wiring level:
//!
//! - a submit persists the entry BEFORE dispatch and the server ACK removes it;
//! - a final failure marks the entry `failed`; a user retry re-dispatches with the SAME
//!   ackId and `attempts + 1`;
//! - a full queue or an unavailable store REFUSES the send (fail closed): nothing is
//!   dispatched, the composer text is restored and the draft survives — and a retry
//!   cannot bypass the refusal;
//! - offline submits are HELD and replayed on reconnect in queue order, one immediately
//!   then one per second (P7 B1: never a burst), with the same ackIds, and a reconnect
//!   flap during the paced replay never double-dispatches;
//! - a dropped connection re-queues in-flight entries for the next reconnect;
//! - after a restart on the same encrypted database a `sending` entry is restored to
//!   `queued` and replayed with the SAME ackId, and the database never holds plaintext;
//! - entries are account-scoped: a second account on the same database sees none of them.
//!
//! The two-process verification against a REAL server is tests/live_outbox.rs.

use std::{path::PathBuf, sync::Arc, time::Duration};

#[path = "support/access.rs"]
mod access_test;
use access_test::{channels_reply, servers_reply};

use bridge_core::{
    crypto::LocalKey,
    outbox::{LOCAL_OUTBOX_MAX_ENTRIES, OutboxEntry, OutboxState},
    store::{KeyProvider, MemoryKeyProvider},
};
use bridge_gpui_client::{
    backend::{BackendPeer, link},
    drafts::{DraftOpener, Drafts},
    social::Cmd as SocialCmd,
    spawn_event_pump,
    state::{Command, ConnState, Delivery, NetEvent},
    ui::{self, ClientView},
};
use bridge_net::{Channel, Server, User};
use gpui::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;

fn server(id: &str) -> Server {
    serde_json::from_value(json!({"_id": id, "name": format!("Sunucu {id}")})).unwrap()
}
fn channel(id: &str, name: &str) -> Channel {
    serde_json::from_value(json!({"_id": id, "serverId": "s1", "name": name, "type": "text"}))
        .unwrap()
}

/// Stands in for the OS credential store across a simulated restart: keys outlive the
/// view, and the provider reports itself durable (the real binding is covered by
/// durable_drafts.rs).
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
    /// Only the `Send` commands (a reconnect also re-loads history, which is fine).
    fn drain_sends(&mut self) -> Vec<Command> {
        self.drain()
            .into_iter()
            .filter(|c| matches!(c, Command::Send { .. }))
            .collect()
    }
    fn composer_text(&mut self) -> String {
        self.view
            .read_with(self.cx, |v, cx| v.composer.read(cx).text().to_string())
    }
    fn outbox_entries(&mut self) -> Vec<OutboxEntry> {
        self.view.read_with(self.cx, |v, _| {
            v.channel_outbox()
                .expect("outbox enabled")
                .read()
                .expect("outbox readable")
        })
    }
    fn ack_of(cmds: &[Command]) -> String {
        match cmds.first().expect("a send") {
            Command::Send { ack_id, .. } => ack_id.clone(),
            _ => unreachable!(),
        }
    }
}

/// The base URL of the scripted backend (only the outbox binding sees it).
const BASE: &str = "http://localhost:3901";

fn setup(cx: &mut TestAppContext, opener: DraftOpener, online: bool) -> Harness<'_> {
    setup_as(cx, opener, "u1", online)
}

fn setup_as<'a>(
    cx: &'a mut TestAppContext,
    opener: DraftOpener,
    user: &str,
    online: bool,
) -> Harness<'a> {
    cx.update(ui::bind_keys);
    let (ui_link, peer) = link();
    let commands = ui_link.commands.clone();
    let base = BASE.to_string();
    let (view, cx) = cx.add_window_view(move |window, cx| {
        let mut view = ClientView::new(commands, window, cx);
        view.set_draft_opener(opener);
        // Production wiring order: the outbox is enabled before login.
        view.enable_channel_outbox(&base, cx);
        view
    });
    let weak = view.downgrade();
    cx.update(|_, cx| spawn_event_pump(weak, ui_link.events, cx));
    cx.run_until_parked();
    let mut h = Harness { view, peer, cx };
    let me: User =
        serde_json::from_value(json!({"_id": user, "username": "ben", "displayName": "Ben"}))
            .unwrap();
    h.feed(NetEvent::LoggedIn { user: me });
    if online {
        h.feed(NetEvent::Connection(ConnState::Online));
    }
    let load_servers = h.drain();
    h.feed(servers_reply(&load_servers, vec![server("s1")]));
    let load_channels = h.drain();
    h.feed(channels_reply(
        &load_channels,
        "s1",
        vec![channel("c1", "genel"), channel("c2", "oyun")],
    ));
    let mut expected = vec![
        Command::JoinChannel {
            channel_id: "c1".into(),
        },
        Command::LoadHistory {
            channel_id: "c1".into(),
            cursor: None,
        },
    ];
    if online {
        expected.push(Command::Social(SocialCmd::Permissions {
            server_id: "s1".into(),
        }));
    }
    assert_eq!(h.drain(), expected);
    h
}

/// One `(user_id, record_id, envelope)` row per outbox record in the database.
fn outbox_rows(db: &std::path::Path) -> Vec<(String, String, Vec<u8>)> {
    let conn = rusqlite::Connection::open(db).unwrap();
    let mut stmt = conn
        .prepare("SELECT user_id, record_id, envelope FROM local_first_records WHERE namespace = 'outbox'")
        .unwrap();
    stmt.query_map([], |row| {
        let envelope: String = row.get(2)?;
        Ok((row.get(0)?, row.get(1)?, envelope.into_bytes()))
    })
    .unwrap()
    .collect::<Result<Vec<_>, _>>()
    .unwrap()
}

#[gpui::test]
fn submit_persists_the_entry_before_dispatch_and_the_ack_removes_it(cx: &mut TestAppContext) {
    let mut h = setup(cx, Drafts::in_memory_opener(), true);
    h.cx.simulate_input("kuyruğa giren mesaj ğüşöç");
    h.cx.simulate_keystrokes("enter");
    let cmds = h.drain_sends();
    assert_eq!(cmds.len(), 1, "{cmds:?}");
    let Command::Send {
        ack_id,
        content,
        channel_id,
        ..
    } = cmds[0].clone()
    else {
        unreachable!()
    };
    assert_eq!(
        (content.as_str(), channel_id.as_str()),
        ("kuyruğa giren mesaj ğüşöç", "c1")
    );
    // Persisted BEFORE dispatch: exactly this ackId, already `sending`, one attempt.
    let entries = h.outbox_entries();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].ack_id(), ack_id);
    assert_eq!(entries[0].state(), OutboxState::Sending);
    assert_eq!(entries[0].attempts(), 1.0);
    assert!(
        !h.view
            .read_with(h.cx, |v, _| v.channel_outbox().unwrap().durable()),
        "prototype store is in-memory"
    );
    assert_eq!(
        h.composer_text(),
        "",
        "the draft is consumed by the durable entry"
    );

    h.feed(NetEvent::SendAcked {
        ack_id: ack_id.clone(),
        message_id: "srv-1".into(),
    });
    assert!(
        h.outbox_entries().is_empty(),
        "the acknowledgement removes the entry"
    );
    h.feed(NetEvent::SendAcked {
        ack_id: ack_id.clone(),
        message_id: "srv-1".into(),
    });
    assert!(h.outbox_entries().is_empty(), "a duplicate ack is harmless");
    h.view.read_with(h.cx, |v, _| {
        let row = v.state.current_log().unwrap().rows.last().unwrap();
        assert_eq!(
            (row.id.as_str(), row.content.as_str()),
            ("srv-1", "kuyruğa giren mesaj ğüşöç")
        );
        assert_eq!(row.delivery, Delivery::Sent);
    });
}

#[gpui::test]
fn a_final_failure_marks_the_entry_failed_and_a_retry_reuses_the_ack_id(cx: &mut TestAppContext) {
    let mut h = setup(cx, Drafts::in_memory_opener(), true);
    h.cx.simulate_input("başarısız olacak");
    h.cx.simulate_keystrokes("enter");
    let ack_id = Harness::ack_of(&h.drain_sends());
    h.feed(NetEvent::SendFailed {
        ack_id: ack_id.clone(),
        error: "reddedildi: hız sınırı".into(),
    });
    let entries = h.outbox_entries();
    assert_eq!(
        (entries.len(), entries[0].state()),
        (1, OutboxState::Failed)
    );
    assert_eq!(entries[0].last_error(), Some("reddedildi: hız sınırı"));
    assert_eq!(entries[0].attempts(), 1.0);
    h.view.read_with(h.cx, |v, _| {
        assert!(matches!(
            v.state.current_log().unwrap().rows.last().unwrap().delivery,
            Delivery::Failed { .. }
        ));
    });

    // The user retries: same ackId, attempts + 1, re-dispatched.
    let view = h.view.clone();
    h.cx.update(|_, cx| view.update(cx, |v, cx| v.retry_channel(&ack_id, cx)));
    let cmds = h.drain_sends();
    assert_eq!(cmds.len(), 1, "{cmds:?}");
    assert_eq!(Harness::ack_of(&cmds), ack_id);
    let entries = h.outbox_entries();
    assert_eq!(
        (entries.len(), entries[0].state(), entries[0].attempts()),
        (1, OutboxState::Sending, 2.0)
    );
    h.feed(NetEvent::SendAcked {
        ack_id,
        message_id: "srv-2".into(),
    });
    assert!(h.outbox_entries().is_empty());
}

#[gpui::test]
fn offline_sends_are_held_and_replayed_in_order_one_per_second(cx: &mut TestAppContext) {
    let mut h = setup(cx, Drafts::in_memory_opener(), false);
    for text in ["bir", "iki", "üç"] {
        h.cx.simulate_input(text);
        h.cx.simulate_keystrokes("enter");
    }
    // Nothing is dispatched while offline: the entries ARE the durable record.
    assert!(h.drain_sends().is_empty(), "held, not dispatched");
    let entries = h.outbox_entries();
    assert_eq!(
        entries.iter().map(|e| e.content()).collect::<Vec<_>>(),
        ["bir", "iki", "üç"]
    );
    assert!(entries.iter().all(|e| e.state() == OutboxState::Queued));
    assert_eq!(h.composer_text(), "");

    // Reconnect: exactly ONE send goes out immediately (P7 B1: never a burst)…
    h.feed(NetEvent::Connection(ConnState::Online));
    let first = h.drain_sends();
    assert_eq!(first.len(), 1, "{first:?}");
    assert_eq!(content_of(&first), "bir");
    let ack_bir = Harness::ack_of(&first);
    // …a reconnect flap during the paced replay must not double-dispatch…
    h.feed(NetEvent::Connection(ConnState::Reconnecting));
    h.feed(NetEvent::Connection(ConnState::Online));
    assert!(
        h.drain_sends().is_empty(),
        "single replay owner across the flap"
    );
    // …then one send per second, in queue order.
    h.cx.executor().advance_clock(Duration::from_millis(1000));
    h.cx.run_until_parked();
    let second = h.drain_sends();
    assert_eq!(second.len(), 1, "{second:?}");
    assert_eq!(content_of(&second), "iki");
    h.cx.executor().advance_clock(Duration::from_millis(1000));
    h.cx.run_until_parked();
    let third = h.drain_sends();
    assert_eq!(third.len(), 1, "{third:?}");
    assert_eq!(content_of(&third), "üç");
    assert!(
        h.drain_sends().is_empty(),
        "the queue is drained, nothing re-sent"
    );

    // A later paced sweep replays the interrupted send with its original ACK
    // identifier, without needing a synthetic second Online notification.
    h.cx.executor().advance_clock(Duration::from_millis(1000));
    h.cx.run_until_parked();
    let again = h.drain_sends();
    assert_eq!(again.len(), 1, "{again:?}");
    assert_eq!(
        (
            content_of(&again).as_str(),
            Harness::ack_of(&again).as_str()
        ),
        ("bir", ack_bir.as_str())
    );
    for cmds in [&first, &second, &third, &again] {
        h.feed(NetEvent::SendAcked {
            ack_id: Harness::ack_of(cmds),
            message_id: "srv-x".into(),
        });
    }
    assert!(h.outbox_entries().is_empty());
}

fn content_of(cmds: &[Command]) -> String {
    match cmds.first().expect("a send") {
        Command::Send { content, .. } => content.clone(),
        _ => unreachable!(),
    }
}

#[gpui::test]
fn paced_replay_rechecks_connection_and_settles_a_deferred_echo(cx: &mut TestAppContext) {
    let mut h = setup(cx, Drafts::in_memory_opener(), false);
    for text in ["bir", "iki"] {
        h.cx.simulate_input(text);
        h.cx.simulate_keystrokes("enter");
    }
    h.feed(NetEvent::Connection(ConnState::Online));
    let first = h.drain_sends();
    let ack_id = Harness::ack_of(&first);
    h.feed(NetEvent::ChannelSendDeferred {
        ack_id: ack_id.clone(),
        error: "transport unavailable".into(),
    });
    h.feed(NetEvent::Connection(ConnState::Offline));
    h.cx.executor().advance_clock(Duration::from_secs(1));
    h.cx.run_until_parked();
    assert!(
        h.drain_sends().is_empty(),
        "a delayed replay must never send offline"
    );

    h.feed(NetEvent::Connection(ConnState::Online));
    let replay = h.drain_sends();
    assert_eq!(Harness::ack_of(&replay), ack_id);
    h.feed(NetEvent::SendAcked {
        ack_id,
        message_id: "server-first".into(),
    });
    h.view.read_with(h.cx, |view, _| {
        let rows = &view.state.current_log().unwrap().rows;
        assert_eq!(rows.iter().filter(|row| row.content == "bir").count(), 1);
        assert!(
            rows.iter()
                .any(|row| row.id == "server-first" && row.delivery == Delivery::Sent)
        );
    });
    h.cx.executor().advance_clock(Duration::from_secs(1));
    h.cx.run_until_parked();
    let second = h.drain_sends();
    assert_eq!(content_of(&second), "iki");
    h.feed(NetEvent::SendAcked {
        ack_id: Harness::ack_of(&second),
        message_id: "server-second".into(),
    });
    assert!(h.outbox_entries().is_empty());
}

#[gpui::test]
fn an_answer_that_waits_for_the_connection_still_answers(cx: &mut TestAppContext) {
    let mut h = setup(cx, Drafts::in_memory_opener(), true);
    let asked = serde_json::json!({"_id": "asked", "channelId": "c1", "userId": "u2",
        "displayName": "Ayşe", "content": "Soru?", "createdAt": 5.0});
    h.feed(NetEvent::Message(serde_json::from_value(asked).unwrap()));
    h.feed(NetEvent::Connection(ConnState::Offline));
    let view = h.view.clone();
    h.cx.update(|_, cx| {
        view.update(cx, |v, cx| {
            assert!(v.state.begin_answer("asked"));
            cx.notify();
        })
    });
    h.cx.simulate_input("cevap");
    h.cx.simulate_keystrokes("enter");
    assert!(h.drain_sends().is_empty(), "held");
    let entries = h.outbox_entries();
    let kept = bridge_gpui_client::outbox::reply_to(&entries[0]);
    assert_eq!(kept, Some("asked"));
    h.feed(NetEvent::Connection(ConnState::Online));
    let sent = h.drain_sends();
    assert!(
        matches!(&sent[..], [Command::Send { reply_to: Some(id), .. }] if id == "asked"),
        "{sent:?}"
    );
}

#[gpui::test]
fn a_dropped_connection_requeues_in_flight_sends_for_the_next_reconnect(cx: &mut TestAppContext) {
    let mut h = setup(cx, Drafts::in_memory_opener(), true);
    h.cx.simulate_input("uçarken düşen");
    h.cx.simulate_keystrokes("enter");
    let ack_id = Harness::ack_of(&h.drain_sends());
    assert_eq!(h.outbox_entries()[0].state(), OutboxState::Sending);

    h.feed(NetEvent::Connection(ConnState::Reconnecting));
    assert_eq!(
        h.outbox_entries()[0].state(),
        OutboxState::Queued,
        "in-flight entry re-queued"
    );

    // Reconnect: replayed with the SAME ackId.
    h.feed(NetEvent::Connection(ConnState::Online));
    let cmds = h.drain_sends();
    assert_eq!(cmds.len(), 1, "{cmds:?}");
    assert_eq!(Harness::ack_of(&cmds), ack_id);
    h.feed(NetEvent::SendAcked {
        ack_id,
        message_id: "srv-9".into(),
    });
    assert!(h.outbox_entries().is_empty());
}

#[gpui::test]
fn a_full_queue_refuses_the_send_keeps_the_text_and_cannot_be_bypassed_by_a_retry(
    cx: &mut TestAppContext,
) {
    let mut h = setup(cx, Drafts::in_memory_opener(), true);
    let view = h.view.clone();
    h.cx.update(|_, cx| {
        let v = view.read(cx);
        let outbox = v.channel_outbox().expect("outbox enabled");
        for i in 0..LOCAL_OUTBOX_MAX_ENTRIES {
            outbox
                .queue_send(
                    "s1",
                    "c1",
                    &format!("kuyruk dolu {i}"),
                    &format!("fill-{i}"),
                    1_000.0 + i as f64,
                )
                .expect("within capacity");
        }
        assert!(
            outbox
                .queue_send("s1", "c1", "fazladan", "fill-ekstra", 9_999.0)
                .is_err(),
            "at capacity the queue refuses"
        );
        // Same ackId twice: still one entry (dedup by ackId).
        outbox
            .queue_send("s1", "c1", "yeniden", "fill-0", 9_998.0)
            .expect("replace, not duplicate");
        let entries = outbox.read().unwrap();
        assert_eq!(entries.len(), LOCAL_OUTBOX_MAX_ENTRIES);
        assert_eq!(entries.iter().filter(|e| e.ack_id() == "fill-0").count(), 1);
        assert_eq!(
            entries
                .iter()
                .find(|e| e.ack_id() == "fill-0")
                .unwrap()
                .content(),
            "yeniden"
        );
    });

    h.cx.simulate_input("  kuyruk doluyken gönderilen ğüş  ");
    h.cx.simulate_keystrokes("enter");
    assert!(
        h.drain_sends().is_empty(),
        "refused: nothing dispatched without durability"
    );
    assert_eq!(
        h.composer_text(),
        "  kuyruk doluyken gönderilen ğüş  ",
        "composer text preserved"
    );
    let ack_id = h.view.read_with(h.cx, |v, _| {
        match &v.state.current_log().unwrap().rows.last().unwrap().delivery {
            Delivery::Failed { ack_id, .. } => ack_id.clone(),
            other => panic!("row not failed: {other:?}"),
        }
    });
    h.view.read_with(h.cx, |v, _| {
        // The draft was never cleared: a crash now loses nothing typed.
        assert_eq!(
            v.drafts
                .as_ref()
                .unwrap()
                .load("s1", "c1", ui::now_ms())
                .unwrap()
                .as_deref(),
            Some("  kuyruk doluyken gönderilen ğüş  ")
        );
    });

    // The retry button must not bypass the full queue either (fail closed).
    let view = h.view.clone();
    h.cx.update(|_, cx| view.update(cx, |v, cx| v.retry_channel(&ack_id, cx)));
    assert!(
        h.drain_sends().is_empty(),
        "retry refused while the queue is full"
    );
    assert_eq!(h.composer_text(), "  kuyruk doluyken gönderilen ğüş  ");
}

#[gpui::test]
fn an_unavailable_store_refuses_sends_fail_closed(cx: &mut TestAppContext) {
    // The durable store cannot be opened (here: the opener fails): with the
    // outbox enabled, no send may leave without durability.
    let opener: DraftOpener = Arc::new(|_| None);
    let mut h = setup(cx, opener, true);
    assert!(
        h.view.read_with(h.cx, |v, _| v.channel_outbox().is_none()),
        "no store, no outbox"
    );
    h.cx.simulate_input("deposuz gönderim");
    h.cx.simulate_keystrokes("enter");
    assert!(h.drain_sends().is_empty(), "refused: nothing dispatched");
    assert_eq!(h.composer_text(), "deposuz gönderim");
    h.view.read_with(h.cx, |v, _| {
        assert!(matches!(
            v.state.current_log().unwrap().rows.last().unwrap().delivery,
            Delivery::Failed { .. }
        ));
    });
}

#[gpui::test]
fn a_restart_replays_the_durable_queue_with_the_same_ack_id_and_no_plaintext(
    cx: &mut TestAppContext,
) {
    let dir =
        std::env::temp_dir().join(format!("bridge-gpui-outbox-restart-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let keys: Arc<dyn KeyProvider> = Arc::new(PersistentTestKeys(MemoryKeyProvider::new()));
    let path = dir.join("drafts.sqlite");
    let opener = |keys: Arc<dyn KeyProvider>, path: PathBuf| -> DraftOpener {
        Arc::new(move |user: &str| Some(Drafts::durable_with(user, &path, keys.clone()).unwrap()))
    };

    let ack_id;
    {
        let mut h = setup(cx, opener(keys.clone(), path.clone()), true);
        h.cx.simulate_input("yeniden başlatmada kalan ğüş");
        h.cx.simulate_keystrokes("enter");
        let cmds = h.drain_sends();
        assert_eq!(cmds.len(), 1, "{cmds:?}");
        ack_id = Harness::ack_of(&cmds);
        // The process dies with the entry in flight: the ack never arrives.
        assert_eq!(h.outbox_entries()[0].state(), OutboxState::Sending);
    }

    // The database holds exactly one outbox record, and no plaintext content.
    let rows = outbox_rows(&path);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0, "u1");
    assert_eq!(
        rows[0].1,
        format!(
            "transport-v1-{}",
            bridge_core::crypto::local_digest_hex(BASE)
        )
    );
    let needle = "yeniden başlatmada kalan".as_bytes();
    assert!(
        !rows[0].2.windows(needle.len()).any(|w| w == needle),
        "plaintext content in the outbox envelope"
    );

    // A new process on the same profile: `sending` becomes `queued` (same ackId).
    let mut h = setup(cx, opener(keys, path.clone()), false);
    assert!(
        h.view
            .read_with(h.cx, |v, _| v.channel_outbox().unwrap().durable())
    );
    let entries = h.outbox_entries();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].ack_id(), ack_id);
    assert_eq!(entries[0].state(), OutboxState::Queued);
    assert_eq!(entries[0].content(), "yeniden başlatmada kalan ğüş");
    // Going online replays it with the SAME ackId; the ack drains it.
    h.feed(NetEvent::Connection(ConnState::Online));
    let cmds = h.drain_sends();
    assert_eq!(cmds.len(), 1, "{cmds:?}");
    assert_eq!(Harness::ack_of(&cmds), ack_id);
    h.feed(NetEvent::SendAcked {
        ack_id,
        message_id: "srv-2".into(),
    });
    assert!(h.outbox_entries().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui::test]
fn outbox_entries_are_scoped_to_the_signed_in_account(cx: &mut TestAppContext) {
    let dir = std::env::temp_dir().join(format!(
        "bridge-gpui-outbox-accounts-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let keys: Arc<dyn KeyProvider> = Arc::new(PersistentTestKeys(MemoryKeyProvider::new()));
    let path = dir.join("drafts.sqlite");
    let opener = |keys: Arc<dyn KeyProvider>, path: PathBuf| -> DraftOpener {
        Arc::new(move |user: &str| Some(Drafts::durable_with(user, &path, keys.clone()).unwrap()))
    };

    // Account u1 queues one send and the process dies before the ack.
    {
        let mut h = setup(cx, opener(keys.clone(), path.clone()), true);
        h.cx.simulate_input("u1'in girdisi ğüş");
        h.cx.simulate_keystrokes("enter");
        assert_eq!(h.drain_sends().len(), 1);
        assert_eq!(h.outbox_entries().len(), 1);
    }

    // A second account on the same device database sees NONE of it…
    let mut h = setup_as(cx, opener(keys.clone(), path.clone()), "u2", true);
    assert!(h.outbox_entries().is_empty(), "account-scoped store");
    // …and can queue its own.
    h.cx.simulate_input("u2'nin girdisi");
    h.cx.simulate_keystrokes("enter");
    assert_eq!(h.drain_sends().len(), 1);
    assert_eq!(h.outbox_entries().len(), 1);
    assert_eq!(h.outbox_entries()[0].content(), "u2'nin girdisi");

    // Both accounts have their own outbox record in the same database.
    let mut users: Vec<String> = outbox_rows(&path).into_iter().map(|r| r.0).collect();
    users.sort();
    assert_eq!(users, ["u1", "u2"]);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A view whose drafts live in `file`, reopened with `keys` as often as is asked.
fn setup_in<'a>(
    cx: &'a mut TestAppContext,
    file: &std::path::Path,
    keys: &Arc<dyn KeyProvider>,
    room: &Arc<std::sync::atomic::AtomicBool>,
) -> Harness<'a> {
    let (path, keys, room) = (file.to_path_buf(), keys.clone(), room.clone());
    let opener: DraftOpener = Arc::new(move |user: &str| {
        let room = room.load(std::sync::atomic::Ordering::SeqCst);
        room.then(|| Drafts::durable_with(user, &path, keys.clone()).ok())?
    });
    let mut h = setup_as(cx, opener.clone(), "u1", true);
    let file = file.to_path_buf();
    h.view
        .update(h.cx, |v, _| v.keep_drafts_with(file, opener.clone()));
    let me = json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
    h.feed(NetEvent::LoggedIn {
        user: serde_json::from_value(me).unwrap(),
    });
    h.drain();
    h
}

impl Harness<'_> {
    fn press(&mut self, key: &str) -> bool {
        self.cx.run_until_parked();
        let done = self
            .view
            .update_in(self.cx, |v, window, cx| v.press_named(key, window, cx));
        self.cx.run_until_parked();
        done
    }
    fn send(&mut self, text: &str) -> Vec<Command> {
        self.cx.simulate_input(text);
        self.cx.simulate_keystrokes("enter");
        self.drain_sends()
    }
}

fn test_keys() -> Arc<dyn KeyProvider> {
    Arc::new(PersistentTestKeys(MemoryKeyProvider::new()))
}

#[gpui::test]
fn a_damaged_store_is_repaired_on_request_and_never_deleted(cx: &mut TestAppContext) {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("drafts.sqlite");
    let room = Arc::new(true.into());
    std::fs::write(&file, vec![9; 9000]).unwrap();
    let mut h = setup_in(cx, &file, &test_keys(), &room);
    assert!(h.send("önce").is_empty(), "nothing leaves without a choice");
    assert_eq!(std::fs::read(&file).unwrap(), vec![9; 9000], "untouched");

    assert!(h.press("keep-mend"));
    assert!(!h.press("keep-mend"), "the bar is gone");
    let aside: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.to_string_lossy().contains(".damaged-"))
        .collect();
    assert_eq!(aside.len(), 1);
    assert_eq!(std::fs::read(&aside[0]).unwrap(), vec![9; 9000]);
    assert_eq!(h.composer_text(), "önce", "what was written is still there");
    h.cx.simulate_keystrokes("enter");
    assert_eq!(h.drain_sends().len(), 1);
    assert!(
        h.view
            .read_with(h.cx, |v, _| v.channel_outbox().unwrap().durable())
    );
}

#[gpui::test]
fn going_on_without_saving_is_a_choice_and_moves_along_later(cx: &mut TestAppContext) {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("drafts.sqlite");
    let room = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut h = setup_in(cx, &file, &test_keys(), &room);
    assert!(h.send("bir").is_empty());
    assert!(h.press("keep-mend"), "tried again, and still no place");
    h.cx.simulate_keystrokes("enter");
    assert!(h.drain_sends().is_empty(), "trying again is no consent");

    assert!(h.press("keep-nothing"));
    assert!(!h.press("keep-nothing"), "asked once");
    assert!(!file.exists(), "nothing is written in plain text either");
    h.cx.simulate_keystrokes("enter");
    let ack = Harness::ack_of(&h.drain_sends());
    assert_eq!(h.outbox_entries().len(), 1);

    // There is room again: what waits is taken along, and not sent twice.
    room.store(true, std::sync::atomic::Ordering::SeqCst);
    h.view.update(h.cx, |v, cx| v.keep_after_all(cx));
    h.cx.run_until_parked();
    assert!(
        h.view
            .read_with(h.cx, |v, _| v.channel_outbox().unwrap().durable())
    );
    let entries = h.outbox_entries();
    assert_eq!(entries[0].ack_id(), ack);
    assert_eq!(entries[0].state(), OutboxState::Sending);
    assert!(h.drain_sends().is_empty(), "already on its way");
}

#[gpui::test]
fn entries_of_a_lost_key_do_not_stop_sending_for_good(cx: &mut TestAppContext) {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("drafts.sqlite");
    let room = Arc::new(true.into());
    {
        let old = Drafts::durable_with("u1", &file, test_keys()).unwrap();
        bridge_gpui_client::outbox::ChannelOutbox::new(old.shared_store(), "u1", BASE)
            .queue_send("s1", "c1", "eski", "ack-old", 1.0)
            .unwrap();
    }
    let mut h = setup_in(cx, &file, &test_keys(), &room);
    assert!(h.send("yeni").is_empty());
    assert!(h.press("keep-mend"));
    h.cx.simulate_keystrokes("enter");
    assert_eq!(h.drain_sends().len(), 1);
}
