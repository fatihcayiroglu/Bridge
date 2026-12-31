//! Pushed notices (S1): the token of this installation is given to the server and taken back, the number on the
//! icon is cleared, and a tapped notice opens the conversation it is about. The notice itself is drawn by the
//! system from what the server sent (`server/lib/pushSender.ts`); the phone reads only ids from it, never words
//! to act on, and leads only where a link may ([`crate::Opened`]): a place among the person's own.

use std::collections::HashMap;

use crate::Trouble;
use crate::bridge::Bridge;
use crate::links::Opened;

/// Which push service the token is of, as the server names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum PushService {
    /// Firebase Cloud Messaging.
    Android,
    /// Apple Push Notification service.
    Ios,
}

impl PushService {
    fn code(self) -> &'static str {
        match self {
            PushService::Android => "android",
            PushService::Ios => "ios",
        }
    }
}

/// The server keeps tokens up to this long (`server/routes/mobilePush.ts`).
pub const PUSH_TOKEN_AT_MOST: usize = 4096;

/// A token as the services make them: printable, without spaces, and not longer than the server keeps.
fn push_token(token: &str) -> Option<&str> {
    let ok = (1..=PUSH_TOKEN_AT_MOST).contains(&token.len())
        && token.bytes().all(|b| b.is_ascii_graphic());
    ok.then_some(token)
}

/// An id as the server makes them; anything else in a notice is not followed.
fn id(data: &HashMap<String, String>, key: &str) -> Option<String> {
    let text = data.get(key)?;
    let ok = (1..=64).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then(|| text.clone())
}

/// Where a tapped notice leads, from the data the server put in it: a direct message to the conversation with who
/// wrote, a group's to the group, a mention to its channel, an event's reminder to its server. `None` for the rest
/// (a saved message's reminder, a test), and for anything whose ids are not ids: the app then simply opens.
#[uniffi::export]
pub fn opened_notice(data: HashMap<String, String>) -> Option<Opened> {
    match data.get("type").map(String::as_str)? {
        "dm" => id(&data, "fromUserId").map(|user_id| Opened::Direct { user_id }),
        "gdm" => id(&data, "groupId").map(|group_id| Opened::Group { group_id }),
        "mention" => Some(Opened::Channel {
            server_id: Some(id(&data, "serverId")?),
            channel_id: id(&data, "channelId")?,
        }),
        "event:reminder" => id(&data, "serverId").map(|server_id| Opened::Server { server_id }),
        _ => None,
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Notices of this account come to this installation from now on, until it signs out here or [`Self::forget_push`].
    pub async fn register_push(&self, service: PushService, token: String) -> Result<(), Trouble> {
        let token = push_token(&token).ok_or(Trouble::Unexpected)?;
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(
            inner
                .api
                .push_register(&session, service.code(), token)
                .await,
        )?;
        Ok(())
    }

    /// No more notices to this installation; the account's other devices keep theirs.
    pub async fn forget_push(&self, token: String) -> Result<(), Trouble> {
        let token = push_token(&token).ok_or(Trouble::Unexpected)?;
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.push_unregister(&session, token).await)?;
        Ok(())
    }

    /// The number on the icon of every device of this account goes back to nothing, as when everything was read.
    pub async fn clear_badge(&self) -> Result<(), Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.push_badge_clear(&session).await)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn data(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    #[test]
    fn a_tapped_notice_leads_where_its_ids_say() {
        assert_eq!(
            opened_notice(data(&[
                ("type", "dm"),
                ("dmId", "d1"),
                ("fromUserId", "u-7")
            ])),
            Some(Opened::Direct {
                user_id: "u-7".into()
            })
        );
        assert_eq!(
            opened_notice(data(&[("type", "gdm"), ("groupId", "g_2")])),
            Some(Opened::Group {
                group_id: "g_2".into()
            })
        );
        assert_eq!(
            opened_notice(data(&[
                ("type", "mention"),
                ("serverId", "s1"),
                ("channelId", "c1"),
                ("reason", "mention")
            ])),
            Some(Opened::Channel {
                server_id: Some("s1".into()),
                channel_id: "c1".into()
            })
        );
        assert_eq!(
            opened_notice(data(&[
                ("type", "event:reminder"),
                ("eventId", "e1"),
                ("serverId", "s1")
            ])),
            Some(Opened::Server {
                server_id: "s1".into()
            })
        );
    }

    #[test]
    fn a_notice_without_a_place_or_with_strange_ids_opens_nothing() {
        assert_eq!(
            opened_notice(data(&[
                ("type", "saved:reminder"),
                ("savedId", "x"),
                ("url", "/app?saved=1")
            ])),
            None
        );
        assert_eq!(opened_notice(data(&[("type", "test"), ("url", "/")])), None);
        assert_eq!(
            opened_notice(data(&[("dmId", "d1"), ("fromUserId", "u")])),
            None,
            "no type"
        );
        assert_eq!(
            opened_notice(data(&[("type", "dm"), ("fromUserId", "../token")])),
            None
        );
        assert_eq!(
            opened_notice(data(&[("type", "dm"), ("fromUserId", "")])),
            None
        );
        assert_eq!(
            opened_notice(data(&[("type", "gdm"), ("groupId", &"g".repeat(65))])),
            None
        );
        assert_eq!(
            opened_notice(data(&[("type", "mention"), ("channelId", "c1")])),
            None,
            "a mention needs its server"
        );
        assert_eq!(
            opened_notice(data(&[
                ("type", "mention"),
                ("serverId", "s 1"),
                ("channelId", "c1")
            ])),
            None
        );
    }

    #[test]
    fn tokens_are_what_the_services_make_and_the_server_keeps() {
        assert_eq!(push_token("fcm:APA91b-x_y"), Some("fcm:APA91b-x_y"));
        assert_eq!(
            push_token(&"a".repeat(PUSH_TOKEN_AT_MOST)).map(str::len),
            Some(PUSH_TOKEN_AT_MOST)
        );
        assert_eq!(push_token(&"a".repeat(PUSH_TOKEN_AT_MOST + 1)), None);
        assert_eq!(push_token(""), None);
        assert_eq!(push_token("two words"), None);
        assert_eq!(push_token("line\nbreak"), None);
        assert_eq!(push_token("ünicode"), None);
    }
}
