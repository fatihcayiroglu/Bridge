//! The door over real QUIC on loopback: a WebTransport client as a browser, a plain TCP listener as the Node relay.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use bridge_webtransport::{Config, serve, server_config};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use wtransport::endpoint::ConnectOptions;
use wtransport::error::ConnectingError;
use wtransport::{ClientConfig, Endpoint, Identity};

const PAGE: &str = "https://bridge.example";
const SECRET: &str = "door-test-secret-0123456789abcdef";

/// Starts a door in front of a relay, and answers where the door listens and the relay's listener.
async fn door(per_address: usize) -> (SocketAddr, TcpListener) {
    let relay = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let identity = Identity::self_signed(["localhost", "127.0.0.1"]).unwrap();
    let endpoint =
        Endpoint::server(server_config("127.0.0.1:0".parse().unwrap(), identity)).unwrap();
    let listen = endpoint.local_addr().unwrap();
    let config = Config {
        listen,
        cert: String::new(),
        key: String::new(),
        relay: relay.local_addr().unwrap(),
        secret: SECRET.into(),
        origins: vec![PAGE.into()],
        max_sessions: 100,
        max_per_address: per_address,
    };
    tokio::spawn(serve(endpoint, Arc::new(config)));
    (listen, relay)
}

fn browser() -> Endpoint<wtransport::endpoint::endpoint_side::Client> {
    let config = ClientConfig::builder()
        .with_bind_address("127.0.0.1:0".parse().unwrap())
        .with_no_cert_validation()
        .build();
    Endpoint::client(config).unwrap()
}

async fn open(
    browser: &Endpoint<wtransport::endpoint::endpoint_side::Client>,
    at: SocketAddr,
    path: &str,
    origin: &str,
) -> Result<wtransport::Connection, ConnectingError> {
    let url = format!("https://127.0.0.1:{}{path}", at.port());
    let options = ConnectOptions::builder(url)
        .add_header("origin", origin)
        .add_header("user-agent", "DoorTest/1")
        .build();
    browser.connect(options).await
}

const PATH: &str = "/socket.io/?EIO=4&transport=webtransport";

#[tokio::test]
async fn a_session_from_an_allowed_page_reaches_the_relay_with_its_proved_address() {
    let (at, relay) = door(4).await;
    let browser = browser();
    let session = open(&browser, at, PATH, PAGE).await.unwrap();
    let (mut send, mut recv) = session.open_bi().await.unwrap().await.unwrap();
    send.write_all(b"engine bytes").await.unwrap();

    let (tcp, _) = tokio::time::timeout(Duration::from_secs(5), relay.accept())
        .await
        .unwrap()
        .unwrap();
    let mut tcp = BufReader::new(tcp);
    let mut line = String::new();
    tcp.read_line(&mut line).await.unwrap();
    let header: serde_json::Value = serde_json::from_str(line.trim_end()).unwrap();
    assert_eq!(header["v"], 1);
    assert_eq!(header["secret"], SECRET);
    assert_eq!(header["ip"], "127.0.0.1");
    assert_eq!(header["origin"], PAGE);
    assert_eq!(header["path"], PATH);
    assert_eq!(header["userAgent"], "DoorTest/1");
    let mut got = [0u8; 12];
    tcp.read_exact(&mut got).await.unwrap();
    assert_eq!(&got, b"engine bytes");

    // And back, unchanged.
    tcp.get_mut().write_all(b"open packet").await.unwrap();
    let mut back = [0u8; 11];
    let mut read = 0;
    while read < back.len() {
        read += recv.read(&mut back[read..]).await.unwrap().unwrap();
    }
    assert_eq!(&back, b"open packet");

    // The relay hangs up: the browser's stream ends.
    drop(tcp);
    let mut rest = Vec::new();
    let ended = tokio::time::timeout(Duration::from_secs(5), async {
        let mut buf = [0u8; 64];
        while let Ok(Some(n)) = recv.read(&mut buf).await {
            rest.extend_from_slice(&buf[..n]);
        }
    })
    .await;
    assert!(ended.is_ok(), "the stream ends when Node closes it");
    assert!(rest.is_empty());
}

#[tokio::test]
async fn another_page_or_path_is_refused_before_the_relay_hears_of_it() {
    let (at, relay) = door(4).await;
    let browser = browser();
    for (path, origin) in [
        (PATH, "https://evil.example"),
        (PATH, ""),
        ("/api/admin", PAGE),
    ] {
        let refused = open(&browser, at, path, origin).await;
        assert!(
            matches!(refused, Err(ConnectingError::SessionRejected)),
            "{path} from {origin:?}: {refused:?}"
        );
    }
    let nothing = tokio::time::timeout(Duration::from_millis(300), relay.accept()).await;
    assert!(nothing.is_err(), "nothing reached the relay");
}

#[tokio::test]
async fn one_address_gets_no_more_sessions_than_the_limit_until_one_goes() {
    let (at, _relay) = door(2).await;
    let browser = browser();
    let first = open(&browser, at, PATH, PAGE).await.unwrap();
    let _second = open(&browser, at, PATH, PAGE).await.unwrap();
    assert!(matches!(
        open(&browser, at, PATH, PAGE).await,
        Err(ConnectingError::SessionRejected)
    ));
    first.close(0u32.into(), b"");
    let mut again = None;
    for _ in 0..50 {
        if let Ok(session) = open(&browser, at, PATH, PAGE).await {
            again = Some(session);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(again.is_some(), "the place came back when the session went");
}

#[tokio::test]
async fn a_session_that_never_opens_its_stream_is_closed_and_costs_the_relay_nothing() {
    let (at, relay) = door(4).await;
    let browser = browser();
    let session = open(&browser, at, PATH, PAGE).await.unwrap();
    let closed = tokio::time::timeout(
        bridge_webtransport::STREAM_WAIT + Duration::from_secs(5),
        session.closed(),
    )
    .await;
    assert!(closed.is_ok(), "the door closed the silent session");
    let nothing = tokio::time::timeout(Duration::from_millis(100), relay.accept()).await;
    assert!(nothing.is_err());
}
