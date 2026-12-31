//! What QUIC would change for Bridge's connection to its server (P8-01, D10-05-01), measured rather than assumed.
//!
//! Bridge's clients reach the server over WebSocket on TLS 1.3 (Socket.IO on top). QUIC is the candidate that would
//! replace it, as WebTransport in browsers and directly in the native clients. Three things are measured here, on
//! loopback through links with a set delay and loss ([`link`]), with the real protocol stacks on both sides:
//!
//! 1. **A first connection**: from nothing to the first answer of the server.
//! 2. **A change of network** (Wi-Fi to cellular, a new address): WebSocket has to connect again, from TCP up; a QUIC
//!    connection moves to the new address and goes on. The WebSocket side is measured from the moment the old
//!    connection is gone, so it is not charged for noticing it, which in real networks takes far longer.
//! 3. **Head-of-line blocking under loss**: on one ordered stream (TCP, or QUIC used the same way) a lost packet holds
//!    back every message after it; QUIC's separate streams hold back only the message it carried.
//!
//! Socket.IO's own handshake and Bridge's sign-in come on top of every WebSocket connection and are left out, so the
//! WebSocket numbers are a lower bound. `tests/measure.rs` runs the measurements and prints them.

pub mod link;
pub mod quic;
pub mod ws;

use std::sync::Arc;
use std::time::Duration;

use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// A certificate for `localhost`, made for one run, and the key that signs with it.
#[derive(Debug, Clone)]
pub struct Identity {
    pub cert: CertificateDer<'static>,
    key: Vec<u8>,
}

impl Identity {
    pub fn new() -> Result<Self> {
        // One crypto provider for the whole process: ring (aws-lc would need cmake to build).
        let _ = rustls::crypto::ring::default_provider().install_default();
        let made = rcgen::generate_simple_self_signed(vec!["localhost".into()])?;
        Ok(Self {
            cert: made.cert.der().clone(),
            key: made.signing_key.serialize_der(),
        })
    }

    pub fn key(&self) -> PrivateKeyDer<'static> {
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(self.key.clone()))
    }

    pub fn roots(&self) -> Result<Arc<rustls::RootCertStore>> {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(self.cert.clone())?;
        Ok(Arc::new(roots))
    }
}

/// The nearest-rank percentile of `sorted` (`p` in 0..=100).
pub fn percentile(sorted: &[Duration], p: usize) -> Duration {
    if sorted.is_empty() {
        return Duration::ZERO;
    }
    let rank = (p * sorted.len()).div_ceil(100).clamp(1, sorted.len());
    sorted[rank - 1]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_by_nearest_rank() {
        let ms: Vec<_> = (1..=100).map(Duration::from_millis).collect();
        assert_eq!(percentile(&ms, 50), Duration::from_millis(50));
        assert_eq!(percentile(&ms, 99), Duration::from_millis(99));
        assert_eq!(percentile(&ms, 100), Duration::from_millis(100));
        assert_eq!(percentile(&ms[..1], 99), Duration::from_millis(1));
        assert_eq!(percentile(&[], 50), Duration::ZERO);
    }
}
