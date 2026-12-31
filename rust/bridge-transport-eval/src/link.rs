//! Links between a client and a server on loopback, with a set one-way delay and, for datagrams, a share of them
//! lost. Loopback itself adds well under a millisecond.

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::mpsc;
use tokio::task::{AbortHandle, JoinHandle};
use tokio::time::Instant;

/// What a link does to what crosses it, each way.
#[derive(Debug, Clone, Copy)]
pub struct Shape {
    pub one_way: Duration,
    /// The share of datagrams lost, each way (0..1). TCP links lose nothing: the kernel's TCP is not run through
    /// them, only its bytes.
    pub loss: f64,
}

impl Shape {
    pub fn rtt(rtt_ms: u64) -> Self {
        Self {
            one_way: Duration::from_millis(rtt_ms / 2),
            loss: 0.0,
        }
    }

    pub fn lossy(rtt_ms: u64, loss: f64) -> Self {
        Self {
            loss,
            ..Self::rtt(rtt_ms)
        }
    }
}

/// A deterministic coin for losses, so that a run can be repeated.
#[derive(Debug)]
struct Coin(u64);

impl Coin {
    fn lost(&mut self, share: f64) -> bool {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        ((self.0 >> 11) as f64 / (1u64 << 53) as f64) < share
    }
}

/// Datagrams to `target`, delayed and sometimes lost. Each address the client sends from gets a socket of its own
/// towards the server, as behind a NAT: a client that moves to another address is seen by the server at another one.
#[derive(Debug)]
pub struct UdpLink {
    pub addr: SocketAddr,
    task: JoinHandle<()>,
}

impl UdpLink {
    pub async fn start(target: SocketAddr, shape: Shape, seed: u64) -> io::Result<Self> {
        let front = Arc::new(UdpSocket::bind("127.0.0.1:0").await?);
        let addr = front.local_addr()?;
        let coin = Arc::new(Mutex::new(Coin(seed | 1)));
        let task = tokio::spawn(async move {
            let mut toward: HashMap<SocketAddr, mpsc::UnboundedSender<(Instant, Vec<u8>)>> =
                HashMap::new();
            let mut buf = vec![0u8; 65_536];
            while let Ok((n, client)) = front.recv_from(&mut buf).await {
                let queue = match toward.get(&client) {
                    Some(queue) => queue.clone(),
                    None => {
                        let Ok(socket) = UdpSocket::bind("127.0.0.1:0").await else {
                            continue;
                        };
                        let socket = Arc::new(socket);
                        let up = deliver(socket.clone(), target);
                        let down = deliver(front.clone(), client);
                        let coin = coin.clone();
                        tokio::spawn(async move {
                            let mut buf = vec![0u8; 65_536];
                            while let Ok((n, _)) = socket.recv_from(&mut buf).await {
                                carry(&coin, shape, &down, &buf[..n]);
                            }
                        });
                        toward.insert(client, up.clone());
                        up
                    }
                };
                carry(&coin, shape, &queue, &buf[..n]);
            }
        });
        Ok(Self { addr, task })
    }
}

impl Drop for UdpLink {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Datagrams leave in the order they came, each after the delay, as on a path.
fn deliver(socket: Arc<UdpSocket>, to: SocketAddr) -> mpsc::UnboundedSender<(Instant, Vec<u8>)> {
    let (tx, mut rx) = mpsc::unbounded_channel::<(Instant, Vec<u8>)>();
    tokio::spawn(async move {
        while let Some((due, datagram)) = rx.recv().await {
            tokio::time::sleep_until(due).await;
            let _ = socket.send_to(&datagram, to).await;
        }
    });
    tx
}

fn carry(
    coin: &Mutex<Coin>,
    shape: Shape,
    queue: &mpsc::UnboundedSender<(Instant, Vec<u8>)>,
    datagram: &[u8],
) {
    if shape.loss > 0.0 && coin.lock().unwrap().lost(shape.loss) {
        return;
    }
    let _ = queue.send((Instant::now() + shape.one_way, datagram.to_vec()));
}

/// A TCP connection's bytes to `target`, each read delayed by the one-way delay, in order. [`TcpLink::cut`] ends
/// every connection across it at once, as when the client's network goes away.
///
/// The link takes the client's connection at once, on loopback; TCP's own handshake would have cost a round trip
/// before the client's first byte could leave. So nothing the client sends reaches the server before that round
/// trip and the one-way delay have passed since the connection was taken.
#[derive(Debug)]
pub struct TcpLink {
    pub addr: SocketAddr,
    live: Arc<Mutex<Vec<AbortHandle>>>,
    task: JoinHandle<()>,
}

impl TcpLink {
    pub async fn start(target: SocketAddr, shape: Shape) -> io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let live: Arc<Mutex<Vec<AbortHandle>>> = Arc::default();
        let kept = live.clone();
        let task = tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                let handshake_done = Instant::now() + shape.one_way * 2;
                let Ok(server) = TcpStream::connect(target).await else {
                    continue;
                };
                let _ = client.set_nodelay(true);
                let _ = server.set_nodelay(true);
                let (cr, cw) = client.into_split();
                let (sr, sw) = server.into_split();
                let mut tasks = kept.lock().unwrap();
                let up = pump(cr, sw, shape.one_way, handshake_done);
                let down = pump(sr, cw, shape.one_way, Instant::now());
                for handle in up.into_iter().chain(down) {
                    tasks.push(handle);
                }
            }
        });
        Ok(Self { addr, live, task })
    }

    /// Ends every connection across the link.
    pub fn cut(&self) {
        for task in self.live.lock().unwrap().drain(..) {
            task.abort();
        }
    }
}

impl Drop for TcpLink {
    fn drop(&mut self) {
        self.cut();
        self.task.abort();
    }
}

fn pump(
    mut from: tokio::net::tcp::OwnedReadHalf,
    mut to: tokio::net::tcp::OwnedWriteHalf,
    delay: Duration,
    leaves_from: Instant,
) -> [AbortHandle; 2] {
    let (tx, mut rx) = mpsc::unbounded_channel::<(Instant, Vec<u8>)>();
    let reader = tokio::spawn(async move {
        let mut buf = vec![0u8; 65_536];
        while let Ok(n) = from.read(&mut buf).await {
            let due = Instant::now().max(leaves_from) + delay;
            if n == 0 || tx.send((due, buf[..n].to_vec())).is_err() {
                break;
            }
        }
    });
    let writer = tokio::spawn(async move {
        while let Some((due, bytes)) = rx.recv().await {
            tokio::time::sleep_until(due).await;
            if to.write_all(&bytes).await.is_err() {
                break;
            }
        }
        let _ = to.shutdown().await;
    });
    [reader.abort_handle(), writer.abort_handle()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_coin_loses_about_the_share_asked() {
        let mut coin = Coin(42);
        let lost = (0..100_000).filter(|_| coin.lost(0.03)).count();
        assert!((2_700..3_300).contains(&lost), "{lost} of 100000");
        assert_eq!((0..1_000).filter(|_| coin.lost(0.0)).count(), 0);
    }

    #[tokio::test]
    async fn a_datagram_takes_the_delay_and_comes_back_from_the_server() {
        let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let link = UdpLink::start(server.local_addr().unwrap(), Shape::rtt(40), 1)
            .await
            .unwrap();
        let client = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let sent = Instant::now();
        client.send_to(b"ping", link.addr).await.unwrap();
        let mut buf = [0u8; 16];
        let (n, from) = server.recv_from(&mut buf).await.unwrap();
        assert_eq!(&buf[..n], b"ping");
        server.send_to(b"pong", from).await.unwrap();
        let (n, back) = client.recv_from(&mut buf).await.unwrap();
        assert_eq!((&buf[..n], back), (&b"pong"[..], link.addr));
        assert!(sent.elapsed() >= Duration::from_millis(40));
    }

    #[tokio::test]
    async fn a_cut_ends_the_connections_across_the_link() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let link = TcpLink::start(server.local_addr().unwrap(), Shape::rtt(20))
            .await
            .unwrap();
        let mut client = TcpStream::connect(link.addr).await.unwrap();
        let (mut accepted, _) = server.accept().await.unwrap();
        let sent = Instant::now();
        client.write_all(b"hello").await.unwrap();
        let mut buf = [0u8; 5];
        accepted.read_exact(&mut buf).await.unwrap();
        // The handshake's round trip, then the way there.
        assert!(
            sent.elapsed() >= Duration::from_millis(30),
            "{:?}",
            sent.elapsed()
        );
        link.cut();
        assert_eq!(
            client.read(&mut buf).await.unwrap_or(0),
            0,
            "the client sees its connection end"
        );
    }
}
