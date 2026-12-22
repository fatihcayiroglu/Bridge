//! JavaScript semantics the ported modules depend on.
//!
//! The JS sources validate lengths in UTF-16 code units, trim with
//! ECMAScript's whitespace set, coerce with `String(x)`/`Number(x)`, sort ids
//! with `localeCompare` and percent-encode with `encodeURIComponent`. Using the
//! Rust equivalents (`str::len`, `str::trim`, `Ord for str`, ...) would change
//! which inputs are accepted and how queues are ordered, so they are spelled
//! out here and pinned by the interop vectors.

use std::cmp::Ordering;
use std::sync::OnceLock;

use icu_collator::options::CollatorOptions;
use icu_collator::{Collator, CollatorBorrowed};
use serde_json::{Number, Value};

/// `string.length`: UTF-16 code units.
pub fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// `a < b` / `Array.prototype.sort()` default order: UTF-16 code units.
pub fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `string.slice(0, max)` on UTF-16 units. JavaScript may cut a surrogate pair
/// and keep a lone high surrogate; a Rust `String` cannot hold one, so it
/// becomes U+FFFD — the same character [`replace_lone_surrogate_escapes`]
/// produces when Rust reads the JS-written value back. Only reachable with an
/// astral character straddling the limit.
pub fn utf16_truncate(value: &str, max: usize) -> String {
    let mut units = 0;
    let mut end = 0;
    for (index, ch) in value.char_indices() {
        let width = ch.len_utf16();
        if units + width > max {
            let mut out = value[..index].to_string();
            if units < max {
                out.push(char::REPLACEMENT_CHARACTER);
            }
            return out;
        }
        units += width;
        end = index + ch.len_utf8();
    }
    value[..end].to_string()
}

/// ECMAScript `WhiteSpace` + `LineTerminator` (what `String.prototype.trim` removes).
pub fn is_js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `String.prototype.trim`. Differs from `str::trim` (U+FEFF is trimmed, U+0085 is not).
pub fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

/// `encodeURIComponent` for a well-formed string.
pub fn encode_uri_component(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if unreserved {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

/// `decodeURIComponent`: invalid percent escapes and invalid UTF-8 fail.
pub(crate) fn decode_uri_component(value: &str) -> Option<String> {
    let mut bytes = value.bytes();
    let mut decoded = Vec::with_capacity(value.len());
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let high = (bytes.next()? as char).to_digit(16)? as u8;
            let low = (bytes.next()? as char).to_digit(16)? as u8;
            decoded.push((high << 4) | low);
        } else {
            decoded.push(byte);
        }
    }
    String::from_utf8(decoded).ok()
}

fn collator() -> &'static CollatorBorrowed<'static> {
    static COLLATOR: OnceLock<CollatorBorrowed<'static>> = OnceLock::new();
    COLLATOR.get_or_init(|| {
        Collator::try_new(Default::default(), CollatorOptions::default())
            .expect("compiled ICU root collation data is always available")
    })
}

/// `a.localeCompare(b)` with ICU root collation.
///
/// JavaScript uses the runtime's default locale here, so the JS order can in
/// principle differ per device locale (e.g. Turkish dotted/dotless i). Root
/// collation is what Node/Electron use for `en-*`, and what the vectors were
/// generated with.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    collator().compare(a, b)
}

/// JSON number for a finite `f64`, written the way `JSON.stringify` writes it
/// for integral values (no trailing `.0`).
pub fn js_number(value: f64) -> Number {
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE {
        if value == 0.0 {
            return Number::from(0);
        }
        return Number::from(value as i64);
    }
    Number::from_f64(value).unwrap_or_else(|| Number::from(0))
}

/// `Number.isFinite(value)` — only actual numbers qualify.
pub fn finite_number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_f64).filter(|n| n.is_finite())
}

/// `Number.isSafeInteger(n)`.
pub fn is_safe_integer(value: f64) -> bool {
    value.is_finite() && value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0
}

/// JavaScript truthiness of a JSON value (`None` is `undefined`).
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

/// `Number.prototype.toString()` for finite and non-finite numbers.
pub fn js_number_to_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if value == 0.0 {
        return "0".into();
    }
    let abs = value.abs();
    if (1e-6..1e21).contains(&abs) {
        // Rust's Display is shortest round-trip without exponent: same digits as JS here.
        return format!("{value}");
    }
    let formatted = format!("{value:e}");
    match formatted.split_once('e') {
        Some((mantissa, exponent)) if !exponent.starts_with('-') => {
            format!("{mantissa}e+{exponent}")
        }
        _ => formatted,
    }
}

/// `String(value)`; `None` is `undefined`.
pub fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => js_number_to_string(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

/// `String(value ?? '')`.
pub fn js_string_or_empty(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        other => js_string(other),
    }
}

fn string_to_number(text: &str) -> f64 {
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = trimmed.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().fold(0.0, |acc, c| {
                acc * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))
            });
        }
    }
    // StrDecimalLiteral: [sign] (digits [. digits?] | . digits) [e [sign] digits]
    let bytes = trimmed.as_bytes();
    let mut index = 0;
    if matches!(bytes.first(), Some(b'+' | b'-')) {
        index += 1;
    }
    let int_start = index;
    while index < bytes.len() && bytes[index].is_ascii_digit() {
        index += 1;
    }
    let mut digits = index - int_start;
    if index < bytes.len() && bytes[index] == b'.' {
        index += 1;
        let frac_start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        digits += index - frac_start;
    }
    if digits == 0 {
        return f64::NAN;
    }
    if index < bytes.len() && matches!(bytes[index], b'e' | b'E') {
        index += 1;
        if index < bytes.len() && matches!(bytes[index], b'+' | b'-') {
            index += 1;
        }
        let exp_start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == exp_start {
            return f64::NAN;
        }
    }
    if index != bytes.len() {
        return f64::NAN;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

/// `Number(value)`; `None` is `undefined`.
pub fn js_to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => string_to_number(s),
        Some(array @ Value::Array(_)) => string_to_number(&js_string(Some(array))),
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// The JSON escape character (a backslash).
const BACKSLASH: u8 = 0x5C;
/// Replacement written for a lone surrogate escape: backslash, `ufffd`.
const REPLACEMENT_ESCAPE: [u8; 6] = [BACKSLASH, b'u', b'f', b'f', b'f', b'd'];

fn hex4(bytes: &[u8]) -> Option<u16> {
    let text = std::str::from_utf8(bytes.get(..4)?).ok()?;
    u16::from_str_radix(text, 16).ok()
}

/// The UTF-16 unit of a `\uXXXX` escape starting at `at`, if there is one.
fn escape_at(json: &[u8], at: usize) -> Option<u16> {
    if json.get(at) == Some(&BACKSLASH) && json.get(at + 1) == Some(&b'u') {
        hex4(json.get(at + 2..)?)
    } else {
        None
    }
}

/// `JSON.stringify` writes a lone surrogate as an escape such as `\ud83d`;
/// serde_json refuses to parse one. Every unpaired surrogate escape becomes
/// the escape for U+FFFD so a JS-written record stays readable (the lone code unit turns
/// into U+FFFD, matching [`utf16_truncate`]). `None` when nothing changed.
pub fn replace_lone_surrogate_escapes(json: &[u8]) -> Option<Vec<u8>> {
    let mut out: Option<Vec<u8>> = None;
    let mut copied = 0;
    let mut index = 0;
    while index < json.len() {
        if json[index] != BACKSLASH {
            index += 1;
            continue;
        }
        let Some(unit) = escape_at(json, index) else {
            // Any other escape (including an escaped backslash) is two bytes long.
            index += 2;
            continue;
        };
        let pair = (0xD800..=0xDBFF).contains(&unit)
            && escape_at(json, index + 6).is_some_and(|low| (0xDC00..=0xDFFF).contains(&low));
        if pair {
            index += 12;
        } else if (0xD800..=0xDFFF).contains(&unit) {
            let buffer = out.get_or_insert_with(Vec::new);
            buffer.extend_from_slice(&json[copied..index]);
            buffer.extend_from_slice(&REPLACEMENT_ESCAPE);
            index += 6;
            copied = index;
        } else {
            index += 6;
        }
    }
    out.map(|mut buffer| {
        buffer.extend_from_slice(&json[copied..]);
        buffer
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn utf16_helpers() {
        assert_eq!(utf16_len("a😀"), 3);
        assert_eq!(utf16_truncate("ab😀c", 3), "ab�");
        assert_eq!(utf16_truncate("ab😀c", 2), "ab");
        assert_eq!(utf16_truncate("ab😀c", 4), "ab😀");
        assert_eq!(utf16_truncate("abc", 10), "abc");
        assert_eq!(utf16_truncate("", 0), "");
        assert_eq!(utf16_cmp("\u{FF61}", "😀"), Ordering::Greater);
        assert_eq!("\u{FF61}".cmp("😀"), Ordering::Less);
    }

    #[test]
    fn lone_surrogate_escapes() {
        let fix = |s: &str| {
            replace_lone_surrogate_escapes(s.as_bytes()).map(|v| String::from_utf8(v).unwrap())
        };
        // Templates use `%` for the JSON backslash.
        let t = |s: &str| s.replace('%', "\x5c");
        assert_eq!(fix(r#"["a"]"#), None);
        // A valid pair, an escaped backslash followed by text, other escapes: untouched.
        assert_eq!(fix(&t(r#"["%ud83d%ude00", "%%ud83d", "%n%u0041"]"#)), None);
        assert_eq!(
            fix(&t(r#"["x%ud83d", "%ude00y", "%ud83d%u0041"]"#)).unwrap(),
            t(r#"["x%ufffd", "%ufffdy", "%ufffd%u0041"]"#)
        );
        assert_eq!(fix(&t(r#""%ud83d""#)).unwrap(), t(r#""%ufffd""#));
        assert_eq!(fix(&t(r#""%u12"#)), None);
        let parsed: Value =
            serde_json::from_slice(&replace_lone_surrogate_escapes(br#""e\ud83d""#).unwrap())
                .unwrap();
        assert_eq!(parsed, json!("e\u{FFFD}"));
    }

    #[test]
    fn trim_matches_ecmascript() {
        assert_eq!(js_trim("\u{FEFF} x \u{3000}"), "x");
        assert_eq!(js_trim("\u{0085}x"), "\u{0085}x");
        assert!(is_js_whitespace('\u{2005}'));
        assert!(!is_js_whitespace('\u{200B}'));
    }

    #[test]
    fn uri_component() {
        assert_eq!(
            encode_uri_component("a b|c:ç!'()*~-_."),
            "a%20b%7Cc%3A%C3%A7!'()*~-_."
        );
    }

    #[test]
    fn collation_is_not_byte_order() {
        assert_eq!(locale_compare("a_1", "a-1"), Ordering::Less);
        assert_eq!(locale_compare("a", "B"), Ordering::Less);
        assert_eq!(locale_compare("x", "x"), Ordering::Equal);
    }

    #[test]
    fn numbers() {
        assert_eq!(js_number(5.0).to_string(), "5");
        assert_eq!(js_number(-0.0).to_string(), "0");
        assert_eq!(js_number(1.5).to_string(), "1.5");
        assert_eq!(js_number(1e300).as_f64(), Some(1e300));
        assert_eq!(js_number(f64::NAN).to_string(), "0");
        assert!(is_safe_integer(3.0));
        assert!(!is_safe_integer(3.5));
        assert!(!is_safe_integer(f64::INFINITY));
        assert_eq!(finite_number(Some(&json!(2))), Some(2.0));
        assert_eq!(finite_number(Some(&json!("2"))), None);
        assert_eq!(finite_number(None), None);
    }

    #[test]
    fn number_to_string() {
        assert_eq!(js_number_to_string(f64::NAN), "NaN");
        assert_eq!(js_number_to_string(f64::INFINITY), "Infinity");
        assert_eq!(js_number_to_string(f64::NEG_INFINITY), "-Infinity");
        assert_eq!(js_number_to_string(0.0), "0");
        assert_eq!(js_number_to_string(12.5), "12.5");
        assert_eq!(js_number_to_string(1e21), "1e+21");
        assert_eq!(js_number_to_string(1.5e-7), "1.5e-7");
    }

    #[test]
    fn truthiness_and_string() {
        assert!(!truthy(None));
        assert!(!truthy(Some(&json!(null))));
        assert!(!truthy(Some(&json!(0))));
        assert!(!truthy(Some(&json!(""))));
        assert!(!truthy(Some(&json!(false))));
        assert!(truthy(Some(&json!([]))));
        assert!(truthy(Some(&json!({}))));
        assert!(truthy(Some(&json!("x"))));
        assert!(truthy(Some(&json!(-1))));
        assert_eq!(js_string(None), "undefined");
        assert_eq!(js_string(Some(&json!(null))), "null");
        assert_eq!(js_string(Some(&json!(true))), "true");
        assert_eq!(js_string(Some(&json!([1, null, "a", [2, 3]]))), "1,,a,2,3");
        assert_eq!(js_string(Some(&json!({"a": 1}))), "[object Object]");
        assert_eq!(js_string_or_empty(Some(&json!(null))), "");
        assert_eq!(js_string_or_empty(None), "");
        assert_eq!(js_string_or_empty(Some(&json!(7))), "7");
    }

    #[test]
    fn to_number() {
        let n = |v: Value| js_to_number(Some(&v));
        assert!(js_to_number(None).is_nan());
        assert_eq!(n(json!(null)), 0.0);
        assert_eq!(n(json!(true)), 1.0);
        assert_eq!(n(json!(" 12 ")), 12.0);
        assert_eq!(n(json!("")), 0.0);
        assert_eq!(n(json!("0x1F")), 31.0);
        assert_eq!(n(json!("0b101")), 5.0);
        assert_eq!(n(json!("0o17")), 15.0);
        assert!(n(json!("0x")).is_nan());
        assert!(n(json!("0xZ")).is_nan());
        assert_eq!(n(json!("-Infinity")), f64::NEG_INFINITY);
        assert_eq!(n(json!("+Infinity")), f64::INFINITY);
        assert_eq!(n(json!("1.")), 1.0);
        assert_eq!(n(json!(".5e1")), 5.0);
        assert_eq!(n(json!("-2E+2")), -200.0);
        assert!(n(json!("1e")).is_nan());
        assert!(n(json!(".")).is_nan());
        assert!(n(json!("inf")).is_nan());
        assert!(n(json!("NaN")).is_nan());
        assert!(n(json!("12px")).is_nan());
        assert_eq!(n(json!([])), 0.0);
        assert_eq!(n(json!([7])), 7.0);
        assert!(n(json!([1, 2])).is_nan());
        assert!(n(json!({})).is_nan());
    }
}
