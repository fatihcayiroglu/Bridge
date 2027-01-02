//! A message's attachment opened on the phone (A5): a picture is shown in the conversation, any other file is handed to
//! the system to open. The bytes are fetched with this sign-in, and only from this server's own `/uploads/` paths, so
//! a message can never make the phone send its sign-in to another address.

use crate::Trouble;
use crate::bridge::Bridge;
use crate::views::Attached;

/// More than a phone keeps in memory for one file; the server's own limit for an upload is below it.
pub const OPENED_AT_MOST: usize = 50 * 1024 * 1024;

/// An attachment as the phone gets it.
#[derive(Debug, Clone, uniffi::Record)]
pub struct FileBytes {
    /// A name to keep it under: the last part of what it is called, without anything a file system would refuse.
    pub name: String,
    /// What the server says it is, for example `image/png`.
    pub kind: String,
    /// It can be shown as a picture in the conversation (not an SVG, which the phone would not draw safely).
    pub picture: bool,
    pub bytes: Vec<u8>,
}

/// The only addresses fetched: this server's uploads, with nothing that climbs out of them.
fn fetched(url: &str) -> bool {
    url.starts_with("/uploads/")
        && !url.contains("..")
        && !url.contains('\\')
        && !url.contains("//")
}

/// A name to keep a file under: its last part, at most 120 signs, none a file system refuses; `file` where none is left.
fn kept_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = last
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '"' | ':' | '*' | '?' | '<' | '>' | '|'))
        .take(120)
        .collect();
    let clean = clean.trim().trim_start_matches('.');
    if clean.is_empty() {
        "file".into()
    } else {
        clean.to_string()
    }
}

/// What a kind of file is drawn as: a picture only for the kinds a phone decodes itself.
fn drawn(kind: &str) -> bool {
    matches!(
        kind.split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
    )
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Fetches what a message carries, to be shown or opened. Refused before anything is fetched when its address is
    /// not one of this server's uploads.
    pub async fn open_attachment(&self, attached: Attached) -> Result<FileBytes, Trouble> {
        if !fetched(&attached.url) {
            return Err(Trouble::Refused {
                code: "NOT_AN_UPLOAD".into(),
            });
        }
        let inner = self.inner();
        let session = inner.session()?;
        let (kind, bytes) = inner.heard(inner.api.download(&session, &attached.url).await)?;
        if bytes.len() > OPENED_AT_MOST {
            return Err(Trouble::TooLong);
        }
        let kind = kind
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        Ok(FileBytes {
            name: kept_name(&attached.name),
            picture: drawn(&kind),
            kind,
            bytes,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_servers_uploads_are_fetched() {
        assert!(fetched("/uploads/abc.png"));
        assert!(fetched("/uploads/stickers/s1.webp"));
        assert!(!fetched("https://elsewhere.example/uploads/a.png"));
        assert!(!fetched("//elsewhere.example/uploads/a.png"));
        assert!(!fetched("/uploads/../api/users/me"));
        assert!(!fetched("/uploads\\..\\a"));
        assert!(!fetched("/api/uploads/a.png"));
        assert!(!fetched(""));
    }

    #[test]
    fn a_kept_name_is_its_last_part_without_what_a_file_system_refuses() {
        assert_eq!(kept_name("report.pdf"), "report.pdf");
        assert_eq!(kept_name("../../etc/passwd"), "passwd");
        assert_eq!(kept_name("C:\\x\\a?b*.txt"), "ab.txt");
        assert_eq!(kept_name(".hidden"), "hidden");
        assert_eq!(kept_name("a\nb.txt"), "ab.txt");
        assert_eq!(kept_name(""), "file");
        assert_eq!(kept_name("..."), "file");
        assert_eq!(kept_name(&"x".repeat(300)).chars().count(), 120);
    }

    #[test]
    fn only_kinds_the_phone_decodes_are_drawn() {
        assert!(drawn("image/png"));
        assert!(drawn("IMAGE/JPEG; charset=binary"));
        assert!(drawn("image/gif"));
        assert!(!drawn("image/svg+xml"));
        assert!(!drawn("application/pdf"));
        assert!(!drawn("text/html"));
    }
}
