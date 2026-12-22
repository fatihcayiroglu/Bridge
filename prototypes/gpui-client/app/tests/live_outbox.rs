//! Explicit two-process verification against the isolated live Bridge lab (G8:
//! durable encrypted channel outbox). Process one (commit) withholds a real
//! backend acknowledgement from the view, exactly as if the app had died after
//! the server persisted the message; process two (replay) starts fresh on the
//! same profile and must replay the queued entry with the SAME ackId, receive
//! the server's idempotent acknowledgement and drain the queue.
//!
//! Two invocations of this binary test, sharing a profile directory:
//!
//! ```text
//! BRIDGE_G8_URL=http://127.0.0.1:3901 BRIDGE_G8_USER=g8a BRIDGE_G8_PASSWORD=... \
//! BRIDGE_G8_DIR=/tmp/g8-profile BRIDGE_G8_PHASE=commit \
//!   cargo test -p bridge-gpui-client --test live_outbox -- --nocapture
//! BRIDGE_G8_URL=… BRIDGE_G8_USER=… BRIDGE_G8_PASSWORD=… \
//! BRIDGE_G8_DIR=/tmp/g8-profile BRIDGE_G8_PHASE=replay \
//!   cargo test -p bridge-gpui-client --test live_outbox -- --nocapture
//! ```
//!
//! The profile must be fresh for the commit phase and untouched between phases.

use std::{
    env, fs,
    path::PathBuf,
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

use bridge_core::{
    Error, ErrorKind, crypto::LocalKey, device::LocalDevice, outbox::EncryptedOutboxRepository,
    store::KeyProvider,
};
use bridge_gpui_client::{
    backend::{Credentials, start_network},
    drafts::Drafts,
    state::{ConnState, NetEvent},
    ui::{ClientView, bind_keys},
    video::VideoTiles,
};
use bridge_net::Api;
use gpui::TestAppContext;
use serde_json::{Value, json};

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

fn register(base: &str, user: &str, password: &str) -> Value {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let api = Api::new(base).unwrap();
        let login = api
            .register(user, password, "G8 restart fixture")
            .await
            .expect("register");
        let server = api
            .create_server(&login.token, "G8 Restart Fixture")
            .await
            .expect("create server");
        api.create_channel(&login.token, &server.id, "g8-restart")
            .await
            .expect("create channel");
        json!({ "account": login.user.id, "server": server.id })
    })
}

#[gpui::test]
fn live_outbox_survives_application_ack_loss_and_restart(cx: &mut TestAppContext) {
    let base = env::var("BRIDGE_G8_URL").expect("isolated server URL");
    assert!(
        base.strip_prefix("http://localhost:")
            .is_some_and(|port| port.parse::<u16>().is_ok())
    );
    let username = env::var("BRIDGE_G8_USER").expect("synthetic username");
    let password = env::var("BRIDGE_G8_PASSWORD").expect("synthetic password");
    let profile = PathBuf::from(env::var_os("BRIDGE_G8_DIR").expect("isolated profile directory"));
    assert!(profile.is_absolute() && profile.is_dir());
    let phase = env::var("BRIDGE_G8_PHASE").expect("commit or replay phase");
    assert!(phase == "commit" || phase == "replay");
    let replay = phase == "replay";
    let database = profile.join("drafts.sqlite");
    let receipt_path = profile.join("commit.json");
    let receipt: Value = if replay {
        serde_json::from_slice(&fs::read(&receipt_path).unwrap()).unwrap()
    } else {
        assert!(
            !database.exists() && !receipt_path.exists(),
            "use a fresh fixture profile"
        );
        register(&base, &username, &password)
    };
    let account = receipt["account"].as_str().unwrap();
    let server = receipt["server"].as_str().unwrap();
    let keys: Arc<dyn KeyProvider> = Arc::new(FixtureKeys(account.to_owned()));
    let queued = || {
        let device = LocalDevice::open(&database, keys.clone()).unwrap();
        let store = device.account(account).unwrap();
        EncryptedOutboxRepository::for_transport(account, &store, &base)
            .unwrap()
            .read()
            .unwrap()
    };
    if replay {
        assert_ne!(receipt["pid"].as_u64(), Some(u64::from(std::process::id())));
        let before = queued();
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].ack_id(), receipt["ackId"].as_str().unwrap());
    }

    let creds = Credentials {
        base_url: base.clone(),
        username,
        password,
    };
    let (video, _wake) = VideoTiles::new();
    let (mut link, network) = start_network(creds, video).expect("real test backend");
    let commands = link.commands.clone();
    let path = database.clone();
    let provider = keys.clone();
    cx.update(bind_keys);
    let endpoint = base.clone();
    let (view, cx) = cx.add_window_view(move |window, cx| {
        let mut view = ClientView::new(commands, window, cx);
        view.set_draft_opener(Arc::new(move |account| {
            Some(Drafts::durable_with(account, &path, provider.clone()).expect("encrypted profile"))
        }));
        view.enable_channel_outbox(&endpoint, cx);
        view
    });

    const CONTENT: &str = "G8 isolated durable restart — İstanbul";
    let deadline = Instant::now() + Duration::from_secs(40);
    let mut submitted = false;
    let mut ack = None;
    while ack.is_none() && Instant::now() < deadline {
        while let Ok(event) = link.events.try_recv() {
            if let NetEvent::SendAcked { ack_id, message_id } = &event {
                ack = Some((ack_id.clone(), message_id.clone()));
                if !replay {
                    break;
                }
            }
            cx.update(|_, cx| view.update(cx, |view, cx| view.on_net_event(event, cx)));
            cx.run_until_parked();
        }
        if !replay
            && !submitted
            && view.read_with(cx, |view, _| {
                view.state.conn == Some(ConnState::Online)
                    && view
                        .state
                        .me
                        .as_ref()
                        .is_some_and(|user| user.id == account)
                    && view.state.selected_server.as_deref() == Some(server)
                    && view.state.selected_channel.is_some()
            })
        {
            cx.simulate_input(CONTENT);
            cx.simulate_keystrokes("enter");
            submitted = true;
        }
        thread::sleep(Duration::from_millis(10));
    }
    let (ack_id, message_id) = ack.expect("real acknowledgement before deadline");
    if replay {
        assert_eq!(ack_id, receipt["ackId"].as_str().unwrap());
        assert_eq!(message_id, receipt["messageId"].as_str().unwrap());
        assert!(queued().is_empty());
        println!("G8_REPLAY_MATCHING_SERVER_ACK=1");
    } else {
        let saved = queued();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].ack_id(), ack_id);
        assert_eq!(saved[0].content(), CONTENT);
        let receipt = json!({
            "account": account, "server": server, "channel": saved[0].channel_id(),
            "ackId": ack_id, "messageId": message_id, "pid": std::process::id(),
        });
        fs::write(receipt_path, serde_json::to_vec(&receipt).unwrap()).unwrap();
        println!("G8_REAL_ACK_WITHHELD_FROM_VIEW=1");
    }
    network
        .shutdown()
        .expect("stop the isolated Bridge backend");
}
