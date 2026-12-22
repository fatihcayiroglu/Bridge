//! End-to-end encrypted input between the controller and the host.
//!
//! Input crosses the media server, which must not be able to read, forge, replay or redirect it.
//!
//! Key exchange, relayed by the (untrusted) signaling server:
//! 1. the viewer's request carries a *commitment*, SHA-256 of its fresh X25519 key;
//! 2. the host approves and sends its own fresh key with the grant;
//! 3. only then does the viewer reveal its key, which the host checks against the commitment.
//!
//! Both ends mix the two keys, both identities and connections, the request, the recorded grant and
//! its expiry into one AES-256-GCM key, and show a six-digit code derived from the same secret.
//! Bridge has no verified identity keys, so the two *people* compare the code (they are in a call).
//! A server that swapped keys had to choose them before seeing the real ones, so it gets a single
//! one-in-a-million guess. Neither end sends or accepts input until its own user confirmed the code.
//!
//! Decrypted input then passes the same host gate as before ([`HostSession`]): consent, foreground
//! target, allowlist, sequence, freshness and rate. Keys live in memory for one grant and are
//! dropped the moment it ends. Nothing here logs, and `Debug` output never shows keys or input.

use std::fmt;

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hkdf::Hkdf;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use x25519_dalek::{EphemeralSecret, PublicKey};
use zeroize::Zeroizing;

use crate::{
    AuthenticatedViewer, ControlRequest, Error, GameInput, GameTarget, Grant, Host,
    HostEnvironment, HostSession, InputDecision, InputDenial, Status,
};

/// The viewer reveals its key automatically, so a slow reveal means someone is holding it back.
/// This also bounds how long a server could delay every packet without the host noticing.
pub const MAX_KEY_DELAY_MS: f64 = 3_000.0;
/// Frames examined per second, genuine or not; the rest are dropped before any cryptography.
pub const MAX_FRAMES_PER_SECOND: usize = 200;
/// Same limit as the media server's data channel.
pub const MAX_FRAME_BYTES: usize = 1024;

const VERSION: u8 = 1;
const HEADER: usize = 9;
const MAX_CLOCK: u64 = 9_007_199_254_740_991;

/// What a session is bound to. A difference in any field gives another key and another code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionBinding {
    pub channel_id: String,
    pub host_user_id: String,
    pub host_socket_id: String,
    pub viewer_user_id: String,
    pub viewer_socket_id: String,
    pub request_id: String,
    pub grant_id: String,
    /// The recorded grant's expiry, as the server reported it to each end.
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum E2eError {
    /// The permission session refused, or the native release failed.
    Session(Error),
    /// Not a valid key or commitment.
    BadKey,
    /// The revealed key is not the one the viewer committed to. The grant has ended.
    CommitmentMismatch,
    /// The key arrived too late, or for another grant. The grant has ended.
    KeyRefused,
    /// Keys are not established, or this user has not confirmed the code.
    NotReady,
    /// The grant expired or was ended.
    Ended,
}

impl fmt::Display for E2eError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Session(e) => e.fmt(f),
            Self::BadKey => f.write_str("Invalid key material"),
            Self::CommitmentMismatch => {
                f.write_str("The controller's key does not match its request")
            }
            Self::KeyRefused => f.write_str("The controller's key was late or for another grant"),
            Self::NotReady => f.write_str("The security code is not confirmed"),
            Self::Ended => f.write_str("Control has ended"),
        }
    }
}

impl std::error::Error for E2eError {}

impl From<Error> for E2eError {
    fn from(e: Error) -> Self {
        Self::Session(e)
    }
}

/// Why a frame was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The permission gate refused the authentic packet.
    Gate(InputDenial),
    /// The host has not confirmed the security code yet.
    Unconfirmed,
    /// Not produced by the approved controller for this grant, or altered.
    Forged,
    /// An authentic frame seen before, or out of order.
    Replayed,
    /// Too many frames.
    Flooded,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Received {
    Input(GameInput),
    Refused(Refusal),
}

fn decode32(text: &str) -> Result<[u8; 32], E2eError> {
    URL_SAFE_NO_PAD
        .decode(text)
        .ok()
        .and_then(|b| b.try_into().ok())
        .ok_or(E2eError::BadKey)
}

fn commitment_of(key: &PublicKey) -> [u8; 32] {
    Sha256::new()
        .chain_update(b"bridge-controller-pass/commit/v1")
        .chain_update(key.as_bytes())
        .finalize()
        .into()
}

struct Keys {
    cipher: Aes256Gcm,
    code: String,
}

fn derive(
    secret: EphemeralSecret,
    theirs: &PublicKey,
    binding: &SessionBinding,
    host_key: &PublicKey,
    viewer_key: &PublicKey,
    viewer_clock_ms: u64,
) -> Result<Keys, E2eError> {
    let shared = secret.diffie_hellman(theirs);
    if !shared.was_contributory() {
        return Err(E2eError::BadKey);
    }
    let mut transcript = Sha256::new();
    transcript.update(b"bridge-controller-pass/session/v1");
    for field in [
        &binding.channel_id,
        &binding.host_user_id,
        &binding.host_socket_id,
        &binding.viewer_user_id,
        &binding.viewer_socket_id,
        &binding.request_id,
        &binding.grant_id,
    ] {
        // Length first, so no two different bindings share a transcript.
        transcript.update((field.len() as u64).to_be_bytes());
        transcript.update(field.as_bytes());
    }
    transcript.update(binding.expires_at_ms.to_be_bytes());
    transcript.update(viewer_clock_ms.to_be_bytes());
    transcript.update(host_key.as_bytes());
    transcript.update(viewer_key.as_bytes());
    let hkdf = Hkdf::<Sha256>::new(Some(&transcript.finalize()), shared.as_bytes());
    let mut key = Zeroizing::new([0u8; 32]);
    let mut code = [0u8; 8];
    hkdf.expand(b"input controller->host aes-256-gcm", key.as_mut())
        .and_then(|()| hkdf.expand(b"security code", &mut code))
        .map_err(|_| E2eError::BadKey)?;
    let code = u64::from_be_bytes(code) % 1_000_000;
    Ok(Keys {
        cipher: Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| E2eError::BadKey)?,
        code: format!("{:03} {:03}", code / 1000, code % 1000),
    })
}

/// The key is used in one direction only and every sequence number once, so nonces never repeat.
fn nonce(sequence: u64) -> Nonce<aes_gcm::aead::consts::U12> {
    let mut n = [0u8; 12];
    n[4..].copy_from_slice(&sequence.to_be_bytes());
    n.into()
}

/// What the viewer sends to the host once it holds the host's key, and shows to its user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reveal {
    pub viewer_key: String,
    pub code: String,
}

/// The controller's end of one request.
pub struct ViewerInput {
    secret: Option<EphemeralSecret>,
    public: PublicKey,
    active: Option<ViewerActive>,
}

struct ViewerActive {
    cipher: Aes256Gcm,
    confirmed: bool,
    sequence: u64,
    ends_at_ms: u64,
}

impl fmt::Debug for ViewerInput {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ViewerInput")
            .field("active", &self.active.is_some())
            .finish_non_exhaustive()
    }
}

impl Default for ViewerInput {
    fn default() -> Self {
        Self::new()
    }
}

impl ViewerInput {
    /// Fresh keys for one request.
    pub fn new() -> Self {
        let secret = EphemeralSecret::random();
        Self {
            public: PublicKey::from(&secret),
            secret: Some(secret),
            active: None,
        }
    }

    /// Goes out with the request.
    pub fn commitment(&self) -> String {
        URL_SAFE_NO_PAD.encode(commitment_of(&self.public))
    }

    /// The host granted control. `clock_ms` is this device's clock now, sent along with the key.
    /// Works once: the key is revealed only after the host's key is fixed.
    pub fn granted(
        &mut self,
        binding: &SessionBinding,
        host_key: &str,
        ttl_ms: u64,
        clock_ms: u64,
    ) -> Result<Reveal, E2eError> {
        let host_key = PublicKey::from(decode32(host_key)?);
        let secret = self.secret.take().ok_or(E2eError::NotReady)?;
        let keys = derive(
            secret,
            &host_key,
            binding,
            &host_key,
            &self.public,
            clock_ms,
        )?;
        self.active = Some(ViewerActive {
            cipher: keys.cipher,
            confirmed: false,
            sequence: 0,
            ends_at_ms: clock_ms.saturating_add(ttl_ms),
        });
        Ok(Reveal {
            viewer_key: URL_SAFE_NO_PAD.encode(self.public.as_bytes()),
            code: keys.code,
        })
    }

    /// This user compared the code with the host's.
    pub fn confirm_code(&mut self) -> Result<(), E2eError> {
        self.active.as_mut().ok_or(E2eError::NotReady)?.confirmed = true;
        Ok(())
    }

    /// Encrypts one input event. Refuses before the code is confirmed and after the grant's end.
    pub fn seal(&mut self, input: &GameInput, clock_ms: u64) -> Result<Vec<u8>, E2eError> {
        let active = self.active.as_mut().ok_or(E2eError::Ended)?;
        if clock_ms >= active.ends_at_ms {
            self.active = None;
            return Err(E2eError::Ended);
        }
        if !active.confirmed {
            return Err(E2eError::NotReady);
        }
        active.sequence += 1;
        let mut frame = Vec::with_capacity(128);
        frame.push(VERSION);
        frame.extend_from_slice(&active.sequence.to_be_bytes());
        let plain = Zeroizing::new(json!({ "t": clock_ms, "input": input }).to_string());
        let sealed = active
            .cipher
            .encrypt(
                &nonce(active.sequence),
                Payload {
                    msg: plain.as_bytes(),
                    aad: &frame,
                },
            )
            .map_err(|_| E2eError::BadKey)?;
        frame.extend_from_slice(&sealed);
        Ok(frame)
    }

    /// The grant ended: forget the key.
    pub fn end(&mut self) {
        self.secret = None;
        self.active = None;
    }
}

struct Asked {
    request_id: String,
    viewer_socket_id: String,
    host_socket_id: String,
    commitment: [u8; 32],
}

struct Exchange {
    asked: Asked,
    secret: Option<EphemeralSecret>,
    public: PublicKey,
    approved_at_ms: f64,
    cipher: Option<Aes256Gcm>,
    confirmed: bool,
    last_sequence: u64,
    /// Host time minus viewer time: an upper bound, tightened by the fastest packet so far.
    clock_offset_ms: f64,
    recent_frames: Vec<f64>,
}

/// The host's end: the permission session plus the keys of its current grant.
pub struct HostInput<H: Host> {
    channel_id: String,
    host_user_id: String,
    session: HostSession<H>,
    asked: Option<Asked>,
    exchange: Option<Exchange>,
}

impl<H: Host> fmt::Debug for HostInput<H> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HostInput")
            .field("status", &self.session.status())
            .field("ready", &self.is_ready())
            .finish_non_exhaustive()
    }
}

impl<H: Host> HostInput<H> {
    /// One shared game in one voice channel, for the signed-in host.
    pub fn new(channel_id: &str, host_user_id: &str, host: H) -> Result<Self, E2eError> {
        Ok(Self {
            session: HostSession::new(channel_id, host_user_id, host)?,
            channel_id: channel_id.to_owned(),
            host_user_id: host_user_id.to_owned(),
            asked: None,
            exchange: None,
        })
    }

    pub fn status(&self) -> Status {
        self.session.status()
    }

    pub fn session(&self) -> &HostSession<H> {
        &self.session
    }

    pub fn host_mut(&mut self) -> &mut H {
        self.session.host_mut()
    }

    /// Whether input can currently be decrypted and accepted.
    pub fn is_ready(&self) -> bool {
        self.status() == Status::Active && self.exchange.as_ref().is_some_and(|x| x.confirmed)
    }

    /// `controlpass:requested`, with the identity the server authenticated.
    pub fn requested(
        &mut self,
        request_id: &str,
        viewer_user_id: &str,
        viewer_socket_id: &str,
        host_socket_id: &str,
        key_commitment: &str,
    ) -> Result<ControlRequest, E2eError> {
        let commitment = decode32(key_commitment)?;
        let viewer = AuthenticatedViewer {
            peer_id: viewer_user_id.to_owned(),
            stream_id: self.channel_id.clone(),
        };
        let request = self.session.request(request_id, &viewer)?;
        self.asked = Some(Asked {
            request_id: request_id.to_owned(),
            viewer_socket_id: viewer_socket_id.to_owned(),
            host_socket_id: host_socket_id.to_owned(),
            commitment,
        });
        Ok(request)
    }

    /// The host's explicit approval. Returns the grant and the host key to send with it.
    pub fn approve(
        &mut self,
        host_id: &str,
        request_id: &str,
        target: &GameTarget,
        ttl_ms: f64,
    ) -> Result<(Grant, String), E2eError> {
        if self
            .asked
            .as_ref()
            .is_none_or(|a| a.request_id != request_id)
        {
            return Err(Error::NoValidPending.into());
        }
        let grant = self.session.approve(host_id, request_id, target, ttl_ms)?;
        let Some(asked) = self.asked.take() else {
            return Err(Error::NoValidPending.into());
        };
        let secret = EphemeralSecret::random();
        let public = PublicKey::from(&secret);
        self.exchange = Some(Exchange {
            asked,
            secret: Some(secret),
            public,
            approved_at_ms: grant.issued_at_ms,
            cipher: None,
            confirmed: false,
            last_sequence: 0,
            clock_offset_ms: 0.0,
            recent_frames: Vec::new(),
        });
        Ok((grant, URL_SAFE_NO_PAD.encode(public.as_bytes())))
    }

    /// `controlpass:key`: the viewer's key, its clock and the recorded expiry. Returns the code to
    /// show. Any mismatch ends the grant: there is no unencrypted or retried path.
    pub fn viewer_key(
        &mut self,
        grant_id: &str,
        viewer_key: &str,
        viewer_clock_ms: u64,
        expires_at_ms: u64,
    ) -> Result<String, E2eError> {
        match self.exchange_keys(grant_id, viewer_key, viewer_clock_ms, expires_at_ms) {
            Ok(code) => Ok(code),
            Err(refused) => {
                self.end_with(|s| s.end_grant())?;
                Err(refused)
            }
        }
    }

    fn exchange_keys(
        &mut self,
        grant_id: &str,
        viewer_key: &str,
        viewer_clock_ms: u64,
        expires_at_ms: u64,
    ) -> Result<String, E2eError> {
        let now = self.session.host().now_ms();
        let (Some(grant), Some(x)) = (self.session.grant(), self.exchange.as_mut()) else {
            return Err(E2eError::Ended);
        };
        let elapsed = now - x.approved_at_ms;
        if grant.id != grant_id
            || !(0.0..=MAX_KEY_DELAY_MS).contains(&elapsed)
            || viewer_clock_ms > MAX_CLOCK
        {
            return Err(E2eError::KeyRefused);
        }
        let theirs = PublicKey::from(decode32(viewer_key)?);
        if commitment_of(&theirs) != x.asked.commitment {
            return Err(E2eError::CommitmentMismatch);
        }
        let secret = x.secret.take().ok_or(E2eError::KeyRefused)?;
        let binding = SessionBinding {
            channel_id: self.channel_id.clone(),
            host_user_id: self.host_user_id.clone(),
            host_socket_id: x.asked.host_socket_id.clone(),
            viewer_user_id: grant.controller_id.clone(),
            viewer_socket_id: x.asked.viewer_socket_id.clone(),
            request_id: x.asked.request_id.clone(),
            grant_id: grant.id.clone(),
            expires_at_ms,
        };
        let keys = derive(
            secret,
            &theirs,
            &binding,
            &x.public,
            &theirs,
            viewer_clock_ms,
        )?;
        x.cipher = Some(keys.cipher);
        x.clock_offset_ms = now - viewer_clock_ms as f64;
        Ok(keys.code)
    }

    /// The host compared the code with the controller's. Input is accepted from here on.
    pub fn confirm_code(&mut self, host_id: &str) -> Result<(), E2eError> {
        self.session.assert_host(host_id)?;
        match self.exchange.as_mut() {
            Some(x) if x.cipher.is_some() => {
                x.confirmed = true;
                Ok(())
            }
            _ => Err(E2eError::NotReady),
        }
    }

    /// One frame from the data channel. The native adapter must still re-check the foreground
    /// process when it injects.
    pub fn receive(
        &mut self,
        frame: &[u8],
        environment: Option<&HostEnvironment>,
    ) -> Result<Received, E2eError> {
        self.sweep()?;
        let now = self.session.host().now_ms();
        let (Some(grant), Some(x)) = (self.session.grant(), self.exchange.as_mut()) else {
            return Ok(Received::Refused(Refusal::Gate(InputDenial::NotActive)));
        };
        x.recent_frames.retain(|t| *t > now - 1_000.0);
        if x.recent_frames.len() >= MAX_FRAMES_PER_SECOND {
            return Ok(Received::Refused(Refusal::Flooded));
        }
        x.recent_frames.push(now);
        let Some(cipher) = x.cipher.as_ref().filter(|_| x.confirmed) else {
            return Ok(Received::Refused(Refusal::Unconfirmed));
        };
        let Some((sequence, sent_ms, input)) = open(cipher, frame) else {
            return Ok(Received::Refused(Refusal::Forged));
        };
        // Used up even if the gate refuses below: a server cannot hold back a frame sent while
        // paused and deliver it after the host resumes.
        if sequence <= x.last_sequence {
            return Ok(Received::Refused(Refusal::Replayed));
        }
        x.last_sequence = sequence;
        // A packet cannot arrive before it was sent, which bounds the clock offset from above.
        x.clock_offset_ms = x.clock_offset_ms.min(now - sent_ms);
        let packet = json!({
            "streamId": self.channel_id, "controllerId": grant.controller_id, "grantId": grant.id,
            "sequence": sequence, "sentAtMs": sent_ms + x.clock_offset_ms, "input": input,
        });
        let viewer = AuthenticatedViewer {
            peer_id: grant.controller_id.clone(),
            stream_id: self.channel_id.clone(),
        };
        let decision = self.end_with(|s| s.authorize_input(&packet, Some(&viewer), environment))?;
        Ok(match decision {
            InputDecision::Accepted(input) => Received::Input(input),
            InputDecision::Denied(reason) => Received::Refused(Refusal::Gate(reason)),
        })
    }

    pub fn reject(&mut self, host_id: &str, request_id: &str) -> Result<(), E2eError> {
        self.end_with(|s| s.reject(host_id, request_id))
    }

    pub fn pause(&mut self, host_id: &str) -> Result<(), E2eError> {
        self.end_with(|s| s.pause(host_id))
    }

    pub fn resume(&mut self, host_id: &str) -> Result<(), E2eError> {
        self.end_with(|s| s.resume(host_id))
    }

    /// Ends control now: the key is gone and held input is released before this returns.
    pub fn revoke(&mut self, host_id: &str) -> Result<(), E2eError> {
        self.end_with(|s| s.revoke(host_id))
    }

    /// Emergency stop (a local hotkey, screen lock, account switch or end of the share). Ends
    /// control and refuses every later request on this session. It needs no network and no
    /// identity check, and control is gone even if the release of held input fails.
    pub fn emergency_stop(&mut self) -> Result<(), E2eError> {
        self.exchange = None;
        self.end_with(HostSession::close)
    }

    /// Ends control on this machine's own account: the game lost the foreground, the stream ended or
    /// injection failed. Unlike [`Self::emergency_stop`], later requests are possible.
    pub fn end_control(&mut self) -> Result<(), E2eError> {
        self.end_with(HostSession::end_grant)
    }

    pub fn viewer_disconnected(&mut self, viewer_user_id: &str) -> Result<(), E2eError> {
        self.end_with(|s| s.on_controller_disconnected(viewer_user_id))
    }

    /// Call this periodically, so a grant ends on time even when nothing arrives.
    pub fn sweep(&mut self) -> Result<(), E2eError> {
        self.end_with(HostSession::sweep)
    }

    /// Runs a session operation, then drops keys whose grant or request is gone, also on failure.
    fn end_with<T>(
        &mut self,
        op: impl FnOnce(&mut HostSession<H>) -> Result<T, Error>,
    ) -> Result<T, E2eError> {
        let result = op(&mut self.session);
        if self.session.grant().is_none() {
            self.exchange = None;
        }
        if self.session.pending().is_none() {
            self.asked = None;
        }
        Ok(result?)
    }
}

/// Sequence, the sender's clock and the still unvalidated input, or `None` if not authentic.
fn open(cipher: &Aes256Gcm, frame: &[u8]) -> Option<(u64, f64, Value)> {
    if frame.len() > MAX_FRAME_BYTES {
        return None;
    }
    let (header, sealed) = frame.split_at_checked(HEADER)?;
    if header[0] != VERSION {
        return None;
    }
    let sequence = u64::from_be_bytes(header[1..].try_into().ok()?);
    let plain = Zeroizing::new(
        cipher
            .decrypt(
                &nonce(sequence),
                Payload {
                    msg: sealed,
                    aad: header,
                },
            )
            .ok()?,
    );
    let mut body: Value = serde_json::from_slice(&plain).ok()?;
    let sent = body["t"].as_u64().filter(|t| *t <= MAX_CLOCK)?;
    Some((sequence, sent as f64, body["input"].take()))
}
