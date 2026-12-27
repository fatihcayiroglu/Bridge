//! Where the server is, as a person types it.

use crate::Trouble;

/// `bridge.example` → `https://bridge.example`. Unencrypted only to this device itself, and to the
/// computer an emulator runs on.
#[uniffi::export]
pub fn server_address(typed: String) -> Result<String, Trouble> {
    let typed = typed.trim().trim_end_matches('/');
    let (scheme, rest) = match typed.split_once("://") {
        Some((scheme, rest)) => (scheme.to_ascii_lowercase(), rest),
        None => ("https".into(), typed),
    };
    let plain = |c: char| c.is_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']');
    let host = rest.to_lowercase();
    if host.is_empty()
        || !host.chars().all(plain)
        || host.starts_with(['.', ':', '-'])
        || host.ends_with(':')
    {
        return Err(Trouble::BadAddress);
    }
    let name = match host.strip_prefix('[') {
        Some(rest) => rest.split(']').next(),
        None => host.split(':').next(),
    };
    let here = matches!(name, Some("localhost" | "127.0.0.1" | "::1" | "10.0.2.2"));
    match scheme.as_str() {
        "https" => Ok(format!("https://{host}")),
        "http" if here => Ok(format!("http://{host}")),
        _ => Err(Trouble::BadAddress),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_typed_becomes_an_encrypted_address() {
        for (typed, address) in [
            ("Bridge.Example/", "https://bridge.example"),
            (
                " https://bridge.example:8443 ",
                "https://bridge.example:8443",
            ),
            ("http://localhost:3901", "http://localhost:3901"),
            ("http://10.0.2.2:3901/", "http://10.0.2.2:3901"),
            ("http://[::1]:3901", "http://[::1]:3901"),
        ] {
            assert_eq!(
                server_address(typed.into()).as_deref(),
                Ok(address),
                "{typed}"
            );
        }
    }

    #[test]
    fn nothing_is_sent_unencrypted_over_a_network() {
        for typed in [
            "",
            "https://",
            "http://bridge.example",
            "http://localhost.example",
            "http://127.0.0.1.example",
            "ftp://bridge.example",
            "javascript://localhost",
            "bridge.example/path",
            "user:pass@bridge.example",
            "bridge example",
        ] {
            assert_eq!(
                server_address(typed.into()),
                Err(Trouble::BadAddress),
                "{typed}"
            );
        }
    }
}
