//! Controller Pass host session: the permission and input gate on the host.
//!
//! A line-for-line port of `client/staging/bridge-core/controller-pass/session.ts`.
//! `tests/parity.rs` replays the TypeScript traces in `vectors/session.json`
//! (the 18 contract cases, edge cases and fuzzed operation mixes): every
//! result, error message, status and input release must match.
//!
//! One controller per stream. A viewer may only *request*; the authenticated
//! stream host must explicitly approve, and can pause, resume or revoke at any
//! time. Input is accepted only from the granted controller, for the exact
//! stream and grant, in strictly increasing sequence, fresh in time, within a
//! rate cap, while the approved game process is in the foreground, and only
//! for an allowlist of game keys and bounded mouse input. Every way a grant ends
//! (pause, revoke, expiry, focus loss, process change, disconnect, stream end)
//! synchronously asks the host to release all remotely held input, and the
//! grant is gone even if that release fails.
//!
//! This crate decides; it injects nothing. The native adapter must re-check the
//! foreground process at the instant it injects (the check/use race), and the
//! signaling layer must authenticate the viewer: `AuthenticatedViewer` comes
//! from the authenticated connection, never from a packet.

pub mod e2e;

use std::fmt;

use serde::Serialize;
use serde_json::{Map, Value};

pub const REQUEST_TTL_MS: f64 = 30_000.0;
pub const MAX_GRANT_MS: f64 = 5.0 * 60_000.0;
pub const MIN_GRANT_MS: f64 = 1_000.0;
pub const MAX_PACKET_AGE_MS: f64 = 750.0;
pub const MAX_FUTURE_MS: f64 = 200.0;
pub const MAX_PACKETS_PER_SECOND: usize = 90;
pub const RATE_WINDOW_MS: f64 = 1_000.0;
pub const MAX_MOUSE_STEP: i64 = 150;
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// The game process the host approved, identified by the trusted native host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameTarget {
    /// OS process id; not sufficient on its own (ids are reused).
    pub process_id: i64,
    /// Opaque process creation identity; tells a reused id apart.
    pub process_started: String,
    /// Canonical executable path, determined by the host, never by the viewer.
    pub executable_path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

/// One validated input event. `Debug` hides what was pressed, so a stray log line cannot leak it.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum GameInput {
    Key { code: String, pressed: bool },
    MouseButton { button: MouseButton, pressed: bool },
    MouseMove { dx: i64, dy: i64 },
}

impl fmt::Debug for GameInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("GameInput(redacted)")
    }
}

/// Identity from the authenticated connection, not from the message body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthenticatedViewer {
    pub peer_id: String,
    pub stream_id: String,
}

/// A snapshot taken locally by the OS adapter, never supplied by the viewer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostEnvironment {
    pub stream_live: bool,
    pub foreground_target: Option<GameTarget>,
}

/// Why an input packet was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InputDenial {
    NotActive,
    WrongSession,
    WrongController,
    Replayed,
    Stale,
    RateLimited,
    InvalidInput,
    TargetChanged,
    StreamClosed,
    Paused,
    Expired,
}

impl InputDenial {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotActive => "not_active",
            Self::WrongSession => "wrong_session",
            Self::WrongController => "wrong_controller",
            Self::Replayed => "replayed",
            Self::Stale => "stale",
            Self::RateLimited => "rate_limited",
            Self::InvalidInput => "invalid_input",
            Self::TargetChanged => "target_changed",
            Self::StreamClosed => "stream_closed",
            Self::Paused => "paused",
            Self::Expired => "expired",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputDecision {
    Accepted(GameInput),
    Denied(InputDenial),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlRequest {
    pub id: String,
    pub viewer_id: String,
    pub received_at_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: String,
    pub stream_id: String,
    pub host_id: String,
    pub controller_id: String,
    pub target: GameTarget,
    pub issued_at_ms: f64,
    pub expires_at_ms: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Closed,
    Active,
    Paused,
    Pending,
    Idle,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Closed => "closed",
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Pending => "pending",
            Self::Idle => "idle",
        }
    }
}

/// Errors, with the same messages as the TypeScript session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    InvalidHostIdentity,
    InvalidClock,
    NotAccepting,
    InvalidRequestIdentity,
    WrongStream,
    AlreadyPending,
    NoValidPending,
    InvalidTarget,
    BadLifetime,
    InvalidGrantId,
    NoMatchingRequest,
    NoActiveGrant,
    NoLongerActive,
    NotHost,
    /// The native release of held input failed. The grant has already ended;
    /// this is a critical incident for the caller to surface, never to ignore.
    Release(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidHostIdentity => "Invalid host/stream identity",
            Self::InvalidClock => "Invalid host clock",
            Self::NotAccepting => "Controller pass not accepting requests",
            Self::InvalidRequestIdentity => "Invalid viewer/request identity",
            Self::WrongStream => "Wrong stream or self-control request",
            Self::AlreadyPending => "A request is already pending",
            Self::NoValidPending => "No valid pending control request",
            Self::InvalidTarget => "Invalid trusted target identity",
            Self::BadLifetime => "Grant lifetime outside permitted limits",
            Self::InvalidGrantId => "Invalid grant ID from trusted generator",
            Self::NoMatchingRequest => "No matching control request",
            Self::NoActiveGrant => "No active control grant",
            Self::NoLongerActive => "Control grant is no longer active",
            Self::NotHost => "Only the stream host can approve or revoke",
            Self::Release(message) => message,
        })
    }
}

impl std::error::Error for Error {}

/// What the trusted host provides.
pub trait Host {
    /// Monotonic (or consistently offset) host time in milliseconds.
    fn now_ms(&self) -> f64;
    /// A fresh, unguessable grant id (`[A-Za-z0-9_-]{1,128}`).
    fn new_grant_id(&mut self) -> String;
    /// Synchronously release every remotely held key and button.
    fn release_all_input(&mut self) -> Result<(), String>;
}

/// Keys a controller may press. Deliberately no Ctrl, Alt, Meta, Tab,
/// function keys or anything that reaches the OS or the clipboard.
pub fn is_game_key(code: &str) -> bool {
    match code.as_bytes() {
        [b'K', b'e', b'y', c] => c.is_ascii_uppercase(),
        [b'D', b'i', b'g', b'i', b't', d] => d.is_ascii_digit(),
        _ => matches!(
            code,
            "ArrowUp"
                | "ArrowDown"
                | "ArrowLeft"
                | "ArrowRight"
                | "Space"
                | "ShiftLeft"
                | "ShiftRight"
                | "Enter"
                | "Escape"
                | "Backspace"
        ),
    }
}

/// `^[A-Za-z0-9_-]{1,128}$`
pub fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// JavaScript string length (UTF-16 code units).
fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn valid_target(t: &GameTarget) -> bool {
    t.process_id > 0
        && t.process_id <= MAX_SAFE_INTEGER
        && (1..=128).contains(&js_len(&t.process_started))
        && (1..=4096).contains(&js_len(&t.executable_path))
}

fn same_target(expected: &GameTarget, observed: Option<&GameTarget>) -> bool {
    observed.is_some_and(|o| valid_target(o) && o == expected)
}

/// `Number.isSafeInteger` for a JSON value.
fn safe_integer(v: Option<&Value>) -> Option<i64> {
    let v = v?;
    if let Some(i) = v.as_i64() {
        return (i.abs() <= MAX_SAFE_INTEGER).then_some(i);
    }
    let n = v.as_f64()?;
    // Whole floats such as 2.0 are integers in JavaScript.
    let whole = n.is_finite() && n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0;
    #[allow(clippy::cast_possible_truncation)]
    whole.then_some(n as i64)
}

fn only_keys(obj: &Map<String, Value>, allowed: &[&str]) -> bool {
    obj.keys().all(|k| allowed.contains(&k.as_str()))
}

/// The TypeScript `isGameInput`, returning the validated event.
pub fn parse_game_input(value: &Value) -> Option<GameInput> {
    let obj = value.as_object()?;
    match obj.get("kind")?.as_str()? {
        "key" => {
            let code = obj.get("code")?.as_str()?;
            let pressed = obj.get("pressed")?.as_bool()?;
            (is_game_key(code) && only_keys(obj, &["kind", "code", "pressed"])).then(|| {
                GameInput::Key {
                    code: code.to_owned(),
                    pressed,
                }
            })
        }
        "mouse-button" => {
            let button = match obj.get("button")?.as_str()? {
                "left" => MouseButton::Left,
                "right" => MouseButton::Right,
                "middle" => MouseButton::Middle,
                _ => return None,
            };
            let pressed = obj.get("pressed")?.as_bool()?;
            only_keys(obj, &["kind", "button", "pressed"])
                .then_some(GameInput::MouseButton { button, pressed })
        }
        "mouse-move" => {
            let dx = safe_integer(obj.get("dx"))?;
            let dy = safe_integer(obj.get("dy"))?;
            let bounded = dx.abs() <= MAX_MOUSE_STEP && dy.abs() <= MAX_MOUSE_STEP;
            (bounded && only_keys(obj, &["kind", "dx", "dy"]))
                .then_some(GameInput::MouseMove { dx, dy })
        }
        _ => None,
    }
}

/// One host-controlled stream. A grant never survives a new session, a stream
/// switch, a target change, a disconnect, loss of focus, expiry or a revoke.
#[derive(Debug)]
pub struct HostSession<H: Host> {
    stream_id: String,
    host_id: String,
    host: H,
    pending: Option<ControlRequest>,
    grant: Option<Grant>,
    stopped: bool,
    paused: bool,
    last_sequence: i64,
    recent_packets: Vec<f64>,
}

impl<H: Host> HostSession<H> {
    pub fn new(stream_id: &str, host_id: &str, host: H) -> Result<Self, Error> {
        if !valid_id(stream_id) || !valid_id(host_id) {
            return Err(Error::InvalidHostIdentity);
        }
        Ok(Self {
            stream_id: stream_id.to_owned(),
            host_id: host_id.to_owned(),
            host,
            pending: None,
            grant: None,
            stopped: false,
            paused: false,
            last_sequence: 0,
            recent_packets: Vec::new(),
        })
    }

    pub fn host(&self) -> &H {
        &self.host
    }

    pub fn host_mut(&mut self) -> &mut H {
        &mut self.host
    }

    pub fn status(&self) -> Status {
        if self.stopped {
            Status::Closed
        } else if self.grant.is_some() {
            if self.paused {
                Status::Paused
            } else {
                Status::Active
            }
        } else if self.pending.is_some() {
            Status::Pending
        } else {
            Status::Idle
        }
    }

    pub fn grant(&self) -> Option<&Grant> {
        self.grant.as_ref()
    }

    pub fn pending(&self) -> Option<&ControlRequest> {
        self.pending.as_ref()
    }

    /// Drops expired requests and grants even when the viewer sends nothing;
    /// call it periodically and before authorising.
    pub fn sweep(&mut self) -> Result<(), Error> {
        let now = self.host.now_ms();
        if !now.is_finite() {
            return Err(Error::InvalidClock);
        }
        if self.grant.as_ref().is_some_and(|g| now >= g.expires_at_ms) {
            self.end_grant()?;
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|p| now < p.received_at_ms || now - p.received_at_ms >= REQUEST_TTL_MS)
        {
            self.pending = None;
        }
        Ok(())
    }

    /// An authenticated viewer may request, but never grant, control.
    pub fn request(
        &mut self,
        request_id: &str,
        viewer: &AuthenticatedViewer,
    ) -> Result<ControlRequest, Error> {
        self.sweep()?;
        if self.stopped || self.grant.is_some() {
            return Err(Error::NotAccepting);
        }
        if !valid_id(request_id) || !valid_id(&viewer.peer_id) {
            return Err(Error::InvalidRequestIdentity);
        }
        if viewer.stream_id != self.stream_id || viewer.peer_id == self.host_id {
            return Err(Error::WrongStream);
        }
        let now = self.host.now_ms();
        if !now.is_finite() {
            return Err(Error::InvalidClock);
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|p| now - p.received_at_ms < REQUEST_TTL_MS)
        {
            return Err(Error::AlreadyPending);
        }
        let request = ControlRequest {
            id: request_id.to_owned(),
            viewer_id: viewer.peer_id.clone(),
            received_at_ms: now,
        };
        self.pending = Some(request.clone());
        Ok(request)
    }

    /// Requires an explicit, current action by the authenticated stream host.
    pub fn approve(
        &mut self,
        host_id: &str,
        request_id: &str,
        target: &GameTarget,
        ttl_ms: f64,
    ) -> Result<Grant, Error> {
        self.assert_host(host_id)?;
        let now = self.host.now_ms();
        let pending = match &self.pending {
            Some(p)
                if !self.stopped
                    && self.grant.is_none()
                    && p.id == request_id
                    && now >= p.received_at_ms
                    && now - p.received_at_ms < REQUEST_TTL_MS =>
            {
                p.clone()
            }
            _ => return Err(Error::NoValidPending),
        };
        if !valid_target(target) {
            return Err(Error::InvalidTarget);
        }
        let whole = ttl_ms.is_finite() && ttl_ms.fract() == 0.0;
        if !whole || !(MIN_GRANT_MS..=MAX_GRANT_MS).contains(&ttl_ms) {
            return Err(Error::BadLifetime);
        }
        let id = self.host.new_grant_id();
        if !valid_id(&id) {
            return Err(Error::InvalidGrantId);
        }
        let grant = Grant {
            id,
            stream_id: self.stream_id.clone(),
            host_id: self.host_id.clone(),
            controller_id: pending.viewer_id,
            // An owned copy: the caller cannot later point it at another process.
            target: target.clone(),
            issued_at_ms: now,
            expires_at_ms: now + ttl_ms,
        };
        self.grant = Some(grant.clone());
        self.pending = None;
        self.paused = false;
        self.last_sequence = 0;
        self.recent_packets.clear();
        Ok(grant)
    }

    pub fn reject(&mut self, host_id: &str, request_id: &str) -> Result<(), Error> {
        self.assert_host(host_id)?;
        if self.pending.as_ref().is_none_or(|p| p.id != request_id) {
            return Err(Error::NoMatchingRequest);
        }
        self.pending = None;
        Ok(())
    }

    pub fn pause(&mut self, host_id: &str) -> Result<(), Error> {
        self.assert_host(host_id)?;
        if self.grant.is_none() {
            return Err(Error::NoActiveGrant);
        }
        if !self.paused {
            self.paused = true;
            self.release()?;
        }
        Ok(())
    }

    pub fn resume(&mut self, host_id: &str) -> Result<(), Error> {
        self.assert_host(host_id)?;
        let now = self.host.now_ms();
        if self.grant.as_ref().is_none_or(|g| now >= g.expires_at_ms) {
            self.end_grant()?;
            return Err(Error::NoLongerActive);
        }
        self.paused = false;
        Ok(())
    }

    pub fn revoke(&mut self, host_id: &str) -> Result<(), Error> {
        self.assert_host(host_id)?;
        self.pending = None;
        self.end_grant()
    }

    /// Local event from the host's transport; a viewer cannot trigger it.
    pub fn on_controller_disconnected(&mut self, peer_id: &str) -> Result<(), Error> {
        if self
            .grant
            .as_ref()
            .is_some_and(|g| g.controller_id == peer_id)
        {
            self.end_grant()?;
        }
        if self
            .pending
            .as_ref()
            .is_some_and(|p| p.viewer_id == peer_id)
        {
            self.pending = None;
        }
        Ok(())
    }

    /// Local event: the stream stopped, the screen locked or the account changed.
    pub fn close(&mut self) -> Result<(), Error> {
        self.stopped = true;
        self.pending = None;
        self.end_grant()
    }

    /// The host-side gate for one untrusted packet (parsed JSON). The native
    /// adapter must still re-check the foreground process when it injects.
    pub fn authorize_input(
        &mut self,
        packet: &Value,
        viewer: Option<&AuthenticatedViewer>,
        environment: Option<&HostEnvironment>,
    ) -> Result<InputDecision, Error> {
        use InputDecision::Denied;
        let Some(grant) = self.grant.clone().filter(|_| !self.stopped) else {
            return Ok(Denied(InputDenial::NotActive));
        };
        let now = self.host.now_ms();
        if now >= grant.expires_at_ms || now < grant.issued_at_ms {
            self.end_grant()?;
            return Ok(Denied(InputDenial::Expired));
        }
        let Some(environment) = environment.filter(|e| e.stream_live) else {
            self.close()?;
            return Ok(Denied(InputDenial::StreamClosed));
        };
        if !same_target(&grant.target, environment.foreground_target.as_ref()) {
            self.end_grant()?;
            return Ok(Denied(InputDenial::TargetChanged));
        }
        if self.paused {
            return Ok(Denied(InputDenial::Paused));
        }
        let Some(packet) = packet.as_object() else {
            return Ok(Denied(InputDenial::InvalidInput));
        };
        let field_is =
            |key: &str, expected: &str| packet.get(key).and_then(Value::as_str) == Some(expected);
        let Some(viewer) = viewer
            .filter(|v| field_is("streamId", &grant.stream_id) && v.stream_id == grant.stream_id)
        else {
            return Ok(Denied(InputDenial::WrongSession));
        };
        if !field_is("controllerId", &grant.controller_id)
            || viewer.peer_id != grant.controller_id
            || !field_is("grantId", &grant.id)
        {
            return Ok(Denied(InputDenial::WrongController));
        }
        let Some(sequence) =
            safe_integer(packet.get("sequence")).filter(|s| *s > self.last_sequence)
        else {
            return Ok(Denied(InputDenial::Replayed));
        };
        let fresh = packet
            .get("sentAtMs")
            .and_then(Value::as_f64)
            .is_some_and(|t| t >= now - MAX_PACKET_AGE_MS && t <= now + MAX_FUTURE_MS);
        if !fresh {
            return Ok(Denied(InputDenial::Stale));
        }
        // Even a refused authenticated packet uses up its sequence number.
        self.last_sequence = sequence;
        let Some(input) = packet.get("input").and_then(parse_game_input) else {
            return Ok(Denied(InputDenial::InvalidInput));
        };
        self.recent_packets.retain(|t| *t > now - RATE_WINDOW_MS);
        if self.recent_packets.len() >= MAX_PACKETS_PER_SECOND {
            return Ok(Denied(InputDenial::RateLimited));
        }
        self.recent_packets.push(now);
        Ok(InputDecision::Accepted(input))
    }

    fn assert_host(&self, host_id: &str) -> Result<(), Error> {
        if host_id == self.host_id {
            Ok(())
        } else {
            Err(Error::NotHost)
        }
    }

    fn release(&mut self) -> Result<(), Error> {
        self.host.release_all_input().map_err(Error::Release)
    }

    /// Ends the grant first, then releases: fails closed even if the release fails.
    fn end_grant(&mut self) -> Result<(), Error> {
        if self.grant.take().is_none() {
            return Ok(());
        }
        self.paused = false;
        self.last_sequence = 0;
        self.recent_packets.clear();
        self.release()
    }
}
