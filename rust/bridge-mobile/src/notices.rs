//! How much a server tells this person (A10), as the desktop's choice for a whole server: every message, only
//! mentions, or nothing. The server keeps it, so every device of the person follows the same choice.

use crate::Trouble;
use crate::bridge::Bridge;

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum Notices {
    Every,
    OnlyMentions,
    Silent,
}

impl Notices {
    fn code(self) -> &'static str {
        match self {
            Notices::Every => "all",
            Notices::OnlyMentions => "mentions",
            Notices::Silent => "mute",
        }
    }

    /// What the server keeps, read as the desktop reads it: a silence that has run out, and no choice at all, are
    /// every message.
    fn of(level: &str, until: Option<f64>, now: f64) -> Self {
        match level {
            "mentions" => Notices::OnlyMentions,
            "mute" if until.is_none_or(|until| until <= 0. || until > now) => Notices::Silent,
            _ => Notices::Every,
        }
    }
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.)
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    pub async fn server_notices(&self, server_id: String) -> Result<Notices, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let prefs = inner.heard(inner.api.notification_prefs(&session, &server_id).await)?;
        Ok(Notices::of(
            &prefs.server_level,
            prefs.server_mute_until,
            now_ms(),
        ))
    }

    /// A silence chosen here lasts until it is chosen otherwise.
    pub async fn set_server_notices(
        &self,
        server_id: String,
        notices: Notices,
    ) -> Result<(), Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner
            .heard(
                inner
                    .api
                    .put_server_pref(&session, &server_id, notices.code(), None)
                    .await,
            )
            .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::Notices;

    #[test]
    fn what_the_server_keeps_is_read_as_on_the_desktop() {
        assert_eq!(Notices::of("all", None, 10.), Notices::Every);
        assert_eq!(Notices::of("default", None, 10.), Notices::Every);
        assert_eq!(Notices::of("", None, 10.), Notices::Every);
        assert_eq!(Notices::of("mentions", None, 10.), Notices::OnlyMentions);
        assert_eq!(Notices::of("mute", None, 10.), Notices::Silent);
        assert_eq!(Notices::of("mute", Some(20.), 10.), Notices::Silent);
        assert_eq!(
            Notices::of("mute", Some(5.), 10.),
            Notices::Every,
            "the silence has run out"
        );
        for n in [Notices::Every, Notices::OnlyMentions, Notices::Silent] {
            assert_eq!(Notices::of(n.code(), None, 10.), n);
        }
    }
}
