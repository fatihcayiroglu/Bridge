use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Barrier};

use bridge_core::crypto::{LocalFirstEnvelope, LocalKey, decrypt_local_json, encrypt_local_json};
use bridge_core::drafts::{
    ConversationKind, DraftIdentity, EncryptedDraftRepository, LOCAL_DRAFT_MAX_LENGTH,
    LegacyDraftSource,
};
use bridge_core::history::{
    EncryptedHistoryRepository, HISTORY_PAGE_MAX_MESSAGES, LOCAL_HISTORY_MAX_AGE_MS,
    LOCAL_HISTORY_MAX_MESSAGES, LOCAL_HISTORY_MAX_TOMBSTONES, PagePosition, ServerHistoryPage,
    history_record_id,
};
use bridge_core::record::{EncryptedLocalRecord, Namespace};
use bridge_core::store::{
    EncryptedLocalStore, Guard, LocalCipher, MemoryErasureRegistry, MemoryKeyProvider,
    MemoryRecordBackend, RecordBackend,
};
use bridge_core::{ErrorKind, Result};
use serde_json::{Value, json};

const ACCOUNT: &str = "alice";
const CHANNEL: &str = "c/1";
const IDENTITY: DraftIdentity<'static> = DraftIdentity {
    user_id: ACCOUNT,
    kind: ConversationKind::Channel { server_id: "s:1" },
    conversation_id: CHANNEL,
};

fn store(backend: Arc<dyn RecordBackend>) -> EncryptedLocalStore {
    let keys = Arc::new(MemoryKeyProvider::new());
    keys.insert(ACCOUNT, LocalKey::from_bytes(&[7; 32]));
    EncryptedLocalStore::with_key_provider(
        ACCOUNT,
        backend,
        keys,
        Arc::new(MemoryErasureRegistry::new()),
    )
    .unwrap()
}

fn draft(text: &str) -> Value {
    json!({"v": 1, "text": text, "savedAt": 10, "attachmentPending": false})
}

#[test]
fn drafts_are_account_bound_and_bounded_in_utf16() {
    let backend = Arc::new(MemoryRecordBackend::new());
    let store = store(backend.clone());
    let repo = EncryptedDraftRepository::new(&store);
    let oversized = "😀".repeat(LOCAL_DRAFT_MAX_LENGTH);
    let result = repo
        .write(&IDENTITY, &oversized, true, 10.0)
        .unwrap()
        .unwrap();
    assert_eq!(result.text.encode_utf16().count(), LOCAL_DRAFT_MAX_LENGTH);
    assert_eq!(repo.read(&IDENTITY, 10.0).unwrap(), Some(result));
    let cross_account = DraftIdentity {
        user_id: "bob",
        ..IDENTITY
    };
    assert_eq!(
        repo.clear(&cross_account).unwrap_err().kind(),
        ErrorKind::Invalid
    );
    assert_eq!(repo.channel_conversation_ids("s:1").unwrap(), [CHANNEL]);
    assert_eq!(backend.snapshot().len(), 1);
}

struct LegacyDraft {
    value: RefCell<Value>,
    change_after_read: RefCell<Option<Value>>,
    clears: Cell<usize>,
}

impl LegacyDraft {
    fn new(value: Value, change_after_read: Option<Value>) -> Self {
        Self {
            value: RefCell::new(value),
            change_after_read: RefCell::new(change_after_read),
            clears: Cell::new(0),
        }
    }
}

impl LegacyDraftSource for LegacyDraft {
    fn read(&self, _: &DraftIdentity<'_>) -> Result<Option<Value>> {
        let original = self.value.borrow().clone();
        if let Some(change) = self.change_after_read.borrow_mut().take() {
            self.value.replace(change);
        }
        Ok(Some(original))
    }

    fn clear_if_unchanged(&self, _: &DraftIdentity<'_>, expected: &Value) -> Result<bool> {
        let mut current = self.value.borrow_mut();
        if &*current != expected {
            return Ok(false);
        }
        self.clears.set(self.clears.get() + 1);
        *current = Value::Null;
        Ok(true)
    }
}

struct SubstitutingCipher(LocalKey);

impl LocalCipher for SubstitutingCipher {
    fn user_id(&self) -> &str {
        ACCOUNT
    }

    fn kind(&self) -> &str {
        "test-substitute"
    }

    fn durable(&self) -> bool {
        false
    }

    fn encrypt_json(&self, _: &Value, scope: &str) -> Result<LocalFirstEnvelope> {
        encrypt_local_json(&self.0, &draft("different payload"), scope)
    }

    fn decrypt_json(&self, envelope: &LocalFirstEnvelope, scope: &str) -> Result<Value> {
        decrypt_local_json(&self.0, envelope, scope)
    }

    fn delete_key(&self) -> Result<()> {
        Ok(())
    }
}

#[test]
fn a_migration_read_back_mismatch_preserves_the_plaintext_source() {
    let store = EncryptedLocalStore::with_cipher(
        ACCOUNT,
        Arc::new(MemoryRecordBackend::new()),
        Arc::new(SubstitutingCipher(LocalKey::from_bytes(&[7; 32]))),
        Arc::new(MemoryErasureRegistry::new()),
    )
    .unwrap();
    let legacy = LegacyDraft::new(draft("plaintext source"), None);
    let error = EncryptedDraftRepository::new(&store)
        .migrate_legacy(&IDENTITY, &legacy, 11.0)
        .unwrap_err();
    assert_eq!(
        error.message(),
        "Encrypted draft migration verification failed"
    );
    assert_eq!(legacy.clears.get(), 0);
    assert_eq!(*legacy.value.borrow(), draft("plaintext source"));
}

#[test]
fn migration_does_not_delete_a_concurrent_legacy_edit() {
    let store = store(Arc::new(MemoryRecordBackend::new()));
    let repo = EncryptedDraftRepository::new(&store);
    let legacy = LegacyDraft::new(draft("original"), Some(draft("newer edit")));
    let error = repo.migrate_legacy(&IDENTITY, &legacy, 11.0).unwrap_err();
    assert_eq!(error.kind(), ErrorKind::Conflict);
    assert_eq!(*legacy.value.borrow(), draft("newer edit"));
    assert_eq!(legacy.clears.get(), 0);
    assert_eq!(
        repo.read(&IDENTITY, 11.0).unwrap().unwrap().text,
        "original"
    );
}

struct InterleavingBackend<F> {
    inner: Arc<MemoryRecordBackend>,
    before_cas: F,
}

impl<F: Fn() + Send + Sync> RecordBackend for InterleavingBackend<F> {
    fn kind(&self) -> &str {
        "test-interleaving"
    }

    fn durable(&self) -> bool {
        false
    }

    fn get(&self, id: &str) -> Result<Option<EncryptedLocalRecord>> {
        self.inner.get(id)
    }

    fn put(&self, record: &EncryptedLocalRecord, guard: Guard<'_>) -> Result<()> {
        self.inner.put(record, guard)
    }

    fn delete(&self, id: &str, guard: Guard<'_>) -> Result<()> {
        self.inner.delete(id, guard)
    }

    fn supports_compare_and_swap(&self) -> bool {
        true
    }

    fn compare_and_swap(
        &self,
        id: &str,
        expected: Option<&EncryptedLocalRecord>,
        replacement: Option<&EncryptedLocalRecord>,
        guard: &dyn Fn() -> bool,
    ) -> Result<bool> {
        (self.before_cas)();
        self.inner
            .compare_and_swap(id, expected, replacement, guard)
    }

    fn list_by_prefix(&self, prefix: &str) -> Result<Vec<EncryptedLocalRecord>> {
        self.inner.list_by_prefix(prefix)
    }

    fn clear_prefix(&self, prefix: &str) -> Result<()> {
        self.inner.clear_prefix(prefix)
    }
}

#[test]
fn expiry_eviction_cannot_delete_a_draft_written_concurrently() {
    let inner = Arc::new(MemoryRecordBackend::new());
    let independent = store(inner.clone());
    let stale = bridge_core::drafts::local_draft_record_id(&IDENTITY).unwrap();
    independent
        .put_json(Namespace::Draft, &stale, &json!({"v": 2}), 10.0, None)
        .unwrap();
    let backend = Arc::new(InterleavingBackend {
        inner,
        before_cas: move || {
            EncryptedDraftRepository::new(&independent)
                .write(&IDENTITY, "newer draft", false, 15.0)
                .unwrap();
        },
    });
    let racing = store(backend);
    let repo = EncryptedDraftRepository::new(&racing);
    assert_eq!(
        repo.read(&IDENTITY, 15.0).unwrap().unwrap().text,
        "newer draft"
    );
}

fn message(id: &str, created_at: usize) -> Value {
    json!({"_id": id, "channelId": CHANNEL, "createdAt": created_at, "content": "server content"})
}

#[test]
fn history_retries_concurrent_tombstones_and_page_merges_without_resurrection() {
    let inner = Arc::new(MemoryRecordBackend::new());
    EncryptedHistoryRepository::new(&store(inner.clone()))
        .replace_from_server(CHANNEL, &[message("remove", 1), message("keep", 2)], 10.0)
        .unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let observed = attempts.clone();
    let barrier = Barrier::new(2);
    let backend = Arc::new(InterleavingBackend {
        inner,
        before_cas: move || {
            if observed.fetch_add(1, Ordering::Relaxed) < 2 {
                barrier.wait();
            }
        },
    });
    // Separate stores sharing a physical backend must still race through CAS.
    let first = store(backend.clone());
    let second = store(backend);
    let tombstones = EncryptedHistoryRepository::new(&first);
    let pages = EncryptedHistoryRepository::new(&second);
    std::thread::scope(|scope| {
        scope.spawn(|| tombstones.tombstone(CHANNEL, "remove", 15.0).unwrap());
        scope.spawn(|| {
            pages
                .merge_older(CHANNEL, &[message("remove", 1), message("new", 3)], 15.0)
                .unwrap()
        });
    });
    assert_eq!(attempts.load(Ordering::Relaxed), 3);
    let after = pages.read(CHANNEL, 15.0).unwrap().unwrap();
    assert_eq!(after.messages, [message("keep", 2), message("new", 3)]);
    assert_eq!(after.tombstones[0].id, "remove");
}

fn ids(messages: &[Value]) -> Vec<&str> {
    messages
        .iter()
        .map(|message| message["_id"].as_str().unwrap())
        .collect()
}

#[test]
fn server_pages_are_validated_before_they_reach_the_cache() {
    let invalid = |page: Value| ServerHistoryPage::from_value(&page).unwrap_err().kind();
    for page in [
        json!([]),
        json!({}),
        json!({"messages": {}}),
        json!({"messages": [], "hasMore": "yes"}),
        json!({"messages": [], "prevCursor": 7}),
        json!({"messages": [], "prevCursor": "  "}),
        json!({"messages": [], "prevCursor": "x".repeat(513)}),
    ] {
        assert_eq!(invalid(page.clone()), ErrorKind::Invalid, "{page}");
    }
    let oversized = vec![message("m", 1); HISTORY_PAGE_MAX_MESSAGES + 1];
    assert_eq!(invalid(json!({ "messages": oversized })), ErrorKind::Full);

    let bare = ServerHistoryPage::from_value(
        &json!({"messages": [], "hasMore": null, "prevCursor": null}),
    )
    .unwrap();
    assert_eq!((bare.has_more, bare.prev_cursor), (false, None));
    let page = ServerHistoryPage::from_value(&json!({
        "messages": [
            {"id": "only-id", "channelId": CHANNEL, "createdAt": 1},
            {"_id": "both", "id": "other", "channelId": CHANNEL, "createdAt": 2},
            {"id": 3, "channelId": CHANNEL, "createdAt": 3},
            "not a message",
        ],
        "hasMore": true,
        "prevCursor": "cursor-1",
        "nextCursor": null,
    }))
    .unwrap();
    assert!(page.has_more);
    assert_eq!(page.prev_cursor.as_deref(), Some("cursor-1"));
    // `id` fills a missing `_id`; an existing `_id` wins; anything else is
    // passed through untouched and the cache's own rules drop it.
    assert_eq!(page.messages[0]["_id"], "only-id");
    assert_eq!(page.messages[1]["_id"], "both");
    assert!(page.messages[2].get("_id").is_none());
    assert_eq!(page.messages[3], "not a message");
    let ended = ServerHistoryPage::from_value(&json!({"messages": [], "hasMore": false})).unwrap();
    assert!(!ended.has_more);

    let store = store(Arc::new(MemoryRecordBackend::new()));
    let repo = EncryptedHistoryRepository::new(&store);
    let snapshot = repo
        .apply_page(CHANNEL, &page, PagePosition::Latest, 10.0)
        .unwrap();
    assert_eq!(ids(&snapshot.messages), ["only-id", "both"]);
}

#[test]
fn pages_merge_into_the_cache_and_paginate_offline() {
    let store = store(Arc::new(MemoryRecordBackend::new()));
    let repo = EncryptedHistoryRepository::new(&store);
    let page = |range: std::ops::Range<usize>| {
        let messages: Vec<Value> = range.map(|n| message(&format!("m{n:02}"), n)).collect();
        ServerHistoryPage::from_value(&json!({ "messages": messages })).unwrap()
    };
    // Nothing cached yet: an empty window, not an error.
    let empty = repo.read_before(CHANNEL, None, 5, 10.0).unwrap();
    assert!(empty.messages.is_empty() && !empty.has_older);

    repo.apply_page(CHANNEL, &page(10..20), PagePosition::Latest, 10.0)
        .unwrap();
    repo.apply_page(CHANNEL, &page(0..10), PagePosition::Older, 11.0)
        .unwrap();
    let newest = repo.read_before(CHANNEL, None, 4, 12.0).unwrap();
    assert_eq!(ids(&newest.messages), ["m16", "m17", "m18", "m19"]);
    assert!(newest.has_older);
    let older = repo.read_before(CHANNEL, Some("m16"), 4, 12.0).unwrap();
    assert_eq!(ids(&older.messages), ["m12", "m13", "m14", "m15"]);
    assert!(older.has_older);
    let oldest = repo.read_before(CHANNEL, Some("m03"), 10, 12.0).unwrap();
    assert_eq!(ids(&oldest.messages), ["m00", "m01", "m02"]);
    assert!(!oldest.has_older);
    let before_first = repo.read_before(CHANNEL, Some("m00"), 1, 12.0).unwrap();
    assert!(before_first.messages.is_empty() && !before_first.has_older);

    // A newer latest page replaces the cached window but keeps tombstones.
    repo.tombstone(CHANNEL, "m25", 13.0).unwrap();
    let latest = repo
        .apply_page(CHANNEL, &page(20..30), PagePosition::Latest, 14.0)
        .unwrap();
    assert_eq!(latest.messages.len(), 9);
    assert!(!ids(&latest.messages).contains(&"m25"));
    assert!(!ids(&latest.messages).contains(&"m19"));

    assert_eq!(
        repo.read_before(CHANNEL, Some("m05"), 1, 15.0)
            .unwrap_err()
            .kind(),
        ErrorKind::NotFound,
        "an id the cache no longer holds sends the shell to the server"
    );
    for limit in [0, LOCAL_HISTORY_MAX_MESSAGES + 1] {
        assert_eq!(
            repo.read_before(CHANNEL, None, limit, 15.0)
                .unwrap_err()
                .kind(),
            ErrorKind::Invalid
        );
    }
    let full = repo
        .read_before(CHANNEL, None, LOCAL_HISTORY_MAX_MESSAGES, 15.0)
        .unwrap();
    assert_eq!(full.messages.len(), 9);
    assert!(!full.has_older);
}

#[test]
fn generated_history_pages_deduplicate_and_keep_the_newest_window() {
    let store = store(Arc::new(MemoryRecordBackend::new()));
    let repo = EncryptedHistoryRepository::new(&store);
    let distinct = LOCAL_HISTORY_MAX_MESSAGES + 40;
    for seed in 1usize..=12 {
        let mut input = (0..distinct)
            .map(|index| message(&format!("m-{index}"), index))
            .collect::<Vec<_>>();
        // Fixed-seed Fisher-Yates shuffles make ordering coverage reproducible.
        let mut state = seed;
        for end in (1..input.len()).rev() {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            input.swap(end, state % (end + 1));
        }
        let final_id = format!("m-{}", distinct - 1);
        let mut last = message(&final_id, distinct - 1);
        last["content"] = json!({"duplicate": seed});
        input.extend([last.clone(), json!({"_id": "pending:optimistic"})]);

        let saved = repo.replace_from_server(CHANNEL, &input, 10.0).unwrap();
        let mut expected = (distinct - LOCAL_HISTORY_MAX_MESSAGES..distinct - 1)
            .map(|index| message(&format!("m-{index}"), index))
            .collect::<Vec<_>>();
        expected.push(last);
        assert_eq!(saved.messages, expected, "seed {seed}");
        assert_eq!(
            repo.read(CHANNEL, 10.0).unwrap(),
            Some(saved),
            "seed {seed}"
        );
    }
}

#[test]
fn history_normalizes_legacy_tombstones_with_a_hard_count_and_age_bound() {
    let store = store(Arc::new(MemoryRecordBackend::new()));
    let repo = EncryptedHistoryRepository::new(&store);
    let now = LOCAL_HISTORY_MAX_AGE_MS + 1000.0;
    let mut rows = (0..LOCAL_HISTORY_MAX_TOMBSTONES + 20)
        .map(|index| json!({"id": format!("m-{index}"), "deletedAt": now - index as f64}))
        .collect::<Vec<_>>();
    rows.extend([
        json!({"id": "m-0", "deletedAt": 42}),
        json!({"id": "expired", "deletedAt": 1}),
        json!({"id": "nan", "deletedAt": "NaN"}),
        json!({"id": "no-time"}),
        json!({"id": "negative", "deletedAt": -1}),
        json!({"id": "", "deletedAt": now}),
    ]);
    let raw = json!({"v": 1, "channelId": CHANNEL, "savedAt": now, "messages": [message("m-0", 1), message("expired", 2)], "tombstones": rows});
    store
        .put_json(
            Namespace::History,
            &history_record_id(CHANNEL).unwrap(),
            &raw,
            now,
            None,
        )
        .unwrap();
    let normalized = repo.read(CHANNEL, now).unwrap().unwrap();
    assert_eq!(normalized.tombstones.len(), LOCAL_HISTORY_MAX_TOMBSTONES);
    assert_eq!(normalized.tombstones[0].id, "m-0");
    assert_eq!(normalized.tombstones[0].deleted_at, now);
    assert_eq!(normalized.messages, [message("expired", 2)]);
}

#[cfg(feature = "sqlite")]
#[test]
fn drafts_and_tombstones_survive_reopening_a_sqlite_database() {
    use bridge_core::sqlite::SqliteRecordBackend;

    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("cache.sqlite");
    {
        let store = store(Arc::new(SqliteRecordBackend::open(&db).unwrap()));
        EncryptedDraftRepository::new(&store)
            .write(&IDENTITY, "unsent text", true, 10.0)
            .unwrap();
        let history = EncryptedHistoryRepository::new(&store);
        history.append(CHANNEL, &message("gone", 1), 11.0).unwrap();
        history.tombstone(CHANNEL, "gone", 12.0).unwrap();
    }
    let reopened = store(Arc::new(SqliteRecordBackend::open(&db).unwrap()));
    let draft = EncryptedDraftRepository::new(&reopened)
        .read(&IDENTITY, 13.0)
        .unwrap()
        .unwrap();
    assert_eq!(draft.text, "unsent text");
    assert!(draft.attachment_pending);
    let history = EncryptedHistoryRepository::new(&reopened);
    let restored = history
        .merge_older(CHANNEL, &[message("gone", 1), message("keep", 2)], 14.0)
        .unwrap();
    assert_eq!(restored.messages, [message("keep", 2)]);
    assert_eq!(restored.tombstones[0].id, "gone");
    let physical = std::fs::read(db).unwrap();
    for text in ["unsent text", "server content"] {
        assert!(
            !physical
                .windows(text.len())
                .any(|bytes| bytes == text.as_bytes())
        );
    }
}
