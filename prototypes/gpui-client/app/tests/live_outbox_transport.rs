//! Transport-level ACK-loss verification for the durable channel outbox (G8), two phases
//! in two processes against the REAL isolated server (never part of a plain `cargo test`;
//! `test = false`, run explicitly like `live_outbox`):
//!
//! ```text
//! BRIDGE_G8T_URL=http://127.0.0.1:3901 BRIDGE_G8T_USER=g8t BRIDGE_G8T_PASSWORD=... \
//! BRIDGE_G8T_DIR=/tmp/g8t-profile BRIDGE_G8T_PHASE=drop \
//!   cargo test -p bridge-gpui-client --test live_outbox_transport -- --nocapture
//! BRIDGE_G8T_URL=… BRIDGE_G8T_PHASE=replay cargo test -p bridge-gpui-client \
//!   --test live_outbox_transport -- --nocapture
//! ```
//!
//! `live_outbox.rs` withholds a delivered ACK from the *view*. This fixture loses the ACK at
//! the transport layer instead — deterministically: phase `drop` queues+claims the entry,
//! sends `message:send` via `Realtime::emit` (NO ack waiter is ever registered, so when the
//! server's private `message:ack` arrives the realtime layer discards it — the exact
//! client-visible effect of dying between server persist and ack handling), waits for the
//! `message:new` broadcast proving the server persisted the row, then closes the transport.
//! The entry must survive as `sending`.
//!
//! Phase `replay` (fresh process, same profile): the entry restores to `queued` with the
//! same ackId, replays through `Realtime::send_message`, and the server's idempotent ack
//! returns the ORIGINAL message id; the queue drains and channel history holds exactly one
//! copy of the message.
//!
//! The profile key provider is the live fixtures' synthetic fixed key (test-only).

use std::{env, fs, path::PathBuf, sync::Arc, time::Duration};

use bridge_core::{
    crypto::LocalKey,
    error::{Error, ErrorKind},
    outbox::OutboxState,
    store::KeyProvider,
};
use bridge_gpui_client::{drafts::Drafts, outbox::ChannelOutbox};
use bridge_net::{Api, LoginOutcome, Realtime, RealtimeEvent};
use serde_json::{Value, json};

const CONTENT: &str = "G8 transport ack loss — İstanbul ğüş";
const ACK_ID: &str = "g8t-ackloss-1";
const NOW_MS: f64 = 1_800_000_000_000.0;
const T: Duration = Duration::from_secs(15);

struct FixtureKeys(String);

impl KeyProvider for FixtureKeys {
    fn kind(&self) -> &str {
        "synthetic-persistent-fixture"
    }
    fn durable(&self) -> bool {
        true
    }
    fn get_existing(&self, user: &str) -> bridge_core::Result<Option<Arc<LocalKey>>> {
        Ok((user == self.0).then(|| Arc::new(LocalKey::from_bytes(&[42; 32]))))
    }
    fn get_or_create(&self, user: &str) -> bridge_core::Result<Arc<LocalKey>> {
        self.get_existing(user)?
            .ok_or_else(|| Error::new(ErrorKind::Invalid, "unexpected fixture account"))
    }
    fn delete(&self, _user: &str) -> bridge_core::Result<()> {
        Err(Error::new(
            ErrorKind::Invalid,
            "key erasure is outside this fixture",
        ))
    }
}

fn open(account: &str, profile: &std::path::Path) -> ChannelOutbox {
    let drafts = Drafts::durable_with(
        account,
        &profile.join("drafts.sqlite"),
        Arc::new(FixtureKeys(account.to_string())),
    )
    .expect("encrypted fixture profile");
    ChannelOutbox::new(
        drafts.shared_store(),
        account,
        &env::var("BRIDGE_G8T_URL").unwrap(),
    )
}

async fn history_count(api: &Api, token: &str, channel: &str) -> Vec<String> {
    let page = api
        .messages(token, channel, 50, None)
        .await
        .expect("channel history");
    page.messages
        .iter()
        .filter(|m| m.content == CONTENT)
        .map(|m| m.id.clone())
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn live_outbox_transport_ack_loss_and_replay() {
    let base = env::var("BRIDGE_G8T_URL").expect("isolated server URL");
    assert!(
        base.strip_prefix("http://127.0.0.1:")
            .is_some_and(|port| port.parse::<u16>().is_ok()),
        "isolated loopback lab only: {base}"
    );
    let username = env::var("BRIDGE_G8T_USER").expect("synthetic username");
    let password = env::var("BRIDGE_G8T_PASSWORD").expect("synthetic password");
    let profile = PathBuf::from(env::var_os("BRIDGE_G8T_DIR").expect("isolated profile directory"));
    let phase = env::var("BRIDGE_G8T_PHASE").expect("drop or replay phase");
    let api = Api::new(&base).unwrap();

    if phase == "drop" {
        fs::create_dir_all(&profile).unwrap();
        let db = profile.join("drafts.sqlite");
        assert!(
            !db.exists() && !profile.join("receipt.json").exists(),
            "fresh fixture profile"
        );
        let session = api
            .register(&username, &password, "G8T ack-loss fixture")
            .await
            .expect("register");
        let token = session.token.clone();
        let account = session.user.id.clone();
        let server = api
            .create_server(&token, "G8T Fixture")
            .await
            .expect("create server");
        let channel = api
            .create_channel(&token, &server.id, "g8t-ackloss")
            .await
            .expect("create channel");

        let outbox = open(&account, &profile);
        outbox
            .queue_send(&server.id, &channel.id, CONTENT, ACK_ID, NOW_MS)
            .unwrap();
        assert!(
            outbox.mark_sending(ACK_ID, NOW_MS + 1.0),
            "claim before dispatch"
        );

        let (rt, mut events) = Realtime::connect(&base, &token, T)
            .await
            .expect("socket connect");
        rt.join_channel(&channel.id).await.expect("join channel");
        // Fire-and-forget emit: no ack waiter is registered, so the server's private
        // message:ack is discarded by the realtime layer when it arrives.
        rt.emit(
            "message:send",
            json!({
                "channelId": channel.id, "serverId": server.id, "content": CONTENT,
                "ackId": ACK_ID, "_tmpId": "g8t-tmp-1",
            }),
        )
        .await
        .expect("emit message:send");
        let persisted_id = tokio::time::timeout(T, async {
            loop {
                match events.recv().await {
                    Some(RealtimeEvent::MessageNew(m)) if m.content == CONTENT => {
                        break m.id.clone();
                    }
                    Some(_) => continue,
                    None => panic!("event stream closed before persist broadcast"),
                }
            }
        })
        .await
        .expect("server persist broadcast within timeout");
        rt.close().await;

        // The ACK never reached the outbox: the claimed entry survives the lost transport.
        let entries = outbox.read().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].ack_id(), ACK_ID);
        assert_eq!(entries[0].state(), OutboxState::Sending);
        assert_eq!(entries[0].attempts(), 1.0);
        assert_eq!(
            history_count(&api, &token, &channel.id).await,
            vec![persisted_id.clone()]
        );

        let receipt = json!({
            "account": account, "server": server.id, "channel": channel.id,
            "ackId": ACK_ID, "messageId": persisted_id, "pid": std::process::id(),
        });
        fs::write(
            profile.join("receipt.json"),
            serde_json::to_vec(&receipt).unwrap(),
        )
        .unwrap();
        println!("G8T_ACK_DROPPED_AFTER_PERSIST=1");
        return;
    }

    assert_eq!(phase, "replay", "phase must be drop or replay");
    let receipt: Value =
        serde_json::from_slice(&fs::read(profile.join("receipt.json")).unwrap()).unwrap();
    assert_ne!(
        receipt["pid"].as_u64(),
        Some(u64::from(std::process::id())),
        "replay is a fresh process"
    );
    let account = receipt["account"].as_str().unwrap();
    let server = receipt["server"].as_str().unwrap();
    let channel = receipt["channel"].as_str().unwrap();
    let message_id = receipt["messageId"].as_str().unwrap();

    let token = match api.login(&username, &password).await.expect("login") {
        LoginOutcome::Authenticated(session) => {
            assert_eq!(session.user.id, account);
            session.token
        }
        other => panic!("unexpected login outcome: {other:?}"),
    };

    let outbox = open(account, &profile);
    let restored = outbox.restore_after_restart().unwrap();
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].ack_id(), ACK_ID);
    assert_eq!(restored[0].state(), OutboxState::Queued);
    assert_eq!(restored[0].attempts(), 1.0);

    let (rt, _events) = Realtime::connect(&base, &token, T)
        .await
        .expect("socket connect");
    rt.join_channel(channel).await.expect("join channel");
    let ack = rt
        .send_message(server, channel, CONTENT, Some(ACK_ID.to_string()), T)
        .await
        .expect("idempotent replay ack");
    assert_eq!(ack.ack_id, ACK_ID);
    assert_eq!(
        ack.message_id, message_id,
        "server dedupes by ackId: original row, no copy"
    );
    rt.close().await;

    outbox.remove(ACK_ID);
    assert!(
        outbox.read().unwrap().is_empty(),
        "acknowledged replay drains the queue"
    );
    assert_eq!(
        history_count(&api, &token, channel).await,
        vec![message_id.to_string()]
    );
    println!("G8T_REPLAY_IDEMPOTENT_ONE_ROW=1");
}
