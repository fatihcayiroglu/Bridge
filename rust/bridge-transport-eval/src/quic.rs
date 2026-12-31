//! A QUIC echo server and its client, as a Bridge server and client would use QUIC.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use quinn::{ClientConfig, Connection, Endpoint, ServerConfig, TransportConfig};
use tokio::io::AsyncWriteExt;

use crate::{Identity, Result};

const ALPN: &[u8] = b"bridge-eval";

/// Echoes every stream: what comes in on a stream goes back on it; on a long-lived stream, message by message
/// (a length of 4 bytes, then the message).
#[derive(Debug)]
pub struct EchoServer {
    pub addr: SocketAddr,
    endpoint: Endpoint,
}

fn transport() -> Arc<TransportConfig> {
    let mut t = TransportConfig::default();
    t.max_concurrent_bidi_streams(1_024u32.into());
    t.keep_alive_interval(Some(Duration::from_secs(1)));
    Arc::new(t)
}

impl EchoServer {
    pub fn start(identity: &Identity) -> Result<Self> {
        let mut crypto = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(vec![identity.cert.clone()], identity.key())?;
        crypto.alpn_protocols = vec![ALPN.to_vec()];
        let mut config = ServerConfig::with_crypto(Arc::new(
            quinn::crypto::rustls::QuicServerConfig::try_from(crypto)?,
        ));
        config.transport_config(transport());
        // A client may move to another address and keep its connection (the default; said here because it is
        // what is measured).
        config.migration(true);
        let endpoint = Endpoint::server(config, "127.0.0.1:0".parse()?)?;
        let addr = endpoint.local_addr()?;
        let accepting = endpoint.clone();
        tokio::spawn(async move {
            while let Some(incoming) = accepting.accept().await {
                tokio::spawn(async move {
                    let Ok(connection) = incoming.await else {
                        return;
                    };
                    while let Ok((mut send, mut recv)) = connection.accept_bi().await {
                        tokio::spawn(async move {
                            let mut buf = vec![0u8; 65_536];
                            while let Ok(Some(n)) = recv.read(&mut buf).await {
                                if send.write_all(&buf[..n]).await.is_err() {
                                    return;
                                }
                            }
                            let _ = send.finish();
                        });
                    }
                });
            }
        });
        Ok(Self { addr, endpoint })
    }
}

impl Drop for EchoServer {
    fn drop(&mut self) {
        self.endpoint.close(0u32.into(), b"done");
    }
}

/// A client endpoint; [`Client::move_to_new_address`] is a change of network.
#[derive(Debug)]
pub struct Client {
    endpoint: Endpoint,
    config: ClientConfig,
}

impl Client {
    pub fn new(identity: &Identity) -> Result<Self> {
        let mut crypto = rustls::ClientConfig::builder()
            .with_root_certificates(identity.roots()?)
            .with_no_client_auth();
        crypto.alpn_protocols = vec![ALPN.to_vec()];
        let mut config = ClientConfig::new(Arc::new(
            quinn::crypto::rustls::QuicClientConfig::try_from(crypto)?,
        ));
        config.transport_config(transport());
        let endpoint = Endpoint::client("127.0.0.1:0".parse()?)?;
        Ok(Self { endpoint, config })
    }

    pub async fn connect(&self, server: SocketAddr) -> Result<Connection> {
        Ok(self
            .endpoint
            .connect_with(self.config.clone(), server, "localhost")?
            .await?)
    }

    /// The client's network changes: it sends from another address from now on.
    pub fn move_to_new_address(&self) -> Result<()> {
        self.endpoint
            .rebind(std::net::UdpSocket::bind("127.0.0.1:0")?)?;
        Ok(())
    }

    pub fn local_addr(&self) -> Result<SocketAddr> {
        Ok(self.endpoint.local_addr()?)
    }
}

/// One message, on a stream of its own, and its echo.
pub async fn echo_on_own_stream(connection: &Connection, message: &[u8]) -> Result<Vec<u8>> {
    let (mut send, mut recv) = connection.open_bi().await?;
    send.write_all(message).await?;
    send.finish()?;
    Ok(recv.read_to_end(1 << 20).await?)
}

/// A stream that carries every message in order, each as a length of 4 bytes and the message: how TCP carries a
/// WebSocket's messages. Its two ends are used from two tasks.
pub async fn one_stream(connection: &Connection) -> Result<(Sender, Receiver)> {
    let (send, recv) = connection.open_bi().await?;
    Ok((Sender(send), Receiver(recv)))
}

#[derive(Debug)]
pub struct Sender(quinn::SendStream);

impl Sender {
    pub async fn send(&mut self, message: &[u8]) -> Result<()> {
        self.0.write_u32(message.len() as u32).await?;
        self.0.write_all(message).await?;
        Ok(())
    }
}

#[derive(Debug)]
pub struct Receiver(quinn::RecvStream);

impl Receiver {
    pub async fn receive(&mut self) -> Result<Vec<u8>> {
        let mut len = [0u8; 4];
        self.0.read_exact(&mut len).await?;
        let mut message = vec![0u8; u32::from_be_bytes(len) as usize];
        self.0.read_exact(&mut message).await?;
        Ok(message)
    }
}
