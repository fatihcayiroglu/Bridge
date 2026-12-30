//! Record identity, AAD scope and the persisted record shape from `store.ts`.

use serde::{Deserialize, Serialize, Serializer};

use crate::crypto::LocalFirstEnvelope;
use crate::error::{Error, Result};
use crate::jscompat::{encode_uri_component, js_number, utf16_len};

pub const LOCAL_FIRST_RECORD_VERSION: u32 = 1;

/// `LocalFirstNamespace`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Namespace {
    #[serde(rename = "draft")]
    Draft,
    #[serde(rename = "outbox")]
    Outbox,
    #[serde(rename = "history")]
    History,
    #[serde(rename = "oplog")]
    Oplog,
    #[serde(rename = "search-meta")]
    SearchMeta,
    /// A page of a channel somebody is still writing (web: `local-first/page-drafts.ts`).
    #[serde(rename = "page-draft")]
    PageDraft,
    #[serde(rename = "session")]
    Session,
    #[serde(rename = "navigation")]
    Navigation,
    /// Durable chunked-upload session records (GPUI G2): upload_id + source identity for
    /// resume-after-restart. Newer than the TS-parity set; TS readers ignore unknown
    /// namespaces when listing draft/outbox/history records.
    #[serde(rename = "upload")]
    Upload,
}

impl Namespace {
    pub const ALL: [Namespace; 9] = [
        Namespace::Draft,
        Namespace::Outbox,
        Namespace::History,
        Namespace::Oplog,
        Namespace::SearchMeta,
        Namespace::PageDraft,
        Namespace::Session,
        Namespace::Navigation,
        Namespace::Upload,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Namespace::Draft => "draft",
            Namespace::Outbox => "outbox",
            Namespace::History => "history",
            Namespace::Oplog => "oplog",
            Namespace::SearchMeta => "search-meta",
            Namespace::PageDraft => "page-draft",
            Namespace::Session => "session",
            Namespace::Navigation => "navigation",
            Namespace::Upload => "upload",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|ns| ns.as_str() == value)
    }
}

fn segment(value: &str, label: &str) -> Result<String> {
    if value.is_empty() {
        return Err(Error::invalid(format!("{label} is required")));
    }
    if utf16_len(value) > 512 {
        return Err(Error::invalid(format!("{label} is too large")));
    }
    Ok(encode_uri_component(value))
}

/// `localRecordId`: `u:<user>|n:<namespace>|r:<record>`.
pub fn local_record_id(user_id: &str, namespace: Namespace, record_id: &str) -> Result<String> {
    let user = segment(user_id, "userId")?;
    let record = segment(record_id, "recordId")?;
    Ok(format!("u:{user}|n:{}|r:{record}", namespace.as_str()))
}

/// `localUserPrefix`.
pub fn local_user_prefix(user_id: &str) -> Result<String> {
    Ok(format!("u:{}|", segment(user_id, "userId")?))
}

/// `localNamespacePrefix`.
pub fn local_namespace_prefix(user_id: &str, namespace: Namespace) -> Result<String> {
    Ok(format!(
        "{}n:{}|",
        local_user_prefix(user_id)?,
        namespace.as_str()
    ))
}

/// `localRecordScope`: the AAD scope that binds ciphertext to its record.
pub fn local_record_scope(user_id: &str, namespace: Namespace, record_id: &str) -> Result<String> {
    let user = segment(user_id, "userId")?;
    let record = segment(record_id, "recordId")?;
    Ok(format!("user:{user}:{}:{record}", namespace.as_str()))
}

pub(crate) fn serialize_js_number<S: Serializer>(
    value: &f64,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    js_number(*value).serialize(serializer)
}

/// `EncryptedLocalRecord`. Field order matches the JS object literal.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedLocalRecord {
    pub id: String,
    pub user_id: String,
    pub namespace: Namespace,
    pub record_id: String,
    pub v: u32,
    pub envelope: LocalFirstEnvelope,
    #[serde(serialize_with = "serialize_js_number")]
    pub updated_at: f64,
}

/// `sameEncryptedRecord`: every v1 write uses a fresh IV, so an envelope
/// doubles as a generation tag for compare-and-swap.
pub fn same_encrypted_record(
    a: Option<&EncryptedLocalRecord>,
    b: Option<&EncryptedLocalRecord>,
) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.id == b.id
                && a.user_id == b.user_id
                && a.namespace == b.namespace
                && a.record_id == b.record_id
                && a.v == b.v
                && a.updated_at == b.updated_at
                && a.envelope == b.envelope
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(updated_at: f64) -> EncryptedLocalRecord {
        EncryptedLocalRecord {
            id: "u:a|n:draft|r:b".into(),
            user_id: "a".into(),
            namespace: Namespace::Draft,
            record_id: "b".into(),
            v: 1,
            envelope: LocalFirstEnvelope {
                v: 1,
                alg: "AES-GCM".into(),
                iv: "i".into(),
                ct: "c".into(),
            },
            updated_at,
        }
    }

    #[test]
    fn ids_and_scopes() {
        assert_eq!(
            local_record_id("a|b", Namespace::SearchMeta, "x y").unwrap(),
            "u:a%7Cb|n:search-meta|r:x%20y"
        );
        assert_eq!(
            local_record_scope("a", Namespace::Oplog, "1").unwrap(),
            "user:a:oplog:1"
        );
        assert_eq!(
            local_namespace_prefix("a", Namespace::Session).unwrap(),
            "u:a|n:session|"
        );
        assert_eq!(
            local_user_prefix("").unwrap_err().message(),
            "userId is required"
        );
        assert_eq!(
            local_record_id("a", Namespace::Draft, &"😀".repeat(257))
                .unwrap_err()
                .message(),
            "recordId is too large"
        );
        assert!(local_record_scope("", Namespace::Draft, "x").is_err());
        assert!(local_record_scope("a", Namespace::Draft, "").is_err());
        for ns in Namespace::ALL {
            assert_eq!(Namespace::parse(ns.as_str()), Some(ns));
            assert_eq!(serde_json::to_value(ns).unwrap(), ns.as_str());
        }
        assert_eq!(Namespace::parse("nope"), None);
    }

    #[test]
    fn record_json_shape_and_generation() {
        let json = serde_json::to_string(&record(5.0)).unwrap();
        assert_eq!(
            json,
            r#"{"id":"u:a|n:draft|r:b","userId":"a","namespace":"draft","recordId":"b","v":1,"envelope":{"v":1,"alg":"AES-GCM","iv":"i","ct":"c"},"updatedAt":5}"#
        );
        let parsed: EncryptedLocalRecord = serde_json::from_str(&json).unwrap();
        assert!(same_encrypted_record(Some(&parsed), Some(&record(5.0))));
        assert!(!same_encrypted_record(Some(&parsed), Some(&record(6.0))));
        assert!(!same_encrypted_record(Some(&parsed), None));
        assert!(same_encrypted_record(None, None));
    }

    /// The CAS generation tag must cover every identity field: a record
    /// relabelled to another id, account, namespace, record or version (with
    /// the same timestamp and envelope) is a different generation, so a
    /// stale or replayed expectation can never win a compare-and-swap.
    #[test]
    fn cas_identity_covers_every_field() {
        let base = record(5.0);
        let relabelled: [(&str, EncryptedLocalRecord); 7] = [
            (
                "id",
                EncryptedLocalRecord {
                    id: "u:a|n:draft|r:other".into(),
                    ..base.clone()
                },
            ),
            (
                "userId",
                EncryptedLocalRecord {
                    user_id: "mallory".into(),
                    ..base.clone()
                },
            ),
            (
                "namespace",
                EncryptedLocalRecord {
                    namespace: Namespace::History,
                    ..base.clone()
                },
            ),
            (
                "recordId",
                EncryptedLocalRecord {
                    record_id: "other".into(),
                    ..base.clone()
                },
            ),
            (
                "v",
                EncryptedLocalRecord {
                    v: 2,
                    ..base.clone()
                },
            ),
            ("updatedAt", record(6.0)),
            (
                "envelope",
                EncryptedLocalRecord {
                    envelope: LocalFirstEnvelope {
                        iv: "j".into(),
                        ..base.envelope.clone()
                    },
                    ..base.clone()
                },
            ),
        ];
        for (field, other) in &relabelled {
            assert!(
                !same_encrypted_record(Some(&base), Some(other)),
                "{field} must be part of the CAS generation"
            );
            assert!(!same_encrypted_record(Some(other), Some(&base)), "{field}");
        }
        assert!(same_encrypted_record(Some(&base), Some(&base.clone())));
    }
}
