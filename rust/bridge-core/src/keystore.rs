//! A [`KeyProvider`] whose account keys live in the operating system's
//! credential store: Secret Service (GNOME Keyring, KWallet) on Linux, the
//! login keychain on macOS (items that are not synchronized to iCloud), and the Windows Credential Manager on Windows (DPAPI-protected for the signed-in
//! user, persisted `CRED_PERSIST_LOCAL_MACHINE` through `win-cred-local`, so a
//! key never roams off the device with a roaming profile).
//!
//! **There is no plaintext fallback.** If the keystore is unavailable (no
//! Secret Service daemon on the session bus, locked collection, access
//! denied), key access fails with [`ErrorKind::Backend`] and the store
//! refuses to read or write. A shell may then offer a non-durable session
//! with [`crate::store::MemoryKeyProvider`], which the user has to choose
//! explicitly. It must never write the key to disk itself.
//! Decryption only looks up an existing credential. Missing credentials are
//! provisioned on explicit writes.
//!
//! A stored secret that is not exactly 32 bytes is reported as
//! [`ErrorKind::Corruption`] and is **not** replaced. Replacing it silently
//! would orphan every record encrypted under the real key.
//!
//! The platform binding is behind the `os-keystore` feature ([`os`]). The
//! policy (caching, validation, the no-overwrite rule, erase) is in
//! [`KeystoreKeyProvider`] over the [`SecretStore`] trait, so it is tested
//! without a desktop session.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use aes_gcm::aead::OsRng;
use aes_gcm::aead::rand_core::RngCore;
use zeroize::Zeroizing;

use crate::crypto::LocalKey;
use crate::error::{Error, ErrorKind, Result};
use crate::store::{KeyProvider, lock};

/// Service name under which account keys are stored.
pub const KEYSTORE_SERVICE: &str = "bridge-local-first";
const KEY_BYTES: usize = 32;

/// Minimal secret storage the provider needs. Implementations must keep the
/// secret inside an OS-protected store; they must not persist it in plaintext.
pub trait SecretStore: Send + Sync {
    fn kind(&self) -> &str;
    /// `Ok(None)` when no secret exists for `account`.
    fn get(&self, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>>;
    fn set(&self, account: &str, secret: &[u8]) -> Result<()>;
    /// Removing a missing secret is not an error.
    fn delete(&self, account: &str) -> Result<()>;
}

/// Account keys from a [`SecretStore`], cached in memory after first use.
pub struct KeystoreKeyProvider {
    secrets: Arc<dyn SecretStore>,
    cache: Mutex<HashMap<String, Arc<LocalKey>>>,
}

impl std::fmt::Debug for KeystoreKeyProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeystoreKeyProvider")
            .field("secrets", &self.secrets.kind())
            .finish_non_exhaustive()
    }
}

fn key_from_secret(secret: &[u8]) -> Result<LocalKey> {
    let bytes: &[u8; KEY_BYTES] = secret.try_into().map_err(|_| {
        Error::new(
            ErrorKind::Corruption,
            "Stored local-first key has an invalid length",
        )
    })?;
    Ok(LocalKey::from_bytes(bytes))
}

impl KeystoreKeyProvider {
    pub fn new(secrets: Arc<dyn SecretStore>) -> Self {
        Self {
            secrets,
            cache: Mutex::new(HashMap::new()),
        }
    }

    fn existing_key(
        &self,
        user_id: &str,
        cache: &mut HashMap<String, Arc<LocalKey>>,
    ) -> Result<Option<Arc<LocalKey>>> {
        if let Some(key) = cache.get(user_id) {
            return Ok(Some(Arc::clone(key)));
        }
        let Some(secret) = self.secrets.get(user_id)? else {
            return Ok(None);
        };
        let key = Arc::new(key_from_secret(&secret)?);
        cache.insert(user_id.to_string(), Arc::clone(&key));
        Ok(Some(key))
    }
}

impl KeyProvider for KeystoreKeyProvider {
    fn kind(&self) -> &str {
        self.secrets.kind()
    }

    fn durable(&self) -> bool {
        true
    }

    fn get_existing(&self, user_id: &str) -> Result<Option<Arc<LocalKey>>> {
        self.existing_key(user_id, &mut lock(&self.cache))
    }

    fn get_or_create(&self, user_id: &str) -> Result<Arc<LocalKey>> {
        // Held across read-generate-write so users of this provider share one
        // key. Hosts coordinate credential lifecycle across providers.
        let mut cache = lock(&self.cache);
        if let Some(key) = self.existing_key(user_id, &mut cache)? {
            return Ok(key);
        }
        let mut fresh = Zeroizing::new([0u8; KEY_BYTES]);
        OsRng.fill_bytes(fresh.as_mut());
        self.secrets.set(user_id, fresh.as_ref())?;
        // Read back and validate the credential before returning it.
        self.existing_key(user_id, &mut cache)?.ok_or_else(|| {
            Error::new(
                ErrorKind::Backend,
                "OS keystore did not keep the local-first key",
            )
        })
    }

    fn delete(&self, user_id: &str) -> Result<()> {
        lock(&self.cache).remove(user_id);
        self.secrets.delete(user_id)
    }

    fn close(&self) {
        lock(&self.cache).clear();
    }
}

/// The platform credential stores (`os-keystore` feature).
#[cfg(all(
    feature = "os-keystore",
    any(target_os = "linux", target_os = "macos", windows)
))]
pub mod os {
    use super::*;

    /// Secret Service on Linux (through keyring, with the credential type
    /// chosen explicitly, so keyring's in-memory mock store can never be
    /// selected), or the Windows Credential Manager on Windows (through
    /// `win-cred-local`). On Windows, keys are written with
    /// `CRED_PERSIST_LOCAL_MACHINE` and never roam with a profile (coordinator
    /// decision, 2026-12-03: keyring's `CRED_PERSIST_ENTERPRISE` is rejected).
    #[derive(Debug, Default)]
    pub struct OsSecretStore;

    // Never echo platform detail that could include secret material.
    fn unavailable_because(reason: &str) -> Error {
        Error::new(
            ErrorKind::Backend,
            format!("OS keystore unavailable ({reason})"),
        )
    }

    /// Credential Manager target name for an account key. The service prefix
    /// keeps it apart from other applications' generic credentials.
    pub fn windows_target(account: &str) -> String {
        format!("{KEYSTORE_SERVICE}:{account}")
    }

    /// Map a Credential Manager failure to `Backend` with a fixed reason.
    pub fn credential_manager_error(error: win_cred_local::Error) -> Error {
        use win_cred_local::ErrorKind as Kind;
        unavailable_because(match error.kind() {
            Kind::AccessDenied => "access denied or locked",
            Kind::NoSession => "no logon session",
            Kind::Invalid => "invalid credential name",
            Kind::Platform => "platform failure",
            Kind::Unsupported => "not supported on this platform",
        })
    }

    #[cfg(target_os = "linux")]
    mod platform {
        use super::*;
        use keyring::{Entry, Error as KeyringError};

        pub(super) const KIND: &str = "secret-service";

        pub(super) fn entry(account: &str) -> Result<Entry> {
            let credential = keyring::secret_service::SsCredential::new_with_target(
                None,
                KEYSTORE_SERVICE,
                account,
            )
            .map_err(unavailable)?;
            Ok(Entry::new_with_credential(Box::new(credential)))
        }

        pub(super) fn unavailable(error: KeyringError) -> Error {
            unavailable_because(match error {
                KeyringError::NoStorageAccess(_) => "access denied or locked",
                KeyringError::PlatformFailure(_) => "platform failure",
                _ => "unexpected error",
            })
        }

        pub(super) fn get(account: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
            match entry(account)?.get_secret() {
                Ok(secret) => Ok(Some(Zeroizing::new(secret))),
                Err(KeyringError::NoEntry) => Ok(None),
                Err(error) => Err(unavailable(error)),
            }
        }

        pub(super) fn set(account: &str, secret: &[u8]) -> Result<()> {
            entry(account)?.set_secret(secret).map_err(unavailable)
        }

        pub(super) fn delete(account: &str) -> Result<()> {
            match entry(account)?.delete_credential() {
                Ok(()) | Err(KeyringError::NoEntry) => Ok(()),
                Err(error) => Err(unavailable(error)),
            }
        }
    }

    #[cfg(windows)]
    mod platform {
        use super::*;

        pub(super) const KIND: &str = "windows-credential-manager";

        pub(super) fn get(account: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
            win_cred_local::read(&windows_target(account)).map_err(credential_manager_error)
        }

        pub(super) fn set(account: &str, secret: &[u8]) -> Result<()> {
            win_cred_local::write(&windows_target(account), account, secret)
                .map_err(credential_manager_error)
        }

        pub(super) fn delete(account: &str) -> Result<()> {
            win_cred_local::delete(&windows_target(account)).map_err(credential_manager_error)
        }
    }

    /// The person's login keychain. Items written this way are not marked
    /// synchronizable, so a key never leaves the Mac through iCloud.
    #[cfg(target_os = "macos")]
    mod platform {
        use super::*;
        use security_framework::{base::Error as KeychainError, passwords};

        pub(super) const KIND: &str = "macos-keychain";
        const ITEM_NOT_FOUND: i32 = -25300;

        pub(super) fn unavailable(error: KeychainError) -> Error {
            unavailable_because(match error.code() {
                // errSecUserCanceled, errSecAuthFailed, errSecInteractionNotAllowed
                -128 | -25293 | -25308 => "access denied or locked",
                // errSecNotAvailable, errSecNoSuchKeychain, errSecNoDefaultKeychain
                -25291 | -25294 | -25307 => "no keychain",
                _ => "platform failure",
            })
        }

        pub(super) fn get(account: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
            match passwords::get_generic_password(KEYSTORE_SERVICE, account) {
                Ok(secret) => Ok(Some(Zeroizing::new(secret))),
                Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
                Err(error) => Err(unavailable(error)),
            }
        }

        pub(super) fn set(account: &str, secret: &[u8]) -> Result<()> {
            passwords::set_generic_password(KEYSTORE_SERVICE, account, secret).map_err(unavailable)
        }

        pub(super) fn delete(account: &str) -> Result<()> {
            match passwords::delete_generic_password(KEYSTORE_SERVICE, account) {
                Err(error) if error.code() != ITEM_NOT_FOUND => Err(unavailable(error)),
                _ => Ok(()),
            }
        }
    }

    impl SecretStore for OsSecretStore {
        fn kind(&self) -> &str {
            platform::KIND
        }

        fn get(&self, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
            platform::get(account)
        }

        fn set(&self, account: &str, secret: &[u8]) -> Result<()> {
            platform::set(account, secret)
        }

        fn delete(&self, account: &str) -> Result<()> {
            platform::delete(account)
        }
    }

    /// The production provider: [`KeystoreKeyProvider`] over [`OsSecretStore`].
    pub fn os_key_provider() -> KeystoreKeyProvider {
        KeystoreKeyProvider::new(Arc::new(OsSecretStore))
    }

    /// Runs on every supported platform (Linux in CI, Windows when built
    /// there): the platform store is selected by `cfg`, and every keystore
    /// failure is `Backend` with a fixed reason that never echoes detail.
    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn windows_keys_are_local_machine_and_failures_map_to_backend() {
            // What the Windows store writes: generic credentials that never roam.
            assert_eq!(
                win_cred_local::WRITE_SPEC.persist,
                win_cred_local::PERSIST_LOCAL_MACHINE
            );
            assert_ne!(
                win_cred_local::WRITE_SPEC.persist,
                win_cred_local::PERSIST_ENTERPRISE
            );
            assert_eq!(windows_target("u1"), "bridge-local-first:u1");
            #[cfg(windows)]
            assert_eq!(OsSecretStore.kind(), "windows-credential-manager");
            let cases = [
                (
                    win_cred_local::Error::from_code(5),
                    "access denied or locked",
                ),
                (win_cred_local::Error::from_code(1312), "no logon session"),
                (win_cred_local::Error::from_code(87), "platform failure"),
            ];
            for (error, reason) in cases {
                let mapped = credential_manager_error(error);
                assert_eq!(mapped.kind(), ErrorKind::Backend);
                assert_eq!(
                    mapped.message(),
                    format!("OS keystore unavailable ({reason})")
                );
            }
            // Input the Credential Manager refuses, and a platform without it,
            // both fail closed.
            let invalid = win_cred_local::read("a\0b").unwrap_err();
            assert_eq!(
                credential_manager_error(invalid).message(),
                "OS keystore unavailable (invalid credential name)"
            );
            #[cfg(not(windows))]
            assert_eq!(
                credential_manager_error(win_cred_local::read("t").unwrap_err()).message(),
                "OS keystore unavailable (not supported on this platform)"
            );
        }

        #[cfg(target_os = "macos")]
        #[test]
        fn keychain_failures_have_fixed_reasons() {
            use security_framework::base::Error as KeychainError;

            assert_eq!(OsSecretStore.kind(), "macos-keychain");
            for (code, reason) in [
                (-128, "access denied or locked"),
                (-25308, "access denied or locked"),
                (-25307, "no keychain"),
                (-50, "platform failure"),
            ] {
                let mapped = platform::unavailable(KeychainError::from_code(code));
                assert_eq!(mapped.kind(), ErrorKind::Backend);
                assert_eq!(
                    mapped.message(),
                    format!("OS keystore unavailable ({reason})")
                );
            }
        }

        #[cfg(target_os = "linux")]
        #[test]
        fn the_platform_store_is_explicit_and_failures_never_echo_detail() {
            use keyring::Error as KeyringError;
            use platform::{entry, unavailable};

            assert_eq!(OsSecretStore.kind(), "secret-service");
            assert!(os_key_provider().durable());
            // Building an entry names the credential without touching the
            // store, so this holds with or without a keystore session.
            assert!(entry("bridge-core-cfg-test").is_ok());

            let detail = "platform-detail-that-may-hold-secret";
            let cases = [
                (
                    KeyringError::NoStorageAccess(Box::new(std::io::Error::other(detail))),
                    "access denied or locked",
                ),
                (
                    KeyringError::PlatformFailure(Box::new(std::io::Error::other(detail))),
                    "platform failure",
                ),
                (
                    KeyringError::TooLong(detail.to_string(), 1),
                    "unexpected error",
                ),
                (
                    KeyringError::BadEncoding(detail.as_bytes().to_vec()),
                    "unexpected error",
                ),
            ];
            for (error, reason) in cases {
                let mapped = unavailable(error);
                assert_eq!(mapped.kind(), ErrorKind::Backend);
                assert_eq!(
                    mapped.message(),
                    format!("OS keystore unavailable ({reason})")
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::Namespace;
    use crate::store::{EncryptedLocalStore, MemoryErasureRegistry, MemoryRecordBackend};
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[derive(Default)]
    struct FakeStore {
        secrets: Mutex<HashMap<String, Vec<u8>>>,
        down: AtomicBool,
        drop_writes: AtomicBool,
        write_attempts: AtomicUsize,
    }

    impl FakeStore {
        fn check(&self) -> Result<()> {
            if self.down.load(Ordering::SeqCst) {
                return Err(Error::new(
                    ErrorKind::Backend,
                    "OS keystore unavailable (platform failure)",
                ));
            }
            Ok(())
        }
    }

    impl SecretStore for FakeStore {
        fn kind(&self) -> &str {
            "fake"
        }
        fn get(&self, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
            self.check()?;
            Ok(lock(&self.secrets)
                .get(account)
                .cloned()
                .map(Zeroizing::new))
        }
        fn set(&self, account: &str, secret: &[u8]) -> Result<()> {
            self.write_attempts.fetch_add(1, Ordering::SeqCst);
            self.check()?;
            if !self.drop_writes.load(Ordering::SeqCst) {
                lock(&self.secrets).insert(account.into(), secret.to_vec());
            }
            Ok(())
        }
        fn delete(&self, account: &str) -> Result<()> {
            self.check()?;
            lock(&self.secrets).remove(account);
            Ok(())
        }
    }

    fn store_with(
        provider: Arc<KeystoreKeyProvider>,
        backend: Arc<MemoryRecordBackend>,
    ) -> EncryptedLocalStore {
        EncryptedLocalStore::with_key_provider(
            "alice",
            backend,
            provider,
            Arc::new(MemoryErasureRegistry::new()),
        )
        .unwrap()
    }

    #[test]
    fn keys_persist_across_providers_and_are_never_plaintext_fallbacks() {
        let secrets = Arc::new(FakeStore::default());
        let backend = Arc::new(MemoryRecordBackend::new());
        let first = Arc::new(KeystoreKeyProvider::new(secrets.clone()));
        assert!(first.durable());
        assert_eq!(first.kind(), "fake");
        assert!(format!("{first:?}").contains("fake"));
        store_with(first.clone(), backend.clone())
            .put_json(Namespace::Draft, "d", &json!("secret"), 1.0, None)
            .unwrap();
        assert_eq!(lock(&secrets.secrets)["alice"].len(), 32);
        // A fresh provider reads the same key from the keystore.
        let second = Arc::new(KeystoreKeyProvider::new(secrets.clone()));
        let reopened = store_with(second.clone(), backend.clone());
        assert_eq!(
            reopened.get_json(Namespace::Draft, "d").unwrap(),
            Some(json!("secret"))
        );

        // Keystore down: no key, no fallback, no reads or writes.
        let cold = Arc::new(KeystoreKeyProvider::new(secrets.clone()));
        secrets.down.store(true, Ordering::SeqCst);
        let refused = store_with(cold, backend.clone());
        assert_eq!(
            refused.get_json(Namespace::Draft, "d").unwrap_err().kind(),
            ErrorKind::Backend
        );
        assert_eq!(
            refused
                .put_json(Namespace::Draft, "e", &json!(1), 1.0, None)
                .unwrap_err()
                .kind(),
            ErrorKind::Backend
        );
        // A provider that already holds the key keeps working from cache...
        assert!(reopened.get_json(Namespace::Draft, "d").unwrap().is_some());
        // ...until close() drops it.
        second.close();
        assert_eq!(
            reopened.get_json(Namespace::Draft, "d").unwrap_err().kind(),
            ErrorKind::Backend
        );
        secrets.down.store(false, Ordering::SeqCst);
    }

    #[test]
    fn missing_key_leaves_existing_ciphertext_and_credentials_untouched() {
        let secrets = Arc::new(FakeStore::default());
        let backend = Arc::new(MemoryRecordBackend::new());
        let first = Arc::new(KeystoreKeyProvider::new(secrets.clone()));
        assert!(first.get_existing("alice").unwrap().is_none());
        store_with(first, backend.clone())
            .put_json(Namespace::Draft, "d", &json!("held ciphertext"), 1.0, None)
            .unwrap();
        assert_eq!(secrets.write_attempts.load(Ordering::SeqCst), 1);
        let ciphertext = backend.snapshot();
        secrets.delete("alice").unwrap();

        let cold = Arc::new(KeystoreKeyProvider::new(secrets.clone()));
        let reopened = store_with(cold.clone(), backend.clone());
        for error in [
            reopened.get_json(Namespace::Draft, "d").unwrap_err(),
            reopened.list(Namespace::Draft).unwrap_err(),
            reopened
                .update_json(Namespace::Draft, "d", |_| panic!("no decrypted input"))
                .unwrap_err(),
        ] {
            assert_eq!(error.kind(), ErrorKind::Backend);
            assert_eq!(error.message(), "Local-first key is missing");
        }
        assert_eq!(backend.snapshot(), ciphertext);
        assert!(cold.get_existing("alice").unwrap().is_none());
        assert_eq!(secrets.write_attempts.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_corrupt_secret_is_reported_not_replaced_and_erase_removes_it() {
        let secrets = Arc::new(FakeStore::default());
        lock(&secrets.secrets).insert("alice".into(), vec![1, 2, 3]);
        let provider = KeystoreKeyProvider::new(secrets.clone());
        assert_eq!(
            provider.get_existing("alice").unwrap_err().kind(),
            ErrorKind::Corruption
        );
        assert_eq!(
            provider.get_or_create("alice").unwrap_err().kind(),
            ErrorKind::Corruption
        );
        assert_eq!(
            lock(&secrets.secrets)["alice"],
            vec![1, 2, 3],
            "not overwritten"
        );
        provider.delete("alice").unwrap();
        provider.delete("alice").unwrap();
        assert!(lock(&secrets.secrets).is_empty());
        let created = provider.get_or_create("alice").unwrap();
        assert!(Arc::ptr_eq(
            &created,
            &provider.get_or_create("alice").unwrap()
        ));
        // A keystore that silently drops writes is detected on read-back.
        let lossy = Arc::new(FakeStore::default());
        lossy.drop_writes.store(true, Ordering::SeqCst);
        let error = KeystoreKeyProvider::new(lossy)
            .get_or_create("bob")
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Backend);
    }

    #[test]
    fn concurrent_first_use_shares_one_key() {
        let secrets = Arc::new(FakeStore::default());
        let provider = Arc::new(KeystoreKeyProvider::new(secrets.clone()));
        let keys: Vec<_> = (0..8)
            .map(|_| {
                let provider = provider.clone();
                std::thread::spawn(move || provider.get_or_create("alice").unwrap())
            })
            .map(|handle| handle.join().unwrap())
            .collect();
        assert!(keys.windows(2).all(|pair| Arc::ptr_eq(&pair[0], &pair[1])));
        assert_eq!(lock(&secrets.secrets).len(), 1);
    }
}
