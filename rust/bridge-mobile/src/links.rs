//! Links that open the app (S3): `com.bridge.app://` and `bridge://`, read as the Capacitor app and the desktop read
//! them. Only places are read from a link, never a sign-in: any app or page can open one, so a link that carried a
//! token would let a stranger choose whose account this is. A link only shows; joining a server by it is still asked.

use crate::Trouble;
use crate::bridge::Bridge;
use crate::views::Place;

/// What a link points at.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum Opened {
    Invite {
        code: String,
    },
    Server {
        server_id: String,
    },
    /// The server is in the link where the Capacitor app wrote it, and is looked for otherwise.
    Channel {
        server_id: Option<String>,
        channel_id: String,
    },
    Direct {
        user_id: String,
    },
    /// A group conversation of the person's own; only a pushed notice leads there (`push.rs`), no link does.
    Group {
        group_id: String,
    },
}

/// Where a link leads on this phone, with the name to show above it.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct LinkPlace {
    pub place: Place,
    pub title: String,
}

/// The servers looked through for a channel named alone, as on the desktop, so that a stray link cannot fan out.
const SERVERS_AT_MOST: usize = 25;

pub(crate) fn token(text: &str, max: usize) -> Option<String> {
    let ok = (1..=max).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then(|| text.to_owned())
}

/// What a link points at; `None` for anything outside the list, a sign-in above all.
#[uniffi::export]
pub fn opened_link(url: &str) -> Option<Opened> {
    let rest = url
        .trim()
        .strip_prefix("com.bridge.app://")
        .or_else(|| url.trim().strip_prefix("bridge://"))?;
    let rest = rest.split(['?', '#']).next()?;
    let parts: Vec<&str> = rest.split('/').filter(|p| !p.is_empty()).collect();
    match parts.as_slice() {
        ["invite", code] => token(code, 32).map(|code| Opened::Invite { code }),
        ["server" | "servers", id] => token(id, 64).map(|server_id| Opened::Server { server_id }),
        ["server", server, "channel", channel] => Some(Opened::Channel {
            server_id: Some(token(server, 64)?),
            channel_id: token(channel, 64)?,
        }),
        ["channel" | "channels", id] => token(id, 64).map(|channel_id| Opened::Channel {
            server_id: None,
            channel_id,
        }),
        ["dm", id] => token(id, 64).map(|user_id| Opened::Direct { user_id }),
        _ => None,
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The conversation a link leads to among this person's own: a channel of a server they are in, or a direct
    /// conversation they already have. `None` where there is none; a link never starts a new one.
    pub async fn place_of_link(&self, link: Opened) -> Result<Option<LinkPlace>, Trouble> {
        match link {
            Opened::Invite { .. } | Opened::Server { .. } => Ok(None),
            Opened::Direct { user_id } => {
                self.load_directs().await?;
                Ok(self.directs().into_iter().find_map(|row| match &row.place {
                    Place::Direct { user_id: who, .. } if *who == user_id => Some(LinkPlace {
                        place: row.place.clone(),
                        title: row.name.clone(),
                    }),
                    _ => None,
                }))
            }
            Opened::Group { group_id } => {
                self.load_directs().await?;
                Ok(self.directs().into_iter().find_map(|row| match &row.place {
                    Place::Group { group_id: id } if *id == group_id => Some(LinkPlace {
                        place: row.place.clone(),
                        title: row.name.clone(),
                    }),
                    _ => None,
                }))
            }
            Opened::Channel {
                server_id,
                channel_id,
            } => {
                self.load_servers().await?;
                let servers: Vec<String> = match server_id {
                    Some(id) => vec![id],
                    None => self.servers().into_iter().map(|s| s.id).collect(),
                };
                let mine: Vec<String> = self.servers().into_iter().map(|s| s.id).collect();
                for server_id in servers
                    .into_iter()
                    .filter(|id| mine.contains(id))
                    .take(SERVERS_AT_MOST)
                {
                    self.load_channels(server_id.clone()).await?;
                    let found = self
                        .channels(server_id.clone())
                        .into_iter()
                        .flat_map(|s| s.channels)
                        .find(|c| c.id == channel_id && c.writes);
                    if let Some(channel) = found {
                        return Ok(Some(LinkPlace {
                            place: Place::Channel {
                                server_id,
                                channel_id,
                            },
                            title: format!("# {}", channel.name),
                        }));
                    }
                }
                Ok(None)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Opened, opened_link};

    #[test]
    fn a_link_names_a_place_and_never_a_sign_in() {
        assert_eq!(
            opened_link("com.bridge.app://invite/a1b2_-"),
            Some(Opened::Invite {
                code: "a1b2_-".into()
            })
        );
        assert_eq!(
            opened_link("bridge://invite/a1b2?from=x"),
            Some(Opened::Invite {
                code: "a1b2".into()
            })
        );
        assert_eq!(
            opened_link("bridge://servers/s1"),
            Some(Opened::Server {
                server_id: "s1".into()
            })
        );
        assert_eq!(
            opened_link("com.bridge.app://server/s1/channel/c1"),
            Some(Opened::Channel {
                server_id: Some("s1".into()),
                channel_id: "c1".into()
            })
        );
        assert_eq!(
            opened_link("bridge://channels/c1"),
            Some(Opened::Channel {
                server_id: None,
                channel_id: "c1".into()
            })
        );
        assert_eq!(
            opened_link("com.bridge.app://dm/u1"),
            Some(Opened::Direct {
                user_id: "u1".into()
            })
        );
        for refused in [
            "bridge://auth/callback?token=abc",
            "com.bridge.app://settings/account",
            "https://bridge.app/invite/a1b2",
            "bridge://invite/a b",
            "bridge://invite/",
            "bridge://server/s1/channel/",
            "javascript://invite/a1b2",
            "bridge://dm/../u1",
        ] {
            assert_eq!(opened_link(refused), None, "{refused}");
        }
    }
}
