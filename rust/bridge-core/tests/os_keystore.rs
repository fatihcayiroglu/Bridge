//! The real OS keystore binding. Where a Secret Service (or the Windows
//! Credential Manager) is reachable, keys round-trip through it; where it is
//! not, the provider must fail closed with `Backend` and write nothing.
#![cfg(all(
    feature = "os-keystore",
    any(target_os = "linux", target_os = "macos", windows)
))]

use std::sync::Arc;

use bridge_core::ErrorKind;
use bridge_core::keystore::SecretStore;
use bridge_core::keystore::os::{OsSecretStore, os_key_provider};
use bridge_core::record::Namespace;
use bridge_core::store::{
    EncryptedLocalStore, KeyProvider, MemoryErasureRegistry, MemoryRecordBackend,
};
use serde_json::json;

const FIXTURE_DIR: &str = "BRIDGE_OS_KEYSTORE_FIXTURE_DIR";
const FIXTURE_ACCOUNT: &str = "BRIDGE_OS_KEYSTORE_FIXTURE_ACCOUNT";

#[test]
fn os_keystore_round_trips_or_fails_closed() {
    match (
        std::env::var_os(FIXTURE_DIR),
        std::env::var_os(FIXTURE_ACCOUNT),
    ) {
        (None, None) => {}
        (Some(dir), Some(account)) => {
            #[cfg(feature = "sqlite")]
            {
                durable::run(
                    std::path::Path::new(&dir),
                    account.to_str().expect("fixture account must be UTF-8"),
                );
                return;
            }
            #[cfg(not(feature = "sqlite"))]
            {
                let _ = (dir, account);
                panic!("the durable keystore fixture requires the sqlite feature");
            }
        }
        _ => panic!("both {FIXTURE_DIR} and {FIXTURE_ACCOUNT} are required"),
    }

    let run = tempfile::Builder::new()
        .prefix("bridge-core-test-")
        .tempdir()
        .unwrap();
    let account = run.path().file_name().unwrap().to_str().unwrap();
    let backend = Arc::new(MemoryRecordBackend::new());
    let provider = Arc::new(os_key_provider());
    assert!(provider.durable());
    match provider.get_or_create(account) {
        Ok(_) => {
            let store = EncryptedLocalStore::with_key_provider(
                account,
                backend.clone(),
                provider.clone(),
                Arc::new(MemoryErasureRegistry::new()),
            )
            .unwrap();
            store
                .put_json(Namespace::Draft, "d", &json!("kept"), 1.0, None)
                .unwrap();
            // A fresh provider reads the key from the OS.
            let reopened = EncryptedLocalStore::with_key_provider(
                account,
                backend.clone(),
                Arc::new(os_key_provider()),
                Arc::new(MemoryErasureRegistry::new()),
            )
            .unwrap();
            assert_eq!(
                reopened.get_json(Namespace::Draft, "d").unwrap(),
                Some(json!("kept"))
            );
            let existing_records = backend.snapshot();
            provider.delete(account).unwrap();
            let missing = EncryptedLocalStore::with_key_provider(
                account,
                backend.clone(),
                Arc::new(os_key_provider()),
                Arc::new(MemoryErasureRegistry::new()),
            )
            .unwrap();
            let error = missing.get_json(Namespace::Draft, "d").unwrap_err();
            assert_eq!(error.kind(), ErrorKind::Backend);
            assert_eq!(error.message(), "Local-first key is missing");
            assert!(OsSecretStore.get(account).unwrap().is_none());
            assert_eq!(backend.snapshot(), existing_records);
            println!("OS_KEYSTORE=available kind={}", provider.kind());
        }
        Err(error) => {
            assert_eq!(error.kind(), ErrorKind::Backend, "{error:?}");
            assert!(error.message().starts_with("OS keystore unavailable"));
            assert!(backend.snapshot().is_empty());
            println!(
                "OS_KEYSTORE=unavailable (failed closed): {}",
                error.message()
            );
        }
    }
}

#[cfg(feature = "sqlite")]
mod durable {
    use super::*;
    use bridge_core::sqlite::SqliteRecordBackend;
    use bridge_core::store::Update;
    use serde_json::Value;
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const FIXTURE_STEP: &str = "BRIDGE_OS_KEYSTORE_FIXTURE_STEP";
    const FIXTURE_RECORD: &str = "native-keystore-restart";

    struct OwnedCredential<'a>(Option<&'a str>);

    impl Drop for OwnedCredential<'_> {
        fn drop(&mut self) {
            if let Some(account) = self.0
                && let Err(error) = OsSecretStore.delete(account)
            {
                eprintln!("OS_KEYSTORE_FIXTURE_CLEANUP_FAILED: {error}");
            }
        }
    }

    fn draft(revision: u32) -> Value {
        json!({"revision": revision, "text": "synthetic private fixture"})
    }

    fn fixture_step(dir: &Path, account: &str, step: &str) {
        let provider = Arc::new(os_key_provider());
        let path = dir.join("cache.sqlite");
        if step != "write" {
            assert!(path.is_file(), "missing durable fixture database");
        }
        let store = EncryptedLocalStore::with_key_provider(
            account,
            Arc::new(SqliteRecordBackend::open(&path).unwrap()),
            provider,
            Arc::new(MemoryErasureRegistry::new()),
        )
        .unwrap();
        assert!(store.durable());
        let read = || store.get_json(Namespace::Draft, FIXTURE_RECORD).unwrap();
        match step {
            "write" => {
                assert!(read().is_none());
                assert!(
                    OsSecretStore
                        .get(account)
                        .expect("real keystore required")
                        .is_none()
                );
                store
                    .put_json(Namespace::Draft, FIXTURE_RECORD, &draft(1), 1.0, None)
                    .unwrap();
                assert!(
                    OsSecretStore
                        .get(account)
                        .unwrap()
                        .is_some_and(|key| key.len() == 32)
                );
            }
            "reopen" => {
                assert_eq!(read(), Some(draft(1)));
                let updated = store
                    .update_json(Namespace::Draft, FIXTURE_RECORD, |current| {
                        assert_eq!(current, Some(draft(1)));
                        Ok(Update::Put(draft(2)))
                    })
                    .unwrap();
                assert_eq!(updated, Some(draft(2)));
            }
            "erase" => {
                assert_eq!(read(), Some(draft(2)));
                store.wipe_account().unwrap();
                assert!(read().is_none());
                assert!(OsSecretStore.get(account).unwrap().is_none());
            }
            _ => panic!("invalid keystore fixture step"),
        }
        println!("OS_KEYSTORE_DURABLE_STEP={step} pid={}", std::process::id());
    }

    fn run_subprocess(step: &str) {
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "os_keystore_round_trips_or_fails_closed",
                "--nocapture",
            ])
            .env(FIXTURE_STEP, step)
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                assert!(
                    status.success(),
                    "keystore fixture {step} process failed: {status}"
                );
                return;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("keystore fixture {step} process timed out");
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    pub(super) fn run(dir: &Path, account: &str) {
        let suffix = account
            .strip_prefix("bridge-core-fixture-")
            .expect("fixture account prefix required");
        assert!(
            (12..=64).contains(&suffix.len())
                && suffix
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'),
            "fixture account suffix must contain 12 to 64 ASCII alphanumerics or hyphens"
        );
        assert!(
            dir.is_absolute() && dir.is_dir(),
            "fixture requires an absolute path to a dedicated directory"
        );
        let ownership = dir.join("fixture-account");
        if let Ok(step) = std::env::var(FIXTURE_STEP) {
            assert_eq!(
                std::fs::read_to_string(&ownership).unwrap(),
                account,
                "fixture ownership mismatch"
            );
            fixture_step(dir, account, &step);
            return;
        }

        assert!(
            std::fs::read_dir(dir).unwrap().next().is_none(),
            "fixture directory must be empty"
        );
        assert!(
            OsSecretStore
                .get(account)
                .expect("real keystore required in the durable fixture")
                .is_none(),
            "fixture credential already exists"
        );
        std::fs::write(&ownership, account).unwrap();
        let mut cleanup = OwnedCredential(Some(account));
        for step in ["write", "reopen", "erase"] {
            run_subprocess(step);
        }
        assert!(OsSecretStore.get(account).unwrap().is_none());
        cleanup.0 = None;
        println!(
            "OS_KEYSTORE_DURABLE=passed kind={}",
            os_key_provider().kind()
        );
    }
}
