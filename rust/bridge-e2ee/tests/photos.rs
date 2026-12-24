//! `photos.json` is played by the server's copy too (`server/tests/image-metadata-shared.test.ts`):
//! what one takes out of a picture, the other takes out.

use bridge_e2ee::photos::strip;
use serde::Deserialize;

#[derive(Deserialize)]
struct Case {
    name: String,
    mime: String,
    file: String,
    /// Nothing for one that is refused.
    left: Option<String>,
}

fn bytes(hex: &str) -> Vec<u8> {
    let digits = |i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap();
    (0..hex.len()).step_by(2).map(digits).collect()
}

#[test]
fn pictures_lose_what_the_server_would_take_out() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("photos.json")).unwrap();
    assert!(cases.len() >= 20);
    for case in &cases {
        let left = strip(&case.mime, &bytes(&case.file)).ok();
        assert!(left == case.left.as_deref().map(bytes), "{}", case.name);
    }
    let gone = cases.iter().filter(|c| c.left.as_ref() != Some(&c.file));
    assert!(gone.count() >= 10);
}

#[test]
fn other_files_stay_as_they_are() {
    assert_eq!(strip("application/pdf", b"%PDF").unwrap(), b"%PDF");
}
