use std::cmp::Reverse;
use std::sync::Arc;

use bridge_core::ErrorKind;
use bridge_core::history::{
    EncryptedHistoryRepository, LOCAL_HISTORY_MAX_MESSAGES, LOCAL_HISTORY_VERSION,
    LocalHistorySnapshot, history_record_id,
};
use bridge_core::local_search::{
    EncryptedLocalSearch, LOCAL_SEARCH_MAX_PAGE, LocalSearchOptions, search_history_snapshots,
};
use bridge_core::record::Namespace;
use bridge_core::store::{
    EncryptedLocalStore, MemoryErasureRegistry, MemoryKeyProvider, MemoryRecordBackend,
};
use proptest::prelude::*;
use serde_json::json;

#[test]
fn search_and_context_follow_the_current_encrypted_account_cache() {
    let backend = Arc::new(MemoryRecordBackend::new());
    let keys = Arc::new(MemoryKeyProvider::new());
    let erasure = Arc::new(MemoryErasureRegistry::new());
    let open = |account| {
        EncryptedLocalStore::with_key_provider(
            account,
            backend.clone(),
            keys.clone(),
            erasure.clone(),
        )
        .unwrap()
    };
    let alpha = open("alpha");
    let beta = open("beta");
    let ah = EncryptedHistoryRepository::new(&alpha);
    let bh = EncryptedHistoryRepository::new(&beta);
    let first = json!({"_id": "m", "channelId": "shared", "content": "private alpha", "ciphertext": "opaque alternate text"});
    let second = json!({"_id": "m", "channelId": "shared", "content": "private beta"});
    ah.replace_from_server("shared", std::slice::from_ref(&first), 100.0)
        .unwrap();
    bh.replace_from_server("shared", &[second], 100.0).unwrap();

    let initial = backend.snapshot();
    let options = LocalSearchOptions::default();
    let search = EncryptedLocalSearch::new(&alpha);
    assert!(
        search
            .search("beta", options, 100.0)
            .unwrap()
            .hits
            .is_empty()
    );
    assert!(
        search
            .search("opaque alternate", options, 100.0)
            .unwrap()
            .hits
            .is_empty()
    );
    assert_eq!(
        search.search("alpha", options, 100.0).unwrap().hits[0].content,
        "private alpha"
    );
    assert_eq!(
        search.context("shared", "m", 5.0, 100.0).unwrap()[0].content,
        "private alpha"
    );
    assert!(
        search
            .context(" shared ", "m", 5.0, 100.0)
            .unwrap()
            .is_empty()
    );
    assert!(search.context("", "m", 5.0, 100.0).unwrap().is_empty());
    assert_eq!(
        backend.snapshot(),
        initial,
        "search created an auxiliary record"
    );
    let physical = serde_json::to_string(&initial).unwrap();
    for text in ["private alpha", "private beta", "opaque alternate text"] {
        assert!(!physical.contains(text));
    }

    ah.tombstone("shared", "m", 101.0).unwrap();
    ah.merge_older("shared", &[first], 102.0).unwrap();
    assert!(
        search
            .search("alpha", options, 102.0)
            .unwrap()
            .hits
            .is_empty()
    );
    assert!(
        search
            .context("shared", "m", 0.0, 102.0)
            .unwrap()
            .is_empty()
    );
    ah.append(
        "shared",
        &json!({"_id": "revoked", "content": "private revoked"}),
        103.0,
    )
    .unwrap();
    assert_eq!(
        search.search("revoked", options, 103.0).unwrap().hits.len(),
        1
    );
    ah.clear_channel("shared").unwrap();
    assert!(
        search
            .search("revoked", options, 104.0)
            .unwrap()
            .hits
            .is_empty()
    );
    assert_eq!(
        EncryptedLocalSearch::new(&beta)
            .search("beta", options, 104.0)
            .unwrap()
            .hits
            .len(),
        1
    );
}

#[test]
fn search_fails_closed_on_corrupt_history_without_reading_short_queries() {
    let store = EncryptedLocalStore::with_key_provider(
        "alpha",
        Arc::new(MemoryRecordBackend::new()),
        Arc::new(MemoryKeyProvider::new()),
        Arc::new(MemoryErasureRegistry::new()),
    )
    .unwrap();
    store
        .put_json(
            Namespace::History,
            &history_record_id("c").unwrap(),
            &json!({"v": 2, "channelId": "c"}),
            50.0,
            None,
        )
        .unwrap();
    let search = EncryptedLocalSearch::new(&store);
    assert!(
        search
            .search("x", LocalSearchOptions::default(), 50.0)
            .unwrap()
            .hits
            .is_empty()
    );
    assert_eq!(
        search
            .search("secret", LocalSearchOptions::default(), 50.0)
            .unwrap_err()
            .kind(),
        ErrorKind::Corruption
    );
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]
    #[test]
    fn ranked_pages_reassemble_every_match_without_repeats(count in 0usize..240, page_size in 1usize..140, seed in 0usize..7) {
        let rows: Vec<_> = (0..count).map(|i| json!({
            "_id": format!("m-{i}"),
            "createdAt": i,
            "content": if i % 7 == seed { "needle needle" } else { "needle" },
        })).collect();
        let snapshots: Vec<_> = rows.chunks(LOCAL_HISTORY_MAX_MESSAGES).enumerate().map(|(i, page)| LocalHistorySnapshot {
            v: LOCAL_HISTORY_VERSION,
            channel_id: format!("channel-{i}"),
            saved_at: 1000.0,
            messages: page.to_vec(),
            tombstones: Vec::new(),
        }).collect();
        let mut indices: Vec<_> = (0..count).collect();
        indices.sort_by_key(|&i| Reverse((i % 7 == seed, i)));
        let expected: Vec<_> = indices.into_iter().map(|i| format!("m-{i}")).collect();

        let mut actual = Vec::new();
        loop {
            let page = search_history_snapshots(&snapshots, "needle", LocalSearchOptions {
                limit: Some(page_size as f64),
                offset: Some(actual.len() as f64),
                ..LocalSearchOptions::default()
            });
            prop_assert!(page.hits.len() <= page_size.min(LOCAL_SEARCH_MAX_PAGE));
            prop_assert!(!page.has_more || !page.hits.is_empty());
            actual.extend(page.hits.into_iter().map(|hit| hit.id));
            if !page.has_more {
                break;
            }
            prop_assert!(actual.len() < count);
        }
        prop_assert_eq!(actual, expected);
    }
}
