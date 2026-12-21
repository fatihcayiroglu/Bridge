//! Live messaging-parity tests (workstream G2) against a REAL disposable Bridge server
//! (`prototypes/gpui-client/devserver/up.sh`). No mocks: every assertion is the production server's
//! answer. Like `live_server`, this target has `test = false` and runs only when named:
//! `BRIDGE_DEV_URL=http://127.0.0.1:3901 cargo test -p bridge-net --test live_messaging`.
//! Kept apart from `live_server` so that runner's exact 4-test summary stays unchanged.

use std::time::Duration;

use bridge_net::{
    Api, ApiError, BeforeCursor, Message, MessagingEvent, Realtime, RealtimeEvent, messaging,
    random_id,
};
use serde_json::Value;
use tokio::sync::mpsc::UnboundedReceiver;

const T: Duration = Duration::from_secs(15);

fn base() -> String {
    std::env::var("BRIDGE_DEV_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .expect("BRIDGE_DEV_URL must identify the isolated live test server")
}

struct Account {
    api: Api,
    token: String,
    id: String,
}

async fn account(base: &str, tag: &str) -> Account {
    let api = Api::new(base).unwrap();
    let username = format!("g2_{tag}_{}", &random_id("x")[2..12]);
    let password = format!("Gp-{}!", &random_id("p")[2..18]);
    let s = api
        .register(&username, &password, &format!("{tag} Şule"))
        .await
        .expect("register");
    Account {
        api,
        token: s.token,
        id: s.user.id,
    }
}

async fn connect(base: &str, a: &Account) -> (Realtime, UnboundedReceiver<RealtimeEvent>) {
    Realtime::connect(base, &a.token, T)
        .await
        .expect("socket connect")
}

/// A received event in one shape: channel `message:new` or a classified messaging broadcast.
#[derive(Debug)]
enum Seen {
    ChannelNew(Message),
    Messaging(MessagingEvent),
}

async fn next_seen(
    rx: &mut UnboundedReceiver<RealtimeEvent>,
    what: &str,
    pred: impl Fn(&Seen) -> bool,
) -> Seen {
    tokio::time::timeout(T, async {
        loop {
            let seen = match rx.recv().await {
                Some(RealtimeEvent::Other { event, payload }) => {
                    match messaging::classify(&event, &payload) {
                        Some(m) => Seen::Messaging(m),
                        None => continue,
                    }
                }
                Some(RealtimeEvent::MessageNew(m)) => Seen::ChannelNew(*m),
                Some(_) => continue,
                None => panic!("event stream closed waiting for {what}"),
            };
            if pred(&seen) {
                return seen;
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("{what} within timeout"))
}

async fn next_event(
    rx: &mut UnboundedReceiver<RealtimeEvent>,
    what: &str,
    pred: impl Fn(&MessagingEvent) -> bool,
) -> MessagingEvent {
    match next_seen(rx, what, |s| matches!(s, Seen::Messaging(m) if pred(m))).await {
        Seen::Messaging(m) => m,
        Seen::ChannelNew(_) => unreachable!(),
    }
}

/// Assert that no matching broadcast arrives for a while (negative realtime checks).
async fn no_event(
    rx: &mut UnboundedReceiver<RealtimeEvent>,
    pred: impl Fn(&MessagingEvent) -> bool,
) {
    let r = tokio::time::timeout(Duration::from_millis(1500), async {
        loop {
            match rx.recv().await {
                Some(RealtimeEvent::Other { event, payload }) => {
                    if let Some(m) = messaging::classify(&event, &payload)
                        && pred(&m)
                    {
                        return m;
                    }
                }
                Some(_) => {}
                None => std::future::pending::<()>().await,
            }
        }
    })
    .await;
    assert!(r.is_err(), "unexpected event: {r:?}");
}

fn refusal_code(e: &ApiError) -> Option<String> {
    match e {
        ApiError::Refused { payload, .. } => payload
            .get("code")
            .and_then(Value::as_str)
            .map(str::to_string),
        _ => None,
    }
}

fn nonce() -> String {
    random_id("g2n")
}

#[tokio::test(flavor = "multi_thread")]
async fn dm_open_send_receive_history_unread_and_reactions() {
    let base = base();
    let alice = account(&base, "alice").await;
    let bob = account(&base, "bob").await;
    let (art, mut aev) = connect(&base, &alice).await;
    let (brt, mut bev) = connect(&base, &bob).await;

    let conv = alice
        .api
        .dm_open(&alice.token, &bob.id)
        .await
        .expect("dm open");
    assert_eq!(conv.id, messaging::dm_id(&alice.id, &bob.id));
    assert_eq!(
        conv.other.as_ref().map(|u| u.id.as_str()),
        Some(bob.id.as_str())
    );

    // Send: the own echo carries the nonce; the peer gets the canonical row without it.
    let n1 = nonce();
    let sent = art
        .dm_send(&bob.id, "Merhaba Bob 👋", &n1, T)
        .await
        .expect("dm:send");
    assert_eq!(sent.content, "Merhaba Bob 👋");
    assert_eq!(sent.dm_id.as_deref(), Some(conv.id.as_str()));
    assert_eq!(sent.client_nonce.as_deref(), Some(n1.as_str()));
    let got = next_event(
        &mut bev,
        "dm:message",
        |e| matches!(e, MessagingEvent::Dm(m) if m.id == sent.id),
    )
    .await;
    let MessagingEvent::Dm(peer_copy) = got else {
        unreachable!()
    };
    assert_eq!(
        peer_copy.client_nonce, None,
        "the nonce is private to the sender"
    );
    assert_eq!(peer_copy.author_id.as_deref(), Some(alice.id.as_str()));

    // Retry with the same nonce: same stored row, no second message.
    let again = art
        .dm_send(&bob.id, "Merhaba Bob 👋", &n1, T)
        .await
        .expect("retry");
    assert_eq!(again.id, sent.id);

    // Unread for bob is exactly one; loading the history marks it read.
    let list = bob.api.dm_list(&bob.token).await.expect("dm list");
    let row = list
        .iter()
        .find(|c| c.id == conv.id)
        .expect("conversation listed for bob");
    assert_eq!(row.unread_count, 1);
    let hist = bob
        .api
        .dm_messages(&bob.token, &conv.id, 50, None)
        .await
        .expect("history");
    assert_eq!(
        hist.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec![sent.id.as_str()]
    );
    let list = bob.api.dm_list(&bob.token).await.unwrap();
    assert_eq!(
        list.iter().find(|c| c.id == conv.id).unwrap().unread_count,
        0
    );

    // Paging with the composite cursor: oldest → newest pages, no overlap, nothing lost.
    let mut ids = vec![sent.id.clone()];
    for i in 0..4 {
        ids.push(
            art.dm_send(&bob.id, &format!("sayfa {i}"), &nonce(), T)
                .await
                .unwrap()
                .id,
        );
    }
    let newest = alice
        .api
        .dm_messages(&alice.token, &conv.id, 2, None)
        .await
        .unwrap();
    assert_eq!(
        newest.iter().map(|m| m.id.clone()).collect::<Vec<_>>(),
        ids[3..].to_vec()
    );
    let older = alice
        .api
        .dm_messages(
            &alice.token,
            &conv.id,
            2,
            Some(&BeforeCursor::of(&newest[0])),
        )
        .await
        .unwrap();
    assert_eq!(
        older.iter().map(|m| m.id.clone()).collect::<Vec<_>>(),
        ids[1..3].to_vec()
    );
    let oldest = alice
        .api
        .dm_messages(
            &alice.token,
            &conv.id,
            2,
            Some(&BeforeCursor::of(&older[0])),
        )
        .await
        .unwrap();
    assert_eq!(
        oldest.iter().map(|m| m.id.clone()).collect::<Vec<_>>(),
        ids[..1].to_vec()
    );

    // Reactions: room join, toggle on (both see it), toggle off.
    art.dm_join(&conv.id).await.unwrap();
    brt.dm_join(&conv.id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await; // dm:join has no acknowledgement
    let r = brt
        .dm_react(&conv.id, &sent.id, "🎉", T)
        .await
        .expect("dm react on");
    assert_eq!(r.get("🎉"), Some(&vec![bob.id.clone()]));
    next_event(&mut aev, "dm:reaction", |e| {
        matches!(e, MessagingEvent::DmReaction { message_id, reactions, .. }
            if *message_id == sent.id && reactions.contains_key("🎉"))
    })
    .await;
    let r = brt
        .dm_react(&conv.id, &sent.id, "🎉", T)
        .await
        .expect("dm react off");
    assert!(r.is_empty(), "{r:?}");
    let stored = bob
        .api
        .dm_messages(&bob.token, &conv.id, 50, None)
        .await
        .unwrap();
    assert!(
        stored
            .iter()
            .find(|m| m.id == sent.id)
            .unwrap()
            .reactions
            .is_empty()
    );

    // Refusals are typed and echo the nonce: unknown recipient, empty body.
    let e = art
        .dm_send("no-such-user-g2", "x", &nonce(), T)
        .await
        .unwrap_err();
    assert_eq!(refusal_code(&e).as_deref(), Some("USER_NOT_FOUND"), "{e:?}");
    let e = art.dm_send(&bob.id, "   ", &nonce(), T).await.unwrap_err();
    assert_eq!(refusal_code(&e).as_deref(), Some("EMPTY_MESSAGE"), "{e:?}");
    assert_eq!(art.pending_correlated(), 0, "no waiter leaks");
    art.close().await;
    brt.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn group_create_send_receive_history_and_membership() {
    let base = base();
    let alice = account(&base, "galice").await;
    let bob = account(&base, "gbob").await;
    let carol = account(&base, "gcarol").await;
    let dave = account(&base, "gdave").await;
    let (art, _aev) = connect(&base, &alice).await;
    let (brt, mut bev) = connect(&base, &bob).await;
    let (drt, _dev) = connect(&base, &dave).await;

    let group = alice
        .api
        .gdm_create(
            &alice.token,
            "Proje Ekibi",
            &[bob.id.clone(), carol.id.clone()],
        )
        .await
        .expect("create group");
    assert_eq!(group.name, "Proje Ekibi");
    assert_eq!(group.members.len(), 3);
    next_event(
        &mut bev,
        "gdm:created",
        |e| matches!(e, MessagingEvent::GroupCreated(g) if g.id == group.id),
    )
    .await;
    // A group created after connect needs gdm:join for live messages (the web client does this).
    brt.gdm_join(&group.id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let n = nonce();
    let sent = art
        .gdm_send(&group.id, "Toplantı 15:00'te", &n, T)
        .await
        .expect("gdm:send");
    assert_eq!(sent.group_id.as_deref(), Some(group.id.as_str()));
    assert_eq!(sent.client_nonce.as_deref(), Some(n.as_str()));
    let got = next_event(
        &mut bev,
        "gdm:message",
        |e| matches!(e, MessagingEvent::Group(m) if m.id == sent.id),
    )
    .await;
    let MessagingEvent::Group(m) = got else {
        unreachable!()
    };
    assert_eq!(m.content, "Toplantı 15:00'te");
    assert_eq!(m.client_nonce, None);
    assert_eq!(
        art.gdm_send(&group.id, "Toplantı 15:00'te", &n, T)
            .await
            .unwrap()
            .id,
        sent.id,
        "idempotent retry"
    );

    // carol (not connected) sees the group with unread messages, then reads the history.
    let groups = carol.api.gdm_list(&carol.token).await.unwrap();
    let g = groups
        .iter()
        .find(|g| g.id == group.id)
        .expect("carol lists the group");
    assert!(g.unread_count >= 1, "{}", g.unread_count);
    let hist = carol
        .api
        .gdm_messages(&carol.token, &group.id, 50, None)
        .await
        .unwrap();
    assert_eq!(hist.last().map(|m| m.id.as_str()), Some(sent.id.as_str()));
    let groups = carol.api.gdm_list(&carol.token).await.unwrap();
    assert_eq!(
        groups
            .iter()
            .find(|g| g.id == group.id)
            .unwrap()
            .unread_count,
        0
    );

    // A non-member can neither read nor post.
    let e = dave
        .api
        .gdm_messages(&dave.token, &group.id, 10, None)
        .await
        .unwrap_err();
    assert_eq!(e.status(), Some(403), "{e:?}");
    let e = drt
        .gdm_send(&group.id, "sızma", &nonce(), T)
        .await
        .unwrap_err();
    assert_eq!(refusal_code(&e).as_deref(), Some("NOT_A_MEMBER"), "{e:?}");
    no_event(
        &mut bev,
        |e| matches!(e, MessagingEvent::Group(m) if m.content == "sızma"),
    )
    .await;
    art.close().await;
    brt.close().await;
    drt.close().await;
}

/// alice owns a server with one text channel; bob joined through an invite.
async fn server_fixture(base: &str) -> (Account, Account, String, String) {
    let alice = account(base, "salice").await;
    let bob = account(base, "sbob").await;
    let server = alice
        .api
        .create_server(&alice.token, "G2 testi")
        .await
        .expect("server");
    let channel = alice
        .api
        .create_channel(&alice.token, &server.id, "genel")
        .await
        .expect("channel");
    let code = alice
        .api
        .create_invite(&alice.token, &server.id)
        .await
        .expect("invite");
    bob.api.use_invite(&bob.token, &code).await.expect("join");
    (alice, bob, server.id, channel.id)
}

async fn channel_message(
    rt: &Realtime,
    api: &Api,
    token: &str,
    sid: &str,
    cid: &str,
    text: &str,
) -> Message {
    let ack = rt
        .send_message(sid, cid, text, None, T)
        .await
        .expect("send");
    let page = api.messages(token, cid, 50, None).await.unwrap();
    page.messages
        .into_iter()
        .find(|m| m.id == ack.message_id)
        .expect("sent message in history")
}

#[tokio::test(flavor = "multi_thread")]
async fn channel_edit_delete_react_follow_server_permissions() {
    let base = base();
    let (alice, bob, sid, cid) = server_fixture(&base).await;
    let (art, mut aev) = connect(&base, &alice).await;
    let (brt, mut bev) = connect(&base, &bob).await;
    art.join_channel(&cid).await.unwrap();
    brt.join_channel(&cid).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let bobs = channel_message(&brt, &bob.api, &bob.token, &sid, &cid, "ilk hâli").await;
    let alices =
        channel_message(&art, &alice.api, &alice.token, &sid, &cid, "sahibin mesajı").await;

    // Only the author edits (even the owner may not edit someone else's message).
    let e = art
        .edit_message(&cid, &bobs.id, "başkası", Some(bobs.version()), &nonce(), T)
        .await
        .unwrap_err();
    assert_eq!(
        refusal_code(&e).as_deref(),
        Some("MUTATION_REJECTED"),
        "{e:?}"
    );
    let edited = brt
        .edit_message(
            &cid,
            &bobs.id,
            "düzenlendi ✏️",
            Some(bobs.version()),
            &nonce(),
            T,
        )
        .await
        .expect("author edit");
    assert_eq!(edited.content, "düzenlendi ✏️");
    assert!(edited.edited);
    next_event(&mut aev, "message:edited", |e| {
        matches!(e, MessagingEvent::Edited(m) if m.id == bobs.id && m.content == "düzenlendi ✏️")
    })
    .await;
    // An edit based on the pre-edit version is a conflict now.
    let e = brt
        .edit_message(
            &cid,
            &bobs.id,
            "eski temel",
            Some(bobs.version()),
            &nonce(),
            T,
        )
        .await
        .unwrap_err();
    assert_eq!(refusal_code(&e).as_deref(), Some("CONFLICT"), "{e:?}");

    // Reactions are desired-state and broadcast to the room.
    let r = brt
        .react(&cid, &alices.id, "👍", true, &nonce(), T)
        .await
        .expect("react");
    assert_eq!(r.get("👍"), Some(&vec![bob.id.clone()]));
    next_event(&mut aev, "message:reaction", |e| {
        matches!(e, MessagingEvent::Reaction { message_id, reactions }
            if *message_id == alices.id && reactions.contains_key("👍"))
    })
    .await;
    let r = brt
        .react(&cid, &alices.id, "👍", true, &nonce(), T)
        .await
        .expect("same state again");
    assert_eq!(
        r.get("👍").map(Vec::len),
        Some(1),
        "desired state is idempotent"
    );
    let r = brt
        .react(&cid, &alices.id, "👍", false, &nonce(), T)
        .await
        .expect("unreact");
    assert!(!r.contains_key("👍"));

    // Delete: a member may not delete the owner's message; the owner (MANAGE_MESSAGES) may delete bob's.
    let e = brt
        .delete_message(&cid, &alices.id, &nonce(), T)
        .await
        .unwrap_err();
    assert_eq!(
        refusal_code(&e).as_deref(),
        Some("MUTATION_REJECTED"),
        "{e:?}"
    );
    art.delete_message(&cid, &bobs.id, &nonce(), T)
        .await
        .expect("moderator delete");
    next_event(
        &mut bev,
        "message:deleted",
        |e| matches!(e, MessagingEvent::Deleted { id } if *id == bobs.id),
    )
    .await;
    let page = bob.api.messages(&bob.token, &cid, 50, None).await.unwrap();
    assert!(
        page.messages.iter().all(|m| m.id != bobs.id),
        "deleted message left history"
    );
    assert!(page.messages.iter().any(|m| m.id == alices.id));
    art.delete_message(&cid, &bobs.id, &nonce(), T)
        .await
        .expect("delete is idempotent");
    assert_eq!(art.pending_correlated() + brt.pending_correlated(), 0);

    // Read cursor: the live-read endpoint accepts a message of this channel only.
    bob.api
        .mark_channel_read(&bob.token, &cid, &alices.id)
        .await
        .expect("read cursor");
    let e = bob
        .api
        .mark_channel_read(&bob.token, &cid, "missing-id")
        .await
        .unwrap_err();
    assert_eq!(e.status(), Some(404));
    art.close().await;
    brt.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn thread_open_reply_realtime_and_idempotent_retry() {
    let base = base();
    let (alice, bob, sid, cid) = server_fixture(&base).await;
    let (art, mut aev) = connect(&base, &alice).await;
    art.join_channel(&cid).await.unwrap();
    let parent = channel_message(&art, &alice.api, &alice.token, &sid, &cid, "konu başlığı").await;

    let t1 = bob
        .api
        .thread_open(&bob.token, &parent.id)
        .await
        .expect("create thread");
    assert_eq!(t1.parent_message_id.as_deref(), Some(parent.id.as_str()));
    assert_eq!(t1.channel_id, cid);
    let t2 = alice
        .api
        .thread_open(&alice.token, &parent.id)
        .await
        .expect("open existing (409)");
    assert_eq!(t2.id, t1.id);

    // The server does not confirm joins for missing threads. An outer deadline
    // cancels the client future while it is still waiting for the reply.
    let canceled = tokio::time::timeout(
        Duration::from_millis(500),
        art.thread_join("g2-missing-thread", T),
    )
    .await;
    assert!(canceled.is_err(), "missing thread has no confirmation");
    assert_eq!(
        art.pending_correlated(),
        0,
        "canceled join released its waiter"
    );
    art.thread_join(&t1.id, T).await.expect("thread:joined");
    let n = nonce();
    let reply = bob
        .api
        .thread_reply(&bob.token, &t1.id, "yanıt 🧵", &n)
        .await
        .expect("reply");
    assert_eq!(reply.thread_id.as_deref(), Some(t1.id.as_str()));
    next_event(&mut aev, "thread:message:new", |e| {
        matches!(e, MessagingEvent::ThreadMessage { thread_id, message }
            if *thread_id == t1.id && message.id == reply.id)
    })
    .await;
    let again = bob
        .api
        .thread_reply(&bob.token, &t1.id, "yanıt 🧵", &n)
        .await
        .unwrap();
    assert_eq!(again.id, reply.id, "nonce retry returns the stored reply");
    no_event(&mut aev, |e| {
        matches!(e, MessagingEvent::ThreadMessage { .. })
    })
    .await;

    let msgs = alice
        .api
        .thread_messages(&alice.token, &t1.id, 50, None)
        .await
        .unwrap();
    assert_eq!(
        msgs.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec![reply.id.as_str()]
    );
    let page = alice
        .api
        .messages(&alice.token, &cid, 50, None)
        .await
        .unwrap();
    let p = page.messages.iter().find(|m| m.id == parent.id).unwrap();
    assert_eq!(p.thread_count, 1, "parent counts one reply, not two");
    art.thread_leave(&t1.id).await.unwrap();
    art.close().await;
}

/// A real 1×1 RGBA PNG (valid signature, IHDR, IDAT, IEND).
const PNG_1X1: [u8; 70] = [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0x64, 0xf8, 0xcf, 0x50,
    0x0f, 0x00, 0x03, 0x86, 0x01, 0x80, 0x5a, 0x34, 0x7d, 0x6b, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
];

#[tokio::test(flavor = "multi_thread")]
async fn attachment_upload_send_receive_download_and_refusals() {
    let base = base();
    let (alice, bob, sid, cid) = server_fixture(&base).await;
    let (art, _aev) = connect(&base, &alice).await;
    let (brt, mut bev) = connect(&base, &bob).await;
    brt.join_channel(&cid).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let up = alice
        .api
        .upload(&alice.token, "nokta.png", "image/png", PNG_1X1.to_vec())
        .await
        .expect("upload");
    assert!(up.url.starts_with("/uploads/"), "{up:?}");
    assert_eq!(up.file_type, "image/png");
    let ack = art
        .send_file_message(&sid, &cid, "", &up, None, T)
        .await
        .expect("file message ack");
    let got = next_seen(
        &mut bev,
        "message:new (file)",
        |s| matches!(s, Seen::ChannelNew(m) if m.id == ack.message_id),
    )
    .await;
    let Seen::ChannelNew(m) = got else {
        unreachable!()
    };
    let a = m.attachment.expect("file message carries the attachment");
    assert_eq!(a.url, up.url);
    assert!(a.is_image());

    // bob, a member of the channel, downloads it with his own token.
    let (ct, bytes) = bob
        .api
        .download(&bob.token, &a.url)
        .await
        .expect("download");
    assert!(ct.starts_with("image/png"), "{ct}");
    assert_eq!(&bytes[..8], &PNG_1X1[..8], "PNG signature");
    // An account with no access to the channel is refused by uploadAuthz.
    let outsider = account(&base, "sout").await;
    let e = outsider
        .api
        .download(&outsider.token, &a.url)
        .await
        .unwrap_err();
    assert!(matches!(e.status(), Some(403 | 404)), "{e:?}");

    // Refusals: bad magic bytes (server), disallowed type (local pre-flight), foreign reference.
    let e = alice
        .api
        .upload(
            &alice.token,
            "sahte.png",
            "image/png",
            b"not a png at all".to_vec(),
        )
        .await
        .unwrap_err();
    assert_eq!(e.status(), Some(400), "{e:?}");
    let e = alice
        .api
        .upload(&alice.token, "x.html", "text/html", b"<b>".to_vec())
        .await
        .unwrap_err();
    assert!(matches!(e, ApiError::Refused { .. }), "{e:?}");
    let e = brt
        .send_file_message(&sid, &cid, "", &up, None, T)
        .await
        .unwrap_err();
    assert_eq!(
        refusal_code(&e).as_deref(),
        Some("INVALID_FILE_REFERENCE"),
        "{e:?}"
    );
    art.close().await;
    brt.close().await;
}

/// A file above the single-request limit goes through the server's resumable chunk protocol
/// (`POST /upload/chunk`, the web client's `attachment-upload.ts` path): every chunk carries its
/// SHA-256, the server verifies before committing, and the final result registers the upload so it
/// can be sent as a file message and downloaded byte-identical.
#[tokio::test(flavor = "multi_thread")]
async fn chunked_upload_over_single_limit_round_trips() {
    let base = base();
    let (alice, bob, sid, cid) = server_fixture(&base).await;
    let (art, _aev) = connect(&base, &alice).await;
    let (brt, mut bev) = connect(&base, &bob).await;
    brt.join_channel(&cid).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let line = b"bridge chunked upload satiri\n";
    let target = messaging::SINGLE_UPLOAD_MAX_BYTES as usize + 12_345;
    let mut bytes = Vec::with_capacity(target);
    while bytes.len() < target {
        bytes.extend_from_slice(line);
    }
    bytes.truncate(target);

    let up = alice
        .api
        .upload(&alice.token, "buyuk.txt", "text/plain", bytes.clone())
        .await
        .expect("chunked upload over the single-request limit");
    assert!(up.url.starts_with("/uploads/"), "{up:?}");
    assert_eq!(up.file_type, "text/plain", "{up:?}");
    assert_eq!(up.size, target as u64, "{up:?}");

    let ack = art
        .send_file_message(&sid, &cid, "", &up, None, T)
        .await
        .expect("chunked file message ack");
    let got = next_seen(
        &mut bev,
        "message:new (chunked file)",
        |s| matches!(s, Seen::ChannelNew(m) if m.id == ack.message_id),
    )
    .await;
    let Seen::ChannelNew(m) = got else {
        unreachable!()
    };
    let a = m
        .attachment
        .expect("chunked file message carries the attachment");
    assert_eq!(a.url, up.url);

    let (ct, downloaded) = bob
        .api
        .download(&bob.token, &a.url)
        .await
        .expect("download");
    assert!(ct.starts_with("text/plain"), "{ct}");
    assert_eq!(
        downloaded, bytes,
        "chunked upload must round-trip byte-identical"
    );

    // The local pre-flight still refuses a disallowed type at any size, before any byte is sent.
    let html = vec![b'x'; target];
    let e = alice
        .api
        .upload(&alice.token, "buyuk.html", "text/html", html)
        .await
        .unwrap_err();
    assert!(matches!(e, ApiError::Refused { .. }), "{e:?}");

    art.close().await;
    brt.close().await;
}

/// Thread history paging by `before` cursor (the route's contract is `createdAt < before`, ms
/// resolution): the latest page is the newest 50, the next page is exactly the older remainder
/// with no overlap, and the page after that is empty — the exhaustion signal the native
/// client's `has_more` relies on.
#[tokio::test(flavor = "multi_thread")]
async fn thread_older_page_uses_before_cursor() {
    let base = base();
    let (alice, bob, sid, cid) = server_fixture(&base).await;
    let (art, _aev) = connect(&base, &alice).await;
    art.join_channel(&cid).await.unwrap();
    let parent = channel_message(
        &art,
        &alice.api,
        &alice.token,
        &sid,
        &cid,
        "sayfalama konusu",
    )
    .await;
    let thread = alice
        .api
        .thread_open(&alice.token, &parent.id)
        .await
        .expect("open thread");

    // 55 replies split across both members: the server's messages limit is 30/min per user
    // (`RL_MESSAGES_MAX`), and this test must not raise it.
    let authors = [&alice, &bob];
    let mut sent: Vec<String> = Vec::new();
    for i in 0..55 {
        let author = authors[i % 2];
        let reply = author
            .api
            .thread_reply(&author.token, &thread.id, &format!("reply {i}"), &nonce())
            .await
            .expect("reply");
        sent.push(reply.id);
        // Distinct createdAt milliseconds: the cursor is createdAt-only (no composite id).
        tokio::time::sleep(Duration::from_millis(3)).await;
    }

    let page1 = alice
        .api
        .thread_messages(&alice.token, &thread.id, 50, None)
        .await
        .unwrap();
    assert_eq!(
        page1.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        sent[5..],
        "first page is the newest 50, oldest first"
    );

    let page2 = alice
        .api
        .thread_messages(
            &alice.token,
            &thread.id,
            50,
            Some(&BeforeCursor::of(&page1[0])),
        )
        .await
        .unwrap();
    assert_eq!(
        page2.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        sent[..5],
        "before-cursor page is exactly the older remainder, disjoint from page 1"
    );

    let page3 = alice
        .api
        .thread_messages(
            &alice.token,
            &thread.id,
            50,
            Some(&BeforeCursor::of(&page2[0])),
        )
        .await
        .unwrap();
    assert!(
        page3.is_empty(),
        "no page before the first reply: {page3:?}"
    );
    art.close().await;
}

/// Child-process entry point for the kill-resume test below: uploads one file under a fixed
/// session id and is killed by the parent mid-upload. No-op without the env gate.
#[tokio::test(flavor = "multi_thread")]
async fn upload_kill_child() {
    use std::{env, io::Write};
    if env::var("BRIDGE_G2R_PHASE").as_deref() != Ok("upload") {
        return;
    }
    println!("G2R_UPLOAD_STARTED");
    let _ = std::io::stdout().flush();
    let api = Api::new(&env::var("BRIDGE_G2R_URL").unwrap()).unwrap();
    let r = api
        .upload_file_with_id(
            &env::var("BRIDGE_G2R_TOKEN").unwrap(),
            "buyuk.txt",
            "text/plain",
            std::path::Path::new(&env::var("BRIDGE_G2R_FILE").unwrap()),
            &env::var("BRIDGE_G2R_ID").unwrap(),
            false,
            None,
        )
        .await;
    println!("G2R_UPLOAD_DONE {r:?}");
    let _ = std::io::stdout().flush();
}

/// Streaming upload interrupted by process kill, then resumed under the same session id
/// (web `readResumeState` parity): held chunks are digest-verified and skipped, the rest are
/// sent, and the assembled file is byte-identical. Resuming a DIFFERENT file under the same
/// id is a conflict refusal — chunks of two files can never mix.
#[tokio::test(flavor = "multi_thread")]
async fn chunked_upload_resume_after_process_kill() {
    let base = base();
    let alice = account(&base, "g2r").await;
    let dir = std::env::temp_dir().join(format!("bridge-g2r-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("buyuk.txt");
    let line = b"bridge resume satiri gus\n";
    let target = 17 * 1024 * 1024 + 7;
    let mut bytes = Vec::with_capacity(target);
    while bytes.len() < target {
        bytes.extend_from_slice(line);
    }
    bytes.truncate(target);
    std::fs::write(&file, &bytes).unwrap();
    let upload_id = "g2r-resume-1";

    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "upload_kill_child",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("BRIDGE_G2R_PHASE", "upload")
        .env("BRIDGE_G2R_URL", &base)
        .env("BRIDGE_G2R_TOKEN", &alice.token)
        .env("BRIDGE_G2R_FILE", &file)
        .env("BRIDGE_G2R_ID", upload_id)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn upload child");
    let mut saw_partial = false;
    let mut finished = false;
    for _ in 0..600 {
        match alice.api.chunk_resume_state(&alice.token, upload_id).await {
            Ok(Some(state)) if state.done.is_some() => {
                finished = true;
                break;
            }
            Ok(Some(state)) if !state.received.is_empty() => {
                saw_partial = true;
                break;
            }
            _ => {}
        }
        match child.try_wait().unwrap() {
            Some(_) => {
                finished = true;
                break;
            }
            None => tokio::time::sleep(Duration::from_millis(25)).await,
        }
    }
    if !finished {
        child.kill().expect("kill upload child mid-upload");
        child.wait().unwrap();
    }
    assert!(
        saw_partial,
        "child must be killed with a partially-received session held server-side"
    );
    println!("G2R_KILLED_WITH_PARTIAL_SESSION=1");

    let up = alice
        .api
        .upload_file_with_id(
            &alice.token,
            "buyuk.txt",
            "text/plain",
            &file,
            upload_id,
            true,
            None,
        )
        .await
        .expect("resume completes the upload");
    assert_eq!(up.size, target as u64, "{up:?}");
    let (_ct, downloaded) = alice
        .api
        .download(&alice.token, &up.url)
        .await
        .expect("download");
    assert_eq!(downloaded, bytes, "resumed upload must be byte-identical");

    // A different file under the same (finished) session id is a conflict, never a mix.
    let mut other = bytes.clone();
    other[0] = b'X';
    let other_file = dir.join("baska.txt");
    std::fs::write(&other_file, &other).unwrap();
    let e = alice
        .api
        .upload_file_with_id(
            &alice.token,
            "buyuk.txt",
            "text/plain",
            &other_file,
            upload_id,
            true,
            None,
        )
        .await
        .unwrap_err();
    assert!(
        matches!(&e, ApiError::Refused { event, .. } if event == "upload:resume"),
        "digest conflict must refuse resume: {e:?}"
    );
    // Cross-account isolation: bob sees no session under alice's id, his own upload under
    // the same id string is a separate session, and alice's finished session is untouched.
    let bob = account(&base, "g2rb").await;
    assert_eq!(
        bob.api
            .chunk_resume_state(&bob.token, upload_id)
            .await
            .unwrap(),
        None,
        "another account must not see (or resume) this session"
    );
    let bob_up = bob
        .api
        .upload_file_with_id(
            &bob.token,
            "buyuk.txt",
            "text/plain",
            &other_file,
            upload_id,
            true,
            None,
        )
        .await
        .expect("bob's own session under the same id string");
    assert_ne!(bob_up.url, up.url);
    let (_ct, bob_bytes) = bob
        .api
        .download(&bob.token, &bob_up.url)
        .await
        .expect("bob download");
    assert_eq!(bob_bytes, other, "bob's assembled file is his own bytes");
    let alice_state = alice
        .api
        .chunk_resume_state(&alice.token, upload_id)
        .await
        .unwrap()
        .expect("alice session still held");
    assert!(
        alice_state.done.is_some(),
        "alice's finished session untouched by bob"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Peak-memory probe child (Linux): uploads one file via the streaming path and reports
/// VmHWM before/after, so the parent can bound the transfer's peak RSS growth.
#[cfg(target_os = "linux")]
fn vm_hwm_kb() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .unwrap()
        .lines()
        .find(|l| l.starts_with("VmHWM:"))
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn chunked_upload_memory_bounded() {
    use std::{env, io::Write};
    if env::var("BRIDGE_G2R_PHASE").as_deref() == Ok("memupload") {
        let before = vm_hwm_kb();
        println!("G2R_VMHWM_BEFORE_KB={before}");
        let _ = std::io::stdout().flush();
        let api = Api::new(&env::var("BRIDGE_G2R_URL").unwrap()).unwrap();
        // The 64 MiB probe exceeds the default 25 MB boost tier: the server refuses at
        // assembly (413 BOOST_LIMIT) AFTER every chunk streamed — the memory pattern
        // under measurement ran in full either way.
        match api
            .upload_file(
                &env::var("BRIDGE_G2R_TOKEN").unwrap(),
                "buyuk.txt",
                "text/plain",
                std::path::Path::new(&env::var("BRIDGE_G2R_FILE").unwrap()),
            )
            .await
        {
            Ok(up) => println!("G2R_UPLOADED url={} size={}", up.url, up.size),
            Err(e) => println!("G2R_UPLOAD_REFUSED {e:?}"),
        }
        println!("G2R_VMHWM_AFTER_KB={}", vm_hwm_kb());
        let _ = std::io::stdout().flush();
        return;
    }
    let base = base();
    let alice = account(&base, "g2m").await;
    let dir = std::env::temp_dir().join(format!("bridge-g2m-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("buyuk.txt");
    let line = b"bridge memory probe satiri\n";
    let target = 64 * 1024 * 1024;
    let mut bytes = Vec::with_capacity(target);
    while bytes.len() < target {
        bytes.extend_from_slice(line);
    }
    bytes.truncate(target);
    std::fs::write(&file, &bytes).unwrap();
    drop(bytes);
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "chunked_upload_memory_bounded",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("BRIDGE_G2R_PHASE", "memupload")
        .env("BRIDGE_G2R_URL", &base)
        .env("BRIDGE_G2R_TOKEN", &alice.token)
        .env("BRIDGE_G2R_FILE", &file)
        .output()
        .expect("spawn memory child");
    assert!(
        out.status.success(),
        "memupload child failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    // The transfer must have actually run to a definite end: either accepted, or refused
    // at assembly by the exact expected tier limit — never a silent early failure.
    let completed =
        stdout.contains("G2R_UPLOADED url=") && stdout.contains(&format!("size={target}"));
    let tier_refused = stdout.contains("G2R_UPLOAD_REFUSED")
        && stdout.contains("413")
        && stdout.contains("BOOST_LIMIT");
    assert!(
        completed || tier_refused,
        "transfer must complete or hit BOOST_LIMIT exactly: {stdout}"
    );
    let parse = |tag: &str| -> u64 {
        stdout
            .lines()
            .find(|l| l.contains(tag))
            .and_then(|l| l.split('=').nth(1))
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or_else(|| panic!("{tag} missing in child output: {stdout}"))
    };
    let before = parse("G2R_VMHWM_BEFORE_KB");
    let after = parse("G2R_VMHWM_AFTER_KB");
    println!(
        "G2R_MEMORY before_kb={before} after_kb={after} delta_kb={}",
        after - before
    );
    // Streaming bound: one 8 MiB chunk buffer + hash pass + transport buffers. Holding the
    // whole 64 MiB file (plus copies) would blow far past this.
    assert!(
        after - before < 48 * 1024,
        "peak RSS growth during 64 MiB streaming upload: {before} -> {after} KiB"
    );
    assert!(after < 256 * 1024, "absolute peak RSS bound: {after} KiB");
    let _ = std::fs::remove_dir_all(&dir);
}

/// File identity above the web client's 25 MiB whole-file-hash threshold: native binds a
/// streamed whole-file SHA-256 at any size, so resuming a session with a tampered >25 MiB
/// file is a client-side conflict refusal (before any chunk is sent). The untampered resume
/// then reaches the server and is refused only by the default 25 MB boost tier at assembly
/// (413 BOOST_LIMIT, session purged server-side) — identity verified, tier enforced.
#[tokio::test(flavor = "multi_thread")]
async fn chunked_upload_identity_above_hash_threshold() {
    let base = base();
    let alice = account(&base, "g2i").await;
    let dir = std::env::temp_dir().join(format!("bridge-g2i-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("buyuk.txt");
    let line = b"bridge identity satiri gus\n";
    let target = 26 * 1024 * 1024 + 7;
    let mut bytes = Vec::with_capacity(target);
    while bytes.len() < target {
        bytes.extend_from_slice(line);
    }
    bytes.truncate(target);
    std::fs::write(&file, &bytes).unwrap();
    let upload_id = "g2i-identity-1";

    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "upload_kill_child",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("BRIDGE_G2R_PHASE", "upload")
        .env("BRIDGE_G2R_URL", &base)
        .env("BRIDGE_G2R_TOKEN", &alice.token)
        .env("BRIDGE_G2R_FILE", &file)
        .env("BRIDGE_G2R_ID", upload_id)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn upload child");
    let mut saw_partial = false;
    for _ in 0..600 {
        match alice.api.chunk_resume_state(&alice.token, upload_id).await {
            Ok(Some(state)) if state.done.is_some() => break,
            Ok(Some(state)) if !state.received.is_empty() => {
                saw_partial = true;
                break;
            }
            _ => {}
        }
        if child.try_wait().unwrap().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    if child.try_wait().unwrap().is_none() {
        child.kill().expect("kill upload child mid-upload");
        child.wait().unwrap();
    }
    assert!(
        saw_partial,
        "partial session must be held server-side before the kill"
    );

    let mut tampered = bytes.clone();
    tampered[20 * 1024 * 1024] ^= 0xFF;
    std::fs::write(&file, &tampered).unwrap();
    let e = alice
        .api
        .upload_file_with_id(
            &alice.token,
            "buyuk.txt",
            "text/plain",
            &file,
            upload_id,
            true,
            None,
        )
        .await
        .unwrap_err();
    assert!(
        matches!(&e, ApiError::Refused { event, .. } if event == "upload:resume"),
        "tampered >25MiB file must conflict client-side: {e:?}"
    );
    std::fs::write(&file, &bytes).unwrap();

    // The recorded immutable identity is authoritative: a wrong expected SHA-256 refuses
    // before any chunk is sent, even though the file on disk is the original.
    let e = alice
        .api
        .upload_file_with_id(
            &alice.token,
            "buyuk.txt",
            "text/plain",
            &file,
            upload_id,
            true,
            Some(&"0".repeat(64)),
        )
        .await
        .unwrap_err();
    assert!(
        matches!(&e, ApiError::Refused { event, .. } if event == "upload:resume"),
        "wrong expected identity must refuse: {e:?}"
    );

    // Untampered resume passes identity, sends the rest, and the server tier refuses only
    // at assembly; the session stays partial (no silent acceptance, no corruption).
    let e = alice
        .api
        .upload_file_with_id(
            &alice.token,
            "buyuk.txt",
            "text/plain",
            &file,
            upload_id,
            true,
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(
        e.status(),
        Some(413),
        "default boost tier caps assembly at 25 MB: {e:?}"
    );
    // The server purges the session on a tier refusal at assembly (upload.ts
    // `purgeSession` + `closeSession` on BOOST_LIMIT): no dangling partial state.
    assert_eq!(
        alice
            .api
            .chunk_resume_state(&alice.token, upload_id)
            .await
            .unwrap(),
        None,
        "oversize session is purged server-side on tier refusal"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
