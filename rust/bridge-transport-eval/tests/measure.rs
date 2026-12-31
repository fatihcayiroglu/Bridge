//! The measurements of P8-01 / D10-05-01: QUIC against WebSocket on TLS 1.3, through links of a set delay and loss.
//! Each prints what it measured (`cargo test -p bridge-transport-eval -- --nocapture`) and checks only what the
//! protocols themselves decide, with room for a busy machine.

use std::sync::Arc;
use std::time::{Duration, Instant};

use bridge_transport_eval::link::{Shape, TcpLink, UdpLink};
use bridge_transport_eval::{Identity, percentile, quic, ws};

const MESSAGE: &[u8] = &[7u8; 200];

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

/// From nothing to the first answer of the server.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_first_connection() {
    let identity = Identity::new().unwrap();
    let ws_server = ws::EchoServer::start(&identity).await.unwrap();
    let quic_server = quic::EchoServer::start(&identity).unwrap();
    for rtt in [20u64, 100] {
        let link = TcpLink::start(ws_server.addr, Shape::rtt(rtt))
            .await
            .unwrap();
        let started = Instant::now();
        let mut socket = ws::connect(&identity, link.addr).await.unwrap();
        assert_eq!(ws::echo(&mut socket, MESSAGE).await.unwrap(), MESSAGE);
        let websocket = started.elapsed();

        let link = UdpLink::start(quic_server.addr, Shape::rtt(rtt), 1)
            .await
            .unwrap();
        let client = quic::Client::new(&identity).unwrap();
        let started = Instant::now();
        let connection = client.connect(link.addr).await.unwrap();
        assert_eq!(
            quic::echo_on_own_stream(&connection, MESSAGE)
                .await
                .unwrap(),
            MESSAGE
        );
        let quic = started.elapsed();
        println!(
            "first connection at {rtt} ms: WebSocket {:.0} ms ({:.1} round trips), QUIC {:.0} ms ({:.1})",
            ms(websocket),
            ms(websocket) / rtt as f64,
            ms(quic),
            ms(quic) / rtt as f64
        );
        // TCP, TLS 1.3 and the upgrade are a round trip each before the first message: four with its answer.
        // QUIC's handshake is one: two with the answer.
        assert!(websocket >= Duration::from_millis(rtt * 4), "{websocket:?}");
        assert!(quic >= Duration::from_millis(rtt * 2), "{quic:?}");
        assert!(
            quic < websocket.mul_f64(0.8),
            "QUIC {quic:?}, WebSocket {websocket:?}"
        );
    }
}

/// The client's network changes. WebSocket is timed from the moment the old connection is gone; QUIC from the
/// moment the client sends from its new address.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_of_network() {
    let identity = Identity::new().unwrap();
    let ws_server = ws::EchoServer::start(&identity).await.unwrap();
    let quic_server = quic::EchoServer::start(&identity).unwrap();
    for rtt in [20u64, 100] {
        let link = TcpLink::start(ws_server.addr, Shape::rtt(rtt))
            .await
            .unwrap();
        let mut socket = ws::connect(&identity, link.addr).await.unwrap();
        ws::echo(&mut socket, MESSAGE).await.unwrap();
        link.cut();
        let started = Instant::now();
        assert!(
            ws::echo(&mut socket, MESSAGE).await.is_err(),
            "the old connection is gone"
        );
        let mut socket = ws::connect(&identity, link.addr).await.unwrap();
        assert_eq!(ws::echo(&mut socket, MESSAGE).await.unwrap(), MESSAGE);
        let websocket = started.elapsed();

        let link = UdpLink::start(quic_server.addr, Shape::rtt(rtt), 2)
            .await
            .unwrap();
        let client = quic::Client::new(&identity).unwrap();
        let connection = client.connect(link.addr).await.unwrap();
        quic::echo_on_own_stream(&connection, MESSAGE)
            .await
            .unwrap();
        let before = client.local_addr().unwrap();
        let id = connection.stable_id();
        let started = Instant::now();
        client.move_to_new_address().unwrap();
        assert_ne!(
            client.local_addr().unwrap(),
            before,
            "the client sends from another address"
        );
        assert_eq!(
            quic::echo_on_own_stream(&connection, MESSAGE)
                .await
                .unwrap(),
            MESSAGE
        );
        let quic = started.elapsed();
        assert_eq!(connection.stable_id(), id, "the same connection, moved");
        assert!(connection.close_reason().is_none());
        println!(
            "change of network at {rtt} ms: WebSocket connects again in {:.0} ms ({:.1} round trips), QUIC goes on in {:.0} ms ({:.1})",
            ms(websocket),
            ms(websocket) / rtt as f64,
            ms(quic),
            ms(quic) / rtt as f64
        );
        assert!(websocket >= Duration::from_millis(rtt * 4), "{websocket:?}");
        assert!(
            quic < websocket.mul_f64(0.75),
            "QUIC {quic:?}, WebSocket {websocket:?}"
        );
    }
}

/// 600 messages, one every 2 ms, through a link that loses 3% of the datagrams each way at 40 ms: on one ordered
/// stream, and each on a stream of its own. How long each takes to come back, and how many come back late (more
/// than half a round trip after an answer without loss would).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn head_of_line_blocking_under_loss() {
    let identity = Identity::new().unwrap();
    let server = quic::EchoServer::start(&identity).unwrap();
    let count = 600usize;
    let gap = Duration::from_millis(2);

    let link = UdpLink::start(server.addr, Shape::lossy(40, 0.03), 7)
        .await
        .unwrap();
    let client = quic::Client::new(&identity).unwrap();
    let connection = client.connect(link.addr).await.unwrap();
    // One ordered stream, as TCP carries a WebSocket's messages.
    let (mut sender, mut receiver) = quic::one_stream(&connection).await.unwrap();
    let sent_at: Arc<std::sync::Mutex<Vec<Instant>>> = Arc::default();
    let reading = {
        let sent_at = sent_at.clone();
        tokio::spawn(async move {
            let mut took = Vec::with_capacity(count);
            for i in 0..count {
                let message = receiver.receive().await.unwrap();
                assert_eq!(message[0] as usize, i % 256, "in order");
                took.push(sent_at.lock().unwrap()[i].elapsed());
            }
            took
        })
    };
    for i in 0..count {
        sent_at.lock().unwrap().push(Instant::now());
        let mut message = MESSAGE.to_vec();
        message[0] = (i % 256) as u8;
        sender.send(&message).await.unwrap();
        tokio::time::sleep(gap).await;
    }
    let mut one = reading.await.unwrap();

    // A stream of its own for each message.
    let mut waiting = Vec::with_capacity(count);
    for _ in 0..count {
        let connection = connection.clone();
        let started = Instant::now();
        waiting.push(tokio::spawn(async move {
            quic::echo_on_own_stream(&connection, MESSAGE)
                .await
                .unwrap();
            started.elapsed()
        }));
        tokio::time::sleep(gap).await;
    }
    let mut own = Vec::with_capacity(count);
    for w in waiting {
        own.push(w.await.unwrap());
    }

    one.sort();
    own.sort();
    let late = |d: &[Duration]| d.iter().filter(|t| **t > Duration::from_millis(60)).count();
    let row = |name: &str, d: &[Duration]| {
        println!(
            "under 3% loss at 40 ms, {name}: median {:.0} ms, 95th {:.0} ms, 99th {:.0} ms, longest {:.0} ms, {} of {count} late",
            ms(percentile(d, 50)),
            ms(percentile(d, 95)),
            ms(percentile(d, 99)),
            ms(percentile(d, 100)),
            late(d)
        );
    };
    row("one ordered stream (as TCP)", &one);
    row("a stream for each message (QUIC)", &own);
    // A loss holds back every message behind it on one stream; on their own streams only the one that was lost.
    assert!(
        late(&one) > late(&own) * 3 / 2,
        "late: one stream {}, own streams {}",
        late(&one),
        late(&own)
    );
}
