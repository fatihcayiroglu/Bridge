//! Port of `local-first/channel-reconcile.ts`: forget local copies of
//! channels an authorized channel list no longer contains.

use std::collections::HashSet;

use serde_json::Value;

use crate::error::Result;
use crate::jscompat::utf16_cmp;
use crate::outbox::OutboxEntry;

/// The part of `LocalHistorySnapshot` the decision reads.
#[derive(Debug, Clone, PartialEq)]
pub struct HistorySnapshot {
    pub channel_id: String,
    pub messages: Vec<Value>,
}

/// `StaleLocalChannels`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct StaleLocalChannels {
    /// Channel ids whose encrypted history snapshot must be deleted.
    pub history: Vec<String>,
    /// Outbox ackIds queued for channels the server no longer lists.
    pub outbox: Vec<String>,
    /// Channel ids whose unsent draft must be cleared.
    pub drafts: Vec<String>,
}

/// A snapshot belongs to a server only when one of its messages says so.
fn snapshot_server(snapshot: &HistorySnapshot) -> Option<&str> {
    snapshot
        .messages
        .iter()
        .find_map(|message| match message.get("serverId") {
            Some(Value::String(id)) if !id.is_empty() => Some(id.as_str()),
            _ => None,
        })
}

/// `[...new Set(values)].sort()`.
fn unique_sorted(values: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result: Vec<String> = values
        .into_iter()
        .filter(|v| seen.insert(v.clone()))
        .collect();
    result.sort_by(|a, b| utf16_cmp(a, b));
    result
}

/// `staleLocalChannels`: pure decision of what of `server_id` is cached
/// locally but no longer listed.
pub fn stale_local_channels(
    server_id: &str,
    live_channel_ids: &[String],
    snapshots: &[HistorySnapshot],
    outbox: &[OutboxEntry],
    draft_channel_ids: &[String],
) -> StaleLocalChannels {
    if server_id.is_empty() {
        return StaleLocalChannels::default();
    }
    let live: HashSet<&str> = live_channel_ids.iter().map(String::as_str).collect();
    let history = snapshots
        .iter()
        .filter(|s| !live.contains(s.channel_id.as_str()) && snapshot_server(s) == Some(server_id))
        .map(|s| s.channel_id.clone());
    let queued = outbox
        .iter()
        .filter(|e| {
            e.as_map().get("draftKind").and_then(Value::as_str) == Some("channel")
                && e.server_id() == server_id
                && !live.contains(e.channel_id())
        })
        .map(|e| e.ack_id().to_string())
        .collect();
    let drafts = draft_channel_ids
        .iter()
        .filter(|cid| !cid.is_empty() && !live.contains(cid.as_str()))
        .cloned();
    StaleLocalChannels {
        history: unique_sorted(history),
        outbox: queued,
        drafts: unique_sorted(drafts),
    }
}

/// `ReconcileDeps`: the stores the purge acts on.
pub trait ReconcileDeps {
    fn list_history(&self, user_id: &str) -> Result<Vec<HistorySnapshot>>;
    fn clear_history(&self, user_id: &str, channel_id: &str) -> Result<()>;
    fn read_outbox(&self, user_id: &str) -> Result<Vec<OutboxEntry>>;
    fn remove_outbox(&self, user_id: &str, ack_id: &str) -> Result<()>;
    fn list_draft_channels(&self, user_id: &str, server_id: &str) -> Result<Vec<String>>;
    fn clear_draft(&self, user_id: &str, server_id: &str, channel_id: &str) -> Result<()>;
}

/// `reconcileLocalChannels`: call only with a list the server just returned.
pub fn reconcile_local_channels(
    user_id: &str,
    server_id: &str,
    live_channel_ids: &[String],
    deps: &dyn ReconcileDeps,
) -> Result<StaleLocalChannels> {
    let stale = stale_local_channels(
        server_id,
        live_channel_ids,
        &deps.list_history(user_id)?,
        &deps.read_outbox(user_id)?,
        &deps.list_draft_channels(user_id, server_id)?,
    );
    for ack_id in &stale.outbox {
        deps.remove_outbox(user_id, ack_id)?;
    }
    for channel_id in &stale.drafts {
        deps.clear_draft(user_id, server_id, channel_id)?;
    }
    for channel_id in &stale.history {
        deps.clear_history(user_id, channel_id)?;
    }
    Ok(stale)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    struct Deps {
        log: RefCell<Vec<String>>,
    }

    impl ReconcileDeps for Deps {
        fn list_history(&self, _: &str) -> Result<Vec<HistorySnapshot>> {
            Ok(vec![
                HistorySnapshot {
                    channel_id: "gone".into(),
                    messages: vec![json!({"serverId": ""}), json!({"serverId": "s"})],
                },
                HistorySnapshot {
                    channel_id: "other".into(),
                    messages: vec![json!({"serverId": "t"})],
                },
                HistorySnapshot {
                    channel_id: "empty".into(),
                    messages: vec![],
                },
                HistorySnapshot {
                    channel_id: "live".into(),
                    messages: vec![json!({"serverId": "s"})],
                },
            ])
        }
        fn clear_history(&self, _: &str, channel_id: &str) -> Result<()> {
            self.log.borrow_mut().push(format!("history:{channel_id}"));
            Ok(())
        }
        fn read_outbox(&self, user: &str) -> Result<Vec<OutboxEntry>> {
            let entry = json!({"ackId": "k", "userId": user, "channelId": "gone", "serverId": "s", "draftKind": "channel",
                "messageType": "normal", "content": "", "createdAt": 1, "state": "queued", "attempts": 0});
            Ok(vec![OutboxEntry::from_value(entry, user)?])
        }
        fn remove_outbox(&self, _: &str, ack_id: &str) -> Result<()> {
            self.log.borrow_mut().push(format!("outbox:{ack_id}"));
            Ok(())
        }
        fn list_draft_channels(&self, _: &str, _: &str) -> Result<Vec<String>> {
            Ok(vec![
                "z".into(),
                "".into(),
                "a".into(),
                "z".into(),
                "live".into(),
            ])
        }
        fn clear_draft(&self, _: &str, _: &str, channel_id: &str) -> Result<()> {
            self.log.borrow_mut().push(format!("draft:{channel_id}"));
            Ok(())
        }
    }

    #[test]
    fn purges_in_js_order() {
        let deps = Deps {
            log: RefCell::new(vec![]),
        };
        let stale = reconcile_local_channels("u", "s", &["live".into()], &deps).unwrap();
        assert_eq!(stale.history, ["gone"]);
        assert_eq!(stale.outbox, ["k"]);
        assert_eq!(stale.drafts, ["a", "z"]);
        assert_eq!(
            *deps.log.borrow(),
            ["outbox:k", "draft:a", "draft:z", "history:gone"]
        );
        assert_eq!(
            stale_local_channels("", &[], &[], &[], &[]),
            StaleLocalChannels::default()
        );
    }
}
