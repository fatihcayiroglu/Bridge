//! Mention rendering with the server's two syntaxes (`server/lib/notifications.ts`):
//! `<@userId>` (direct, `[a-zA-Z0-9_-]+`) and `@username` (`[a-zA-Z0-9_]+`).

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Segment {
    Text(String),
    /// A mention; `me` when it names the signed-in user.
    Mention {
        label: String,
        me: bool,
    },
}

/// Who "me" is, for highlighting.
#[derive(Debug, Clone, Default)]
pub struct Me<'a> {
    pub id: &'a str,
    pub username: &'a str,
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// Split `content` into text and mention segments. `name_of(id)` resolves `<@id>` to a display
/// name when the client knows it; unknown ids show as `@id`.
pub fn segments(
    content: &str,
    me: &Me<'_>,
    name_of: &dyn Fn(&str) -> Option<String>,
) -> Vec<Segment> {
    let mut out: Vec<Segment> = Vec::new();
    let mut text = String::new();
    let mut rest = content;
    let flush = |text: &mut String, out: &mut Vec<Segment>| {
        if !text.is_empty() {
            out.push(Segment::Text(std::mem::take(text)));
        }
    };
    while let Some(c) = rest.chars().next() {
        if let Some(after) = rest.strip_prefix("<@") {
            let id_len = after
                .find(|ch: char| !(is_word(ch) || ch == '-'))
                .unwrap_or(after.len());
            if id_len > 0 && after[id_len..].starts_with('>') {
                let id = &after[..id_len];
                flush(&mut text, &mut out);
                out.push(Segment::Mention {
                    label: format!("@{}", name_of(id).unwrap_or_else(|| id.to_string())),
                    me: !me.id.is_empty() && id == me.id,
                });
                rest = &after[id_len + 1..];
                continue;
            }
        }
        // `@name` only at a word boundary (the server's regex has none, but an e-mail address
        // like a@b.c is text, not a mention, in every client rendering).
        let boundary = text.chars().last().is_none_or(|p| !is_word(p));
        if c == '@' && boundary {
            let after = &rest[1..];
            let n = after.find(|ch: char| !is_word(ch)).unwrap_or(after.len());
            if n > 0 {
                let name = &after[..n];
                flush(&mut text, &mut out);
                out.push(Segment::Mention {
                    label: format!("@{name}"),
                    me: !me.username.is_empty() && name.eq_ignore_ascii_case(me.username),
                });
                rest = &after[n..];
                continue;
            }
        }
        text.push(c);
        rest = &rest[c.len_utf8()..];
    }
    flush(&mut text, &mut out);
    out
}

/// Whether `content` mentions the signed-in user.
pub fn mentions_me(content: &str, me: &Me<'_>) -> bool {
    segments(content, me, &|_| None)
        .iter()
        .any(|s| matches!(s, Segment::Mention { me: true, .. }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: Me<'static> = Me {
        id: "u-1",
        username: "ayse",
    };

    #[test]
    fn both_syntaxes_and_plain_text() {
        let names = |id: &str| (id == "u-2").then(|| "Bora".to_string());
        let s = segments("selam <@u-2> ve @Ayse, bak: a@b.c <@x>", &ME, &names);
        assert_eq!(
            s,
            vec![
                Segment::Text("selam ".into()),
                Segment::Mention {
                    label: "@Bora".into(),
                    me: false
                },
                Segment::Text(" ve ".into()),
                Segment::Mention {
                    label: "@Ayse".into(),
                    me: true
                },
                Segment::Text(", bak: a@b.c ".into()),
                Segment::Mention {
                    label: "@x".into(),
                    me: false
                },
            ]
        );
    }

    #[test]
    fn direct_mention_of_me_and_unicode_text() {
        assert!(mentions_me("Günaydın <@u-1> 👋", &ME));
        assert!(
            !mentions_me("Günaydın @ayşe", &ME),
            "non-ASCII is not part of a username"
        );
        assert!(!mentions_me("e-posta: ayse@example.com", &ME));
        assert_eq!(
            segments("<@ yarım", &ME, &|_| None),
            vec![Segment::Text("<@ yarım".into())]
        );
        assert_eq!(segments("", &ME, &|_| None), vec![]);
        assert_eq!(
            segments("@", &ME, &|_| None),
            vec![Segment::Text("@".into())]
        );
    }
}
