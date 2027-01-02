//! Socket.IO half: authentication, channel rooms, idempotent message send, reconnection.
//!
//! Reconnection model (mirrors the web client's SocketManager contract, not its code):
//! * rust_socketio reconnects with backoff, with the token the session uses by then;
//! * every `userAuthenticated` after the first is a reconnect → all joined channel rooms are
//!   re-joined from `joined` (the server forgets room membership with the old socket);
//! * a send that times out may be retried with the SAME ackId: the server deduplicates by ackId
//!   (`server/lib/deliveryAck.ts`), so a retry across a reconnect never duplicates the message.
//! * `close()` drops pending waiters with an error and stops reconnecting (cleanup).

use std::{
    collections::{BTreeSet, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};

use futures_util::FutureExt;
use rust_socketio::{
    Event, Payload, TransportType,
    asynchronous::{Client, ClientBuilder, ReconnectSettings},
};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};

use crate::{
    ActivitySession, Api, ApiError, Message, Reactions, Result, USER_AGENT, UploadedFile, random_id,
};

#[derive(Debug, Clone, PartialEq)]
pub struct SendAck {
    pub ack_id: String,
    pub message_id: String,
    pub channel_id: String,
    pub tmp_id: Option<String>,
}

#[derive(Debug, Clone)]
pub enum RealtimeEvent {
    /// `userAuthenticated`; `generation` 1 = first connect, >1 = reconnected (rooms re-joined).
    Authenticated {
        generation: u32,
    },
    Disconnected {
        reason: String,
    },
    /// The server takes this sign-in no longer; the socket does not come back.
    SessionEnded,
    /// Boxed: `Message` is ~440 bytes, which strict clippy (`large_enum_variant`) refuses
    /// inline in this channel-carried enum.
    MessageNew(Box<Message>),
    /// Any other server event, payload as JSON (edits, deletes, typing, presence, ...).
    Other {
        event: String,
        payload: Value,
    },
}

const REFUSAL_EVENTS: &[&str] = &[
    "error:message",
    "error:slowmode",
    "error:spam",
    "error:timeout",
];

/// Events that refuse a `request()` by its `requestId`.
const REQUEST_FAILURES: &[&str] = &[
    "sfu:error",
    "sfu:redirect",
    "controlpass:input-refused",
    "voice:join-rejected",
];

struct Waiter {
    ticket: Arc<()>,
    response: oneshot::Sender<Result<SendAck>>,
}
/// requestId → (expected response event, waiter). Used by request/response protocols such as the
/// SFU signalling (`sfu:*`), which echo `requestId` and report failures as `sfu:error`.
type RequestWaiter = (String, oneshot::Sender<Result<Value>>);
/// clientNonce → (events that confirm it, waiter). Messaging mutations (`dm:send`, `gdm:send`,
/// `message:edit|delete|react`) echo the caller's `clientNonce` on their confirmation broadcast
/// and on every `error:*` refusal (`socket/handlers/dm.ts`, `messages-edit.ts`).
type NonceWaiter = (&'static [&'static str], oneshot::Sender<Result<Value>>);
/// (event, payload field, expected value, waiter) for confirmations without a nonce
/// (`dm:reaction` by messageId, `thread:joined` by threadId).
struct MatchWaiter {
    ticket: Arc<()>,
    event: &'static str,
    field: &'static str,
    value: String,
    response: oneshot::Sender<Result<Value>>,
}

/// Single-occupancy rooms the server switches with one event (`dm:join` leaves every other DM
/// room; `thread:join` leaves every other thread room). Re-joined after a reconnect.
#[derive(Debug, Default, Clone)]
struct ExclusiveRooms {
    dm: Option<String>,
    /// The server whose channels are watched for `channel:activity` (one at a time, as the web does).
    watched: Option<String>,
    thread: Option<String>,
    groups: BTreeSet<String>,
}

struct Shared {
    joined: Mutex<BTreeSet<String>>,
    pending: Mutex<HashMap<String, Waiter>>,
    requests: Mutex<HashMap<String, RequestWaiter>>,
    nonces: Mutex<HashMap<String, NonceWaiter>>,
    matches: Mutex<Vec<MatchWaiter>>,
    rooms: Mutex<ExclusiveRooms>,
    events: mpsc::UnboundedSender<RealtimeEvent>,
    /// Where the next token comes from.
    session: Option<(Api, String)>,
    generation: AtomicU32,
    auth_tx: watch::Sender<u32>,
    /// Address and first token, for a second connection beside this one.
    origin: (String, String),
}

pub struct Realtime {
    client: Client,
    shared: Arc<Shared>,
    auth_rx: watch::Receiver<u32>,
}

impl std::fmt::Debug for Realtime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Realtime")
            .field("generation", &self.generation())
            .finish_non_exhaustive()
    }
}

fn payload_value(payload: Payload) -> Value {
    #[allow(deprecated)]
    match payload {
        Payload::Text(mut v) => {
            if v.len() == 1 {
                v.pop().unwrap()
            } else {
                Value::Array(v)
            }
        }
        Payload::String(s) => serde_json::from_str(&s).unwrap_or(Value::String(s)),
        Payload::Binary(_) => Value::Null,
    }
}

/// An event that carries nothing arrives as `message` with its own name as the content.
fn named(event: Event, value: Value) -> (String, Value) {
    match (event, value) {
        (Event::Message, Value::String(name)) => (name, Value::Null),
        (Event::Custom(name), value) => (name, value),
        (other, value) => (other.as_str().to_string(), value),
    }
}

impl Shared {
    fn resolve(&self, ack_id: &str, result: Result<SendAck>) {
        let mut pending = self.pending.lock().unwrap();
        if let Some(waiter) = pending.remove(ack_id) {
            let _ = waiter.response.send(result);
        }
    }

    /// Deliver a correlated response. Returns true when a waiter consumed the event.
    fn resolve_request(&self, name: &str, v: &Value) -> bool {
        let Some(rid) = v.get("requestId").and_then(Value::as_str) else {
            return false;
        };
        let mut map = self.requests.lock().unwrap();
        let matches = map
            .get(rid)
            .is_some_and(|(expect, _)| expect == name || REQUEST_FAILURES.contains(&name));
        if !matches {
            return false;
        }
        let (_, tx) = map.remove(rid).unwrap();
        let result = if REQUEST_FAILURES.contains(&name) {
            Err(ApiError::Refused {
                event: name.to_string(),
                payload: v.clone(),
            })
        } else {
            Ok(v.clone())
        };
        let _ = tx.send(result);
        true
    }

    /// Resolve a nonce or match waiter. The event is still forwarded afterwards: the confirming
    /// broadcast is also the state change every other view of the conversation needs.
    fn resolve_correlated(&self, name: &str, v: &Value) {
        if let Some(nonce) = v.get("clientNonce").and_then(Value::as_str) {
            let mut map = self.nonces.lock().unwrap();
            let hit = map
                .get(nonce)
                .is_some_and(|(ok, _)| ok.contains(&name) || name.starts_with("error:"));
            if hit {
                let (_, tx) = map.remove(nonce).unwrap();
                let result = if name.starts_with("error:") {
                    Err(ApiError::Refused {
                        event: name.to_string(),
                        payload: v.clone(),
                    })
                } else {
                    Ok(v.clone())
                };
                let _ = tx.send(result);
            }
        }
        let mut list = self.matches.lock().unwrap();
        if let Some(i) = list.iter().position(|waiter| {
            waiter.event == name
                && v.get(waiter.field).and_then(Value::as_str) == Some(waiter.value.as_str())
        }) {
            let waiter = list.remove(i);
            let _ = waiter.response.send(Ok(v.clone()));
        }
    }

    /// The server let go of this connection: the next one needs a token it has not seen refused.
    fn doubt(&self) {
        if let Some((api, session)) = &self.session {
            api.doubt(session);
        }
    }

    /// A token to come back with. Without a session there is nothing to come back to: this never
    /// answers then, so the socket stops trying.
    async fn next_token(&self, api: &Api, session: &str) -> String {
        let mut pause = Duration::from_millis(500);
        loop {
            match api.fresh(session).await {
                Ok(token) => return token,
                Err(ApiError::SessionEnded) => {
                    let _ = self.events.send(RealtimeEvent::SessionEnded);
                    return std::future::pending().await;
                }
                Err(_) if self.events.is_closed() => return std::future::pending().await,
                Err(_) => tokio::time::sleep(pause).await,
            }
            pause = (pause * 2).min(Duration::from_secs(15));
        }
    }

    async fn on_event(self: &Arc<Self>, name: String, v: Value, client: Client) {
        if self.resolve_request(&name, &v) {
            return;
        }
        self.resolve_correlated(&name, &v);
        match name.as_str() {
            "userAuthenticated" => {
                let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
                if generation > 1 {
                    let rooms: Vec<String> = self.joined.lock().unwrap().iter().cloned().collect();
                    for cid in rooms {
                        let _ = client.emit("channel:join", json!(cid)).await;
                    }
                    // The server forgets these with the old socket too. Group rooms are joined by
                    // the server at connect for current memberships; `gdm:join` covers new ones.
                    let extra = self.rooms.lock().unwrap().clone();
                    if let Some(dm) = extra.dm {
                        let _ = client.emit("dm:join", json!(dm)).await;
                    }
                    if let Some(thread) = extra.thread {
                        let _ = client.emit("thread:join", json!(thread)).await;
                    }
                    if let Some(server) = extra.watched {
                        let _ = client
                            .emit("channels:watch", json!({ "serverId": server }))
                            .await;
                    }
                    for gid in extra.groups {
                        let _ = client.emit("gdm:join", json!(gid)).await;
                    }
                }
                let _ = self.auth_tx.send(generation);
                let _ = self
                    .events
                    .send(RealtimeEvent::Authenticated { generation });
            }
            "auth:revoked" => self.doubt(),
            "message:ack" => {
                let ack_id = v
                    .get("ackId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let ack = SendAck {
                    ack_id: ack_id.clone(),
                    message_id: v
                        .get("messageId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    channel_id: v
                        .get("channelId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    tmp_id: v.get("tmpId").and_then(Value::as_str).map(str::to_string),
                };
                self.resolve(&ack_id, Ok(ack));
            }
            "message:new" => match serde_json::from_value::<Message>(v.clone()) {
                Ok(m) => {
                    let _ = self.events.send(RealtimeEvent::MessageNew(Box::new(m)));
                }
                Err(_) => {
                    let _ = self.events.send(RealtimeEvent::Other {
                        event: name,
                        payload: v,
                    });
                }
            },
            n if REFUSAL_EVENTS.contains(&n) => {
                if let Some(ack_id) = v.get("ackId").and_then(Value::as_str) {
                    self.resolve(
                        ack_id,
                        Err(ApiError::Refused {
                            event: name.clone(),
                            payload: v.clone(),
                        }),
                    );
                }
                let _ = self.events.send(RealtimeEvent::Other {
                    event: name,
                    payload: v,
                });
            }
            _ => {
                let _ = self.events.send(RealtimeEvent::Other {
                    event: name,
                    payload: v,
                });
            }
        }
    }
}

impl Realtime {
    /// Connect as a signed-in session, and stay connected with each next token of it.
    pub async fn connect_session(
        api: &Api,
        session: &str,
        timeout: Duration,
    ) -> Result<(Self, mpsc::UnboundedReceiver<RealtimeEvent>)> {
        Self::connect_through(api, session, api.base(), timeout).await
    }

    /// The same with the live connection on another address than the API.
    pub async fn connect_through(
        api: &Api,
        session: &str,
        base: &str,
        timeout: Duration,
    ) -> Result<(Self, mpsc::UnboundedReceiver<RealtimeEvent>)> {
        let token = api.fresh(session).await?;
        let kept = Some((api.clone(), session.to_string()));
        Self::open(base, &token, kept, timeout).await
    }

    /// Connect and wait for `userAuthenticated`. Returns the client and its event stream.
    pub async fn connect(
        base: &str,
        token: &str,
        timeout: Duration,
    ) -> Result<(Self, mpsc::UnboundedReceiver<RealtimeEvent>)> {
        Self::open(base, token, None, timeout).await
    }

    /// A second connection as the same person, to the server called `node`: a voice room lives on
    /// one server, and the others answer `sfu:redirect` with its name.
    pub async fn to_node(
        &self,
        node: &str,
        timeout: Duration,
    ) -> Result<(Self, mpsc::UnboundedReceiver<RealtimeEvent>)> {
        let plain = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
        if node.is_empty() || node.len() > 64 || !node.chars().all(plain) {
            return Err(ApiError::Socket("the server has no usable name".into()));
        }
        let (base, first) = &self.shared.origin;
        let base = format!("{}/?bridgeNode={node}", base.trim_end_matches('/'));
        let session = self.shared.session.clone();
        let token = match &session {
            Some((api, session)) => api.fresh(session).await?,
            None => first.clone(),
        };
        Self::open(&base, &token, session, timeout).await
    }

    async fn open(
        base: &str,
        token: &str,
        session: Option<(Api, String)>,
        timeout: Duration,
    ) -> Result<(Self, mpsc::UnboundedReceiver<RealtimeEvent>)> {
        let (events, rx) = mpsc::unbounded_channel();
        let (auth_tx, auth_rx) = watch::channel(0u32);
        let shared = Arc::new(Shared {
            joined: Mutex::new(BTreeSet::new()),
            pending: Mutex::new(HashMap::new()),
            requests: Mutex::new(HashMap::new()),
            nonces: Mutex::new(HashMap::new()),
            matches: Mutex::new(Vec::new()),
            rooms: Mutex::new(ExclusiveRooms::default()),
            events,
            session: session.clone(),
            generation: AtomicU32::new(0),
            auth_tx,
            origin: (
                base.split('?').next().unwrap_or(base).to_string(),
                token.to_string(),
            ),
        });
        let (s_any, s_close, s_err) = (shared.clone(), shared.clone(), shared.clone());
        let mut client = ClientBuilder::new(base.trim_end_matches('/'))
            .transport_type(TransportType::Websocket)
            .opening_header("User-Agent", USER_AGENT)
            .auth(json!({ "token": token }))
            .reconnect(true)
            .reconnect_on_disconnect(true)
            .reconnect_delay(500, 5_000)
            .on_any(move |event, payload, client| {
                let shared = s_any.clone();
                async move {
                    let (name, value) = named(event, payload_value(payload));
                    shared.on_event(name, value, client).await;
                }
                .boxed()
            })
            .on(Event::Close, move |_, _| {
                let shared = s_close.clone();
                async move {
                    let _ = shared.events.send(RealtimeEvent::Disconnected {
                        reason: "close".into(),
                    });
                }
                .boxed()
            })
            .on(Event::Error, move |p, _| {
                let shared = s_err.clone();
                async move {
                    let reason = format!("error: {}", payload_value(p));
                    if reason.contains("ConnectError") {
                        shared.doubt();
                    }
                    let _ = shared.events.send(RealtimeEvent::Disconnected { reason });
                }
                .boxed()
            });
        if let Some((api, session)) = session {
            let shared = shared.clone();
            client = client.on_reconnect(move || {
                let (api, session, shared) = (api.clone(), session.clone(), shared.clone());
                async move {
                    let mut settings = ReconnectSettings::new();
                    settings.auth(json!({ "token": shared.next_token(&api, &session).await }));
                    settings
                }
                .boxed()
            });
        }
        let client = client
            .connect()
            .await
            .map_err(|e| ApiError::Socket(e.to_string()))?;
        let mut this = Self {
            client,
            shared,
            auth_rx,
        };
        if let Err(e) = this.wait_authenticated(1, timeout).await {
            // It would go on reconnecting by itself, beside the caller's next attempt.
            let _ = this.client.disconnect().await;
            return Err(e);
        }
        Ok((this, rx))
    }

    /// Hand the open connection its next token, so that it does not end with the one it began with.
    pub async fn renew(&self, token: &str, timeout: Duration) -> Result<()> {
        let answer = self.ask("auth:renew", json!(token), timeout).await?;
        if answer.get("ok").and_then(Value::as_bool) == Some(true) {
            return Ok(());
        }
        Err(ApiError::Refused {
            event: "auth:renew".into(),
            payload: answer,
        })
    }

    /// Wait until at least `generation` authentications have happened (1 = initial connect).
    pub async fn wait_authenticated(&mut self, generation: u32, timeout: Duration) -> Result<()> {
        let rx = &mut self.auth_rx;
        tokio::time::timeout(timeout, rx.wait_for(|g| *g >= generation))
            .await
            .map_err(|_| ApiError::Timeout(format!("userAuthenticated #{generation}")))?
            .map_err(|_| ApiError::Socket("closed before authentication".into()))?;
        Ok(())
    }

    pub fn generation(&self) -> u32 {
        self.shared.generation.load(Ordering::SeqCst)
    }

    pub fn joined_channels(&self) -> Vec<String> {
        self.shared.joined.lock().unwrap().iter().cloned().collect()
    }

    pub async fn join_channel(&self, channel_id: &str) -> Result<()> {
        self.shared
            .joined
            .lock()
            .unwrap()
            .insert(channel_id.to_string());
        self.client
            .emit("channel:join", json!(channel_id))
            .await
            .map_err(|e| ApiError::Socket(e.to_string()))
    }

    /// Hear a content-free `channel:activity` for every channel of this server that this account can view, in place
    /// of the server watched before. Watched again after a reconnect.
    pub async fn watch_server(&self, server_id: &str) -> Result<()> {
        self.shared.rooms.lock().unwrap().watched = Some(server_id.to_string());
        self.client
            .emit("channels:watch", json!({ "serverId": server_id }))
            .await
            .map_err(|e| ApiError::Socket(e.to_string()))
    }

    pub async fn leave_channel(&self, channel_id: &str) -> Result<()> {
        self.shared.joined.lock().unwrap().remove(channel_id);
        self.client
            .emit("channel:leave", json!(channel_id))
            .await
            .map_err(|e| ApiError::Socket(e.to_string()))
    }

    /// Send a channel message and wait for its private `message:ack`. `ack_id` makes retries
    /// idempotent: pass the same id to retry after a timeout or reconnect.
    pub async fn send_message(
        &self,
        server_id: &str,
        channel_id: &str,
        content: &str,
        ack_id: Option<String>,
        timeout: Duration,
    ) -> Result<SendAck> {
        self.answer_message(server_id, channel_id, content, None, ack_id, timeout)
            .await
    }

    /// The same, as an answer to a message of this channel. The server keeps how that one began.
    pub async fn answer_message(
        &self,
        server_id: &str,
        channel_id: &str,
        content: &str,
        reply_to: Option<&str>,
        ack_id: Option<String>,
        timeout: Duration,
    ) -> Result<SendAck> {
        let mut payload = json!({
            "channelId": channel_id, "serverId": server_id, "content": content,
        });
        if let Some(id) = reply_to {
            payload["replyToId"] = json!(id);
        }
        self.send_payload(payload, ack_id, timeout).await
    }

    /// Send a file message for an upload this user made (`message:send` with `type: 'file'`,
    /// `client/js/core/message-composer-policy.ts`). Same ack and retry semantics as text.
    pub async fn send_file_message(
        &self,
        server_id: &str,
        channel_id: &str,
        content: &str,
        file: &UploadedFile,
        ack_id: Option<String>,
        timeout: Duration,
    ) -> Result<SendAck> {
        let payload = json!({
            "channelId": channel_id, "serverId": server_id, "content": content,
            "type": "file", "fileUrl": file.url, "fileName": file.file_name, "fileType": file.file_type,
        });
        self.send_payload(payload, ack_id, timeout).await
    }

    /// The server keeps a copy of the sticker in the message, so it needs no upload.
    pub async fn send_sticker(
        &self,
        server_id: &str,
        channel_id: &str,
        pack: &str,
        sticker: &str,
        timeout: Duration,
    ) -> Result<SendAck> {
        let payload = json!({
            "channelId": channel_id, "serverId": server_id, "content": "",
            "type": "sticker", "stickerPackId": pack, "stickerId": sticker,
        });
        self.send_payload(payload, None, timeout).await
    }

    async fn send_payload(
        &self,
        mut payload: Value,
        ack_id: Option<String>,
        timeout: Duration,
    ) -> Result<SendAck> {
        let ack_id = ack_id.unwrap_or_else(|| random_id("gpui"));
        let tmp_id = random_id("tmp");
        let (tx, rx) = oneshot::channel();
        // Register before sending so a fast ack cannot be lost.
        let ticket = Arc::new(());
        {
            let mut pending = self.shared.pending.lock().unwrap();
            let std::collections::hash_map::Entry::Vacant(slot) = pending.entry(ack_id.clone())
            else {
                return Err(ApiError::Socket(
                    "message acknowledgement already pending".into(),
                ));
            };
            slot.insert(Waiter {
                ticket: ticket.clone(),
                response: tx,
            });
        }
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("ackId".into(), json!(ack_id));
            obj.insert("_tmpId".into(), json!(tmp_id));
        }
        let guard = PendingGuard {
            shared: &self.shared,
            ack_id: &ack_id,
            ticket,
        };
        let sent = tokio::time::timeout(timeout, self.client.emit("message:send", payload)).await;
        match sent {
            Err(_) => return Err(ApiError::Timeout(format!("emit message:send {ack_id}"))),
            Ok(Err(e)) => return Err(ApiError::Socket(e.to_string())),
            Ok(Ok(())) => {}
        }
        let r = tokio::time::timeout(timeout, rx).await;
        drop(guard);
        match r {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(ApiError::Socket(
                "connection closed while waiting for message:ack".into(),
            )),
            Err(_) => Err(ApiError::Timeout(format!("message:ack {ack_id}"))),
        }
    }

    /// Emit an arbitrary event (typing, presence, ...).
    pub async fn emit(&self, event: &str, payload: Value) -> Result<()> {
        self.client
            .emit(event, payload)
            .await
            .map_err(|e| ApiError::Socket(e.to_string()))
    }

    /// Emit an event that the server answers with an acknowledgement, and wait for it.
    pub async fn ask(&self, event: &str, payload: Value, timeout: Duration) -> Result<Value> {
        let (tx, rx) = oneshot::channel();
        let mut tx = Some(tx);
        let answered = move |answer: Payload, _: Client| {
            if let Some(tx) = tx.take() {
                let _ = tx.send(answer);
            }
            Box::pin(async {}) as futures_util::future::BoxFuture<'static, ()>
        };
        let lost = |e: String| ApiError::Socket(format!("{event}: {e}"));
        let sent = self.client.emit_with_ack(event, payload, timeout, answered);
        sent.await.map_err(|e| lost(e.to_string()))?;
        let answer = tokio::time::timeout(timeout, rx).await;
        match answer.map_err(|_| lost("no answer".into()))? {
            Ok(Payload::Text(values)) => {
                let mut value = values.into_iter().next().unwrap_or_default();
                // The arguments of the acknowledgement come as one list.
                while let Value::Array(list) = &mut value {
                    value = list.first_mut().map(Value::take).unwrap_or_default();
                }
                Ok(value)
            }
            _ => Err(lost("no answer".into())),
        }
    }

    /// Discover the activity on this authenticated socket's voice channel.
    pub async fn list_voice_activity(
        &self,
        channel_id: &str,
        timeout: Duration,
    ) -> Result<Option<ActivitySession>> {
        let generation = self.generation();
        let reply = self
            .request(
                "activity:list",
                json!({ "channelId": channel_id }),
                "activity:list_result",
                timeout,
            )
            .await?;
        if self.generation() != generation {
            return Err(ApiError::Socket(
                "voice activity discovery crossed a reconnect".into(),
            ));
        }
        let session = reply
            .get("session")
            .ok_or_else(|| ApiError::Decode("activity:list_result has no session field".into()))?;
        let activity: Option<ActivitySession> = serde_json::from_value(session.clone())
            .map_err(|error| ApiError::Decode(format!("activity:list_result: {error}")))?;
        if activity
            .as_ref()
            .is_some_and(|session| session.channel_id != channel_id)
        {
            return Err(ApiError::Decode(
                "activity:list_result targets another channel".into(),
            ));
        }
        Ok(activity)
    }

    /// Request/response over the socket: adds a fresh `requestId` to `payload`, emits `event` and
    /// waits for `response` (or `sfu:error`) carrying the same `requestId`. The waiter is registered
    /// before sending and released on every exit path (response, error, timeout, cancellation).
    pub async fn request(
        &self,
        event: &str,
        mut payload: Value,
        response: &str,
        timeout: Duration,
    ) -> Result<Value> {
        let rid = random_id("req");
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("requestId".into(), json!(rid));
        } else {
            return Err(ApiError::Socket(format!(
                "{event}: payload must be an object"
            )));
        }
        let (tx, rx) = oneshot::channel();
        self.shared
            .requests
            .lock()
            .unwrap()
            .insert(rid.clone(), (response.to_string(), tx));
        let _guard = RequestGuard {
            shared: &self.shared,
            rid: &rid,
        };
        tokio::time::timeout(timeout, async {
            self.client
                .emit(event, payload)
                .await
                .map_err(|e| ApiError::Socket(e.to_string()))?;
            rx.await.map_err(|_| {
                ApiError::Socket(format!("{event}: connection closed before {response}"))
            })?
        })
        .await
        .map_err(|_| ApiError::Timeout(format!("{event}: no {response}")))?
    }

    /// Emit `event` carrying `clientNonce: nonce` and wait for one of `confirm` with the same
    /// nonce, or an `error:*` refusal echoing it. The waiter is released on every exit path.
    pub async fn nonce_request(
        &self,
        event: &str,
        mut payload: Value,
        nonce: &str,
        confirm: &'static [&'static str],
        timeout: Duration,
    ) -> Result<Value> {
        let Some(obj) = payload.as_object_mut() else {
            return Err(ApiError::Socket(format!(
                "{event}: payload must be an object"
            )));
        };
        obj.insert("clientNonce".into(), json!(nonce));
        let (tx, rx) = oneshot::channel();
        self.shared
            .nonces
            .lock()
            .unwrap()
            .insert(nonce.to_string(), (confirm, tx));
        let _guard = NonceGuard {
            shared: &self.shared,
            nonce,
        };
        tokio::time::timeout(timeout, async {
            self.client
                .emit(event, payload)
                .await
                .map_err(|e| ApiError::Socket(e.to_string()))?;
            rx.await
                .map_err(|_| ApiError::Socket(format!("{event}: connection closed")))?
        })
        .await
        .map_err(|_| ApiError::Timeout(format!("{event}: no {confirm:?} for {nonce}")))?
    }

    /// Emit `event` and wait for `confirm` whose `field` equals `value`.
    async fn match_request(
        &self,
        event: &str,
        payload: Value,
        confirm: &'static str,
        field: &'static str,
        value: &str,
        timeout: Duration,
    ) -> Result<Value> {
        let (tx, rx) = oneshot::channel();
        let ticket = Arc::new(());
        self.shared.matches.lock().unwrap().push(MatchWaiter {
            ticket: ticket.clone(),
            event: confirm,
            field,
            value: value.to_string(),
            response: tx,
        });
        let _guard = MatchGuard {
            shared: &self.shared,
            ticket,
        };
        tokio::time::timeout(timeout, async {
            self.client
                .emit(event, payload)
                .await
                .map_err(|e| ApiError::Socket(e.to_string()))?;
            rx.await
                .map_err(|_| ApiError::Socket(format!("{event}: connection closed")))?
        })
        .await
        .map_err(|_| ApiError::Timeout(format!("{event}: no {confirm} for {value}")))?
    }

    fn message_of(v: Value) -> Result<Message> {
        serde_json::from_value(v).map_err(|e| ApiError::Decode(format!("message: {e}")))
    }

    /// `dm:send`: resolves with the stored message (own `dm:message` echo). A retry with the same
    /// `nonce` returns the stored row without a second message (server idempotency).
    pub async fn dm_send(
        &self,
        to_user_id: &str,
        content: &str,
        nonce: &str,
        timeout: Duration,
    ) -> Result<Message> {
        let v = self
            .nonce_request(
                "dm:send",
                json!({ "toUserId": to_user_id, "content": content }),
                nonce,
                &["dm:message"],
                timeout,
            )
            .await?;
        Self::message_of(v)
    }

    /// `gdm:send`, same contract as [`Self::dm_send`] with `gdm:message`.
    pub async fn gdm_send(
        &self,
        group_id: &str,
        content: &str,
        nonce: &str,
        timeout: Duration,
    ) -> Result<Message> {
        let v = self
            .nonce_request(
                "gdm:send",
                json!({ "groupId": group_id, "content": content }),
                nonce,
                &["gdm:message"],
                timeout,
            )
            .await?;
        Self::message_of(v)
    }

    /// Enter the conversation's room for live `dm:reaction` (one DM room at a time).
    pub async fn dm_join(&self, dm_id: &str) -> Result<()> {
        self.shared.rooms.lock().unwrap().dm = Some(dm_id.to_string());
        self.emit("dm:join", json!(dm_id)).await
    }

    /// Group rooms for memberships created after connect (the server joins existing ones).
    pub async fn gdm_join(&self, group_id: &str) -> Result<()> {
        self.shared
            .rooms
            .lock()
            .unwrap()
            .groups
            .insert(group_id.to_string());
        self.emit("gdm:join", json!(group_id)).await
    }

    pub async fn dm_read(&self, dm_id: &str) -> Result<()> {
        self.emit("dm:read", json!(dm_id)).await
    }

    pub async fn gdm_read(&self, group_id: &str) -> Result<()> {
        self.emit("gdm:read", json!(group_id)).await
    }

    /// `dm:react` toggles; it has no nonce and refuses silently, so the confirmation is the
    /// room's `dm:reaction` for this message (the caller must have joined the DM room).
    pub async fn dm_react(
        &self,
        dm_id: &str,
        message_id: &str,
        emoji: &str,
        timeout: Duration,
    ) -> Result<Reactions> {
        let v = self
            .match_request(
                "dm:react",
                json!({ "dmId": dm_id, "messageId": message_id, "emoji": emoji }),
                "dm:reaction",
                "messageId",
                message_id,
                timeout,
            )
            .await?;
        Ok(crate::reactions_from(v.get("reactions")))
    }

    /// `message:edit`: resolves with the edited message (`message:edited` echoing the nonce).
    /// `base_version` is the `editedAt ?? createdAt` the editor saw (CONFLICT when stale).
    pub async fn edit_message(
        &self,
        channel_id: &str,
        message_id: &str,
        content: &str,
        base_version: Option<f64>,
        nonce: &str,
        timeout: Duration,
    ) -> Result<Message> {
        let mut payload =
            json!({ "messageId": message_id, "channelId": channel_id, "content": content });
        if let Some(b) = base_version {
            payload["baseVersion"] = json!(b.max(0.0) as u64);
        }
        let v = self
            .nonce_request("message:edit", payload, nonce, &["message:edited"], timeout)
            .await?;
        Self::message_of(v)
    }

    /// `message:delete` (author, or MANAGE_MESSAGES). Idempotent on the server.
    pub async fn delete_message(
        &self,
        channel_id: &str,
        message_id: &str,
        nonce: &str,
        timeout: Duration,
    ) -> Result<()> {
        self.nonce_request(
            "message:delete",
            json!({ "messageId": message_id, "channelId": channel_id }),
            nonce,
            &["message:deleted"],
            timeout,
        )
        .await
        .map(|_| ())
    }

    /// `message:pin` with the desired state (MANAGE_MESSAGES). It has no nonce and refuses
    /// silently, so the confirmation is the channel's `message:pinned` for this message.
    pub async fn pin_message(
        &self,
        server_id: &str,
        channel_id: &str,
        message_id: &str,
        pinned: bool,
        timeout: Duration,
    ) -> Result<()> {
        self.match_request(
            "message:pin",
            json!({ "messageId": message_id, "channelId": channel_id, "serverId": server_id, "pinned": pinned }),
            "message:pinned",
            "messageId",
            message_id,
            timeout,
        )
        .await
        .map(|_| ())
    }

    /// `message:react` with the desired state (idempotent). Resolves with the message's reactions.
    pub async fn react(
        &self,
        channel_id: &str,
        message_id: &str,
        emoji: &str,
        active: bool,
        nonce: &str,
        timeout: Duration,
    ) -> Result<Reactions> {
        let v = self
            .nonce_request(
                "message:react",
                json!({ "messageId": message_id, "channelId": channel_id, "emoji": emoji, "active": active }),
                nonce,
                &["message:reaction"],
                timeout,
            )
            .await?;
        Ok(crate::reactions_from(v.get("reactions")))
    }

    /// Enter a thread room; resolves on `thread:joined`. The server keeps one thread room per
    /// socket and refuses silently, so a refusal is a timeout.
    pub async fn thread_join(&self, thread_id: &str, timeout: Duration) -> Result<()> {
        self.match_request(
            "thread:join",
            json!(thread_id),
            "thread:joined",
            "threadId",
            thread_id,
            timeout,
        )
        .await?;
        self.shared.rooms.lock().unwrap().thread = Some(thread_id.to_string());
        Ok(())
    }

    pub async fn thread_leave(&self, thread_id: &str) -> Result<()> {
        {
            let mut rooms = self.shared.rooms.lock().unwrap();
            if rooms.thread.as_deref() == Some(thread_id) {
                rooms.thread = None;
            }
        }
        self.emit("thread:leave", json!(thread_id)).await
    }

    pub fn pending_correlated(&self) -> usize {
        self.shared.nonces.lock().unwrap().len() + self.shared.matches.lock().unwrap().len()
    }

    pub fn pending_requests(&self) -> usize {
        self.shared.requests.lock().unwrap().len()
    }

    /// End the connection for everybody who holds it.
    pub async fn disconnect(&self) {
        let _ = self.client.disconnect().await;
    }

    /// Cleanup: fail every pending send, forget rooms, disconnect.
    pub async fn close(self) {
        for (_, waiter) in self.shared.pending.lock().unwrap().drain() {
            let _ = waiter
                .response
                .send(Err(ApiError::Socket("client closed".into())));
        }
        for (_, (_, tx)) in self.shared.requests.lock().unwrap().drain() {
            let _ = tx.send(Err(ApiError::Socket("client closed".into())));
        }
        for (_, (_, tx)) in self.shared.nonces.lock().unwrap().drain() {
            let _ = tx.send(Err(ApiError::Socket("client closed".into())));
        }
        for waiter in self.shared.matches.lock().unwrap().drain(..) {
            let _ = waiter
                .response
                .send(Err(ApiError::Socket("client closed".into())));
        }
        *self.shared.rooms.lock().unwrap() = ExclusiveRooms::default();
        self.shared.joined.lock().unwrap().clear();
        let _ = self.client.disconnect().await;
    }

    pub fn pending_sends(&self) -> usize {
        self.shared.pending.lock().unwrap().len()
    }
}

/// Removes the pending waiter on every exit path (timeout, error, cancellation of the future).
struct PendingGuard<'a> {
    shared: &'a Arc<Shared>,
    ack_id: &'a str,
    ticket: Arc<()>,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        let mut pending = self.shared.pending.lock().unwrap();
        if pending
            .get(self.ack_id)
            .is_some_and(|waiter| Arc::ptr_eq(&waiter.ticket, &self.ticket))
        {
            pending.remove(self.ack_id);
        }
    }
}

struct NonceGuard<'a> {
    shared: &'a Arc<Shared>,
    nonce: &'a str,
}

impl Drop for NonceGuard<'_> {
    fn drop(&mut self) {
        self.shared.nonces.lock().unwrap().remove(self.nonce);
    }
}

/// Remove exactly this match waiter on completion, an emit error, or cancellation.
struct MatchGuard<'a> {
    shared: &'a Shared,
    ticket: Arc<()>,
}

impl Drop for MatchGuard<'_> {
    fn drop(&mut self) {
        self.shared
            .matches
            .lock()
            .unwrap()
            .retain(|waiter| !Arc::ptr_eq(&waiter.ticket, &self.ticket));
    }
}

struct RequestGuard<'a> {
    shared: &'a Arc<Shared>,
    rid: &'a str,
}

impl Drop for RequestGuard<'_> {
    fn drop(&mut self) {
        self.shared.requests.lock().unwrap().remove(self.rid);
    }
}
