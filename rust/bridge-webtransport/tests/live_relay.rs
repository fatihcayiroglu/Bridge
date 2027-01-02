//! The whole chain against a real Bridge server: a WebTransport client as a browser, this door, the server's relay,
//! Socket.IO's sign-in. Run by hand beside a server started with the relay on (see docs/WEBTRANSPORT.md):
//!
//! ```text
//! BRIDGE_DEV_URL=http://127.0.0.1:3000 BRIDGE_WEBTRANSPORT_RELAY_PORT=3101 \
//! BRIDGE_WEBTRANSPORT_RELAY_SECRET=… BRIDGE_WEBTRANSPORT_PAGE=http://localhost:3001 \
//!   cargo test -p bridge-webtransport --test live_relay
//! ```

use std::sync::Arc;
use std::time::Duration;

use bridge_webtransport::{Config, serve, server_config};
use wtransport::endpoint::ConnectOptions;
use wtransport::{ClientConfig, Endpoint, Identity, RecvStream, SendStream};

fn var(name: &str) -> String {
    std::env::var(name)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| panic!("{name} must name the live test server's settings"))
}

/// Engine.IO's framing of a text packet on WebTransport: the length, then the packet.
fn frame(packet: &str) -> Vec<u8> {
    let len = packet.len();
    let mut out = Vec::with_capacity(len + 9);
    if len < 126 {
        out.push(len as u8);
    } else if len < 65_536 {
        out.push(126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    out.extend_from_slice(packet.as_bytes());
    out
}

async fn exact(recv: &mut RecvStream, n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    let mut read = 0;
    while read < n {
        read += recv
            .read(&mut buf[read..])
            .await
            .unwrap()
            .expect("the stream stays open");
    }
    buf
}

/// The next text packet, as Engine.IO wrote it.
async fn packet(recv: &mut RecvStream) -> String {
    let head = exact(recv, 1).await[0];
    assert_eq!(head & 0x80, 0, "Bridge sends text");
    let len = match head & 0x7f {
        126 => u16::from_be_bytes(exact(recv, 2).await.try_into().unwrap()) as usize,
        127 => u64::from_be_bytes(exact(recv, 8).await.try_into().unwrap()) as usize,
        n => n as usize,
    };
    String::from_utf8(exact(recv, len).await).unwrap()
}

async fn say(send: &mut SendStream, text: &str) {
    send.write_all(&frame(text)).await.unwrap();
}

#[tokio::test]
async fn a_browser_signs_in_to_bridge_over_webtransport() {
    let base = var("BRIDGE_DEV_URL");
    let page = var("BRIDGE_WEBTRANSPORT_PAGE");
    let relay_port: u16 = var("BRIDGE_WEBTRANSPORT_RELAY_PORT").parse().unwrap();

    let api = bridge_net::Api::new(&base).unwrap();
    let tag = format!("{:x}", std::process::id() ^ 0x5a5a);
    let session = api
        .register(
            &format!("quic_{tag}"),
            &format!("Qc-{tag}-pass!9"),
            "WebTransport",
        )
        .await
        .expect("register");

    let identity = Identity::self_signed(["127.0.0.1"]).unwrap();
    let endpoint =
        Endpoint::server(server_config("127.0.0.1:0".parse().unwrap(), identity)).unwrap();
    let at = endpoint.local_addr().unwrap();
    let config = Config {
        listen: at,
        cert: String::new(),
        key: String::new(),
        relay: ([127, 0, 0, 1], relay_port).into(),
        secret: var("BRIDGE_WEBTRANSPORT_RELAY_SECRET"),
        origins: vec![page.clone()],
        max_sessions: 10,
        max_per_address: 4,
    };
    tokio::spawn(serve(endpoint, Arc::new(config)));

    let browser = Endpoint::client(
        ClientConfig::builder()
            .with_bind_address("127.0.0.1:0".parse().unwrap())
            .with_no_cert_validation()
            .build(),
    )
    .unwrap();
    let url = format!(
        "https://127.0.0.1:{}/socket.io/?EIO=4&transport=webtransport",
        at.port()
    );
    let connection = browser
        .connect(
            ConnectOptions::builder(url)
                .add_header("origin", &page)
                .build(),
        )
        .await
        .unwrap();
    let (mut send, mut recv) = connection.open_bi().await.unwrap().await.unwrap();

    say(&mut send, "0").await;
    let open = packet(&mut recv).await;
    assert!(open.starts_with("0{"), "{open}");
    let open: serde_json::Value = serde_json::from_str(&open[1..]).unwrap();
    assert_eq!(open["upgrades"], serde_json::json!([]));

    let auth = serde_json::json!({ "token": session.token });
    say(&mut send, &format!("40{auth}")).await;
    let signed_in = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let p = packet(&mut recv).await;
            if p == "2" {
                say(&mut send, "3").await;
            } else if let Some(event) = p.strip_prefix("42") {
                let event: serde_json::Value = serde_json::from_str(event).unwrap();
                if event[0] == "userAuthenticated" {
                    return event[1].as_str().unwrap().to_owned();
                }
            } else {
                assert!(!p.starts_with("44"), "Socket.IO refused the sign-in: {p}");
            }
        }
    })
    .await
    .expect("signed in over WebTransport");
    assert_eq!(signed_in, session.user.id);
    connection.close(0u32.into(), b"");
}
