//! Sidecar transport: `bridge-core` behind a private local endpoint with an
//! authenticated, bounded framing (`BRIDGE-IPC/2`). The endpoint is a Unix
//! socket on Unix and a named pipe on Windows. The framing, handshake, bounds
//! and connection cap are identical on both, through [`IpcStream`].
//!
//! Trust boundary (see RUST-SHARED-SERVICES.md, "Electron integration"):
//! - Only the Electron main process spawns the sidecar and talks to it. The
//!   renderer never sees the endpoint name or the token.
//! - The launch secret (capability token, account, database, key) arrives on
//!   **stdin** as one JSON line, never in argv or the environment, which other
//!   local processes can read from `/proc`.
//! - Unix: the socket lives in a fresh `0700` directory and is itself `0600`.
//! - Windows: the pipe is `\\.\pipe\bridge-core-<64 random hex>`. Every instance
//!   carries an owner-only DACL that names the user's SID (`win_cred_local::pipe`).
//!   The first instance uses `FILE_FLAG_FIRST_PIPE_INSTANCE`, so a pipe someone
//!   created in advance makes startup fail. Remote clients are rejected. A server
//!   squatting on the name still fails the handshake proof, and the client opens
//!   the pipe at the default `SECURITY_IDENTIFICATION` level, so such a server
//!   cannot impersonate it.
//! - Every connection starts with a handshake that proves both ends hold the
//!   capability token without sending it, and derives two per-connection
//!   HMAC-SHA256 keys (one per direction). Every later frame carries a
//!   sequence number and a tag over it, so a frame that is forged, altered,
//!   replayed, reordered, truncated or reflected back closes the connection
//!   before its body reaches the service. The JSON envelope still carries
//!   the token, which `CoreService::handle_request` checks in constant time.
//! - Bounds: a length over the limit closes the connection before any
//!   allocation; the handshake, each frame (from its first byte) and the idle
//!   gap between frames have deadlines, so a peer dribbling bytes cannot hold
//!   a connection slot; concurrent connections are capped.
//! - Frame bodies (which carry drafts and messages) and the derived keys are
//!   zeroized when dropped.
//! - When the parent's end of stdin closes, the sidecar exits: it cannot
//!   outlive the app that launched it.
//!
//! Wire format (all integers big-endian):
//! ```text
//! raw frame   = u32 length ‖ payload[length]
//! hello (c→s) = raw("BRIDGE-IPC/2" ‖ client_nonce[32])
//! reply (s→c) = raw(server_nonce[32] ‖ proof[32])
//! data        = raw(u64 seq ‖ body ‖ tag[32]),  tag = HMAC(dir_key, seq ‖ body)
//! derive(label, cn, sn) = HMAC-SHA256(token, label ‖ 0x00 ‖ u32 32 ‖ cn ‖ u32 32 ‖ sn)
//! proof = derive("bridge-ipc/2 server-proof"); dir_key = derive("bridge-ipc/2 c2s" | "… s2c")
//! ```
//! Requests carry seq 1, 2, 3…; each response repeats its request's seq.
//!
//! All business logic stays in `bridge_core::service`; this crate only moves
//! bytes.

#![cfg(any(unix, windows))]

use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(unix)]
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(unix)]
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bridge_core::crypto::{constant_time_eq, hmac_sha256};
use bridge_core::service::{CapabilityToken, CoreService, MAX_REQUEST_BYTES, random_nonce};
use zeroize::Zeroizing;

/// Protocol identifier sent first by the client.
pub const PROTOCOL: &[u8; 12] = b"BRIDGE-IPC/2";
pub const NONCE_BYTES: usize = 32;
pub const TAG_BYTES: usize = 32;
const SEQ_BYTES: usize = 8;
const HELLO_BYTES: usize = PROTOCOL.len() + NONCE_BYTES;
const REPLY_BYTES: usize = NONCE_BYTES + TAG_BYTES;
/// Largest response body accepted by [`Client`].
pub const MAX_RESPONSE_BYTES: usize = 16 * MAX_REQUEST_BYTES;
/// Concurrent connections served; more are closed immediately.
pub const MAX_CONNECTIONS: usize = 4;

/// Time bounds of one connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// From accept to a complete hello.
    pub handshake: Duration,
    /// From a frame's first byte to its last.
    pub frame: Duration,
    /// Between the end of one exchange and the next frame's first byte.
    pub idle: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            handshake: Duration::from_secs(5),
            frame: Duration::from_secs(10),
            idle: Duration::from_secs(30),
        }
    }
}

/// Wall-clock milliseconds, like `Date.now()`.
pub fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

/// The Windows pipe name for `nonce`: `\\.\pipe\bridge-core-<hex>`.
pub fn pipe_name(nonce: &[u8; NONCE_BYTES]) -> String {
    let hex: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(r"\\.\pipe\bridge-core-{hex}")
}

/// Create `dir` (0700, must not exist yet) and bind `dir/core.sock` (0600).
#[cfg(unix)]
pub fn bind_private(dir: &Path) -> io::Result<(UnixListener, PathBuf)> {
    std::fs::DirBuilder::new().mode(0o700).create(dir)?;
    let path = dir.join("core.sock");
    let listener = UnixListener::bind(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    Ok((listener, path))
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// A byte stream whose next read can be bounded in time.
pub trait TimedRead: Read {
    /// Make the next `read` fail with `TimedOut`/`WouldBlock` after `timeout`.
    fn bound_next_read(&mut self, timeout: Duration) -> io::Result<()>;
}

/// A connected IPC transport: bounded reads, plus a bound on every write so
/// a peer that stops reading cannot block the server forever. The framing
/// and handshake are the same on every transport; only this trait differs.
pub trait IpcStream: TimedRead + Write {
    /// Make every later `write` fail after at most `timeout`.
    fn bound_writes(&mut self, timeout: Duration) -> io::Result<()>;
}

#[cfg(unix)]
impl TimedRead for UnixStream {
    fn bound_next_read(&mut self, timeout: Duration) -> io::Result<()> {
        match self.set_read_timeout(Some(timeout)) {
            // macOS refuses options on a socket whose peer has closed (EINVAL), although what the
            // peer sent before is still there. Such a read needs no bound: it has bytes or ends.
            #[cfg(target_os = "macos")]
            Err(error) if error.raw_os_error() == Some(22) => Ok(()),
            done => done,
        }
    }
}

#[cfg(unix)]
impl IpcStream for UnixStream {
    fn bound_writes(&mut self, timeout: Duration) -> io::Result<()> {
        self.set_write_timeout(Some(timeout))
    }
}

/// The cap on concurrently served connections, shared by every transport.
#[derive(Debug, Clone, Default)]
pub struct ConnectionSlots(Arc<AtomicUsize>);

/// One held slot; released when dropped (also when its thread panics).
#[derive(Debug)]
pub struct Slot(Arc<AtomicUsize>);

impl ConnectionSlots {
    /// A slot, or `None` when [`MAX_CONNECTIONS`] are already held.
    pub fn try_acquire(&self) -> Option<Slot> {
        if self.0.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            self.0.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some(Slot(self.0.clone()))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Fill `buffer` before `deadline`, however the peer splits its writes. A
/// per-read timeout alone would let a peer dribbling one byte at a time hold
/// the connection forever.
fn read_until(stream: &mut impl TimedRead, buffer: &mut [u8], deadline: Instant) -> io::Result<()> {
    let mut filled = 0;
    while filled < buffer.len() {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "IPC deadline passed",
            ));
        }
        stream.bound_next_read(remaining)?;
        match stream.read(&mut buffer[filled..]) {
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(read) => filled += read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// Read one raw frame of at most `max` bytes. The first byte must arrive
/// before `start_by`; the rest within `frame` of it. `Ok(None)` is a clean
/// end of stream between frames.
fn read_raw(
    stream: &mut impl TimedRead,
    max: usize,
    start_by: Instant,
    frame: Duration,
) -> io::Result<Option<Zeroizing<Vec<u8>>>> {
    let mut length = [0u8; 4];
    match read_until(stream, &mut length[..1], start_by) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let deadline = Instant::now() + frame;
    read_until(stream, &mut length[1..], deadline)?;
    let length = u32::from_be_bytes(length) as usize;
    if length > max {
        return Err(invalid("IPC frame exceeds its size bound"));
    }
    let mut body = Zeroizing::new(vec![0u8; length]);
    read_until(stream, &mut body, deadline)?;
    Ok(Some(body))
}

fn write_raw(stream: &mut impl Write, payload: &[u8]) -> io::Result<()> {
    let length = u32::try_from(payload.len()).map_err(|_| invalid("IPC frame too large"))?;
    let mut frame = Zeroizing::new(Vec::with_capacity(4 + payload.len()));
    frame.extend_from_slice(&length.to_be_bytes());
    frame.extend_from_slice(payload);
    stream.write_all(&frame)?;
    stream.flush()
}

/// Per-connection keys, one per direction.
struct Keys {
    c2s: Zeroizing<[u8; 32]>,
    s2c: Zeroizing<[u8; 32]>,
}

fn derive(token: &CapabilityToken, label: &str, cn: &[u8], sn: &[u8]) -> Zeroizing<[u8; 32]> {
    token.derive_key(label.as_bytes(), &[cn, sn])
}

fn keys(token: &CapabilityToken, cn: &[u8], sn: &[u8]) -> Keys {
    Keys {
        c2s: derive(token, "bridge-ipc/2 c2s", cn, sn),
        s2c: derive(token, "bridge-ipc/2 s2c", cn, sn),
    }
}

fn mac(key: &[u8; 32], header: &[u8], body: &[u8]) -> [u8; TAG_BYTES] {
    hmac_sha256(key, &[header, body])
}

/// `seq ‖ body ‖ tag`.
fn seal(key: &[u8; 32], seq: u64, body: &[u8]) -> Zeroizing<Vec<u8>> {
    let tag = mac(key, &seq.to_be_bytes(), body);
    let mut payload = Zeroizing::new(Vec::with_capacity(SEQ_BYTES + body.len() + TAG_BYTES));
    payload.extend_from_slice(&seq.to_be_bytes());
    payload.extend_from_slice(body);
    payload.extend_from_slice(&tag);
    payload
}

/// Verify a sealed payload for exactly `seq`; return its body.
fn open<'a>(key: &[u8; 32], seq: u64, payload: &'a [u8]) -> io::Result<&'a [u8]> {
    if payload.len() < SEQ_BYTES + TAG_BYTES {
        return Err(invalid("IPC frame is too short"));
    }
    let (header, rest) = payload.split_at(SEQ_BYTES);
    let (body, tag) = rest.split_at(rest.len() - TAG_BYTES);
    // The tag (checked in constant time) covers the header, so a genuine
    // frame can only fail the sequence check when it is replayed,
    // reordered or reflected from the other direction's numbering.
    if !constant_time_eq(&mac(key, header, body), tag) {
        return Err(invalid("IPC frame authentication failed"));
    }
    if header != seq.to_be_bytes() {
        return Err(invalid("IPC frame is out of sequence"));
    }
    Ok(body)
}

/// Server side of the handshake.
fn accept_handshake(
    stream: &mut impl IpcStream,
    token: &CapabilityToken,
    limits: Limits,
) -> io::Result<Keys> {
    let start_by = Instant::now() + limits.handshake;
    let hello = read_raw(stream, HELLO_BYTES, start_by, limits.handshake)?
        .ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))?;
    if hello.len() != HELLO_BYTES || &hello[..PROTOCOL.len()] != PROTOCOL {
        return Err(invalid("unsupported IPC protocol"));
    }
    let client_nonce = &hello[PROTOCOL.len()..];
    let server_nonce = random_nonce();
    let proof = derive(
        token,
        "bridge-ipc/2 server-proof",
        client_nonce,
        &server_nonce,
    );
    let mut reply = Zeroizing::new(Vec::with_capacity(REPLY_BYTES));
    reply.extend_from_slice(&server_nonce);
    reply.extend_from_slice(proof.as_ref());
    write_raw(stream, &reply)?;
    Ok(keys(token, client_nonce, &server_nonce))
}

/// Serve one connection until it closes, fails authentication or a bound.
pub fn serve_connection(
    service: &CoreService,
    mut stream: impl IpcStream,
    limits: Limits,
) -> io::Result<()> {
    stream.bound_writes(limits.frame)?;
    let keys = accept_handshake(&mut stream, service.token(), limits)?;
    let mut seq: u64 = 1;
    loop {
        let start_by = Instant::now() + limits.idle;
        let max = SEQ_BYTES + MAX_REQUEST_BYTES + TAG_BYTES;
        let Some(frame) = read_raw(&mut stream, max, start_by, limits.frame)? else {
            return Ok(());
        };
        let request = open(&keys.c2s, seq, &frame)?;
        let response = Zeroizing::new(service.handle_request(request, now_ms()));
        write_raw(&mut stream, &seal(&keys.s2c, seq, &response))?;
        // 2^64 exchanges cannot happen on one connection.
        seq += 1;
    }
}

/// Accept connections forever (or until the listener fails).
#[cfg(unix)]
pub fn serve(listener: UnixListener, service: Arc<CoreService>, limits: Limits) -> io::Result<()> {
    let slots = ConnectionSlots::default();
    for stream in listener.incoming() {
        let stream = stream?;
        // Over the cap, the stream is dropped (closed) unanswered.
        let Some(slot) = slots.try_acquire() else {
            continue;
        };
        let service = service.clone();
        thread::spawn(move || {
            let _slot = slot;
            let _ = serve_connection(&service, stream, limits);
        });
    }
    Ok(())
}

/// The trusted host's end of a connection (the Electron main process
/// implements the same steps with `node:crypto`).
#[cfg(unix)]
pub type DefaultStream = UnixStream;
#[cfg(windows)]
pub type DefaultStream = pipe::PipeStream;

pub struct Client<S = DefaultStream> {
    stream: S,
    keys: Keys,
    seq: u64,
    limits: Limits,
}

impl<S> std::fmt::Debug for Client<S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client")
            .field("seq", &self.seq)
            .finish_non_exhaustive()
    }
}

#[cfg(unix)]
impl Client {
    /// Connect to the socket at `path`, then [`Client::handshake`].
    pub fn connect(path: &Path, token: &CapabilityToken, limits: Limits) -> io::Result<Self> {
        Self::handshake(UnixStream::connect(path)?, token, limits)
    }
}

impl<S: IpcStream> Client<S> {
    /// Authenticate the server over an already connected `stream`: a peer
    /// that cannot prove it holds `token` is refused with `PermissionDenied`.
    pub fn handshake(mut stream: S, token: &CapabilityToken, limits: Limits) -> io::Result<Self> {
        stream.bound_writes(limits.frame)?;
        let client_nonce = random_nonce();
        let mut hello = Vec::with_capacity(HELLO_BYTES);
        hello.extend_from_slice(PROTOCOL);
        hello.extend_from_slice(&client_nonce);
        write_raw(&mut stream, &hello)?;
        let start_by = Instant::now() + limits.handshake;
        let reply = read_raw(&mut stream, REPLY_BYTES, start_by, limits.handshake)?
            .ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))?;
        if reply.len() != REPLY_BYTES {
            return Err(invalid("IPC handshake reply has the wrong size"));
        }
        let (server_nonce, proof) = reply.split_at(NONCE_BYTES);
        let expected = derive(
            token,
            "bridge-ipc/2 server-proof",
            &client_nonce,
            server_nonce,
        );
        if !constant_time_eq(expected.as_ref(), proof) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "IPC server failed authentication",
            ));
        }
        Ok(Self {
            keys: keys(token, &client_nonce, server_nonce),
            stream,
            seq: 0,
            limits,
        })
    }

    /// Send one request body and return the authenticated response body.
    pub fn call(&mut self, request: &[u8]) -> io::Result<Zeroizing<Vec<u8>>> {
        if request.len() > MAX_REQUEST_BYTES {
            return Err(invalid("IPC request exceeds MAX_REQUEST_BYTES"));
        }
        self.seq += 1;
        write_raw(&mut self.stream, &seal(&self.keys.c2s, self.seq, request))?;
        let start_by = Instant::now() + self.limits.idle;
        let max = SEQ_BYTES + MAX_RESPONSE_BYTES + TAG_BYTES;
        let frame = read_raw(&mut self.stream, max, start_by, self.limits.frame)?
            .ok_or_else(|| io::Error::from(io::ErrorKind::UnexpectedEof))?;
        Ok(Zeroizing::new(
            open(&self.keys.s2c, self.seq, &frame)?.to_vec(),
        ))
    }
}

/// The Windows named-pipe transport. Tokio's named pipes are driven from
/// blocking connection threads through [`tokio::runtime::Runtime::block_on`],
/// with every read and write under a [`tokio::time::timeout`], so the
/// synchronous framing and its deadlines are the same as on Unix. No unsafe
/// code here: owner-only pipe creation is `win_cred_local::pipe`.
#[cfg(windows)]
pub mod pipe {
    use std::future::Future;
    use std::io::{self, Read, Write};
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

    use bridge_core::service::{CapabilityToken, CoreService, random_nonce};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::{
        ClientOptions, NamedPipeClient, NamedPipeServer, PipeMode, ServerOptions,
    };
    use tokio::runtime::Runtime;

    use super::{
        Client, ConnectionSlots, IpcStream, Limits, TimedRead, pipe_name, serve_connection,
    };

    fn runtime() -> io::Result<Arc<Runtime>> {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_io()
            .enable_time()
            .build()
            .map(Arc::new)
    }

    fn options(first: bool) -> ServerOptions {
        let mut options = ServerOptions::new();
        options
            .first_pipe_instance(first)
            .reject_remote_clients(true)
            .pipe_mode(PipeMode::Byte);
        options
    }

    enum End {
        Server(NamedPipeServer),
        Client(NamedPipeClient),
    }

    /// One connected pipe end with the same deadline semantics as a socket.
    pub struct PipeStream {
        runtime: Arc<Runtime>,
        end: End,
        read_bound: Option<Duration>,
        write_bound: Option<Duration>,
    }

    impl std::fmt::Debug for PipeStream {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("PipeStream")
                .field("read_bound", &self.read_bound)
                .field("write_bound", &self.write_bound)
                .finish_non_exhaustive()
        }
    }

    fn bounded<T>(
        runtime: &Runtime,
        bound: Option<Duration>,
        io: impl Future<Output = io::Result<T>>,
    ) -> io::Result<T> {
        runtime.block_on(async move {
            match bound {
                Some(limit) => tokio::time::timeout(limit, io).await.map_err(|_| {
                    io::Error::new(io::ErrorKind::TimedOut, "IPC pipe deadline passed")
                })?,
                None => io.await,
            }
        })
    }

    impl PipeStream {
        fn new(runtime: Arc<Runtime>, end: End) -> Self {
            Self {
                runtime,
                end,
                read_bound: None,
                write_bound: None,
            }
        }
    }

    impl Read for PipeStream {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let Self {
                runtime,
                end,
                read_bound,
                ..
            } = self;
            match end {
                End::Server(pipe) => bounded(runtime, *read_bound, pipe.read(buffer)),
                End::Client(pipe) => bounded(runtime, *read_bound, pipe.read(buffer)),
            }
        }
    }

    impl Write for PipeStream {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            let Self {
                runtime,
                end,
                write_bound,
                ..
            } = self;
            match end {
                End::Server(pipe) => bounded(runtime, *write_bound, pipe.write(bytes)),
                End::Client(pipe) => bounded(runtime, *write_bound, pipe.write(bytes)),
            }
        }

        fn flush(&mut self) -> io::Result<()> {
            let Self {
                runtime,
                end,
                write_bound,
                ..
            } = self;
            match end {
                End::Server(pipe) => bounded(runtime, *write_bound, pipe.flush()),
                End::Client(pipe) => bounded(runtime, *write_bound, pipe.flush()),
            }
        }
    }

    impl TimedRead for PipeStream {
        fn bound_next_read(&mut self, timeout: Duration) -> io::Result<()> {
            self.read_bound = Some(timeout);
            Ok(())
        }
    }

    impl IpcStream for PipeStream {
        fn bound_writes(&mut self, timeout: Duration) -> io::Result<()> {
            self.write_bound = Some(timeout);
            Ok(())
        }
    }

    /// A private pipe name with one instance waiting for the next client.
    pub struct PipeListener {
        runtime: Arc<Runtime>,
        name: String,
        next: NamedPipeServer,
    }

    impl std::fmt::Debug for PipeListener {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("PipeListener")
                .field("name", &self.name)
                .finish_non_exhaustive()
        }
    }

    fn create(runtime: &Runtime, name: &str, first: bool) -> io::Result<NamedPipeServer> {
        let _context = runtime.enter();
        win_cred_local::pipe::create_owner_only(&options(first), name)
    }

    /// Create a fresh, owner-only pipe with a random name. Fails if the name
    /// already exists or the user SID cannot be read: no default DACL.
    pub fn bind_pipe() -> io::Result<PipeListener> {
        let runtime = runtime()?;
        let name = pipe_name(&random_nonce());
        let next = create(&runtime, &name, true)?;
        Ok(PipeListener {
            runtime,
            name,
            next,
        })
    }

    impl PipeListener {
        /// The `\\.\pipe\…` name a client opens.
        pub fn name(&self) -> &str {
            &self.name
        }

        /// Wait for a client. `Ok(None)` when it vanished before the connect
        /// completed; the instance is replaced either way.
        pub fn accept(&mut self) -> io::Result<Option<PipeStream>> {
            let connected = self.runtime.block_on(self.next.connect());
            let fresh = create(&self.runtime, &self.name, false)?;
            let instance = std::mem::replace(&mut self.next, fresh);
            Ok(connected
                .ok()
                .map(|()| PipeStream::new(self.runtime.clone(), End::Server(instance))))
        }
    }

    /// Accept pipe clients forever (or until a new instance cannot be created).
    pub fn serve_pipe(
        mut listener: PipeListener,
        service: Arc<CoreService>,
        limits: Limits,
    ) -> io::Result<()> {
        let slots = ConnectionSlots::default();
        loop {
            let Some(stream) = listener.accept()? else {
                continue;
            };
            // Over the cap, the instance is dropped (disconnected) unanswered.
            let Some(slot) = slots.try_acquire() else {
                continue;
            };
            let service = service.clone();
            thread::spawn(move || {
                let _slot = slot;
                let _ = serve_connection(&service, stream, limits);
            });
        }
    }

    impl Client<PipeStream> {
        /// Open the pipe `name`, then [`Client::handshake`].
        pub fn connect_pipe(
            name: &str,
            token: &CapabilityToken,
            limits: Limits,
        ) -> io::Result<Self> {
            let runtime = runtime()?;
            let pipe = {
                let _context = runtime.enter();
                ClientOptions::new().pipe_mode(PipeMode::Byte).open(name)?
            };
            Self::handshake(PipeStream::new(runtime, End::Client(pipe)), token, limits)
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use bridge_core::store::{
        EncryptedLocalStore, MemoryErasureRegistry, MemoryKeyProvider, MemoryRecordBackend,
    };
    use serde_json::{Value, json};
    use std::os::unix::fs::MetadataExt;

    const FAST: Limits = Limits {
        handshake: Duration::from_millis(300),
        frame: Duration::from_millis(300),
        idle: Duration::from_millis(600),
    };

    struct Running {
        _root: tempfile::TempDir,
        path: PathBuf,
        token: CapabilityToken,
    }

    fn running(limits: Limits) -> Running {
        let root = tempfile::tempdir().unwrap();
        let (listener, path) = bind_private(&root.path().join("run")).unwrap();
        let token = CapabilityToken::generate();
        let service = Arc::new(CoreService::new(token.clone()));
        let store = EncryptedLocalStore::with_key_provider(
            "u1",
            Arc::new(MemoryRecordBackend::new()),
            Arc::new(MemoryKeyProvider::new()),
            Arc::new(MemoryErasureRegistry::new()),
        )
        .unwrap();
        service.open_session(Arc::new(store)).unwrap();
        thread::spawn(move || serve(listener, service, limits));
        Running {
            _root: root,
            path,
            token,
        }
    }

    fn request(token: &CapabilityToken, id: u64, cmd: &str, args: Value) -> Vec<u8> {
        serde_json::to_vec(
            &json!({"v": 1, "id": id, "token": token.to_hex(), "cmd": cmd, "args": args}),
        )
        .unwrap()
    }

    fn call(client: &mut Client, body: &[u8]) -> Value {
        serde_json::from_slice(&client.call(body).unwrap()).unwrap()
    }

    fn draft(text: &str) -> Value {
        json!({"kind": "dm", "conversationId": "d", "text": text})
    }

    /// The server closed the connection: the next read sees end of stream
    /// (or a reset), never a response.
    fn assert_closed(stream: &mut UnixStream) {
        stream.bound_next_read(Duration::from_secs(5)).unwrap();
        let mut byte = [0u8; 1];
        match stream.read(&mut byte) {
            Ok(0) => {}
            Ok(_) => panic!("the server answered an unauthenticated frame"),
            Err(error) => assert_eq!(error.kind(), io::ErrorKind::ConnectionReset),
        }
    }

    /// A hand-driven client: handshake with `token`, then raw frames.
    fn raw_session(path: &Path, token: &CapabilityToken) -> (UnixStream, Keys) {
        let mut stream = UnixStream::connect(path).unwrap();
        let cn = random_nonce();
        let mut hello = PROTOCOL.to_vec();
        hello.extend_from_slice(&cn);
        write_raw(&mut stream, &hello).unwrap();
        let reply = read_raw(
            &mut stream,
            REPLY_BYTES,
            Instant::now() + FAST.idle,
            FAST.frame,
        )
        .unwrap()
        .unwrap();
        let keys = keys(token, &cn, &reply[..NONCE_BYTES]);
        (stream, keys)
    }

    #[test]
    fn socket_is_private_and_authenticated_requests_round_trip() {
        let server = running(Limits::default());
        assert_eq!(
            std::fs::metadata(&server.path).unwrap().mode() & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(server.path.parent().unwrap())
                .unwrap()
                .mode()
                & 0o777,
            0o700
        );
        let mut client = Client::connect(&server.path, &server.token, Limits::default()).unwrap();
        assert!(format!("{client:?}").contains("seq"));
        let reply = call(
            &mut client,
            &request(&server.token, 1, "draft.write", draft("hi")),
        );
        assert_eq!(reply["ok"], true, "{reply}");
        let unauthorized = json!({"v": 1, "id": 2, "token": "00", "cmd": "session.status"});
        let reply = call(&mut client, &serde_json::to_vec(&unauthorized).unwrap());
        assert_eq!(reply["error"]["message"], "IPC capability token rejected");
        let reply = call(
            &mut client,
            &request(&server.token, 3, "draft.read", draft("")),
        );
        assert_eq!(reply["result"]["text"], "hi");
        // Oversized requests are refused before anything is sent.
        let error = client.call(&vec![b' '; MAX_REQUEST_BYTES + 1]).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        let reply = call(
            &mut client,
            &request(&server.token, 4, "draft.read", draft("")),
        );
        assert_eq!(reply["id"], 4, "the connection is still in sequence");
    }

    #[test]
    fn a_server_without_the_token_is_refused_and_a_client_without_it_is_cut_off() {
        let server = running(FAST);
        let other = CapabilityToken::generate();
        let error = Client::connect(&server.path, &other, FAST).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::PermissionDenied);
        // A peer that completes the handshake without the token cannot
        // produce a frame the server accepts.
        let (mut stream, keys) = raw_session(&server.path, &other);
        let forged = request(&server.token, 1, "draft.write", draft("forged"));
        write_raw(&mut stream, &seal(&keys.c2s, 1, &forged)).unwrap();
        assert_closed(&mut stream);
        let mut client = Client::connect(&server.path, &server.token, FAST).unwrap();
        let reply = call(
            &mut client,
            &request(&server.token, 1, "draft.read", draft("")),
        );
        assert_eq!(reply["result"], Value::Null, "the forged write never ran");
    }

    type Tamper<'a> = Box<dyn Fn(&Keys) -> Vec<Vec<u8>> + 'a>;

    #[test]
    fn altered_replayed_reordered_or_reflected_frames_close_the_connection() {
        let server = running(FAST);
        let token = &server.token;
        let write = |text: &str| request(token, 9, "draft.write", draft(text));
        let status = request(token, 1, "session.status", Value::Null);
        let tamper: Vec<(&str, Tamper)> = vec![
            (
                "body bit",
                Box::new(|k: &Keys| {
                    let mut frame = seal(&k.c2s, 1, &write("altered")).to_vec();
                    frame[SEQ_BYTES + 2] ^= 1;
                    vec![frame]
                }),
            ),
            (
                "tag bit",
                Box::new(|k: &Keys| {
                    let mut frame = seal(&k.c2s, 1, &write("altered")).to_vec();
                    *frame.last_mut().unwrap() ^= 0x80;
                    vec![frame]
                }),
            ),
            (
                "sequence rewritten",
                Box::new(|k: &Keys| {
                    let mut frame = seal(&k.c2s, 1, &write("altered")).to_vec();
                    frame[SEQ_BYTES - 1] = 2;
                    vec![frame]
                }),
            ),
            (
                "replay",
                Box::new(|k: &Keys| {
                    let frame = seal(&k.c2s, 1, &status).to_vec();
                    vec![frame.clone(), frame]
                }),
            ),
            (
                "reordered",
                Box::new(|k: &Keys| vec![seal(&k.c2s, 2, &write("altered")).to_vec()]),
            ),
            (
                "reflected",
                Box::new(|k: &Keys| vec![seal(&k.s2c, 1, &write("altered")).to_vec()]),
            ),
            (
                "truncated",
                Box::new(|_: &Keys| vec![vec![0u8; SEQ_BYTES + TAG_BYTES - 1]]),
            ),
        ];
        for (name, frames) in tamper {
            let (mut stream, keys) = raw_session(&server.path, token);
            let frames = frames(&keys);
            let (last, first) = frames.split_last().unwrap();
            for frame in first {
                write_raw(&mut stream, frame).unwrap();
                let reply = read_raw(
                    &mut stream,
                    MAX_RESPONSE_BYTES,
                    Instant::now() + FAST.idle,
                    FAST.frame,
                )
                .unwrap()
                .unwrap();
                assert!(open(&keys.s2c, 1, &reply).is_ok(), "{name}");
            }
            write_raw(&mut stream, last).unwrap();
            assert_closed(&mut stream);
        }
        let mut client = Client::connect(&server.path, token, FAST).unwrap();
        let reply = call(&mut client, &request(token, 1, "draft.read", draft("")));
        assert_eq!(reply["result"], Value::Null, "no tampered write ever ran");
        // The opening side rejects the same mutations directly.
        let keys = keys(token, &[1; 32], &[2; 32]);
        let sealed = seal(&keys.c2s, 5, b"body");
        assert_eq!(open(&keys.c2s, 5, &sealed).unwrap(), b"body");
        assert_eq!(
            open(&keys.c2s, 6, &sealed).unwrap_err().to_string(),
            "IPC frame is out of sequence"
        );
        assert_eq!(
            open(&keys.s2c, 5, &sealed).unwrap_err().to_string(),
            "IPC frame authentication failed"
        );
        assert_eq!(
            open(&keys.c2s, 5, &sealed[..39]).unwrap_err().to_string(),
            "IPC frame is too short"
        );
    }

    #[test]
    fn handshakes_are_bounded_in_size_content_and_time() {
        let server = running(FAST);
        let wrong_version = [b"BRIDGE-IPC/1".as_slice(), &[0u8; 32]].concat();
        for hello in [wrong_version.as_slice(), b"short", b""] {
            let mut stream = UnixStream::connect(&server.path).unwrap();
            write_raw(&mut stream, hello).unwrap();
            assert_closed(&mut stream);
        }
        // A length over the hello bound is refused before reading a body.
        let mut stream = UnixStream::connect(&server.path).unwrap();
        stream.write_all(&1_000_000u32.to_be_bytes()).unwrap();
        assert_closed(&mut stream);
        // Silence after connecting.
        let started = Instant::now();
        let mut stream = UnixStream::connect(&server.path).unwrap();
        assert_closed(&mut stream);
        assert!(started.elapsed() < Duration::from_secs(3));
        // A hello that stops halfway.
        let mut stream = UnixStream::connect(&server.path).unwrap();
        stream.write_all(&[0, 0, 0, 44, b'B']).unwrap();
        assert_closed(&mut stream);
    }

    #[test]
    fn slow_partial_idle_and_oversized_frames_are_cut_off() {
        let server = running(FAST);
        // Idle after the handshake.
        let (mut stream, _) = raw_session(&server.path, &server.token);
        let started = Instant::now();
        assert_closed(&mut stream);
        assert!(started.elapsed() >= Duration::from_millis(500));
        // One byte every 100 ms never completes a frame: the frame
        // deadline (300 ms) runs from its first byte, not per read.
        let (mut stream, _) = raw_session(&server.path, &server.token);
        let started = Instant::now();
        let dribble = [0u8, 0, 0, 200]
            .into_iter()
            .chain(std::iter::repeat_n(b'x', 20));
        for byte in dribble {
            if stream.write_all(&[byte]).is_err() {
                break;
            }
            thread::sleep(Duration::from_millis(100));
        }
        assert_closed(&mut stream);
        assert!(started.elapsed() < Duration::from_secs(4));
        // A request length over the bound.
        let (mut stream, _) = raw_session(&server.path, &server.token);
        let length = (SEQ_BYTES + MAX_REQUEST_BYTES + TAG_BYTES + 1) as u32;
        stream.write_all(&length.to_be_bytes()).unwrap();
        assert_closed(&mut stream);
        // A frame cut short by the peer closing its side.
        let (mut stream, _) = raw_session(&server.path, &server.token);
        stream.write_all(&[0, 0, 0, 100, 1, 2, 3]).unwrap();
        stream.shutdown(std::net::Shutdown::Write).unwrap();
        assert_closed(&mut stream);
    }

    #[test]
    fn clients_refuse_servers_that_misbehave() {
        let root = tempfile::tempdir().unwrap();
        let token = CapabilityToken::generate();
        let fake = |dir: &str, reply: Option<Vec<u8>>| {
            let (listener, path) = bind_private(&root.path().join(dir)).unwrap();
            thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut hello = [0u8; 4 + HELLO_BYTES];
                stream.read_exact(&mut hello).unwrap();
                if let Some(reply) = reply {
                    write_raw(&mut stream, &reply).unwrap();
                }
            });
            path
        };
        let short = fake("short", Some(vec![0; REPLY_BYTES - 1]));
        assert_eq!(
            Client::connect(&short, &token, FAST)
                .unwrap_err()
                .to_string(),
            "IPC handshake reply has the wrong size"
        );
        let wrong = fake("wrong", Some(vec![7; REPLY_BYTES]));
        assert_eq!(
            Client::connect(&wrong, &token, FAST).unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
        let silent = fake("silent", None);
        assert_eq!(
            Client::connect(&silent, &token, FAST).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
    }

    /// A reader that is interrupted once, then yields one byte per call.
    struct Trickle {
        interrupted: bool,
        data: Vec<u8>,
    }

    impl Read for Trickle {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            if !self.interrupted {
                self.interrupted = true;
                return Err(io::ErrorKind::Interrupted.into());
            }
            if self.data.is_empty() {
                return Ok(0);
            }
            buffer[0] = self.data.remove(0);
            Ok(1)
        }
    }

    impl TimedRead for Trickle {
        fn bound_next_read(&mut self, _: Duration) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn reads_retry_interrupts_and_stop_at_the_deadline() {
        let soon = Instant::now() + Duration::from_secs(5);
        let mut trickle = Trickle {
            interrupted: false,
            data: vec![0, 0, 0, 2, 7, 9],
        };
        let frame = read_raw(&mut trickle, 2, soon, Duration::from_secs(5))
            .unwrap()
            .unwrap();
        assert_eq!(frame.as_slice(), [7, 9]);
        assert!(
            read_raw(&mut trickle, 2, soon, Duration::from_secs(5))
                .unwrap()
                .is_none()
        );
        let mut trickle = Trickle {
            interrupted: true,
            data: vec![0, 0, 0, 3, 1],
        };
        assert_eq!(
            read_raw(&mut trickle, 3, soon, Duration::from_secs(5))
                .unwrap_err()
                .kind(),
            io::ErrorKind::UnexpectedEof
        );
        let mut trickle = Trickle {
            interrupted: true,
            data: vec![1],
        };
        assert_eq!(
            read_until(&mut trickle, &mut [0u8; 1], Instant::now())
                .unwrap_err()
                .kind(),
            io::ErrorKind::TimedOut
        );
        assert!(now_ms() > 1.7e12);
    }

    /// An in-memory transport: scripted input, captured output and the
    /// write bound the server applied. Stands in for a named pipe.
    struct Memory {
        input: io::Cursor<Vec<u8>>,
        output: Arc<std::sync::Mutex<Vec<u8>>>,
        write_bound: Arc<std::sync::Mutex<Option<Duration>>>,
    }

    impl Read for Memory {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            self.input.read(buffer)
        }
    }

    impl Write for Memory {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.output.lock().unwrap().write(bytes)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl TimedRead for Memory {
        fn bound_next_read(&mut self, _: Duration) -> io::Result<()> {
            Ok(())
        }
    }

    impl IpcStream for Memory {
        fn bound_writes(&mut self, timeout: Duration) -> io::Result<()> {
            *self.write_bound.lock().unwrap() = Some(timeout);
            Ok(())
        }
    }

    #[test]
    fn the_framing_serves_any_transport_and_bounds_its_writes() {
        let token = CapabilityToken::generate();
        let service = CoreService::new(token.clone());
        let store = EncryptedLocalStore::with_key_provider(
            "u1",
            Arc::new(MemoryRecordBackend::new()),
            Arc::new(MemoryKeyProvider::new()),
            Arc::new(MemoryErasureRegistry::new()),
        )
        .unwrap();
        service.open_session(Arc::new(store)).unwrap();
        // The client's whole side is scripted up front: the server nonce is
        // unknown, so the request is sealed after the reply is read back.
        let cn = random_nonce();
        let mut hello = Vec::new();
        write_raw(&mut hello, &[PROTOCOL.as_slice(), &cn].concat()).unwrap();
        let output = Arc::new(std::sync::Mutex::new(Vec::new()));
        let write_bound = Arc::new(std::sync::Mutex::new(None));
        let memory = |input: Vec<u8>| Memory {
            input: io::Cursor::new(input),
            output: output.clone(),
            write_bound: write_bound.clone(),
        };
        serve_connection(&service, memory(hello.clone()), FAST).unwrap();
        assert_eq!(*write_bound.lock().unwrap(), Some(FAST.frame));
        let reply = output.lock().unwrap().split_off(0);
        assert_eq!(reply.len(), 4 + REPLY_BYTES);
        let (sn, proof) = reply[4..].split_at(NONCE_BYTES);
        let expected = derive(&token, "bridge-ipc/2 server-proof", &cn, sn);
        assert!(constant_time_eq(expected.as_ref(), proof));
        // A replayed handshake gets a fresh server nonce, so a captured
        // session never authenticates on a second connection.
        serve_connection(&service, memory(hello), FAST).unwrap();
        let second = output.lock().unwrap().split_off(0);
        assert_ne!(&second[4..4 + NONCE_BYTES], sn);
        // Garbage instead of a hello: refused, nothing written back.
        let error = serve_connection(&service, memory(vec![0, 0, 0, 1, 0]), FAST).unwrap_err();
        assert_eq!(error.to_string(), "unsupported IPC protocol");
        assert!(output.lock().unwrap().is_empty());
    }

    #[test]
    fn connection_slots_are_capped_and_released_on_drop() {
        let slots = ConnectionSlots::default();
        let mut held: Vec<Slot> = (0..MAX_CONNECTIONS)
            .map(|_| slots.try_acquire().unwrap())
            .collect();
        assert!(slots.try_acquire().is_none());
        assert!(
            slots.try_acquire().is_none(),
            "a refusal does not leak a slot"
        );
        held.pop();
        let again = slots.try_acquire().unwrap();
        assert!(format!("{again:?} {slots:?}").contains("Slot"));
        assert!(slots.try_acquire().is_none());
        drop((held, again));
        let refilled: Vec<Slot> = (0..MAX_CONNECTIONS)
            .map_while(|_| slots.try_acquire())
            .collect();
        assert_eq!(refilled.len(), MAX_CONNECTIONS, "every slot came back");
        assert!(slots.try_acquire().is_none());
    }

    #[test]
    fn connections_beyond_the_cap_are_closed_and_socket_dirs_are_never_reused() {
        let server = running(Limits::default());
        let mut held: Vec<Client> = (0..MAX_CONNECTIONS)
            .map(|_| Client::connect(&server.path, &server.token, Limits::default()).unwrap())
            .collect();
        let mut extra = UnixStream::connect(&server.path).unwrap();
        assert_closed(&mut extra);
        let reply = call(
            &mut held[0],
            &request(&server.token, 1, "draft.read", draft("")),
        );
        assert_eq!(reply["ok"], true);
        held.clear();
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("taken")).unwrap();
        assert!(bind_private(&root.path().join("taken")).is_err());
    }
}

#[cfg(test)]
mod portable_tests {
    use super::*;

    #[test]
    fn pipe_names_are_local_and_carry_the_whole_nonce() {
        let name = pipe_name(&[0xab; NONCE_BYTES]);
        // A local pipe: exactly two leading backslashes, then `.`, then `pipe`.
        assert!(name.starts_with("\\\\.\\pipe\\bridge-core-"));
        assert!(!name.starts_with("\\\\\\"));
        assert_eq!(
            name,
            format!("\\\\.\\pipe\\bridge-core-{}", "ab".repeat(NONCE_BYTES))
        );
        assert_eq!(name.len(), r"\\.\pipe\bridge-core-".len() + 2 * NONCE_BYTES);
        assert_ne!(pipe_name(&random_nonce()), pipe_name(&random_nonce()));
    }
}

/// Real named-pipe round trips: compiled and linked for Windows in the gates
/// (`--no-run`), run only on a Windows host.
#[cfg(all(test, windows))]
mod windows_tests {
    use super::pipe::{bind_pipe, serve_pipe};
    use super::*;
    use bridge_core::store::{
        EncryptedLocalStore, MemoryErasureRegistry, MemoryKeyProvider, MemoryRecordBackend,
    };
    use serde_json::{Value, json};
    use std::thread;

    fn serving(token: &CapabilityToken) -> String {
        let service = Arc::new(CoreService::new(token.clone()));
        let store = EncryptedLocalStore::with_key_provider(
            "u1",
            Arc::new(MemoryRecordBackend::new()),
            Arc::new(MemoryKeyProvider::new()),
            Arc::new(MemoryErasureRegistry::new()),
        )
        .unwrap();
        service.open_session(Arc::new(store)).unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let listener = bind_pipe().unwrap();
            sender.send(listener.name().to_owned()).unwrap();
            serve_pipe(listener, service, Limits::default())
        });
        receiver.recv().unwrap()
    }

    #[test]
    fn owner_only_pipes_round_trip_and_refuse_squatters_and_strangers() {
        let token = CapabilityToken::generate();
        let name = serving(&token);
        assert!(name.starts_with("\\\\.\\pipe\\bridge-core-"));
        let mut client = Client::connect_pipe(&name, &token, Limits::default()).unwrap();
        let body = json!({"v": 1, "id": 1, "token": token.to_hex(), "cmd": "session.status"});
        let reply: Value =
            serde_json::from_slice(&client.call(&serde_json::to_vec(&body).unwrap()).unwrap())
                .unwrap();
        assert_eq!(reply["ok"], true, "{reply}");
        // A client without the token is refused by the server proof.
        let stranger = CapabilityToken::generate();
        assert_eq!(
            Client::connect_pipe(&name, &stranger, Limits::default())
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
        // The name is taken: a second first instance (a squatter) cannot be created.
        let taken = {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            let _context = runtime.enter();
            let mut options = tokio::net::windows::named_pipe::ServerOptions::new();
            options.first_pipe_instance(true);
            win_cred_local::pipe::create_owner_only(&options, &name).map(drop)
        };
        assert!(taken.is_err());
    }
}
