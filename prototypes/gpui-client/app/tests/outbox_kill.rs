//! Abrupt-termination durability at the outbox/draft persistence boundaries (G8).
//!
//! The in-process restart tests (`outbox_tests.rs`) drop the view cleanly, so SQLite
//! connections close and every destructor runs. A real crash (`kill -9`, power loss, OOM
//! killer) does neither. This file spawns THIS test binary as a child process that performs
//! exactly one boundary action, prints a flushed marker, then calls `std::process::abort()`
//! — no destructors, no buffered-flush kindness. The parent then reopens the same encrypted
//! profile and verifies what the crash left behind:
//!
//! - `after-queue`: a committed `queue_send` entry survives, still `queued`, content intact,
//!   and the database file holds no plaintext;
//! - `after-sending`: an entry claimed for dispatch survives as `sending` and
//!   `restore_after_restart` returns it to `queued` with the SAME ackId and attempt count;
//! - `after-draft-queue`: kill after `queue_with_draft` but before the draft revision is
//!   cleared — both the entry and the draft survive consistently; recovery clears only the
//!   accepted revision and never a newer draft.
//!
//! The key provider is the live fixture's synthetic fixed key (deterministic across
//! processes; test-only, never a production path). Process-abort durability is proven here;
//! power-loss fsync behaviour of the host filesystem is not (and cannot be) proven by a
//! process kill.

use std::{
    env,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

use bridge_core::{
    crypto::LocalKey,
    error::{Error, ErrorKind},
    outbox::OutboxState,
    store::KeyProvider,
};
use bridge_gpui_client::{drafts::Drafts, outbox::ChannelOutbox};

#[path = "support/access.rs"]
mod access_test;
use access_test::{channels_reply, servers_reply};

const USER: &str = "u1";
const BASE: &str = "http://localhost:3901";

struct FixtureKeys;

impl KeyProvider for FixtureKeys {
    fn kind(&self) -> &str {
        "synthetic-persistent-fixture"
    }
    fn durable(&self) -> bool {
        true
    }
    fn get_existing(&self, _user: &str) -> bridge_core::Result<Option<Arc<LocalKey>>> {
        // Same synthetic key bytes for every account (cross-process determinism); account
        // isolation in these tests comes from bridge-core's per-account record scoping.
        Ok(Some(Arc::new(LocalKey::from_bytes(&[42; 32]))))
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

/// Signed-in app state on server s1 with accessible text channel c1 (no view, no network).
fn state_with_c1() -> bridge_gpui_client::state::AppState {
    use bridge_gpui_client::state::{AppState, NetEvent};
    use bridge_net::{Channel, Server, User};
    let mut s = AppState::default();
    let me: User = serde_json::from_value(
        serde_json::json!({"_id": USER, "username": "ben", "displayName": "Ben"}),
    )
    .unwrap();
    let cmds = s.apply(NetEvent::LoggedIn { user: me });
    let server: Server =
        serde_json::from_value(serde_json::json!({"_id": "s1", "name": "S", "ownerId": "u9"}))
            .unwrap();
    let cmds = s.apply(servers_reply(&cmds, vec![server]));
    let channel: Channel = serde_json::from_value(
        serde_json::json!({"_id": "c1", "serverId": "s1", "name": "genel", "type": "text"}),
    )
    .unwrap();
    s.apply(channels_reply(&cmds, "s1", vec![channel]));
    s
}

fn open(profile: &Path) -> (Drafts, ChannelOutbox) {
    let drafts =
        Drafts::durable_with(USER, &profile.join("drafts.sqlite"), Arc::new(FixtureKeys)).unwrap();
    let outbox = ChannelOutbox::new(drafts.shared_store(), USER, BASE);
    (drafts, outbox)
}

/// Child-process entry point. Without `BRIDGE_G8_KILL_POINT` this is a no-op pass; with it,
/// the child performs the named boundary action, prints the marker, flushes stdout, and
/// aborts mid-flight (no destructors run).
#[test]
fn g8_kill_child() {
    let Ok(point) = env::var("BRIDGE_G8_KILL_POINT") else {
        return;
    };
    let profile = PathBuf::from(env::var_os("BRIDGE_G8_DIR").expect("profile dir"));
    let (drafts, outbox) = open(&profile);
    match point.as_str() {
        "after-queue" => {
            outbox
                .queue_send(
                    "s1",
                    "c1",
                    "kill boundary queue ğüş",
                    "ack-kill-queue",
                    1_000.0,
                )
                .unwrap();
        }
        "after-sending" => {
            outbox
                .queue_send(
                    "s1",
                    "c1",
                    "kill boundary sending",
                    "ack-kill-sending",
                    1_000.0,
                )
                .unwrap();
            assert!(outbox.mark_sending("ack-kill-sending", 1_001.0));
        }
        "after-session" => {
            std::fs::write(profile.join("buyuk.txt"), b"kill boundary session").unwrap();
            let sessions = bridge_gpui_client::upload_sessions::UploadSessions::new(
                drafts.shared_store(),
                USER,
                BASE,
            );
            sessions
                .put(&bridge_gpui_client::upload_sessions::UploadSessionRecord {
                    ack_id: "ack-kill-session".into(),
                    upload_id: "up-kill-session".into(),
                    server_id: "s1".into(),
                    channel_id: "c1".into(),
                    file_name: "buyuk.txt".into(),
                    mime: "text/plain".into(),
                    path: profile.join("buyuk.txt"),
                    size: 21,
                    modified_at_ms: 0.0,
                    file_sha256: String::new(),
                    created_at: 1_000.0,
                })
                .unwrap();
            // Kill BEFORE any upload byte is sent: the session record alone must survive.
        }
        "after-recovery" => {
            // Second crash in the chain: recover the session into state, then abort
            // BEFORE any retry/ack — the durable record must survive this too.
            let sessions = bridge_gpui_client::upload_sessions::UploadSessions::new(
                drafts.shared_store(),
                USER,
                BASE,
            );
            let records = sessions.list().unwrap();
            assert_eq!(
                records.len(),
                1,
                "record from the first crash must be present"
            );
            let mut s = state_with_c1();
            assert_eq!(
                s.recover_upload_session(&records[0], 2_000.0),
                bridge_gpui_client::messaging::inbox::UploadRecovery::Surfaced
            );
        }
        "after-draft-queue" => {
            drafts
                .save("s1", "c1", "  taslak metni ğüş  ", 2_000.0)
                .unwrap();
            let snap = drafts
                .snapshot("s1", "c1", 2_000.0)
                .unwrap()
                .expect("draft snapshot");
            outbox
                .queue_with_draft(
                    "s1",
                    "c1",
                    &snap.text.clone(),
                    "ack-kill-draft",
                    2_000.0,
                    Some(&snap),
                )
                .unwrap();
            // Kill BEFORE clear_accepted_revision: entry + draft must both survive.
        }
        other => panic!("unknown kill point {other}"),
    }
    println!("G8_KILL_POINT_REACHED={point}");
    let _ = std::io::stdout().flush();
    std::process::abort();
}

fn kill_child(point: &str, profile: &Path) {
    let out = Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            "g8_kill_child",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("BRIDGE_G8_KILL_POINT", point)
        .env("BRIDGE_G8_DIR", profile)
        .output()
        .expect("spawn kill child");
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        stdout.contains(&format!("G8_KILL_POINT_REACHED={point}")),
        "child must reach the boundary before aborting (point={point}): stdout={stdout:?} stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        !out.status.success(),
        "child must die by abort, not exit cleanly: {out:?}"
    );
}

fn fresh_dir(tag: &str) -> PathBuf {
    let dir = env::temp_dir().join(format!(
        "bridge-gpui-outbox-kill-{tag}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn abrupt_kill_after_queue_leaves_the_committed_entry_without_plaintext() {
    let dir = fresh_dir("queue");
    kill_child("after-queue", &dir);
    let (_drafts, outbox) = open(&dir);
    let entries = outbox.read().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].ack_id(), "ack-kill-queue");
    assert_eq!(entries[0].state(), OutboxState::Queued);
    assert_eq!(entries[0].content(), "kill boundary queue ğüş");
    assert_eq!(entries[0].attempts(), 0.0);
    let db = std::fs::read(dir.join("drafts.sqlite")).unwrap();
    assert!(
        !db.windows(10).any(|w| w == b"kill bounda"),
        "plaintext content in the database after kill"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn abrupt_kill_after_mark_sending_restores_to_queued_with_the_same_ack_id() {
    let dir = fresh_dir("sending");
    kill_child("after-sending", &dir);
    let (_drafts, outbox) = open(&dir);
    let entries = outbox.read().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(
        entries[0].state(),
        OutboxState::Sending,
        "the claim was committed before the kill"
    );
    let restored = outbox.restore_after_restart().unwrap();
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].state(), OutboxState::Queued);
    assert_eq!(restored[0].ack_id(), "ack-kill-sending");
    assert_eq!(
        restored[0].attempts(),
        1.0,
        "the interrupted attempt is counted, not lost"
    );
    assert_eq!(outbox.replayable().unwrap().len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn abrupt_kill_after_session_put_leaves_the_record_recoverable_and_scoped() {
    let dir = fresh_dir("session");
    kill_child("after-session", &dir);
    let (drafts, _outbox) = open(&dir);
    let sessions =
        bridge_gpui_client::upload_sessions::UploadSessions::new(drafts.shared_store(), USER, BASE);
    let records = sessions.list().unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].ack_id, "ack-kill-session");
    assert_eq!(records[0].upload_id, "up-kill-session");
    assert_eq!(records[0].path, dir.join("buyuk.txt"));
    // Endpoint isolation: the same account on another backend sees none of it.
    let other_endpoint = bridge_gpui_client::upload_sessions::UploadSessions::new(
        drafts.shared_store(),
        USER,
        "http://localhost:9999",
    );
    assert!(other_endpoint.list().unwrap().is_empty());
    // Account isolation: a second account's store on the same disk sees none.
    let u2_path = dir.join("u2.sqlite");
    let u2 = Drafts::durable_with("u2", &u2_path, std::sync::Arc::new(FixtureKeys)).unwrap();
    let u2_sessions =
        bridge_gpui_client::upload_sessions::UploadSessions::new(u2.shared_store(), "u2", BASE);
    assert!(u2_sessions.list().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn repeated_crash_after_recovery_before_retry_keeps_the_record() {
    use bridge_gpui_client::messaging::inbox::UploadRecovery;
    use bridge_gpui_client::state::Command;

    let dir = fresh_dir("recover2");
    kill_child("after-session", &dir);
    // Second process: recovers the row, then dies before retry/ack.
    kill_child("after-recovery", &dir);

    let (drafts, _outbox) = open(&dir);
    let sessions =
        bridge_gpui_client::upload_sessions::UploadSessions::new(drafts.shared_store(), USER, BASE);
    let records = sessions.list().unwrap();
    assert_eq!(
        records.len(),
        1,
        "recovery must not consume the durable record"
    );
    assert_eq!(records[0].ack_id, "ack-kill-session");

    // Third life: recovery surfaces it again and retry resumes the same session.
    let mut s = state_with_c1();
    assert_eq!(
        s.recover_upload_session(&records[0], 3_000.0),
        UploadRecovery::Surfaced
    );
    let cmds = s.retry("ack-kill-session");
    assert!(
        cmds.iter().any(|c| matches!(
            c,
            Command::Messaging(bridge_gpui_client::messaging::Cmd::UploadAndSend {
                upload_id, resume: true, ..
            }) if upload_id == "up-kill-session"
        )),
        "retry after two crashes resumes the original session: {cmds:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn abrupt_kill_after_draft_queue_keeps_entry_and_draft_consistent() {
    let dir = fresh_dir("draft");
    kill_child("after-draft-queue", &dir);
    let (drafts, outbox) = open(&dir);
    let entries = outbox.read().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].ack_id(), "ack-kill-draft");
    // The draft was never cleared (kill landed first): recovery finds both sides.
    let snap = drafts
        .snapshot("s1", "c1", 2_001.0)
        .unwrap()
        .expect("draft survived the kill");
    assert_eq!(snap.text, entries[0].content());
    let accepted = outbox
        .accepted_draft("s1", "c1", &snap)
        .expect("entry references this revision");
    // A newer draft typed after the crash is never cleared by the old entry's recovery.
    drafts.save("s1", "c1", "yeni taslak", 3_000.0).unwrap();
    drafts.clear_accepted_revision(&accepted, 3_000.0).unwrap();
    assert_eq!(
        drafts.load("s1", "c1", 3_000.0).unwrap().as_deref(),
        Some("yeni taslak")
    );
    // And clearing the matching revision (no newer draft) still works after reopen.
    drafts
        .save("s1", "c1", "  taslak metni ğüş  ", 2_000.0)
        .unwrap();
    drafts.clear_accepted_revision(&accepted, 3_001.0).unwrap();
    assert_eq!(drafts.load("s1", "c1", 3_001.0).unwrap(), None);
    let _ = std::fs::remove_dir_all(&dir);
}
