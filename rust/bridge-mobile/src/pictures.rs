//! Pictures from the camera or the phone's photos into a channel (S8): one taken now, or up to ten chosen. Each is
//! sent as the server takes any file, and checked by it as any file is: its kind, its first bytes, its size, and what
//! a picture says of where and on what it was taken, which the server takes away before it keeps it.

use std::time::Duration;

use crate::Trouble;
use crate::bridge::Bridge;
use crate::views::Place;

const T: Duration = Duration::from_secs(10);
/// As the web lets a message carry.
pub const PICTURES_AT_MOST: usize = 10;
/// Of the kinds the server takes, those a phone's camera and photos give.
pub(crate) const KINDS: [&str; 4] = ["image/jpeg", "image/png", "image/webp", "image/gif"];

/// One picture as the phone has it.
#[derive(Debug, Clone, uniffi::Record)]
pub struct Picture {
    /// What it is called; only its last part is sent.
    pub name: String,
    /// What the system says it is, for example `image/jpeg`.
    pub kind: String,
    pub bytes: Vec<u8>,
}

/// Why a picture is not sent before anything goes out; `None`: it may go.
fn refused(picture: &Picture) -> Option<Trouble> {
    let kind = picture.kind.trim().to_ascii_lowercase();
    if !KINDS.contains(&kind.as_str())
        || !bridge_net::messaging::ALLOWED_UPLOAD_TYPES.contains(&kind.as_str())
    {
        return Some(Trouble::Refused {
            code: "NOT_A_PICTURE".into(),
        });
    }
    let named = file_name(&picture.name, &kind);
    bridge_net::messaging::check_upload(&named, &kind, picture.bytes.len() as u64)
        .err()
        .map(|_| Trouble::Refused {
            code: "PICTURE_REFUSED".into(),
        })
}

/// A name the server takes: the last part of what the phone calls it, and the ending of its kind where it has none.
pub(crate) fn file_name(name: &str, kind: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = last
        .chars()
        .filter(|c| !matches!(c, '"' | '\r' | '\n'))
        .take(120)
        .collect();
    let clean = clean.trim();
    let ending = match kind {
        "image/png" => "png",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "jpg",
    };
    if clean.is_empty() || clean.starts_with('.') {
        return format!("picture.{ending}");
    }
    if clean.contains('.') {
        clean.to_string()
    } else {
        format!("{clean}.{ending}")
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Sends the pictures to a channel, the words with the first of them, and says how many went. Nothing goes when
    /// one of them could not: what is chosen is checked first. In direct and group messages the server takes no
    /// files yet, and an encrypted conversation would show them to the server.
    pub async fn send_pictures(
        &self,
        place: Place,
        pictures: Vec<Picture>,
        words: String,
    ) -> Result<u32, Trouble> {
        let Place::Channel {
            server_id,
            channel_id,
        } = &place
        else {
            return Err(Trouble::Refused {
                code: "PICTURES_IN_CHANNELS_ONLY".into(),
            });
        };
        if pictures.is_empty() {
            return Ok(0);
        }
        if pictures.len() > PICTURES_AT_MOST {
            return Err(Trouble::TooLong);
        }
        if words.encode_utf16().count() > crate::bridge::LONGEST {
            return Err(Trouble::TooLong);
        }
        if let Some(why) = pictures.iter().find_map(refused) {
            return Err(why);
        }
        let inner = self.inner();
        let session = inner.session()?;
        if inner
            .state()
            .talks
            .get(place.id())
            .is_some_and(|t| t.sealed)
        {
            return Err(Trouble::Sealed);
        }
        let rt = inner.live()?;
        let mut sent = 0;
        for (at, picture) in pictures.into_iter().enumerate() {
            let kind = picture.kind.trim().to_ascii_lowercase();
            let name = file_name(&picture.name, &kind);
            let uploaded = inner.heard(
                inner
                    .api
                    .upload(&session, &name, &kind, picture.bytes)
                    .await,
            )?;
            let words = if at == 0 { words.trim() } else { "" };
            let ack = Some(bridge_net::random_id("phone"));
            inner.heard(
                rt.send_file_message(server_id, channel_id, words, &uploaded, ack, T)
                    .await,
            )?;
            sent += 1;
        }
        let _ = inner.page(&place, false).await;
        Ok(sent)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn picture(name: &str, kind: &str, bytes: usize) -> Picture {
        Picture {
            name: name.into(),
            kind: kind.into(),
            bytes: vec![1; bytes],
        }
    }

    #[test]
    fn only_pictures_of_a_kind_the_server_takes_go_and_never_an_empty_one() {
        assert!(refused(&picture("a.jpg", "image/jpeg", 10)).is_none());
        assert!(refused(&picture("a.png", "IMAGE/PNG", 10)).is_none());
        assert!(refused(&picture("a.mp4", "video/mp4", 10)).is_some());
        // The phone turns these into one the server takes before they come here.
        assert!(refused(&picture("a.heic", "image/heic", 10)).is_some());
        assert!(refused(&picture("a.svg", "image/svg+xml", 10)).is_some());
        assert!(refused(&picture("a.jpg", "image/jpeg", 0)).is_some());
    }

    #[test]
    fn a_name_keeps_its_last_part_and_gets_an_ending_where_it_has_none() {
        assert_eq!(
            file_name("/storage/DCIM/IMG_1.jpg", "image/jpeg"),
            "IMG_1.jpg"
        );
        assert_eq!(file_name("C:\\x\\y.png", "image/png"), "y.png");
        assert_eq!(file_name("photo", "image/webp"), "photo.webp");
        assert_eq!(file_name("", "image/jpeg"), "picture.jpg");
        assert_eq!(file_name(".hidden", "image/png"), "picture.png");
        assert_eq!(file_name("a\"b\nc.jpg", "image/jpeg"), "abc.jpg");
    }
}
