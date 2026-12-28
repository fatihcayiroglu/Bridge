//! Checking a delivery of one of Bridge's outgoing webhooks, the receiver's side of
//! `server/lib/webhookSignature.ts`, rule for rule:
//!
//! ```text
//! X-Bridge-Signature: sha256=<hex HMAC-SHA256(secret, raw request body)>
//! X-Bridge-Delivery:  <delivery id>
//! body:               a JSON object with a numeric `timestamp` (ms)
//! ```
//!
//! 1. The HMAC is compared over the raw bytes, in constant time, before anything is parsed.
//! 2. Only then the `timestamp` of the body: a delivery outside the tolerance is a captured one sent again later.
//! 3. A signature already seen inside the window is a captured delivery sent again at once.
//!
//! The delivery id is not signed (only the body is), so it is returned for spotting the server's own retries and
//! must not decide anything that matters.

use std::collections::HashMap;

use ring::hmac;
use serde_json::{Map, Value};

pub const SIGNATURE_HEADER: &str = "x-bridge-signature";
pub const DELIVERY_HEADER: &str = "x-bridge-delivery";
/// Five minutes, as the server's verifier.
pub const DEFAULT_TOLERANCE_MS: u64 = 5 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    NoSecret,
    MissingSignature,
    MalformedSignature,
    SignatureMismatch,
    InvalidBody,
    MissingTimestamp,
    StaleTimestamp,
    FutureTimestamp,
    InvalidDeliveryId,
    ReplayedDelivery,
}

impl Rejection {
    /// The same words as the server's verifier.
    pub const fn code(self) -> &'static str {
        match self {
            Self::NoSecret => "no_secret",
            Self::MissingSignature => "missing_signature",
            Self::MalformedSignature => "malformed_signature",
            Self::SignatureMismatch => "signature_mismatch",
            Self::InvalidBody => "invalid_body",
            Self::MissingTimestamp => "missing_timestamp",
            Self::StaleTimestamp => "stale_timestamp",
            Self::FutureTimestamp => "future_timestamp",
            Self::InvalidDeliveryId => "invalid_delivery_id",
            Self::ReplayedDelivery => "replayed_delivery",
        }
    }
}

impl std::fmt::Display for Rejection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for Rejection {}

/// A delivery that was checked.
#[derive(Debug, Clone, PartialEq)]
pub struct Delivery {
    /// Not covered by the signature: for telling the server's retries apart, never for a decision.
    pub delivery_id: String,
    pub timestamp: u64,
    pub payload: Map<String, Value>,
}

/// The value the server attaches for `body`.
pub fn sign(secret: &[u8], body: &[u8]) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let tag = hmac::sign(&key, body);
    let hex: String = tag.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    format!("sha256={hex}")
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    let digit = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    };
    let bytes = text.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    bytes
        .chunks(2)
        .map(|pair| Some(digit(pair[0])? << 4 | digit(pair[1])?))
        .collect()
}

fn delivery_id_ok(id: &str) -> bool {
    let mut bytes = id.bytes();
    let first = bytes.next().is_some_and(|b| b.is_ascii_alphanumeric());
    first
        && id.len() <= 128
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// Checks deliveries with one secret, and remembers the signatures it let through for as long as they could pass.
#[derive(Debug)]
pub struct Verifier {
    key: Option<hmac::Key>,
    tolerance_ms: u64,
    seen: HashMap<String, u64>,
    capacity: usize,
}

impl Verifier {
    /// An empty secret checks nothing: every delivery is refused with [`Rejection::NoSecret`].
    pub fn new(secret: &[u8]) -> Self {
        Verifier {
            key: (!secret.is_empty()).then(|| hmac::Key::new(hmac::HMAC_SHA256, secret)),
            tolerance_ms: DEFAULT_TOLERANCE_MS,
            seen: HashMap::new(),
            capacity: 10_000,
        }
    }

    /// Another tolerance than five minutes; at least one millisecond.
    pub fn tolerance_ms(mut self, ms: u64) -> Self {
        self.tolerance_ms = ms.max(1);
        self
    }

    /// At most this many signatures are remembered; the oldest go first.
    pub fn capacity(mut self, entries: usize) -> Self {
        self.capacity = entries.max(1);
        self
    }

    /// Checks one delivery: the body exactly as it came, the two headers as they came, and the time now in ms.
    pub fn verify(
        &mut self,
        body: &[u8],
        signature: Option<&str>,
        delivery_id: Option<&str>,
        now_ms: u64,
    ) -> Result<Delivery, Rejection> {
        let key = self.key.as_ref().ok_or(Rejection::NoSecret)?;
        let signature = signature
            .filter(|s| !s.is_empty())
            .ok_or(Rejection::MissingSignature)?;
        let tag = signature
            .strip_prefix("sha256=")
            .and_then(unhex)
            .ok_or(Rejection::MalformedSignature)?;
        hmac::verify(key, body, &tag).map_err(|_| Rejection::SignatureMismatch)?;

        let payload = match serde_json::from_slice::<Value>(body) {
            Ok(Value::Object(map)) => map,
            _ => return Err(Rejection::InvalidBody),
        };
        // A whole number of milliseconds, as JavaScript writes one: 1.7e12 is one, 1.5 is not.
        let timestamp = payload.get("timestamp").and_then(Value::as_f64);
        let timestamp = timestamp
            .filter(|t| t.fract() == 0.0 && *t > 0.0 && *t <= 9_007_199_254_740_991.0)
            .map(|t| t as u64)
            .ok_or(Rejection::MissingTimestamp)?;
        if now_ms.saturating_sub(timestamp) > self.tolerance_ms {
            return Err(Rejection::StaleTimestamp);
        }
        if timestamp.saturating_sub(now_ms) > self.tolerance_ms {
            return Err(Rejection::FutureTimestamp);
        }
        let delivery_id = delivery_id
            .filter(|id| delivery_id_ok(id))
            .ok_or(Rejection::InvalidDeliveryId)?;
        if !self.remember(signature, now_ms) {
            return Err(Rejection::ReplayedDelivery);
        }
        Ok(Delivery {
            delivery_id: delivery_id.to_owned(),
            timestamp,
            payload,
        })
    }

    /// False when the signature was let through already and could still pass. Both directions of a clock's skew
    /// count, so it is remembered for twice the tolerance.
    fn remember(&mut self, signature: &str, now_ms: u64) -> bool {
        if self
            .seen
            .get(signature)
            .is_some_and(|until| *until > now_ms)
        {
            return false;
        }
        if self.seen.len() >= self.capacity {
            self.seen.retain(|_, until| *until > now_ms);
            while self.seen.len() >= self.capacity {
                let oldest = self
                    .seen
                    .iter()
                    .min_by_key(|(_, until)| **until)
                    .map(|(k, _)| k.clone());
                match oldest {
                    Some(oldest) => self.seen.remove(&oldest),
                    None => break,
                };
            }
        }
        self.seen
            .insert(signature.to_owned(), now_ms + self.tolerance_ms * 2);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_766_900_000_000;

    fn body(timestamp: u64) -> Vec<u8> {
        format!(r#"{{"event":"message.created","timestamp":{timestamp},"data":{{"x":1}}}}"#)
            .into_bytes()
    }

    #[test]
    fn the_same_signature_as_the_server() {
        // Node's crypto.createHmac('sha256', secret).update(body).digest('hex'), as routes/outgoingWebhooks.ts signs.
        assert_eq!(
            sign(b"s3cret", b"{}"),
            "sha256=adbde1ce40c89c14215687d5d762a47df6dfaefcfad61e2e86718ffc8498571b"
        );
        let body = br#"{"event":"message.created","timestamp":1766900000000}"#;
        let signature = "sha256=269e1baaebeb6fc05847a526028257790589ced3ad2354e022b327a94fe1837e";
        assert_eq!(sign(b"whsec_live", body), signature);
        let ok = Verifier::new(b"whsec_live").verify(
            body,
            Some(signature),
            Some("dlv_9"),
            1_766_900_000_500,
        );
        assert_eq!(ok.map(|d| d.timestamp), Ok(1_766_900_000_000));
    }

    #[test]
    fn a_true_delivery_passes_once() {
        let mut v = Verifier::new(b"whsec");
        let b = body(NOW - 1_000);
        let sig = sign(b"whsec", &b);
        let ok = v.verify(&b, Some(&sig), Some("dlv_1"), NOW).unwrap();
        assert_eq!(
            (ok.delivery_id.as_str(), ok.timestamp),
            ("dlv_1", NOW - 1_000)
        );
        assert_eq!(ok.payload["event"], "message.created");
        assert_eq!(
            v.verify(&b, Some(&sig), Some("dlv_2"), NOW + 10),
            Err(Rejection::ReplayedDelivery),
            "another id changes nothing"
        );
        // Once the window is over, the stale timestamp refuses it anyway.
        assert_eq!(
            v.verify(
                &b,
                Some(&sig),
                Some("dlv_1"),
                NOW + DEFAULT_TOLERANCE_MS * 2
            ),
            Err(Rejection::StaleTimestamp)
        );
    }

    #[test]
    fn every_refusal_in_the_servers_order() {
        let b = body(NOW);
        let sig = sign(b"whsec", &b);
        let mut v = Verifier::new(b"whsec");
        assert_eq!(
            Verifier::new(b"").verify(&b, Some(&sig), Some("d"), NOW),
            Err(Rejection::NoSecret)
        );
        assert_eq!(
            v.verify(&b, None, Some("d"), NOW),
            Err(Rejection::MissingSignature)
        );
        assert_eq!(
            v.verify(&b, Some(""), Some("d"), NOW),
            Err(Rejection::MissingSignature)
        );
        for bad in [
            "sha1=abc",
            "sha256=XYZ",
            &sig.to_uppercase(),
            &format!("{sig}0"),
        ] {
            assert_eq!(
                v.verify(&b, Some(bad), Some("d"), NOW),
                Err(Rejection::MalformedSignature),
                "{bad}"
            );
        }
        assert_eq!(
            v.verify(&b, Some(&sign(b"other", &b)), Some("d"), NOW),
            Err(Rejection::SignatureMismatch)
        );
        let mut changed = b.clone();
        changed.push(b' ');
        assert_eq!(
            v.verify(&changed, Some(&sig), Some("d"), NOW),
            Err(Rejection::SignatureMismatch),
            "the raw bytes count"
        );
        let signed = |text: &str| (text.as_bytes().to_vec(), sign(b"whsec", text.as_bytes()));
        for text in ["[1]", "not json", "\"x\""] {
            let (b, s) = signed(text);
            assert_eq!(
                v.verify(&b, Some(&s), Some("d"), NOW),
                Err(Rejection::InvalidBody),
                "{text}"
            );
        }
        for text in [
            r#"{"a":1}"#,
            r#"{"timestamp":"1"}"#,
            r#"{"timestamp":1.5}"#,
            r#"{"timestamp":0}"#,
            r#"{"timestamp":-4}"#,
        ] {
            let (b, s) = signed(text);
            assert_eq!(
                v.verify(&b, Some(&s), Some("d"), NOW),
                Err(Rejection::MissingTimestamp),
                "{text}"
            );
        }
        let (old, s_old) =
            signed(&String::from_utf8(body(NOW - DEFAULT_TOLERANCE_MS - 1)).unwrap());
        assert_eq!(
            v.verify(&old, Some(&s_old), Some("d"), NOW),
            Err(Rejection::StaleTimestamp)
        );
        let (late, s_late) =
            signed(&String::from_utf8(body(NOW + DEFAULT_TOLERANCE_MS + 1)).unwrap());
        assert_eq!(
            v.verify(&late, Some(&s_late), Some("d"), NOW),
            Err(Rejection::FutureTimestamp)
        );
        for id in [
            None,
            Some(""),
            Some("-x"),
            Some("a b"),
            Some(&*"a".repeat(129)),
        ] {
            assert_eq!(
                v.verify(&b, Some(&sig), id, NOW),
                Err(Rejection::InvalidDeliveryId),
                "{id:?}"
            );
        }
        assert_eq!(Rejection::ReplayedDelivery.to_string(), "replayed_delivery");
    }

    #[test]
    fn a_full_memory_forgets_the_oldest_first() {
        let mut v = Verifier::new(b"k").capacity(2).tolerance_ms(1_000);
        let deliver = |v: &mut Verifier, n: u64| {
            let b = body(NOW + n);
            let s = sign(b"k", &b);
            (v.verify(&b, Some(&s), Some("d"), NOW + n), b, s)
        };
        let (first, b1, s1) = deliver(&mut v, 1);
        assert!(first.is_ok());
        assert!(deliver(&mut v, 2).0.is_ok());
        assert!(deliver(&mut v, 3).0.is_ok());
        // The first was forgotten to make room: within its window it would pass again. That is the price of a
        // bounded memory, as on the server.
        assert!(v.verify(&b1, Some(&s1), Some("d"), NOW + 4).is_ok());
    }
}
