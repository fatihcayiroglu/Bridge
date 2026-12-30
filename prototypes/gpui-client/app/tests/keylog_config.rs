//! Security guard for the key-delivery diagnostic (coordinator requirement, 2026-12-02):
//! a normal/release build has no key logging compiled in, and the feature is not on by default.

#[test]
#[cfg(not(feature = "key-log"))]
fn default_build_has_no_key_logging() {
    const {
        assert!(!bridge_gpui_client::KEY_LOG_COMPILED);
    }
}

#[test]
fn key_log_is_not_a_default_feature() {
    let manifest =
        std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml")).unwrap();
    let features = manifest
        .split("[features]")
        .nth(1)
        .expect("[features] table")
        .split("\n[")
        .next()
        .unwrap();
    let default = features
        .lines()
        .find(|l| l.trim_start().starts_with("default"))
        .expect("explicit default list");
    assert!(
        !default.contains("shots"),
        "nor may the pictures: {default}"
    );
    assert!(
        !default.contains("key-log"),
        "key-log must not be a default feature: {default}"
    );
}

#[test]
#[cfg(feature = "key-log")]
fn verification_build_reports_key_logging() {
    assert!(bridge_gpui_client::KEY_LOG_COMPILED);
}
