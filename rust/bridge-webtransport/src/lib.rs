//! D10-05-02: a WebTransport door for Bridge's Socket.IO.
//!
//! Node has no HTTP/3 server, so this runs beside it, as QUIC-EVALUATION.md proposed: it takes WebTransport sessions
//! on UDP, and hands the first bidirectional stream of each to the Node server over a loopback TCP connection, where
//! Engine.IO's own WebTransport transport reads it (`server/lib/webTransportRelay.ts`). Everything Bridge decides about
//! a connection (the sign-in, the limits per address, the node it belongs to) is still decided by the Node server;
//! this door only checks what it alone can see and then carries bytes.
//!
//! What it checks before a byte reaches Node:
//! - the path is Socket.IO's and no longer than [`MAX_PATH`];
//! - the page that opened it is one of the operator's origins, exactly (no wildcard);
//! - at most [`Config::max_sessions`] sessions in all and [`Config::max_per_address`] from one address, before any
//!   sign-in, so a flood of half-open sessions costs the server little;
//! - the browser opens its stream within [`STREAM_WAIT`].
//!
//! It tells Node the address the QUIC handshake proved (a browser cannot name its own), the origin, the path and the
//! browser's name, in one line that starts with the shared secret, because anyone on the host can reach a loopback
//! port. The relay address must be a loopback address, as the secret travels in clear.
//!
//! Nothing is on unless the operator runs this program with a certificate for the site; WebSocket stays the default
//! and the fallback, and a browser that cannot reach UDP simply stays on it.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use wtransport::endpoint::{IncomingSession, endpoint_side::Server};
use wtransport::stream::BiStream;
use wtransport::{Endpoint, Identity, ServerConfig, VarInt};

/// Socket.IO's path, as Engine.IO's WebTransport client asks for it.
pub const PATH_PREFIX: &str = "/socket.io/";
/// The longest path (with its query) carried to Node.
pub const MAX_PATH: usize = 2048;
/// The longest origin and browser name carried to Node.
pub const MAX_HEADER: usize = 512;
/// How long a browser may take to open its stream once the session is accepted.
pub const STREAM_WAIT: Duration = Duration::from_secs(10);
/// How long the Node relay may take to answer a connection.
pub const RELAY_WAIT: Duration = Duration::from_secs(5);
/// The shortest shared secret accepted.
pub const MIN_SECRET: usize = 32;

/// What the operator sets, all of it required but the two limits.
#[derive(Clone)]
pub struct Config {
    /// The UDP address to listen on, usually the site's own port 443.
    pub listen: SocketAddr,
    /// The certificate chain and key of the site, as PEM files.
    pub cert: String,
    pub key: String,
    /// Where the Node server's relay listens; a loopback address.
    pub relay: SocketAddr,
    /// Shared with the Node server (`BRIDGE_WEBTRANSPORT_RELAY_SECRET`).
    pub secret: String,
    /// The pages allowed to open a session, exactly as a browser sends them (`https://bridge.example`).
    pub origins: Vec<String>,
    pub max_sessions: usize,
    pub max_per_address: usize,
}

impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Config")
            .field("listen", &self.listen)
            .field("relay", &self.relay)
            .field("origins", &self.origins)
            .field("max_sessions", &self.max_sessions)
            .field("max_per_address", &self.max_per_address)
            .finish_non_exhaustive()
    }
}

/// Why the settings were refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigError {
    Missing(&'static str),
    Invalid(&'static str),
}

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing(name) => write!(f, "{name} is not set"),
            Self::Invalid(name) => write!(f, "{name} is not valid"),
        }
    }
}

impl std::error::Error for ConfigError {}

/// A page's origin as a browser sends it: a scheme and a host, with no path.
fn origin_is_valid(origin: &str) -> bool {
    let rest = origin
        .strip_prefix("https://")
        .or_else(|| origin.strip_prefix("http://"));
    rest.is_some_and(|host| {
        !host.is_empty()
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']'))
    })
}

impl Config {
    /// Reads the settings from `BRIDGE_WEBTRANSPORT_*` through `get`, refusing anything unsafe rather than guessing.
    pub fn from_env(get: impl Fn(&str) -> Option<String>) -> Result<Self, ConfigError> {
        let need = |name: &'static str| {
            get(name)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
                .ok_or(ConfigError::Missing(name))
        };
        let count = |name: &'static str, default: usize| match get(name) {
            None => Ok(default),
            Some(v) => v
                .trim()
                .parse::<usize>()
                .ok()
                .filter(|n| *n > 0)
                .ok_or(ConfigError::Invalid(name)),
        };
        let listen = need("BRIDGE_WEBTRANSPORT_LISTEN")?
            .parse()
            .map_err(|_| ConfigError::Invalid("BRIDGE_WEBTRANSPORT_LISTEN"))?;
        let relay: SocketAddr = need("BRIDGE_WEBTRANSPORT_RELAY")?
            .parse()
            .map_err(|_| ConfigError::Invalid("BRIDGE_WEBTRANSPORT_RELAY"))?;
        if !relay.ip().is_loopback() {
            return Err(ConfigError::Invalid("BRIDGE_WEBTRANSPORT_RELAY"));
        }
        let secret = need("BRIDGE_WEBTRANSPORT_RELAY_SECRET")?;
        if secret.len() < MIN_SECRET || !secret.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(ConfigError::Invalid("BRIDGE_WEBTRANSPORT_RELAY_SECRET"));
        }
        let origins: Vec<String> = need("BRIDGE_WEBTRANSPORT_ORIGINS")?
            .split(',')
            .map(|o| o.trim().trim_end_matches('/').to_owned())
            .filter(|o| !o.is_empty())
            .collect();
        if origins.is_empty() || !origins.iter().all(|o| origin_is_valid(o)) {
            return Err(ConfigError::Invalid("BRIDGE_WEBTRANSPORT_ORIGINS"));
        }
        Ok(Self {
            listen,
            cert: need("BRIDGE_WEBTRANSPORT_CERT")?,
            key: need("BRIDGE_WEBTRANSPORT_KEY")?,
            relay,
            secret,
            origins,
            max_sessions: count("BRIDGE_WEBTRANSPORT_MAX_SESSIONS", 10_000)?,
            max_per_address: count("BRIDGE_WEBTRANSPORT_MAX_PER_ADDRESS", 20)?,
        })
    }
}

/// The QUIC settings of the door: a session that says nothing for 30 seconds is gone (Engine.IO pings every 25), and
/// the server keeps a quiet path open so that a phone's NAT does not forget it.
pub fn server_config(listen: SocketAddr, identity: Identity) -> ServerConfig {
    ServerConfig::builder()
        .with_bind_address(listen)
        .with_identity(identity)
        .keep_alive_interval(Some(Duration::from_secs(10)))
        .max_idle_timeout(Some(Duration::from_secs(30)))
        .expect("30 seconds is a valid QUIC idle timeout")
        .build()
}

/// Counts the sessions open, in all and by address; a [`Slot`] gives its place back when it goes.
#[derive(Debug, Default)]
pub struct Sessions {
    open: Mutex<(usize, HashMap<IpAddr, usize>)>,
}

/// One session's place.
#[derive(Debug)]
pub struct Slot {
    sessions: Arc<Sessions>,
    ip: IpAddr,
}

impl Sessions {
    /// A place for a session from `ip`, or `None` when either limit is reached.
    pub fn take(self: &Arc<Self>, ip: IpAddr, max: usize, per_address: usize) -> Option<Slot> {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        let (all, by) = &mut *open;
        let mine = by.get(&ip).copied().unwrap_or(0);
        if *all >= max || mine >= per_address {
            return None;
        }
        *all += 1;
        by.insert(ip, mine + 1);
        Some(Slot {
            sessions: Arc::clone(self),
            ip,
        })
    }

    /// The sessions open now.
    pub fn count(&self) -> usize {
        self.open.lock().unwrap_or_else(|e| e.into_inner()).0
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut open = self.sessions.open.lock().unwrap_or_else(|e| e.into_inner());
        let (all, by) = &mut *open;
        *all -= 1;
        if let Some(n) = by.get_mut(&self.ip) {
            *n -= 1;
            if *n == 0 {
                by.remove(&self.ip);
            }
        }
    }
}

/// The line that opens each relay connection: the secret, then what Node is told about the session, as JSON.
pub fn relay_header(
    secret: &str,
    ip: IpAddr,
    origin: &str,
    path: &str,
    user_agent: &str,
) -> Vec<u8> {
    let mut line = serde_json::to_vec(&serde_json::json!({
        "v": 1,
        "secret": secret,
        // An IPv4 client on an IPv6 socket is named as IPv4, as Node names it on TCP.
        "ip": ip.to_canonical().to_string(),
        "origin": origin,
        "path": path,
        "userAgent": user_agent,
    }))
    .expect("a JSON object of strings serializes");
    line.push(b'\n');
    line
}

/// Why a session was turned away before it reached Node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    NotSocketIo,
    Origin,
}

/// The first checks on a session request, before anything is kept for it.
pub fn check_request(config: &Config, path: &str, origin: Option<&str>) -> Result<(), Refusal> {
    if !path.starts_with(PATH_PREFIX)
        || path.len() > MAX_PATH
        || path.bytes().any(|b| b.is_ascii_control())
    {
        return Err(Refusal::NotSocketIo);
    }
    match origin {
        Some(o) if o.len() <= MAX_HEADER && config.origins.iter().any(|allowed| allowed == o) => {
            Ok(())
        }
        _ => Err(Refusal::Origin),
    }
}

/// Takes sessions until the process ends.
pub async fn serve(endpoint: Endpoint<Server>, config: Arc<Config>) {
    let sessions = Arc::new(Sessions::default());
    loop {
        let incoming = endpoint.accept().await;
        let config = Arc::clone(&config);
        let sessions = Arc::clone(&sessions);
        tokio::spawn(async move { session(incoming, &config, &sessions).await });
    }
}

/// One session, from the browser's request to the end of its stream.
async fn session(incoming: IncomingSession, config: &Config, sessions: &Arc<Sessions>) {
    let Ok(request) = incoming.await else { return };
    let (path, origin) = (
        request.path().to_owned(),
        request.origin().map(str::to_owned),
    );
    match check_request(config, &path, origin.as_deref()) {
        Err(Refusal::NotSocketIo) => return request.not_found().await,
        Err(Refusal::Origin) => return request.forbidden().await,
        Ok(()) => {}
    }
    let ip = request.remote_address().ip().to_canonical();
    let Some(_slot) = sessions.take(ip, config.max_sessions, config.max_per_address) else {
        return request.too_many_requests().await;
    };
    let user_agent: String = request
        .user_agent()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_HEADER)
        .collect();
    let Ok(connection) = request.accept().await else {
        return;
    };
    let bye = |code: u32| connection.close(VarInt::from_u32(code), b"");
    let Ok(Ok(stream)) = tokio::time::timeout(STREAM_WAIT, connection.accept_bi()).await else {
        return bye(0);
    };
    let Ok(Ok(mut relay)) =
        tokio::time::timeout(RELAY_WAIT, TcpStream::connect(config.relay)).await
    else {
        return bye(1);
    };
    let _ = relay.set_nodelay(true);
    let header = relay_header(
        &config.secret,
        ip,
        origin.as_deref().unwrap_or(""),
        &path,
        &user_agent,
    );
    if relay.write_all(&header).await.is_err() {
        return bye(1);
    }
    let mut browser = BiStream::join(stream);
    tokio::select! {
        _ = tokio::io::copy_bidirectional(&mut browser, &mut relay) => {}
        _ = connection.closed() => {}
    }
    let _ = relay.shutdown().await;
    bye(0);
}

/// Opens the door: loads the certificate, binds, and serves until the process ends.
pub async fn run(config: Config) -> std::io::Result<()> {
    let identity = Identity::load_pemfiles(&config.cert, &config.key)
        .await
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e.to_string()))?;
    let endpoint = Endpoint::server(server_config(config.listen, identity))?;
    serve(endpoint, Arc::new(config)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |k| map.get(k).cloned()
    }

    const GOOD: &[(&str, &str)] = &[
        ("BRIDGE_WEBTRANSPORT_LISTEN", "[::]:443"),
        ("BRIDGE_WEBTRANSPORT_CERT", "/etc/bridge/cert.pem"),
        ("BRIDGE_WEBTRANSPORT_KEY", "/etc/bridge/key.pem"),
        ("BRIDGE_WEBTRANSPORT_RELAY", "127.0.0.1:3101"),
        (
            "BRIDGE_WEBTRANSPORT_RELAY_SECRET",
            "0123456789abcdef0123456789abcdef",
        ),
        (
            "BRIDGE_WEBTRANSPORT_ORIGINS",
            "https://bridge.example, https://app.bridge.example/",
        ),
    ];

    fn with(change: (&'static str, &'static str)) -> Vec<(&'static str, &'static str)> {
        let mut all: Vec<_> = GOOD
            .iter()
            .copied()
            .filter(|(k, _)| *k != change.0)
            .collect();
        all.push(change);
        all
    }

    #[test]
    fn the_settings_are_read_and_the_origins_tidied() {
        let config = Config::from_env(env(GOOD)).unwrap();
        assert_eq!(
            config.origins,
            ["https://bridge.example", "https://app.bridge.example"]
        );
        assert_eq!((config.max_sessions, config.max_per_address), (10_000, 20));
        assert!(
            !format!("{config:?}").contains("0123456789abcdef"),
            "the secret is not printed"
        );
    }

    #[test]
    fn unsafe_settings_are_refused() {
        for (change, refused) in [
            (
                ("BRIDGE_WEBTRANSPORT_RELAY", "10.0.0.5:3101"),
                "BRIDGE_WEBTRANSPORT_RELAY",
            ),
            (
                ("BRIDGE_WEBTRANSPORT_RELAY_SECRET", "short"),
                "BRIDGE_WEBTRANSPORT_RELAY_SECRET",
            ),
            (
                ("BRIDGE_WEBTRANSPORT_ORIGINS", "*"),
                "BRIDGE_WEBTRANSPORT_ORIGINS",
            ),
            (
                ("BRIDGE_WEBTRANSPORT_ORIGINS", "https://a.example/path"),
                "BRIDGE_WEBTRANSPORT_ORIGINS",
            ),
            (
                ("BRIDGE_WEBTRANSPORT_MAX_SESSIONS", "0"),
                "BRIDGE_WEBTRANSPORT_MAX_SESSIONS",
            ),
        ] {
            assert_eq!(
                Config::from_env(env(&with(change))).unwrap_err(),
                ConfigError::Invalid(refused)
            );
        }
        let none: Vec<_> = GOOD
            .iter()
            .copied()
            .filter(|(k, _)| *k != "BRIDGE_WEBTRANSPORT_CERT")
            .collect();
        assert_eq!(
            Config::from_env(env(&none)).unwrap_err(),
            ConfigError::Missing("BRIDGE_WEBTRANSPORT_CERT")
        );
    }

    #[test]
    fn only_socket_io_from_an_allowed_page_is_taken() {
        let config = Config::from_env(env(GOOD)).unwrap();
        let path = "/socket.io/?EIO=4&transport=webtransport";
        let page = Some("https://bridge.example");
        assert_eq!(check_request(&config, path, page), Ok(()));
        assert_eq!(
            check_request(&config, path, Some("https://evil.example")),
            Err(Refusal::Origin)
        );
        assert_eq!(check_request(&config, path, None), Err(Refusal::Origin));
        assert_eq!(
            check_request(&config, "/admin", page),
            Err(Refusal::NotSocketIo)
        );
        let long = format!("{path}&x={}", "a".repeat(MAX_PATH));
        assert_eq!(
            check_request(&config, &long, page),
            Err(Refusal::NotSocketIo)
        );
    }

    #[test]
    fn the_limits_count_sessions_and_give_places_back() {
        let sessions = Arc::new(Sessions::default());
        let a: IpAddr = "203.0.113.7".parse().unwrap();
        let b: IpAddr = "203.0.113.8".parse().unwrap();
        let first = sessions.take(a, 3, 2).unwrap();
        let second = sessions.take(a, 3, 2).unwrap();
        assert!(sessions.take(a, 3, 2).is_none(), "two from one address");
        let third = sessions.take(b, 3, 2).unwrap();
        assert!(sessions.take(b, 3, 2).is_none(), "three in all");
        drop(first);
        assert!(sessions.take(a, 3, 2).is_some());
        drop((second, third));
        assert_eq!(sessions.count(), 0);
    }

    #[test]
    fn the_header_names_the_proved_address_as_ipv4_when_it_is() {
        let mapped: IpAddr = "::ffff:198.51.100.4".parse().unwrap();
        let line = relay_header(
            &"s".repeat(32),
            mapped,
            "https://bridge.example",
            "/socket.io/?EIO=4",
            "Firefox",
        );
        assert_eq!(line.last(), Some(&b'\n'));
        let json: serde_json::Value = serde_json::from_slice(&line[..line.len() - 1]).unwrap();
        assert_eq!(json["ip"], "198.51.100.4");
        assert_eq!(json["v"], 1);
        assert_eq!(json["path"], "/socket.io/?EIO=4");
    }
}
