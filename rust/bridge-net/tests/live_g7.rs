//! Live G7 tests (search, attention inbox, notification preferences) against a REAL
//! disposable Bridge server (`prototypes/gpui-client/devserver/up.sh`). Like
//! `live_messaging`, this target has `test = false` and runs only when named:
//! `BRIDGE_DEV_URL=http://127.0.0.1:3901 cargo test -p bridge-net --test live_g7`.

use std::time::Duration;

use bridge_net::{Api, ApiError, InboxDestination, Realtime, SearchQuery, random_id};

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
    let username = format!("g7_{tag}_{}", &random_id("x")[2..12]);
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

async fn send(rt: &Realtime, sid: &str, cid: &str, content: &str) -> String {
    rt.send_message(sid, cid, content, None, T)
        .await
        .expect("send ack")
        .message_id
}

#[tokio::test(flavor = "multi_thread")]
async fn search_finds_visible_messages_and_hides_private_ones() {
    let base = base();
    let alice = account(&base, "sa").await;
    let bob = account(&base, "sb").await;
    let server = alice
        .api
        .create_server(&alice.token, "G7 arama")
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

    // Alice's private server bob never joins.
    let priv_server = alice
        .api
        .create_server(&alice.token, "Özel")
        .await
        .expect("private server");
    let priv_channel = alice
        .api
        .create_channel(&alice.token, &priv_server.id, "gizli")
        .await
        .expect("private channel");

    let (art, _aev) = Realtime::connect(&base, &alice.token, T)
        .await
        .expect("alice socket");
    art.join_channel(&channel.id).await.unwrap();
    art.join_channel(&priv_channel.id).await.unwrap();
    let visible_id = send(&art, &server.id, &channel.id, "zebrakanıtı burada").await;
    let private_id = send(&art, &priv_server.id, &priv_channel.id, "zebrakanıtı gizli").await;
    art.close().await;

    let scope = SearchQuery {
        server_id: Some(&server.id),
        ..Default::default()
    };
    let results = bob
        .api
        .search(&bob.token, "zebrakanıtı", &scope)
        .await
        .expect("search");
    assert!(
        results.messages.iter().any(|m| m.message.id == visible_id),
        "bob finds the visible message: {results:?}"
    );
    assert!(
        results.messages.iter().all(|m| m.message.id != private_id),
        "private message leaked: {results:?}"
    );
    assert_eq!(results.messages[0].channel_name.as_deref(), Some("genel"));

    // Scoping to a server bob is not a member of is refused outright.
    let e = bob
        .api
        .search(
            &bob.token,
            "zebrakanıtı",
            &SearchQuery {
                server_id: Some(&priv_server.id),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(e.status(), Some(403), "{e:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn inbox_mention_lifecycle_and_mark_read() {
    let base = base();
    let alice = account(&base, "ia").await;
    let bob = account(&base, "ib").await;
    let server = alice
        .api
        .create_server(&alice.token, "G7 gelen")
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

    let (brt, _bev) = Realtime::connect(&base, &bob.token, T)
        .await
        .expect("bob socket");
    brt.join_channel(&channel.id).await.unwrap();
    let mid = send(
        &brt,
        &server.id,
        &channel.id,
        &format!("<@{}> selam dikkat", alice.id),
    )
    .await;
    brt.close().await;

    // Notification processing runs server-side after the send ack; poll briefly.
    let mut inbox = alice
        .api
        .inbox(&alice.token, Some("mentions"))
        .await
        .expect("inbox");
    for _ in 0..50 {
        if !inbox.items.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        inbox = alice
            .api
            .inbox(&alice.token, Some("mentions"))
            .await
            .expect("inbox poll");
    }
    let item = inbox
        .items
        .iter()
        .find(|i| matches!(&i.destination, InboxDestination::Channel { message_id, .. } if message_id == &mid))
        .unwrap_or_else(|| panic!("mention item for {mid} not in inbox: {inbox:?}"));
    assert_eq!(item.kind, "mention");
    assert_eq!(item.sender.as_ref().unwrap().id, bob.id);
    assert!(inbox.counts.mentions >= 1, "{inbox:?}");

    alice
        .api
        .inbox_mark_read(&alice.token, &item.id)
        .await
        .expect("mark read");
    let after = alice
        .api
        .inbox(&alice.token, Some("mentions"))
        .await
        .expect("inbox after read");
    assert!(
        after.items.iter().all(|i| i.id != item.id),
        "read mention leaves the inbox: {after:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn notification_prefs_flow_and_member_gate() {
    let base = base();
    let alice = account(&base, "pa").await;
    let outsider = account(&base, "po").await;
    let server = alice
        .api
        .create_server(&alice.token, "G7 tercihler")
        .await
        .expect("server");
    let channel = alice
        .api
        .create_channel(&alice.token, &server.id, "genel")
        .await
        .expect("channel");

    alice
        .api
        .put_channel_pref(&alice.token, &channel.id, "mute", None)
        .await
        .expect("channel mute pref");
    alice
        .api
        .put_server_pref(&alice.token, &server.id, "mentions", None)
        .await
        .expect("server pref");
    let words = alice
        .api
        .put_watch_words(&alice.token, &server.id, &["elma".into(), "armut".into()])
        .await
        .expect("watch words");
    // Watch words are a set server-side (normalized order is not input order).
    let mut sorted = words.clone();
    sorted.sort();
    assert_eq!(sorted, vec!["armut".to_string(), "elma".to_string()]);

    let prefs = alice
        .api
        .notification_prefs(&alice.token, &server.id)
        .await
        .expect("prefs");
    assert_eq!(prefs.server_level, "mentions", "{prefs:?}");
    assert!(
        prefs
            .channels
            .iter()
            .any(|c| c.channel_id == channel.id && c.level == "mute"),
        "{prefs:?}"
    );
    let mut prefs_sorted = prefs.watch_words.clone();
    prefs_sorted.sort();
    assert_eq!(prefs_sorted, sorted, "watch words round-trip as a set");

    alice
        .api
        .delete_pref(&alice.token, &channel.id)
        .await
        .expect("delete pref");
    let prefs = alice
        .api
        .notification_prefs(&alice.token, &server.id)
        .await
        .expect("prefs after delete");
    assert!(
        prefs.channels.iter().all(|c| c.channel_id != channel.id),
        "{prefs:?}"
    );

    let e = outsider
        .api
        .notification_prefs(&outsider.token, &server.id)
        .await
        .unwrap_err();
    assert_eq!(
        e.status(),
        Some(403),
        "non-member prefs read refused: {e:?}"
    );
    assert!(matches!(e, ApiError::Http { .. }));
}
