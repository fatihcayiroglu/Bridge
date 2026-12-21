//! Integration tests against a REAL Bridge server (devserver/up.sh starts one in WSL).
//! Set BRIDGE_DEV_URL to a disposable server (e.g. http://127.0.0.1:3901). Every run creates fresh
//! accounts/servers, so runs are independent. No mocks: this exercises the production server code.
//!
//! Moved verbatim from prototypes/gpui-client/bridge-api (crate renamed to `bridge_net`). This
//! target has `test = false` (Cargo.toml), so hermetic runs, including `--all-features` gates,
//! never build or report it; it runs only when named, and panics without BRIDGE_DEV_URL:
//! `BRIDGE_DEV_URL=<isolated server> cargo test -p bridge-net --test live_server`.

use std::{sync::Arc, time::Duration};

use bridge_net::{Api, ApiError, LoginOutcome, Realtime, RealtimeEvent, random_id};
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    sync::{Notify, mpsc::UnboundedReceiver},
};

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
    user_id: String,
    username: String,
    password: String,
}

async fn account(base: &str, tag: &str) -> Account {
    let api = Api::new(base).unwrap();
    let username = format!("gpui_{tag}_{}", &random_id("x")[2..12]);
    let password = format!("Gp-{}!", &random_id("p")[2..18]);
    let s = api
        .register(&username, &password, &format!("{tag} Çağrı"))
        .await
        .expect("register");
    Account {
        api,
        token: s.token,
        user_id: s.user.id,
        username,
        password,
    }
}

async fn next_message(
    rx: &mut UnboundedReceiver<RealtimeEvent>,
    pred: impl Fn(&bridge_net::Message) -> bool,
) -> bridge_net::Message {
    tokio::time::timeout(T, async {
        loop {
            match rx.recv().await {
                Some(RealtimeEvent::MessageNew(m)) if pred(&m) => return m,
                Some(_) => continue,
                None => panic!("event stream closed"),
            }
        }
    })
    .await
    .expect("message:new within timeout")
}

/// Fixture: alice owns a server with one text channel; bob joined through an invite.
async fn fixture(base: &str) -> (Account, Account, String, String) {
    let alice = account(base, "alice").await;
    let bob = account(base, "bob").await;
    let server = alice
        .api
        .create_server(&alice.token, "GPUI istemci testi")
        .await
        .expect("create server");
    let channel = alice
        .api
        .create_channel(&alice.token, &server.id, "genel-sohbet")
        .await
        .expect("create channel");
    let code = alice
        .api
        .create_invite(&alice.token, &server.id)
        .await
        .expect("invite");
    bob.api
        .use_invite(&bob.token, &code)
        .await
        .expect("use invite");
    (alice, bob, server.id, channel.id)
}

#[tokio::test(flavor = "multi_thread")]
async fn auth_login_refresh_me_and_csrf() {
    let base = base();
    let a = account(&base, "auth").await;
    let fresh = Api::new(&base).unwrap();
    let LoginOutcome::Authenticated(s) =
        fresh.login(&a.username, &a.password).await.expect("login")
    else {
        panic!("unexpected 2FA")
    };
    assert_eq!(s.user.id, a.user_id);
    assert_eq!(s.user.username, a.username);
    let me = fresh.me(&s.token).await.expect("me");
    assert_eq!(me.id, a.user_id);
    let rotated = fresh.refresh().await.expect("refresh with cookie");
    assert!(!rotated.is_empty());
    assert_eq!(
        fresh.me(&rotated).await.expect("me with rotated token").id,
        a.user_id
    );
    assert!(!fresh.csrf_token(&rotated).await.expect("csrf").is_empty());
    let bad = fresh.login(&a.username, "wrong-password-123").await;
    assert!(
        matches!(bad, Err(ApiError::Http { status: 401, .. })),
        "{bad:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn servers_channels_send_receive_history() {
    let base = base();
    let (alice, bob, server_id, channel_id) = fixture(&base).await;

    let servers = bob.api.servers(&bob.token).await.expect("servers");
    assert!(
        servers.iter().any(|s| s.id == server_id),
        "bob sees the joined server"
    );
    let channels = bob
        .api
        .channels(&bob.token, &server_id)
        .await
        .expect("channels");
    assert!(channels.iter().any(|c| c.id == channel_id && c.is_text()));

    let (ra, mut ea) = Realtime::connect(&base, &alice.token, T)
        .await
        .expect("alice socket");
    let (rb, mut eb) = Realtime::connect(&base, &bob.token, T)
        .await
        .expect("bob socket");
    ra.join_channel(&channel_id).await.unwrap();
    rb.join_channel(&channel_id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let text = "Merhaba ışğüöç İŞĞÜÖÇ 👨‍👩‍👧‍👦 🇹🇷";
    let ack = ra
        .send_message(&server_id, &channel_id, text, None, T)
        .await
        .expect("ack");
    assert_eq!(ack.channel_id, channel_id);
    assert!(!ack.message_id.is_empty());
    let got = next_message(&mut eb, |m| m.id == ack.message_id).await;
    assert_eq!(got.content, text, "UTF-8 intact end to end");
    assert_eq!(got.author_id.as_deref(), Some(alice.user_id.as_str()));
    let own = next_message(&mut ea, |m| m.id == ack.message_id).await;
    assert_eq!(own.content, text);

    // Idempotent retry: same ackId → same message, no duplicate.
    let retry = ra
        .send_message(&server_id, &channel_id, text, Some(ack.ack_id.clone()), T)
        .await
        .expect("retry ack");
    assert_eq!(
        retry.message_id, ack.message_id,
        "server deduplicates by ackId"
    );

    // History over REST, newest page then older page through the cursor.
    let second = ra
        .send_message(&server_id, &channel_id, "ikinci mesaj", None, T)
        .await
        .expect("ack 2");
    let page = bob
        .api
        .messages(&bob.token, &channel_id, 100, None)
        .await
        .expect("history");
    let ids: Vec<&str> = page.messages.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids.iter().filter(|i| **i == ack.message_id).count(),
        1,
        "exactly one copy after retry: {ids:?}"
    );
    assert!(ids.contains(&second.message_id.as_str()));
    let newest = bob
        .api
        .messages(&bob.token, &channel_id, 1, None)
        .await
        .expect("page 1");
    assert_eq!(newest.messages.len(), 1);
    assert_eq!(newest.messages[0].id, second.message_id);
    assert!(newest.has_more);
    let cursor = newest.older_cursor().expect("previous cursor");
    let older = bob
        .api
        .messages(&bob.token, &channel_id, 1, Some(cursor))
        .await
        .expect("page 2");
    assert_eq!(
        older.messages.len(),
        1,
        "previous cursor returns the older row"
    );
    assert_eq!(
        older.messages[0].id, ack.message_id,
        "cursor pages backwards in time"
    );

    assert_eq!(ra.pending_sends(), 0);
    ra.close().await;
    rb.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn non_member_send_is_refused_not_hung() {
    let base = base();
    let (alice, _bob, _server_id, _channel_id) = fixture(&base).await;
    let outsider = account(&base, "outsider").await;
    let other = alice
        .api
        .create_server(&alice.token, "özel sunucu")
        .await
        .unwrap();
    let private = alice
        .api
        .create_channel(&alice.token, &other.id, "gizli")
        .await
        .unwrap();
    let denied = outsider
        .api
        .messages(&outsider.token, &private.id, 10, None)
        .await;
    assert!(
        matches!(
            denied,
            Err(ApiError::Http {
                status: 403 | 404,
                ..
            })
        ),
        "{denied:?}"
    );
    let (ro, _eo) = Realtime::connect(&base, &outsider.token, T).await.unwrap();
    let r = ro
        .send_message(
            &other.id,
            &private.id,
            "izinsiz",
            None,
            Duration::from_secs(5),
        )
        .await;
    assert!(
        matches!(&r, Err(ApiError::Refused { event, payload })
        if event == "error:message" && payload["code"] == "NOT_A_MEMBER"),
        "{r:?}"
    );
    assert_eq!(ro.pending_sends(), 0, "waiter released on explicit refusal");
    let page = alice
        .api
        .messages(&alice.token, &private.id, 10, None)
        .await
        .unwrap();
    assert!(page.messages.is_empty(), "nothing persisted");
    ro.close().await;
}

/// TCP proxy the test can cut, to simulate a network drop between client and server.
struct CutProxy {
    url: String,
    cut: Arc<Notify>,
}

async fn cut_proxy(target: &str) -> CutProxy {
    let target = target.trim_start_matches("http://").to_string();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let cut = Arc::new(Notify::new());
    let c = cut.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut inbound, _)) = listener.accept().await else {
                return;
            };
            let target = target.clone();
            let c = c.clone();
            tokio::spawn(async move {
                let Ok(mut outbound) = TcpStream::connect(&target).await else {
                    return;
                };
                tokio::select! {
                    _ = copy_bidirectional(&mut inbound, &mut outbound) => {}
                    _ = c.notified() => {} // dropping both streams cuts the connection
                }
            });
        }
    });
    CutProxy { url, cut }
}

#[tokio::test(flavor = "multi_thread")]
async fn reconnect_rejoins_rooms_and_resumes_delivery() {
    let base = base();
    let (alice, bob, server_id, channel_id) = fixture(&base).await;
    let proxy = cut_proxy(&base).await;
    let (ra, _ea) = Realtime::connect(&base, &alice.token, T).await.unwrap();
    let (mut rb, mut eb) = Realtime::connect(&proxy.url, &bob.token, T)
        .await
        .expect("bob via proxy");
    rb.join_channel(&channel_id).await.unwrap();
    ra.join_channel(&channel_id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    proxy.cut.notify_waiters(); // network drop
    let t0 = std::time::Instant::now();
    rb.wait_authenticated(2, Duration::from_secs(30))
        .await
        .expect("re-authenticated after drop");
    let reconnect_ms = t0.elapsed().as_millis();
    assert_eq!(rb.joined_channels(), vec![channel_id.clone()]);
    tokio::time::sleep(Duration::from_millis(500)).await; // rejoin emitted on the new socket

    let ack = ra
        .send_message(&server_id, &channel_id, "bağlantı geri geldi", None, T)
        .await
        .unwrap();
    let got = next_message(&mut eb, |m| m.id == ack.message_id).await;
    assert_eq!(got.content, "bağlantı geri geldi");
    eprintln!("reconnect_ms={reconnect_ms} generation={}", rb.generation());
    ra.close().await;
    rb.close().await;
}
