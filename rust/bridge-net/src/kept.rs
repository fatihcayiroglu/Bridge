//! The one thing that keeps a person signed in: the refresh cookie. A desktop forgets it when it
//! closes; a phone puts it in the vault of the system. The server replaces it at every use, so
//! whoever keeps it is told each new one the moment it arrives.

use std::sync::{Arc, Mutex, PoisonError};

use reqwest::Url;
use reqwest::cookie::{CookieStore, Jar};
use reqwest::header::HeaderValue;

use crate::rest::Api;
use crate::{ApiError, Result, Session};

const NAME: &str = "bridge_refresh";
const PATH: &str = "/api/refresh";

/// Told the cookie to keep, or `None` when there is none any more.
pub type Keeper = Arc<dyn Fn(Option<&str>) + Send + Sync>;

#[derive(Default)]
pub(crate) struct Cookies {
    jar: Jar,
    keeper: Mutex<Option<Keeper>>,
}

/// The cookies stay out of it.
impl std::fmt::Debug for Cookies {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Cookies").finish_non_exhaustive()
    }
}

impl Cookies {
    fn tell(&self, value: Option<&str>) {
        let keeper = self.keeper.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(keeper) = keeper.clone() {
            keeper(value);
        }
    }
}

impl CookieStore for Cookies {
    fn set_cookies(&self, headers: &mut dyn Iterator<Item = &HeaderValue>, url: &Url) {
        let headers: Vec<&HeaderValue> = headers.collect();
        self.jar.set_cookies(&mut headers.iter().copied(), url);
        for header in headers {
            let text = header.to_str().unwrap_or_default();
            if let Some(rest) = text.strip_prefix(NAME).and_then(|t| t.strip_prefix('=')) {
                let value = rest.split(';').next().unwrap_or_default().trim();
                self.tell((!value.is_empty()).then_some(value));
            }
        }
    }

    fn cookies(&self, url: &Url) -> Option<HeaderValue> {
        self.jar.cookies(url)
    }
}

impl Api {
    /// `keeper` runs on the network thread, before the answer that brought the cookie is used.
    pub fn keep_sign_in(&self, keeper: Keeper) {
        let held = &self.cookies().keeper;
        *held.lock().unwrap_or_else(PoisonError::into_inner) = Some(keeper);
    }

    /// Go on as the person whose cookie was kept. [`ApiError::SessionEnded`] when the server does
    /// not take it any more; every other error may be gone the next time.
    pub async fn resume(&self, cookie: &str) -> Result<Session> {
        let plain = |c: char| c.is_ascii_graphic() && !matches!(c, ';' | ',' | '"' | '\\');
        if cookie.is_empty() || cookie.len() > 4096 || !cookie.chars().all(plain) {
            return Err(ApiError::SessionEnded);
        }
        let url = Url::parse(self.base()).map_err(|e| ApiError::Transport(e.to_string()))?;
        let line = format!("{NAME}={cookie}; Path={PATH}; HttpOnly");
        self.cookies().jar.add_cookie_str(&line, &url);
        let token = match self.refresh().await {
            Err(ApiError::Http {
                status: 400 | 401 | 403,
                ..
            }) => return Err(ApiError::SessionEnded),
            answer => answer?,
        };
        self.begin(&token);
        let user = self.me(&token).await?;
        Ok(Session { token, user })
    }
}
