//! The one application-service facade every shell uses.
//!
//! - GPUI calls the typed methods of [`CoreService`] directly (same process,
//!   no serialization).
//! - Electron reaches the same methods through [`CoreService::handle_request`]:
//!   a versioned, size-capped JSON envelope carrying a per-launch capability
//!   token. The napi-rs addon and the sidecar are thin transports around that
//!   single function, so no business rule exists outside this crate.
//!
//! Commands are coarse and purpose-specific (`op.queue`, `draft.write`, …):
//! there is no generic "get/put record" command, so a compromised renderer
//! cannot read or overwrite arbitrary namespaces through the bridge.
//!
//! Session lifecycle: [`CoreService::open_session`] installs one account;
//! opening another account, [`CoreService::close_session`] or
//! [`CoreService::erase_session`] stops admitting work to the previous
//! session and drains its admitted calls before retiring it. A socket adapter
//! can deliver events to the [`Session`] it captured when that socket opened.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock, RwLockReadGuard};

use aes_gcm::aead::OsRng;
use aes_gcm::aead::rand_core::RngCore;
use serde_json::{Map, Value, json};
use zeroize::{Zeroize, Zeroizing};

#[cfg(feature = "sqlite")]
use crate::device::LocalDevice;
use crate::drafts::{ConversationKind, DraftIdentity, EncryptedDraftRepository};
use crate::error::{Error, ErrorKind, Result};
use crate::history::EncryptedHistoryRepository;
use crate::opsync::{FrameSink, Lifecycle, OperationRequest, OperationSync};
use crate::outbox::EncryptedOutboxRepository;
use crate::protocol::{ClientFrame, InboundEffect, SendRefusal, interpret};
use crate::store::{EncryptedLocalStore, lock};

/// Envelope version. A shell built for another version is refused.
pub const IPC_VERSION: u64 = 1;
/// Upper bound of one request (a full history page is far below this).
pub const MAX_REQUEST_BYTES: usize = 1024 * 1024;

/// Per-launch secret that authorizes IPC callers. Generated in the trusted
/// process (Electron main / utility process), never exposed to the renderer.
/// The bytes are wiped when the token is dropped.
#[derive(Clone)]
pub struct CapabilityToken([u8; 32]);

impl Drop for CapabilityToken {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

/// 32 random bytes from the OS generator (handshake nonces).
pub fn random_nonce() -> [u8; 32] {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

impl std::fmt::Debug for CapabilityToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CapabilityToken(<redacted>)")
    }
}

impl CapabilityToken {
    pub fn generate() -> Self {
        let mut bytes = [0u8; 32];
        OsRng.fill_bytes(&mut bytes);
        Self(bytes)
    }

    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    /// Parse the 64-hex-digit form a host hands to a transport.
    pub fn from_hex(hex: &str) -> Result<Self> {
        let invalid = || Error::invalid("Capability token must be 64 hex digits");
        if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        let mut bytes = [0u8; 32];
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte =
                u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).map_err(|_| invalid())?;
        }
        Ok(Self(bytes))
    }

    pub fn to_hex(&self) -> String {
        self.0.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Constant-time comparison against a presented lowercase hex token.
    /// The expected hex digits are computed on the fly, so no copy of the
    /// secret is left in a heap string.
    pub fn verify(&self, presented: &str) -> bool {
        const DIGITS: &[u8; 16] = b"0123456789abcdef";
        let presented = presented.as_bytes();
        if presented.len() != 64 {
            return false;
        }
        let mut diff = 0u8;
        for (index, byte) in self.0.iter().enumerate() {
            diff |= presented[2 * index] ^ DIGITS[usize::from(byte >> 4)];
            diff |= presented[2 * index + 1] ^ DIGITS[usize::from(byte & 0x0f)];
        }
        diff == 0
    }

    /// A 32-byte key bound to this token, `label` and `context`:
    /// HMAC-SHA256 keyed by the token over `label ‖ 0x00 ‖ (u32 len ‖ part)*`.
    /// Length prefixes keep part boundaries from shifting; the token bytes
    /// never leave this type.
    pub fn derive_key(&self, label: &[u8], context: &[&[u8]]) -> Zeroizing<[u8; 32]> {
        let lengths: Vec<[u8; 4]> = context
            .iter()
            .map(|part| u32::try_from(part.len()).unwrap_or(u32::MAX).to_be_bytes())
            .collect();
        let mut parts: Vec<&[u8]> = vec![label, &[0]];
        for (length, part) in lengths.iter().zip(context) {
            parts.push(length);
            parts.push(part);
        }
        Zeroizing::new(crate::crypto::hmac_sha256(&self.0, &parts))
    }
}

/// One signed-in account.
#[derive(Debug)]
pub struct Session {
    store: Arc<EncryptedLocalStore>,
    operations: OperationSync,
    retired: AtomicBool,
    dispatch: RwLock<()>,
}

impl Session {
    pub fn user_id(&self) -> &str {
        self.operations.user_id()
    }

    pub fn operations(&self) -> &OperationSync {
        &self.operations
    }

    fn admit(&self) -> Result<RwLockReadGuard<'_, ()>> {
        let check = || {
            if self.retired.load(Ordering::Acquire) {
                return Err(Error::new(ErrorKind::Erased, "Session is retired"));
            }
            Ok(())
        };
        check()?;
        let lease = self
            .dispatch
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        check()?;
        Ok(lease)
    }

    fn drain(&self) {
        let _exclusive = self
            .dispatch
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.operations.close();
    }
}

/// A [`FrameSink`] for transports that cannot call back into the shell: it
/// records frames, which the shell emits in order after the call returns. A
/// shell whose emit then throws reports `op.disconnected`, which re-queues
/// every in-flight row (the same end state as the JS `socket-emit-failed`).
#[derive(Debug, Default)]
pub struct CollectingSink {
    pub connected: bool,
    pub frames: Mutex<Vec<ClientFrame>>,
}

impl CollectingSink {
    pub fn new(connected: bool) -> Self {
        Self {
            connected,
            frames: Mutex::new(Vec::new()),
        }
    }

    pub fn take(&self) -> Vec<ClientFrame> {
        std::mem::take(&mut *lock(&self.frames))
    }
}

impl FrameSink for CollectingSink {
    fn connected(&self) -> bool {
        self.connected
    }

    fn emit(&self, frame: &ClientFrame) -> std::result::Result<(), String> {
        lock(&self.frames).push(frame.clone());
        Ok(())
    }
}

/// Result of [`Session::inbound`].
#[derive(Debug, Clone, PartialEq, Default)]
pub struct InboundOutcome {
    /// Send-outbox effects the shell's composer applies (not yet ported).
    pub send_effects: Vec<InboundEffect>,
    /// Operation lifecycle events produced by resolve/reject.
    pub lifecycle: Vec<Lifecycle>,
    /// Whether the encrypted history cache changed.
    pub history_changed: bool,
    pub spam_warning: bool,
}

#[derive(Debug)]
pub struct CoreService {
    token: CapabilityToken,
    session: Mutex<SessionSlot>,
    #[cfg(feature = "sqlite")]
    durable_device: Option<LocalDevice>,
}

#[derive(Debug, Default)]
enum SessionSlot {
    #[default]
    Empty,
    Active(Arc<Session>),
    Transitioning,
}

/// Keep new sessions out during drain and wipe, without holding the global
/// mutex while storage or a socket sink finishes its work.
struct SessionTransition<'a> {
    slot: &'a Mutex<SessionSlot>,
    previous: Option<Arc<Session>>,
    next: Option<Arc<Session>>,
}

impl Drop for SessionTransition<'_> {
    fn drop(&mut self) {
        *lock(self.slot) = self
            .next
            .take()
            .map_or(SessionSlot::Empty, SessionSlot::Active);
    }
}

fn no_active_session() -> Error {
    Error::new(ErrorKind::Erased, "No active session")
}

fn kind_name(kind: ErrorKind) -> &'static str {
    match kind {
        ErrorKind::Invalid => "invalid",
        ErrorKind::Decrypt => "decrypt",
        ErrorKind::Corruption => "corruption",
        ErrorKind::Erased => "erased",
        ErrorKind::Full => "full",
        ErrorKind::Conflict => "conflict",
        ErrorKind::NotFound => "not-found",
        ErrorKind::Backend => "backend",
    }
}

fn str_arg<'a>(args: &'a Map<String, Value>, key: &str) -> Result<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::invalid(format!("{key} must be a string")))
}

fn opt_str_arg<'a>(args: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => Err(Error::invalid(format!("{key} must be a string"))),
    }
}

fn bool_arg(args: &Map<String, Value>, key: &str) -> Result<bool> {
    args.get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| Error::invalid(format!("{key} must be a boolean")))
}

fn num_arg(args: &Map<String, Value>, key: &str) -> Result<f64> {
    args.get(key)
        .and_then(Value::as_f64)
        .ok_or_else(|| Error::invalid(format!("{key} must be a number")))
}

fn draft_identity<'a>(user_id: &'a str, args: &'a Map<String, Value>) -> Result<DraftIdentity<'a>> {
    let kind = match str_arg(args, "kind")? {
        "channel" => ConversationKind::Channel {
            server_id: str_arg(args, "serverId")?,
        },
        "dm" => ConversationKind::Dm,
        "gdm" => ConversationKind::Gdm,
        _ => return Err(Error::invalid("kind must be one of: channel, dm, gdm")),
    };
    Ok(DraftIdentity {
        user_id,
        kind,
        conversation_id: str_arg(args, "conversationId")?,
    })
}

fn to_value<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

pub fn lifecycle_value(event: &Lifecycle) -> Value {
    json!({"event": event.kind.event_name(), "detail": event.detail()})
}

pub fn frame_value(frame: &ClientFrame) -> Value {
    json!({"event": frame.event.name(), "payload": frame.payload})
}

pub fn effect_value(effect: &InboundEffect) -> Value {
    match effect {
        InboundEffect::ResolveSend {
            key,
            message_id,
            ts,
        } => {
            json!({"effect": "resolve-send", "key": key, "messageId": message_id, "ts": ts})
        }
        InboundEffect::FailSend { key, code } => {
            json!({"effect": "fail-send", "key": key, "code": code})
        }
        InboundEffect::RejectSend {
            key,
            refusal,
            amount,
        } => {
            let refusal = match refusal {
                SendRefusal::Rate => "rate",
                SendRefusal::Slowmode => "slowmode",
                SendRefusal::Duplicate => "duplicate",
                SendRefusal::Timeout => "timeout",
            };
            json!({"effect": "reject-send", "key": key, "refusal": refusal,
                   "amount": if amount.is_finite() { json!(amount) } else { Value::Null }})
        }
        InboundEffect::ResolveOperation { op_id } => {
            json!({"effect": "resolve-operation", "opId": op_id})
        }
        InboundEffect::RejectOperation { op_id, code } => {
            json!({"effect": "reject-operation", "opId": op_id, "code": code})
        }
        InboundEffect::AppendHistory { channel_id, .. } => {
            json!({"effect": "append-history", "channelId": channel_id})
        }
        InboundEffect::UpdateHistory { .. } => json!({"effect": "update-history"}),
        InboundEffect::TombstoneHistory { message_id } => {
            json!({"effect": "tombstone-history", "messageId": message_id})
        }
        InboundEffect::SpamWarning => json!({"effect": "spam-warning"}),
    }
}

impl CoreService {
    pub fn new(token: CapabilityToken) -> Self {
        Self {
            token,
            session: Mutex::new(SessionSlot::Empty),
            #[cfg(feature = "sqlite")]
            durable_device: None,
        }
    }

    /// Start an account-bound service with durable storage and erasure.
    #[cfg(feature = "sqlite")]
    pub fn with_local_device(
        token: CapabilityToken,
        device: LocalDevice,
        user_id: &str,
    ) -> Result<Self> {
        let mut service = Self::new(token);
        service.open_session(device.account_with_checked_key(user_id)?)?;
        service.durable_device = Some(device);
        Ok(service)
    }

    /// The token the trusted host hands to the transport (never to a renderer).
    pub fn token(&self) -> &CapabilityToken {
        &self.token
    }

    fn begin_transition<T>(
        &self,
        prepare: impl FnOnce(Option<&Session>) -> Result<T>,
    ) -> Result<(SessionTransition<'_>, T)> {
        let mut slot = lock(&self.session);
        let previous = match &*slot {
            SessionSlot::Empty => None,
            SessionSlot::Active(previous) => Some(previous.clone()),
            SessionSlot::Transitioning => {
                return Err(Error::new(
                    ErrorKind::Conflict,
                    "Session transition in progress",
                ));
            }
        };
        let prepared = prepare(previous.as_deref())?;
        if let Some(previous) = &previous {
            previous.retired.store(true, Ordering::Release);
        }
        *slot = SessionSlot::Transitioning;
        Ok((
            SessionTransition {
                slot: &self.session,
                previous,
                next: None,
            },
            prepared,
        ))
    }

    /// Install `store`'s account as the active session, retiring any other.
    pub fn open_session(&self, store: Arc<EncryptedLocalStore>) -> Result<Arc<Session>> {
        let operations = OperationSync::new(store.user_id(), store.clone())?;
        let session = Arc::new(Session {
            store,
            operations,
            retired: AtomicBool::new(false),
            dispatch: RwLock::new(()),
        });
        let (mut transition, ()) = self.begin_transition(|_| {
            if session.store.is_erased() {
                return Err(Error::new(
                    ErrorKind::Erased,
                    "Local account was erased on this device",
                ));
            }
            Ok(())
        })?;
        if let Some(previous) = &transition.previous {
            previous.drain();
        }
        transition.next = Some(session.clone());
        Ok(session)
    }

    /// The active session, or `Erased` when signed out.
    pub fn session(&self) -> Result<Arc<Session>> {
        match &*lock(&self.session) {
            SessionSlot::Active(session) => Ok(session.clone()),
            SessionSlot::Empty | SessionSlot::Transitioning => Err(no_active_session()),
        }
    }

    /// Sign out after draining admitted calls. A competing transition returns
    /// `Conflict` so the shell can retry against the session that remains.
    pub fn close_session(&self) -> Result<()> {
        let (transition, ()) = self.begin_transition(|_| Ok(()))?;
        if let Some(session) = &transition.previous {
            session.drain();
            session.store.close();
        }
        Ok(())
    }

    /// Account erasure: persist the mark for durable devices, then fence and
    /// drain the active session before removing its records and key.
    pub fn erase_session(&self) -> Result<()> {
        #[cfg(feature = "sqlite")]
        if let Some(device) = &self.durable_device {
            let outcome = device.erase_session(self)?;
            if !outcome.mark_persisted {
                return Err(Error::new(
                    ErrorKind::Backend,
                    "Local account erasure mark was not persisted",
                ));
            }
            if !outcome.erased {
                return Err(Error::new(
                    ErrorKind::Backend,
                    "Local account cleanup is pending",
                ));
            }
            return Ok(());
        }
        let (_, wipe) =
            self.erase_session_using(|_| Ok(()), |session, _| session.store.wipe_account())?;
        wipe
    }

    /// Select and mark an account within the same transition that fences it.
    /// The reservation remains in place until its admitted calls drain and
    /// the wipe finishes.
    pub(crate) fn erase_session_using<T>(
        &self,
        mark: impl FnOnce(&Session) -> Result<T>,
        wipe: impl FnOnce(&Session, &T) -> Result<()>,
    ) -> Result<(T, Result<()>)> {
        let (transition, marked) =
            self.begin_transition(|session| mark(session.ok_or_else(no_active_session)?))?;
        let session = transition.previous.as_ref().ok_or_else(no_active_session)?;
        session.drain();
        let wiped = wipe(session, &marked);
        Ok((marked, wiped))
    }

    /// Apply a server event known to belong to the current session. Socket
    /// adapters can retain the launch session and call [`Session::inbound`].
    pub fn inbound(
        &self,
        event: &str,
        payload: &Value,
        open_channel: Option<&str>,
        now: f64,
        sink: &dyn FrameSink,
    ) -> Result<InboundOutcome> {
        self.session()?
            .inbound(event, payload, open_channel, now, sink)
    }
}

impl Session {
    /// Apply an event from the socket captured for this account. A callback
    /// retained past session replacement or sign-out receives `Erased`.
    pub fn inbound(
        &self,
        event: &str,
        payload: &Value,
        open_channel: Option<&str>,
        now: f64,
        sink: &dyn FrameSink,
    ) -> Result<InboundOutcome> {
        let _lease = self.admit()?;
        self.apply_inbound(event, payload, open_channel, now, sink)
    }

    fn apply_inbound(
        &self,
        event: &str,
        payload: &Value,
        open_channel: Option<&str>,
        now: f64,
        sink: &dyn FrameSink,
    ) -> Result<InboundOutcome> {
        let history = EncryptedHistoryRepository::new(&self.store);
        let mut outcome = InboundOutcome::default();
        for effect in interpret(event, payload, open_channel) {
            match &effect {
                InboundEffect::ResolveOperation { .. } | InboundEffect::RejectOperation { .. } => {
                    outcome.lifecycle.extend(self.operations.apply_inbound(
                        std::slice::from_ref(&effect),
                        now,
                        sink,
                    )?);
                }
                InboundEffect::AppendHistory {
                    channel_id,
                    message,
                } => {
                    outcome.history_changed |= history.append(channel_id, message, now)?.is_some();
                }
                InboundEffect::UpdateHistory { message } => {
                    if let Some(channel) = open_channel {
                        outcome.history_changed |= history.update(channel, message, now)?.is_some();
                    }
                }
                InboundEffect::TombstoneHistory { message_id } => {
                    if let Some(channel) = open_channel {
                        history.tombstone(channel, message_id, now)?;
                        outcome.history_changed = true;
                    }
                }
                InboundEffect::SpamWarning => outcome.spam_warning = true,
                _ => outcome.send_effects.push(effect),
            }
        }
        Ok(outcome)
    }
}

impl CoreService {
    /// The IPC entry point shared by every out-of-process transport. Never
    /// panics on input and always answers with one JSON object.
    pub fn handle_request(&self, request: &[u8], now: f64) -> Vec<u8> {
        let mut id = Value::Null;
        let result = self.dispatch(request, now, &mut id);
        let response = match result {
            Ok(result) => json!({"v": IPC_VERSION, "id": id, "ok": true, "result": result}),
            Err(error) => json!({
                "v": IPC_VERSION,
                "id": id,
                "ok": false,
                "error": {"kind": kind_name(error.kind()), "message": error.message()},
            }),
        };
        crate::crypto::to_json_bytes(&response)
    }

    fn dispatch(&self, request: &[u8], now: f64, id: &mut Value) -> Result<Value> {
        if request.len() > MAX_REQUEST_BYTES {
            return Err(Error::new(ErrorKind::Full, "IPC request is too large"));
        }
        let envelope: Value = serde_json::from_slice(request)
            .map_err(|_| Error::invalid("IPC request is not JSON"))?;
        let Value::Object(envelope) = envelope else {
            return Err(Error::invalid("IPC request must be an object"));
        };
        if let Some(value) = envelope.get("id").filter(|v| v.is_u64() || v.is_string()) {
            *id = value.clone();
        }
        if envelope.get("v").and_then(Value::as_u64) != Some(IPC_VERSION) {
            return Err(Error::invalid("Unsupported IPC version"));
        }
        let token = envelope.get("token").and_then(Value::as_str).unwrap_or("");
        if !self.token.verify(token) {
            return Err(Error::invalid("IPC capability token rejected"));
        }
        let command = envelope
            .get("cmd")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::invalid("cmd must be a string"))?;
        let empty = Map::new();
        let args = match envelope.get("args") {
            None | Some(Value::Null) => &empty,
            Some(Value::Object(args)) => args,
            Some(_) => return Err(Error::invalid("args must be an object")),
        };
        self.command(command, args, now)
    }

    fn command(&self, command: &str, args: &Map<String, Value>, now: f64) -> Result<Value> {
        if command == "session.close" {
            self.close_session()?;
            return Ok(Value::Null);
        }
        if command == "session.erase" {
            self.erase_session()?;
            return Ok(Value::Null);
        }
        let session = self.session()?;
        let _lease = session.admit()?;
        let user_id = session.user_id().to_string();
        let sink = CollectingSink::new(
            args.get("connected")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        );
        let with_frames = |events: Vec<Lifecycle>, extra: Map<String, Value>| {
            let mut result = extra;
            result.insert(
                "frames".into(),
                Value::Array(sink.take().iter().map(frame_value).collect()),
            );
            result.insert(
                "lifecycle".into(),
                Value::Array(events.iter().map(lifecycle_value).collect()),
            );
            Value::Object(result)
        };
        match command {
            "session.status" => Ok(json!({
                "userId": user_id,
                "pendingAcknowledgements": session.operations.pending_acknowledgements(),
                "nextDeadline": session.operations.next_deadline(),
            })),
            "op.queue" => {
                let channel_id = str_arg(args, "channelId")?.to_string();
                let message_id = str_arg(args, "messageId")?.to_string();
                let request = match str_arg(args, "kind")? {
                    "edit" => OperationRequest::Edit {
                        channel_id,
                        message_id,
                        content: str_arg(args, "content")?.to_string(),
                        base_version: num_arg(args, "baseVersion")?,
                    },
                    "delete" => OperationRequest::Delete {
                        channel_id,
                        message_id,
                    },
                    "reaction" => OperationRequest::Reaction {
                        channel_id,
                        message_id,
                        emoji: str_arg(args, "emoji")?.to_string(),
                        desired: bool_arg(args, "desired")?,
                    },
                    _ => {
                        return Err(Error::invalid(
                            "kind must be one of: edit, delete, reaction",
                        ));
                    }
                };
                let queued =
                    session
                        .operations
                        .queue(&request, opt_str_arg(args, "opId")?, now, &sink)?;
                let mut extra = Map::new();
                extra.insert("opId".into(), Value::String(queued.op_id));
                extra.insert("dispatched".into(), Value::Bool(queued.dispatched));
                Ok(with_frames(queued.events, extra))
            }
            "op.replay" => {
                let recover = args
                    .get("recoverSending")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let events = session.operations.replay(recover, now, &sink)?;
                Ok(with_frames(events, Map::new()))
            }
            "op.disconnected" => {
                let events = session.operations.disconnected(now)?;
                Ok(with_frames(events, Map::new()))
            }
            "op.tick" => {
                let events = session.operations.due_timeouts(now)?;
                Ok(with_frames(events, Map::new()))
            }
            "socket.inbound" => {
                let event = str_arg(args, "event")?;
                let payload = args.get("payload").cloned().unwrap_or(Value::Null);
                let open_channel = opt_str_arg(args, "openChannel")?;
                let outcome = session.apply_inbound(event, &payload, open_channel, now, &sink)?;
                let mut extra = Map::new();
                extra.insert(
                    "sendEffects".into(),
                    Value::Array(outcome.send_effects.iter().map(effect_value).collect()),
                );
                extra.insert(
                    "historyChanged".into(),
                    Value::Bool(outcome.history_changed),
                );
                extra.insert("spamWarning".into(), Value::Bool(outcome.spam_warning));
                Ok(with_frames(outcome.lifecycle, extra))
            }
            "draft.read" => {
                let drafts = EncryptedDraftRepository::new(&session.store);
                Ok(to_value(
                    &drafts.read(&draft_identity(&user_id, args)?, now)?,
                ))
            }
            "draft.write" => {
                let drafts = EncryptedDraftRepository::new(&session.store);
                let identity = draft_identity(&user_id, args)?;
                let pending = args
                    .get("attachmentPending")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                Ok(to_value(&drafts.write(
                    &identity,
                    str_arg(args, "text")?,
                    pending,
                    now,
                )?))
            }
            "draft.clear" => {
                let drafts = EncryptedDraftRepository::new(&session.store);
                drafts.clear(&draft_identity(&user_id, args)?)?;
                Ok(Value::Null)
            }
            "history.read" => {
                let history = EncryptedHistoryRepository::new(&session.store);
                Ok(to_value(&history.read(str_arg(args, "channelId")?, now)?))
            }
            "history.replace" => {
                let history = EncryptedHistoryRepository::new(&session.store);
                let Some(Value::Array(messages)) = args.get("messages") else {
                    return Err(Error::invalid("messages must be an array"));
                };
                Ok(to_value(&history.replace_from_server(
                    str_arg(args, "channelId")?,
                    messages,
                    now,
                )?))
            }
            "outbox.read" => {
                let outbox = EncryptedOutboxRepository::new(&user_id, &session.store)?;
                Ok(Value::Array(
                    outbox.read()?.iter().map(|e| e.to_value()).collect(),
                ))
            }
            _ => Err(Error::invalid("Unknown IPC command")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::tests::memory_store;

    fn service() -> (CoreService, String) {
        let service = CoreService::new(CapabilityToken::from_bytes([7; 32]));
        service
            .open_session(Arc::new(memory_store("u1").0))
            .unwrap();
        let token = service.token().to_hex();
        (service, token)
    }

    fn call(service: &CoreService, token: &str, cmd: &str, args: Value, now: f64) -> Value {
        let request = json!({"v": 1, "id": 9, "token": token, "cmd": cmd, "args": args});
        let bytes = service.handle_request(&serde_json::to_vec(&request).unwrap(), now);
        serde_json::from_slice(&bytes).unwrap()
    }

    #[test]
    fn envelope_is_authenticated_versioned_and_bounded() {
        let (service, token) = service();
        assert!(format!("{:?}", service.token()).contains("redacted"));
        let wrong = call(&service, &"0".repeat(64), "session.status", json!({}), 1.0);
        assert_eq!(wrong["error"]["message"], "IPC capability token rejected");
        assert_eq!(wrong["id"], 9);
        let short = call(&service, "ab", "session.status", json!({}), 1.0);
        assert_eq!(short["ok"], false);
        let reply = |raw: &[u8]| -> Value {
            serde_json::from_slice(&service.handle_request(raw, 1.0)).unwrap()
        };
        assert_eq!(
            reply(b"nope")["error"]["message"],
            "IPC request is not JSON"
        );
        assert_eq!(
            reply(b"[]")["error"]["message"],
            "IPC request must be an object"
        );
        assert_eq!(
            reply(br#"{"v":2}"#)["error"]["message"],
            "Unsupported IPC version"
        );
        let big = vec![b' '; MAX_REQUEST_BYTES + 1];
        assert_eq!(reply(&big)["error"]["kind"], "full");
        let body = |cmd: Value, args: Value| {
            serde_json::to_vec(&json!({"v": 1, "token": token, "cmd": cmd, "args": args})).unwrap()
        };
        assert_eq!(
            reply(&body(json!(1), json!({})))["error"]["message"],
            "cmd must be a string"
        );
        assert_eq!(
            reply(&body(json!("x"), json!([])))["error"]["message"],
            "args must be an object"
        );
        assert_eq!(
            call(&service, &token, "record.put", json!({}), 1.0)["error"]["message"],
            "Unknown IPC command"
        );
        let status = call(&service, &token, "session.status", Value::Null, 1.0);
        assert_eq!(status["result"]["userId"], "u1");
        assert!(CapabilityToken::generate().to_hex() != CapabilityToken::generate().to_hex());
        let parsed = CapabilityToken::from_hex(&token).unwrap();
        assert!(parsed.verify(&token));
        assert!(!parsed.verify(&token[..63]));
        // A fixed token, so each single-digit change below is a real change.
        let fixed = CapabilityToken::from_bytes([0xab; 32]);
        let hex = "ab".repeat(32);
        assert!(fixed.verify(&hex));
        assert!(
            !fixed.verify(&hex.to_uppercase()),
            "only lowercase hex is accepted"
        );
        for index in [0, 31, 63] {
            let mut changed = hex.clone().into_bytes();
            changed[index] = b'0';
            assert!(
                !fixed.verify(std::str::from_utf8(&changed).unwrap()),
                "{index}"
            );
        }
        for bad in ["", "zz", &"g".repeat(64), &"é".repeat(32), &"+f".repeat(32)] {
            assert!(CapabilityToken::from_hex(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn derived_keys_are_bound_to_token_label_and_context() {
        let token = CapabilityToken::from_bytes([7; 32]);
        let key = token.derive_key(b"label", &[b"ab", b"c"]);
        assert_eq!(key, token.derive_key(b"label", &[b"ab", b"c"]));
        assert_ne!(
            key,
            token.derive_key(b"label", &[b"a", b"bc"]),
            "part boundaries"
        );
        assert_ne!(key, token.derive_key(b"label", &[b"abc"]));
        assert_ne!(key, token.derive_key(b"label2", &[b"ab", b"c"]));
        assert_ne!(
            key,
            CapabilityToken::from_bytes([8; 32]).derive_key(b"label", &[b"ab", b"c"])
        );
        // Independent of the derivation's own encoding: a plain HMAC over
        // the documented byte string.
        let expected = crate::crypto::hmac_sha256(&[7; 32], &[b"label\0\0\0\0\x02ab\0\0\0\x01c"]);
        assert_eq!(*key, expected);
        assert_ne!(random_nonce(), random_nonce());
    }

    #[test]
    fn operation_round_trip_over_ipc() {
        let (service, token) = service();
        let queued = call(
            &service,
            &token,
            "op.queue",
            json!({"kind": "reaction", "channelId": "c1", "messageId": "m1", "emoji": "x", "desired": true, "opId": "o1", "connected": true}),
            1.0,
        );
        assert_eq!(queued["result"]["dispatched"], true, "{queued}");
        assert_eq!(queued["result"]["frames"][0]["event"], "message:react");
        assert_eq!(
            queued["result"]["lifecycle"][0]["event"],
            "bridge:message-operation-dispatched"
        );
        let applied = call(
            &service,
            &token,
            "socket.inbound",
            json!({"event": "message:reaction", "payload": {"messageId": "m1", "clientNonce": "o1", "reactions": {}}, "openChannel": "c1"}),
            2.0,
        );
        assert_eq!(applied["result"]["lifecycle"][0]["detail"]["opId"], "o1");
        let ack = call(
            &service,
            &token,
            "socket.inbound",
            json!({"event": "message:ack", "payload": {"ackId": "a", "messageId": "m"}}),
            3.0,
        );
        assert_eq!(ack["result"]["sendEffects"][0]["effect"], "resolve-send");
        let spam = call(
            &service,
            &token,
            "socket.inbound",
            json!({"event": "warn:spam"}),
            3.0,
        );
        assert_eq!(spam["result"]["spamWarning"], true);
        for (kind, extra) in [
            ("edit", json!({"content": "c", "baseVersion": 1})),
            ("delete", json!({})),
        ] {
            let mut args = json!({"kind": kind, "channelId": "c1", "messageId": "m2"});
            args.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            let reply = call(&service, &token, "op.queue", args, 4.0);
            assert_eq!(reply["result"]["dispatched"], false, "offline: {reply}");
        }
        assert_eq!(
            call(
                &service,
                &token,
                "op.queue",
                json!({"kind": "move", "channelId": "c", "messageId": "m"}),
                4.0
            )["error"]["message"],
            "kind must be one of: edit, delete, reaction"
        );
        let replay = call(
            &service,
            &token,
            "op.replay",
            json!({"connected": true, "recoverSending": true}),
            5.0,
        );
        assert_eq!(replay["result"]["frames"].as_array().unwrap().len(), 2);
        let lost = call(&service, &token, "op.disconnected", json!({}), 6.0);
        assert_eq!(lost["result"]["lifecycle"].as_array().unwrap().len(), 2);
        call(
            &service,
            &token,
            "op.replay",
            json!({"connected": true}),
            7.0,
        );
        let tick = call(&service, &token, "op.tick", json!({}), 20_000.0);
        assert_eq!(tick["result"]["lifecycle"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn drafts_history_outbox_and_session_lifecycle() {
        let (service, token) = service();
        let draft =
            json!({"kind": "channel", "serverId": "s", "conversationId": "c", "text": "hi"});
        assert_eq!(
            call(&service, &token, "draft.write", draft.clone(), 1.0)["result"]["text"],
            "hi"
        );
        assert_eq!(
            call(&service, &token, "draft.read", draft.clone(), 2.0)["result"]["text"],
            "hi"
        );
        assert_eq!(
            call(&service, &token, "draft.clear", draft.clone(), 2.0)["ok"],
            true
        );
        assert_eq!(
            call(&service, &token, "draft.read", draft, 2.0)["result"],
            Value::Null
        );
        let bad = call(
            &service,
            &token,
            "draft.read",
            json!({"kind": "x", "conversationId": "c"}),
            2.0,
        );
        assert_eq!(bad["error"]["kind"], "invalid");
        let dm = call(
            &service,
            &token,
            "draft.write",
            json!({"kind": "dm", "conversationId": "d", "text": "x", "attachmentPending": true}),
            2.0,
        );
        assert_eq!(dm["result"]["attachmentPending"], true);
        call(
            &service,
            &token,
            "draft.write",
            json!({"kind": "gdm", "conversationId": "g", "text": "x"}),
            2.0,
        );
        let page = json!({"channelId": "c1", "messages": [{"_id": "m1", "channelId": "c1", "content": "a", "createdAt": "2026-01-01T00:00:00.000Z"}]});
        assert_eq!(
            call(&service, &token, "history.replace", page, 3.0)["ok"],
            true
        );
        let changed = call(
            &service,
            &token,
            "socket.inbound",
            json!({"event": "message:deleted", "payload": {"id": "m1"}, "openChannel": "c1"}),
            4.0,
        );
        assert_eq!(changed["result"]["historyChanged"], true);
        let history = call(
            &service,
            &token,
            "history.read",
            json!({"channelId": "c1"}),
            5.0,
        );
        assert_eq!(history["result"]["tombstones"][0]["id"], "m1");
        assert_eq!(
            call(
                &service,
                &token,
                "history.replace",
                json!({"channelId": "c1"}),
                5.0
            )["error"]["message"],
            "messages must be an array"
        );
        assert_eq!(
            call(&service, &token, "outbox.read", json!({}), 5.0)["result"],
            json!([])
        );
        assert_eq!(
            call(
                &service,
                &token,
                "op.queue",
                json!({"kind": "delete", "channelId": 5, "messageId": "m"}),
                5.0
            )["error"]["message"],
            "channelId must be a string"
        );

        // A second account retires the first session's operation owner.
        let first = service.session().unwrap();
        service
            .open_session(Arc::new(memory_store("u2").0))
            .unwrap();
        assert!(first.operations().is_closed());
        assert_eq!(first.user_id(), "u1");
        assert_eq!(
            call(&service, &token, "session.status", json!({}), 6.0)["result"]["userId"],
            "u2"
        );
        assert_eq!(
            call(&service, &token, "session.close", json!({}), 6.0)["ok"],
            true
        );
        assert_eq!(
            call(&service, &token, "session.status", json!({}), 6.0)["error"]["kind"],
            "erased"
        );
        assert_eq!(
            call(&service, &token, "session.erase", json!({}), 6.0)["error"]["kind"],
            "erased"
        );
        let (store, backend, _) = memory_store("u3");
        let session = service.open_session(Arc::new(store)).unwrap();
        assert_eq!(session.user_id(), "u3");
        call(
            &service,
            &token,
            "draft.write",
            json!({"kind": "dm", "conversationId": "d", "text": "x"}),
            7.0,
        );
        assert!(!backend.snapshot().is_empty());
        assert_eq!(
            call(&service, &token, "session.erase", json!({}), 8.0)["ok"],
            true
        );
        assert!(backend.snapshot().is_empty(), "erase wipes the account");
        assert!(session.operations().is_closed());
    }

    #[test]
    fn effect_values_name_every_effect() {
        let effects = [
            InboundEffect::FailSend {
                key: "k".into(),
                code: None,
            },
            InboundEffect::RejectSend {
                key: "k".into(),
                refusal: SendRefusal::Rate,
                amount: f64::NAN,
            },
            InboundEffect::RejectSend {
                key: "k".into(),
                refusal: SendRefusal::Slowmode,
                amount: 1.0,
            },
            InboundEffect::RejectSend {
                key: "k".into(),
                refusal: SendRefusal::Duplicate,
                amount: 1.0,
            },
            InboundEffect::RejectSend {
                key: "k".into(),
                refusal: SendRefusal::Timeout,
                amount: 1.0,
            },
            InboundEffect::ResolveOperation { op_id: "o".into() },
            InboundEffect::RejectOperation {
                op_id: "o".into(),
                code: "c".into(),
            },
            InboundEffect::AppendHistory {
                channel_id: "c".into(),
                message: json!({}),
            },
            InboundEffect::UpdateHistory { message: json!({}) },
            InboundEffect::TombstoneHistory {
                message_id: "m".into(),
            },
            InboundEffect::SpamWarning,
        ];
        for effect in &effects {
            assert!(effect_value(effect)["effect"].is_string());
        }
        assert_eq!(effect_value(&effects[1])["amount"], Value::Null);
        for kind in [
            ErrorKind::Decrypt,
            ErrorKind::Corruption,
            ErrorKind::Conflict,
            ErrorKind::NotFound,
            ErrorKind::Backend,
        ] {
            assert!(!kind_name(kind).is_empty());
        }
    }
}
