//! Web destinations for the message menu (S9). Never fetch previews, including in sealed chats.

use url::Url;

/// Limit the size of the native menu. Keep the first occurrence of each destination.
const MENU_LIMIT: usize = 8;

#[uniffi::export]
pub fn message_links(words: &str) -> Vec<String> {
    let mut links = Vec::new();
    for word in words.split_whitespace() {
        if let Some(link) = destination(word)
            && !links.contains(&link)
        {
            links.push(link);
            if links.len() == MENU_LIMIT {
                break;
            }
        }
    }
    links
}

fn destination(word: &str) -> Option<String> {
    let mut text = word.trim_end_matches(['.', ',', '!']);
    for (left, right) in [('<', '>'), ('(', ')'), ('[', ']'), ('"', '"'), ('\'', '\'')] {
        if let Some(inner) = text.strip_prefix(left).and_then(|s| s.strip_suffix(right)) {
            text = inner;
            break;
        }
    }
    // The URL parser repairs missing hosts and treats backslashes as slashes for web URLs.
    // Reject ambiguous input before parsing. Display the same canonical ASCII host we open.
    let (scheme, rest) = text.split_once("://")?;
    if !(scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http"))
        || text.contains('\\')
        || text.chars().any(char::is_control)
    {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let url = Url::parse(text).ok()?;
    url.host_str()?;
    Some(url.to_string())
}

#[cfg(test)]
mod tests {
    use super::message_links;

    #[test]
    fn preserves_order_paths_and_queries_without_repeating_destinations() {
        let words = "See (https://Example.org/a_(b)), HTTPS://example.org/a_(b) \
                     and <http://example.net:8080/page?q=a&b=c#top>.";
        assert_eq!(
            message_links(words),
            [
                "https://example.org/a_(b)",
                "http://example.net:8080/page?q=a&b=c#top"
            ]
        );
    }

    #[test]
    fn only_explicit_web_destinations_without_credentials() {
        for word in [
            "javascript:alert(1)",
            "file:///tmp/a",
            "bridge://invite/code",
            "//example.org",
            "https:///example.org",
            "https://trusted.example@elsewhere.example",
            "https://user:pass@example.org",
            "https://example.org:99999",
            "https://example.org\\@elsewhere.example",
            "https://example.org/\0",
        ] {
            assert!(message_links(word).is_empty(), "{word}");
        }
    }

    #[test]
    fn bounds_menu_and_shows_the_canonical_host() {
        let mut words = "https://bücher.example".to_owned();
        for n in 0..20 {
            words.push_str(&format!(" https://example.org/{n}"));
        }
        let links = message_links(&words);
        assert_eq!(links.len(), 8);
        assert_eq!(links[0], "https://xn--bcher-kva.example/");
        assert_eq!(links[7], "https://example.org/6");
    }
}
