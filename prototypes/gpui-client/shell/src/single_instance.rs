//! One running instance per user, with argument forwarding (Electron `requestSingleInstanceLock`
//! + `second-instance`).
//!
//! * **Lock:** an exclusive OS file lock (`flock` / `LockFileEx` via `File::try_lock`) on
//!   `<dir>/<app_id>.lock`. The kernel drops it when the process exits, so a crash never leaves a
//!   stale lock.
//! * **Forwarding:** the primary listens on a Unix socket in the same owner-only directory
//!   (Linux, macOS), or on a named pipe whose DACL admits only the current user's SID and that
//!   rejects remote clients (Windows, through `win-cred-local`). A second launch sends its argv and
//!   exits; the primary reveals its window and handles any `bridge://` link in it.
//!
//! Wire format (both directions are bounded and time-limited):
//! `b"BRSI1\n"`, u32 little-endian length, JSON array of strings; the primary answers `b"OK\n"`.

use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

pub const MAGIC: &[u8] = b"BRSI1\n";
pub const ACK: &[u8] = b"OK\n";
pub const MAX_ARGS: usize = 64;
pub const MAX_ARG_BYTES: usize = 4096;
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;
pub const IO_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a second launch keeps trying to reach a primary that is still starting.
pub const CONNECT_PATIENCE: Duration = Duration::from_secs(3);

/// Arguments a second launch forwarded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Forwarded {
    pub args: Vec<String>,
}

#[derive(Debug)]
pub enum Instance {
    /// This process is the instance; forwarded launches arrive on `incoming`.
    Primary(Primary),
    /// Another instance runs; `delivered` says whether it acknowledged our arguments.
    Secondary { delivered: bool },
}

#[derive(Debug)]
pub struct Primary {
    pub incoming: mpsc::Receiver<Forwarded>,
    #[cfg(windows)]
    listener: Option<sys::PipeWorker>,
    _lock: std::fs::File,
    #[cfg(unix)]
    socket: PathBuf,
}

#[cfg(unix)]
impl Drop for Primary {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.socket);
    }
}

#[cfg(windows)]
impl Drop for Primary {
    fn drop(&mut self) {
        // Release the pipe before the file lock lets another instance claim it.
        if let Some(listener) = self.listener.take() {
            listener.stop();
        }
    }
}

fn invalid(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

/// Encode a forwarding message; argv beyond the limits is refused, not truncated.
pub fn encode(args: &[String]) -> io::Result<Vec<u8>> {
    if args.len() > MAX_ARGS || args.iter().any(|a| a.len() > MAX_ARG_BYTES) {
        return Err(invalid("arguments exceed the forwarding limits"));
    }
    let body = serde_json::to_vec(args).map_err(io::Error::other)?;
    if body.len() > MAX_MESSAGE_BYTES {
        return Err(invalid("arguments exceed the forwarding limits"));
    }
    let mut out = Vec::with_capacity(MAGIC.len() + 4 + body.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

/// Read and validate one forwarding message.
pub fn decode<R: Read>(reader: &mut R) -> io::Result<Forwarded> {
    let mut magic = [0u8; 6];
    reader.read_exact(&mut magic)?;
    if magic != MAGIC {
        return Err(invalid("bad magic"));
    }
    let mut len = [0u8; 4];
    reader.read_exact(&mut len)?;
    let len = u32::from_le_bytes(len) as usize;
    if len > MAX_MESSAGE_BYTES {
        return Err(invalid("message too large"));
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    let args: Vec<String> =
        serde_json::from_slice(&body).map_err(|_| invalid("not a JSON string array"))?;
    if args.len() > MAX_ARGS || args.iter().any(|a| a.len() > MAX_ARG_BYTES) {
        return Err(invalid("arguments exceed the forwarding limits"));
    }
    Ok(Forwarded { args })
}

fn check_app_id(app_id: &str) -> io::Result<()> {
    if crate::update::manifest::is_safe_file_name(app_id) && app_id.len() <= 48 {
        Ok(())
    } else {
        Err(io::Error::new(io::ErrorKind::InvalidInput, "unsafe app id"))
    }
}

/// Create `dir` if needed and make sure only the current user can use it.
fn private_dir(dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir)?.permissions().mode();
        if mode & 0o077 != 0 {
            // Fails unless we own it, which is the point.
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

fn try_lock(path: &Path) -> io::Result<Option<std::fs::File>> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

/// The default directory for the lock and socket: `$XDG_RUNTIME_DIR/bridge` on Linux (falls back
/// to the config dir), `~/Library/Application Support/Bridge` on macOS, `%LOCALAPPDATA%\Bridge`
/// on Windows.
pub fn default_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Bridge"))
    }
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join("Library/Application Support/Bridge"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::env::var_os("XDG_RUNTIME_DIR")
            .map(|d| PathBuf::from(d).join("bridge"))
            .or_else(|| {
                std::env::var_os("XDG_CONFIG_HOME").map(|d| PathBuf::from(d).join("bridge"))
            })
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config/bridge")))
    }
}

/// Become the primary instance, or forward `args` to it.
pub fn acquire(dir: &Path, app_id: &str, args: &[String]) -> io::Result<Instance> {
    check_app_id(app_id)?;
    private_dir(dir)?;
    let message = encode(args)?;
    match try_lock(&dir.join(format!("{app_id}.lock")))? {
        Some(lock) => sys::listen(dir, app_id, lock),
        None => Ok(Instance::Secondary {
            delivered: sys::forward(dir, app_id, &message),
        }),
    }
}

#[cfg(unix)]
mod sys {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::io::Write;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::time::Instant;

    /// The longest address of a socket on every system: 104 bytes on macOS, 108 on Linux, both with
    /// a zero at the end.
    const ADDRESS_MAX: usize = 103;

    /// Beside the lock. A folder too deep for an address of a socket gets one in a folder of this
    /// user among the temporary files, named after the folder it stands for.
    pub(super) fn socket_path(dir: &Path, app_id: &str) -> io::Result<PathBuf> {
        use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
        let beside = dir.join(format!("{app_id}.sock"));
        if beside.as_os_str().len() <= ADDRESS_MAX {
            return Ok(beside);
        }
        let digest = Sha256::digest(beside.as_os_str().as_bytes());
        let name: String = digest[..12].iter().map(|b| format!("{b:02x}")).collect();
        // The folder of the lock is this user's; elsewhere the temporary files are everybody's.
        let user = std::fs::metadata(dir)?.uid();
        let short = std::env::temp_dir().join(format!("bridge-instances-{user}"));
        private_dir(&short)?;
        Ok(short.join(format!("{name}.sock")))
    }

    pub(super) fn listen(dir: &Path, app_id: &str, lock: std::fs::File) -> io::Result<Instance> {
        let socket = socket_path(dir, app_id)?;
        // We hold the lock, so any socket file is a leftover of a crashed primary.
        match std::fs::remove_file(&socket) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let listener = UnixListener::bind(&socket)?;
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .name("bridge-single-instance".into())
            .spawn(move || {
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { continue };
                    if let Some(forwarded) = serve(&mut stream)
                        && tx.send(forwarded).is_err()
                    {
                        return; // the app dropped the receiver
                    }
                }
            })?;
        Ok(Instance::Primary(Primary {
            incoming: rx,
            _lock: lock,
            socket,
        }))
    }

    fn serve(stream: &mut UnixStream) -> Option<Forwarded> {
        stream.set_read_timeout(Some(IO_TIMEOUT)).ok()?;
        stream.set_write_timeout(Some(IO_TIMEOUT)).ok()?;
        let forwarded = decode(stream).ok()?;
        stream.write_all(ACK).ok()?;
        Some(forwarded)
    }

    pub(super) fn forward(dir: &Path, app_id: &str, message: &[u8]) -> bool {
        let Ok(socket) = socket_path(dir, app_id) else {
            return false;
        };
        let deadline = Instant::now() + CONNECT_PATIENCE;
        loop {
            if let Ok(mut stream) = UnixStream::connect(&socket) {
                return send(&mut stream, message).is_ok();
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn send(stream: &mut UnixStream, message: &[u8]) -> io::Result<()> {
        stream.set_read_timeout(Some(IO_TIMEOUT))?;
        stream.set_write_timeout(Some(IO_TIMEOUT))?;
        stream.write_all(message)?;
        let mut ack = [0u8; 3];
        stream.read_exact(&mut ack)?;
        if ack != ACK {
            return Err(invalid("no acknowledgement"));
        }
        Ok(())
    }
}

#[cfg(windows)]
mod sys {
    use super::*;
    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions};
    use tokio::sync::oneshot;

    #[derive(Debug)]
    pub(super) struct PipeWorker {
        cancel: oneshot::Sender<()>,
        thread: std::thread::JoinHandle<()>,
    }

    impl PipeWorker {
        pub(super) fn stop(self) {
            let _ = self.cancel.send(());
            let _ = self.thread.join();
        }
    }

    /// Per-user pipe name: derived from the user's private lock directory path.
    fn pipe_name(dir: &Path, app_id: &str) -> String {
        let digest = Sha256::digest(dir.to_string_lossy().to_lowercase().as_bytes());
        let hex: String = digest[..12].iter().map(|b| format!("{b:02x}")).collect();
        format!(r"\\.\pipe\{app_id}-single-instance-{hex}")
    }

    fn runtime() -> io::Result<tokio::runtime::Runtime> {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
    }

    fn server_options(first: bool) -> ServerOptions {
        let mut options = ServerOptions::new();
        options
            .first_pipe_instance(first)
            .reject_remote_clients(true);
        options
    }

    pub(super) fn listen(dir: &Path, app_id: &str, lock: std::fs::File) -> io::Result<Instance> {
        let name = pipe_name(dir, app_id);
        let rt = runtime()?;
        // Created now, inside a runtime context, so a squatter (another user who pre-created
        // the name) makes this fail instead of receiving our clients.
        let first = {
            let _guard = rt.enter();
            win_cred_local::pipe::create_owner_only(&server_options(true), &name)?
        };
        let (tx, rx) = mpsc::channel();
        let (cancel, stopped) = oneshot::channel();
        let thread = std::thread::Builder::new()
            .name("bridge-single-instance".into())
            .spawn(move || {
                rt.block_on(async move {
                    tokio::select! {
                        biased;
                        _ = stopped => {}
                        _ = serve(first, &name, &tx) => {}
                    }
                })
            })?;
        let listener = Some(PipeWorker { cancel, thread });
        Ok(Instance::Primary(Primary {
            incoming: rx,
            listener,
            _lock: lock,
        }))
    }

    async fn serve(mut server: NamedPipeServer, name: &str, tx: &mpsc::Sender<Forwarded>) {
        loop {
            if server.connect().await.is_err() {
                return;
            }
            let next = match win_cred_local::pipe::create_owner_only(&server_options(false), name) {
                Ok(next) => next,
                Err(_) => return,
            };
            let mut current = std::mem::replace(&mut server, next);
            let served = tokio::time::timeout(IO_TIMEOUT, async {
                let mut head = [0u8; 10];
                current.read_exact(&mut head).await.ok()?;
                let len = u32::from_le_bytes([head[6], head[7], head[8], head[9]]) as usize;
                if &head[..6] != MAGIC || len > MAX_MESSAGE_BYTES {
                    return None;
                }
                let mut body = vec![0u8; len];
                current.read_exact(&mut body).await.ok()?;
                let mut whole = head.to_vec();
                whole.extend_from_slice(&body);
                let forwarded = decode(&mut &whole[..]).ok()?;
                current.write_all(ACK).await.ok()?;
                Some(forwarded)
            })
            .await
            .ok()
            .flatten();
            if let Some(forwarded) = served
                && tx.send(forwarded).is_err()
            {
                return;
            }
        }
    }

    pub(super) fn forward(dir: &Path, app_id: &str, message: &[u8]) -> bool {
        let name = pipe_name(dir, app_id);
        let Ok(rt) = runtime() else { return false };
        rt.block_on(async {
            let deadline = tokio::time::Instant::now() + CONNECT_PATIENCE;
            loop {
                match ClientOptions::new().open(&name) {
                    Ok(mut client) => {
                        let sent = tokio::time::timeout(IO_TIMEOUT, async {
                            client.write_all(message).await?;
                            let mut ack = [0u8; 3];
                            client.read_exact(&mut ack).await?;
                            io::Result::Ok(ack == *ACK)
                        })
                        .await;
                        return matches!(sent, Ok(Ok(true)));
                    }
                    Err(_) if tokio::time::Instant::now() < deadline => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    Err(_) => return false,
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn message_round_trip_and_limits() {
        let a = args(&["/usr/bin/bridge", "bridge://servers/s1"]);
        let bytes = encode(&a).unwrap();
        assert_eq!(decode(&mut &bytes[..]).unwrap(), Forwarded { args: a });
        assert!(encode(&vec!["x".to_owned(); MAX_ARGS + 1]).is_err());
        assert!(encode(&["x".repeat(MAX_ARG_BYTES + 1)]).is_err());
        // Hostile frames.
        assert!(decode(&mut &b"BRSI2\n\0\0\0\0"[..]).is_err());
        let mut huge = MAGIC.to_vec();
        huge.extend_from_slice(&(MAX_MESSAGE_BYTES as u32 + 1).to_le_bytes());
        assert!(decode(&mut &huge[..]).is_err());
        let mut not_strings = MAGIC.to_vec();
        not_strings.extend_from_slice(&5u32.to_le_bytes());
        not_strings.extend_from_slice(b"[1,2]");
        assert!(decode(&mut &not_strings[..]).is_err());
        let mut short = MAGIC.to_vec();
        short.extend_from_slice(&10u32.to_le_bytes());
        short.extend_from_slice(b"[]");
        assert!(decode(&mut &short[..]).is_err());
    }

    #[test]
    fn rejects_unsafe_app_ids() {
        let dir = tempfile::tempdir().unwrap();
        for id in ["", "../x", "a/b", ".hidden", &"a".repeat(49)] {
            assert!(acquire(dir.path(), id, &[]).is_err(), "{id:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_forwards_over_named_pipe_and_can_reacquire_after_drop() {
        let dir = tempfile::tempdir().unwrap();
        let app_id = "bridge-test";
        let Instance::Primary(primary) = acquire(dir.path(), app_id, &[]).unwrap() else {
            panic!("first launch must be primary");
        };
        let link = args(&["bridge://invite/abc"]);
        let secondary = acquire(dir.path(), app_id, &link).unwrap();
        assert!(matches!(secondary, Instance::Secondary { delivered: true }));
        assert_eq!(
            primary
                .incoming
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .args,
            link
        );

        drop(primary);
        let restarted =
            acquire(dir.path(), app_id, &[]).expect("dropping the primary releases its pipe");
        assert!(matches!(restarted, Instance::Primary(_)));
    }

    #[cfg(unix)]
    #[test]
    fn second_launch_forwards_its_arguments_to_the_primary() {
        let dir = tempfile::tempdir().unwrap();
        let rt = dir.path().join("rt");
        let Instance::Primary(primary) = acquire(&rt, "bridge-test", &args(&["first"])).unwrap()
        else {
            panic!("first launch must be primary");
        };
        let second = acquire(
            &rt,
            "bridge-test",
            &args(&["bridge", "bridge://invite/abc"]),
        )
        .unwrap();
        assert!(matches!(second, Instance::Secondary { delivered: true }));
        let got = primary
            .incoming
            .recv_timeout(Duration::from_secs(5))
            .unwrap();
        assert_eq!(got.args, args(&["bridge", "bridge://invite/abc"]));

        // A garbage client does not stop the listener.
        {
            use std::io::Write;
            use std::os::unix::net::UnixStream;
            let mut s = UnixStream::connect(rt.join("bridge-test.sock")).unwrap();
            s.write_all(b"GARBAGE-GARBAGE").unwrap();
        }
        let third = acquire(&rt, "bridge-test", &args(&["again"])).unwrap();
        assert!(matches!(third, Instance::Secondary { delivered: true }));
        assert_eq!(
            primary
                .incoming
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .args,
            args(&["again"])
        );

        // The directory is owner-only.
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&rt).unwrap().permissions().mode() & 0o777,
            0o700
        );

        // Releasing the primary lets the next launch become primary (stale socket replaced).
        drop(primary);
        assert!(matches!(
            acquire(&rt, "bridge-test", &[]).unwrap(),
            Instance::Primary(_)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_too_deep_for_a_socket_still_has_one_instance() {
        let root = tempfile::tempdir().unwrap();
        let deep = root.path().join("d".repeat(120)).join("instance");
        let Instance::Primary(primary) = acquire(&deep, "bridge-test", &[]).unwrap() else {
            panic!("the first is the primary");
        };
        let link = args(&["bridge://servers/s1"]);
        let second = acquire(&deep, "bridge-test", &link).unwrap();
        assert!(matches!(second, Instance::Secondary { delivered: true }));
        let got = primary.incoming.recv_timeout(IO_TIMEOUT).unwrap();
        assert_eq!(got.args, link);
        let elsewhere = root.path().join("e".repeat(120));
        std::fs::create_dir(&elsewhere).unwrap();
        let other = sys::socket_path(&elsewhere, "bridge-test").unwrap();
        assert_ne!(other, sys::socket_path(&deep, "bridge-test").unwrap());
        drop(primary);
        assert!(!sys::socket_path(&deep, "bridge-test").unwrap().exists());
    }

    #[cfg(unix)]
    #[test]
    fn stale_socket_from_a_crashed_primary_is_replaced() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("bridge-test.sock"), b"stale").unwrap();
        let Instance::Primary(primary) = acquire(dir.path(), "bridge-test", &[]).unwrap() else {
            panic!()
        };
        assert!(matches!(
            acquire(dir.path(), "bridge-test", &args(&["x"])).unwrap(),
            Instance::Secondary { delivered: true }
        ));
        assert_eq!(
            primary
                .incoming
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .args,
            args(&["x"])
        );
    }

    #[cfg(unix)]
    #[test]
    fn widens_no_permissions_on_an_existing_shared_dir() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let rt = dir.path().join("rt");
        std::fs::create_dir(&rt).unwrap();
        std::fs::set_permissions(&rt, std::fs::Permissions::from_mode(0o777)).unwrap();
        let _p = acquire(&rt, "bridge-test", &[]).unwrap();
        assert_eq!(
            std::fs::metadata(&rt).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }
}
