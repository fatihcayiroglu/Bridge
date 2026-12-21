use std::{
    collections::{HashMap, hash_map::Entry},
    future::Future,
    sync::Mutex,
    time::Duration,
};

use anyhow::{Context as _, Result, anyhow, bail};
use serde_json::Value;
use tokio::sync::oneshot;

struct Waiter {
    response: String,
    reply: Option<oneshot::Sender<Result<Value>>>,
}

#[derive(Default)]
pub(crate) struct PendingRequests {
    entries: Mutex<HashMap<String, Waiter>>,
}

struct Registration<'a> {
    requests: &'a PendingRequests,
    id: &'a str,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.requests.entries.lock().unwrap().remove(self.id);
    }
}

impl PendingRequests {
    /// Register before sending. Dropping the request future also drops its registration.
    pub(crate) async fn wait_for_reply(
        &self,
        id: &str,
        event: &str,
        response: &str,
        timeout: Duration,
        send: impl Future<Output = Result<()>>,
    ) -> Result<Value> {
        let (reply, received) = oneshot::channel();
        {
            let mut entries = self.entries.lock().unwrap();
            match entries.entry(id.to_owned()) {
                Entry::Vacant(entry) => entry.insert(Waiter {
                    response: response.to_owned(),
                    reply: Some(reply),
                }),
                Entry::Occupied(_) => bail!("{event}: request ID already pending: {id}"),
            };
        }
        let _registration = Registration { requests: self, id };
        tokio::time::timeout(timeout, async {
            send.await?;
            received
                .await
                .with_context(|| format!("{event}: waiter dropped"))?
        })
        .await
        .with_context(|| format!("{event}: no {response} within {timeout:?}"))?
    }

    /// Route an acknowledgement to its matching waiter. Return other payloads to the event log.
    pub(crate) fn dispatch(&self, event: &str, payload: Value) -> Option<Value> {
        let reply = payload
            .get("requestId")
            .and_then(Value::as_str)
            .and_then(|id| {
                let mut entries = self.entries.lock().unwrap();
                let waiter = entries.get_mut(id)?;
                if waiter.response != event && event != "sfu:error" {
                    return None;
                }
                waiter.reply.take()
            });
        let Some(reply) = reply else {
            return Some(payload);
        };
        let result = if event == "sfu:error" {
            Err(anyhow!("sfu:error {payload}"))
        } else {
            Ok(payload)
        };
        let _ = reply.send(result);
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{future, task::Poll};

    const WAIT: Duration = Duration::from_secs(30);

    #[tokio::test]
    async fn canceled_future_releases_its_waiter_and_preserves_other_requests() {
        let pending = PendingRequests::default();
        let mut sending =
            Box::pin(pending.wait_for_reply("1", "join", "joined", WAIT, future::pending()));
        let mut awaiting =
            Box::pin(pending.wait_for_reply("2", "create", "created", WAIT, future::ready(Ok(()))));
        assert!(matches!(futures_util::poll!(&mut sending), Poll::Pending));
        assert!(matches!(futures_util::poll!(&mut awaiting), Poll::Pending));

        drop(sending);
        let late = json!({ "requestId": "1" });
        assert_eq!(pending.dispatch("joined", late.clone()), Some(late));
        let reply = json!({ "requestId": "2", "id": "transport" });
        assert_eq!(pending.dispatch("created", reply.clone()), None);
        assert_eq!(awaiting.await.unwrap(), reply);
        assert!(pending.entries.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn send_failure_and_timeout_release_waiters() {
        let pending = PendingRequests::default();
        let failed = pending.wait_for_reply(
            "1",
            "join",
            "joined",
            WAIT,
            future::ready(Err(anyhow!("emit failed"))),
        );
        assert_eq!(failed.await.unwrap_err().to_string(), "emit failed");
        assert!(pending.entries.lock().unwrap().is_empty());

        let expires =
            pending.wait_for_reply("2", "join", "joined", Duration::ZERO, future::pending());
        assert!(
            expires
                .await
                .unwrap_err()
                .to_string()
                .contains("no joined within")
        );
        assert!(pending.entries.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn response_requires_request_id_and_ack_type_or_sfu_error() {
        let pending = PendingRequests::default();
        let failure = pending.wait_for_reply("1", "join", "joined", WAIT, async {
            let wrong_id = json!({ "requestId": "other" });
            assert_eq!(pending.dispatch("joined", wrong_id.clone()), Some(wrong_id));
            let wrong_event = json!({ "requestId": "1" });
            assert_eq!(
                pending.dispatch("created", wrong_event.clone()),
                Some(wrong_event)
            );
            let error = json!({ "requestId": "1", "message": "unable to join" });
            assert_eq!(pending.dispatch("sfu:error", error), None);
            Ok(())
        });
        assert!(
            failure
                .await
                .unwrap_err()
                .to_string()
                .contains("unable to join")
        );
        assert!(pending.entries.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn duplicate_id_cannot_replace_an_acknowledged_request_before_it_completes() {
        let pending = PendingRequests::default();
        let mut awaiting =
            Box::pin(pending.wait_for_reply("1", "join", "joined", WAIT, future::ready(Ok(()))));
        assert!(matches!(futures_util::poll!(&mut awaiting), Poll::Pending));
        let reply = json!({ "requestId": "1" });
        assert_eq!(pending.dispatch("joined", reply.clone()), None);
        let duplicate = pending
            .wait_for_reply("1", "join", "joined", WAIT, future::pending())
            .await
            .unwrap_err();
        assert!(duplicate.to_string().contains("request ID already pending"));
        assert_eq!(awaiting.await.unwrap(), reply);
        assert!(pending.entries.lock().unwrap().is_empty());
    }
}
