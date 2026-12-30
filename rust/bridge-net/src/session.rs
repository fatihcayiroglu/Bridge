//! Keeping a sign-in alive. An access token lasts minutes, the refresh cookie weeks: the first is
//! replaced from the second before it ends, or when the server refuses it.
//!
//! Callers go on naming the session by the token they signed in with; every request carries the
//! one in use now.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use reqwest::Method;
use serde_json::{Value, json};

use crate::rest::Api;
use crate::{ApiError, Result};

/// A token is replaced this long before it ends, or in the last quarter of a short life.
const BEFORE_THE_END: Duration = Duration::from_secs(60);

struct Held {
    token: String,
    /// By this computer's clock, which need not agree with the server's.
    since_ms: u64,
    life: Option<Duration>,
    /// The server refused it.
    refused: bool,
}

impl Held {
    fn new(token: &str) -> Self {
        Held {
            token: token.into(),
            since_ms: Api::now_ms(),
            life: life(token),
            refused: false,
        }
    }

    /// Until it should be replaced; `None` for a token that does not say when it ends.
    fn good_for(&self) -> Option<Duration> {
        let life = self.life?;
        let age = Duration::from_millis(Api::now_ms().saturating_sub(self.since_ms));
        Some(life.saturating_sub(BEFORE_THE_END.min(life / 4) + age))
    }
}

#[derive(Default)]
pub(crate) struct Sessions {
    held: Mutex<HashMap<String, Held>>,
    ended: Mutex<HashMap<String, ()>>,
    /// The refresh cookie is good for one use: whoever comes second waits and takes the result.
    turn: tokio::sync::Mutex<()>,
}

/// The tokens stay out of it.
impl std::fmt::Debug for Sessions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Sessions").finish_non_exhaustive()
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Sessions {
    fn has_ended(&self, session: &str) -> bool {
        lock(&self.ended).contains_key(session)
    }
}

impl Api {
    /// A session just signed in.
    pub(crate) fn begin(&self, token: &str) {
        let held = Held::new(token);
        lock(&self.sessions().held).insert(token.into(), held);
    }

    /// The token this session uses now.
    pub(crate) fn in_use(&self, session: &str) -> String {
        let held = lock(&self.sessions().held);
        held.get(session)
            .map_or_else(|| session.into(), |held| held.token.clone())
    }

    /// How long until this session should ask for its next token.
    pub fn good_for(&self, session: &str) -> Option<Duration> {
        lock(&self.sessions().held).get(session)?.good_for()
    }

    /// The server ended a connection of this session: its token has to prove itself again.
    pub(crate) fn doubt(&self, session: &str) {
        if let Some(held) = lock(&self.sessions().held).get_mut(session) {
            held.refused = true;
        }
    }

    /// The token to connect with: the one in use, or the next one when that is about to end.
    pub async fn fresh(&self, session: &str) -> Result<String> {
        if self.sessions().has_ended(session) {
            return Err(ApiError::SessionEnded);
        }
        let (token, good) = {
            let held = lock(&self.sessions().held);
            let Some(held) = held.get(session) else {
                return Ok(session.into());
            };
            let good = !held.refused && held.good_for().is_none_or(|left| !left.is_zero());
            (held.token.clone(), good)
        };
        if good {
            return Ok(token);
        }
        self.renew(session, &token).await
    }

    /// Replace `refused`, unless somebody already did.
    pub(crate) async fn renew(&self, session: &str, refused: &str) -> Result<String> {
        let _turn = self.sessions().turn.lock().await;
        if self.sessions().has_ended(session) {
            return Err(ApiError::SessionEnded);
        }
        let token = self.in_use(session);
        if token != refused {
            return Ok(token);
        }
        match self.refresh().await {
            Ok(token) => {
                lock(&self.sessions().held).insert(session.into(), Held::new(&token));
                Ok(token)
            }
            // The cookie itself was refused. Anything else may work the next time.
            Err(ApiError::Http {
                status: 400 | 401 | 403,
                ..
            }) => {
                lock(&self.sessions().ended).insert(session.into(), ());
                Err(ApiError::SessionEnded)
            }
            Err(e) => Err(e),
        }
    }

    /// A change that ends every session of the account but this one, and answers with its next
    /// token. Nobody may use the refresh cookie meanwhile: the old one is dead before the answer
    /// with the new one is here.
    pub(crate) async fn mutate_and_rotate(
        &self,
        path: &str,
        session: &str,
        body: Value,
        scope: Option<&str>,
    ) -> Result<Value> {
        for attempt in 0..2 {
            let csrf = self.csrf_token(session).await?;
            let grant = scope.and_then(|scope| self.step_up_token(session, scope));
            let _turn = self.sessions().turn.lock().await;
            let token = self.in_use(session);
            let sent = self
                .send_as(
                    Method::POST,
                    &format!("/api/v1{path}"),
                    Some(&token),
                    Some(&csrf),
                    grant.as_deref(),
                    Some(body.clone()),
                )
                .await;
            match sent {
                Ok((_, answer)) => {
                    let answer: Value = answer;
                    if let Some(token) = answer.get("token").and_then(Value::as_str) {
                        lock(&self.sessions().held).insert(session.into(), Held::new(token));
                        self.clear_step_up_grants_for(session);
                        self.invalidate_csrf(session);
                    }
                    return Ok(answer);
                }
                Err(ApiError::Http { status: 403, body })
                    if attempt == 0 && crate::rest::is_csrf_failure_body(&body) =>
                {
                    self.invalidate_csrf(session);
                }
                Err(e) => return Err(e),
            }
        }
        unreachable!("attempt 0 always returns or falls through to attempt 1")
    }

    /// End this session here and on the server.
    pub async fn sign_out(&self, session: &str) -> Result<()> {
        let _turn = self.sessions().turn.lock().await;
        lock(&self.sessions().ended).insert(session.into(), ());
        self.clear_step_up_grants_for(session);
        self.invalidate_csrf(session);
        // Under the path the refresh cookie is sent to.
        let path = "/api/refresh/logout";
        self.send_as::<Value>(Method::POST, path, None, None, None, Some(json!({})))
            .await?;
        Ok(())
    }
}

/// How long a token lasts by its own claims (`exp` − `iat`).
fn life(token: &str) -> Option<Duration> {
    let claims: Value = serde_json::from_slice(&base64_url(token.split('.').nth(1)?)?).ok()?;
    let [from, to] = ["iat", "exp"].map(|key| claims.get(key).and_then(Value::as_u64));
    Some(Duration::from_secs(to?.checked_sub(from?)?))
}

pub(crate) fn base64_url(text: &str) -> Option<Vec<u8>> {
    let (mut bits, mut held, mut out) = (0u32, 0u32, Vec::with_capacity(text.len()));
    for c in text.bytes() {
        let value = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        bits = (bits << 6 | u32::from(value)) & 0xffff;
        held += 6;
        if held >= 8 {
            held -= 8;
            out.push((bits >> held & 0xff) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    // {"id":"u1","iat":1000,"exp":1900}
    const TOKEN: &str = "h.eyJpZCI6InUxIiwiaWF0IjoxMDAwLCJleHAiOjE5MDB9.s";

    #[test]
    fn a_token_says_how_long_it_lasts() {
        assert_eq!(life(TOKEN), Some(Duration::from_secs(900)));
        for other in ["", "acc-1", "a.b!.c", "a.e30.c"] {
            assert_eq!(life(other), None, "{other}");
        }
    }

    #[test]
    fn it_is_replaced_before_it_ends_by_the_clock_of_this_computer() {
        let mut held = Held::new(TOKEN);
        let left = held.good_for().unwrap().as_secs();
        assert!((838..=840).contains(&left), "{left}");
        held.since_ms -= 841_000;
        assert_eq!(held.good_for(), Some(Duration::ZERO));
        held.life = Some(Duration::from_secs(20));
        held.since_ms = Api::now_ms();
        assert!(held.good_for().unwrap() > Duration::from_secs(14));
    }
}
