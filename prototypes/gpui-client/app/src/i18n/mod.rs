//! Message catalogue, locale selection and bidi helpers for the GPUI client (workstream G4).
//!
//! * Locales are exactly the web client's (`client/js/core/i18n/index.ts`): tr, en, es, ru, ja, ko, zh, pt,
//!   de, fr. The fallback is Turkish, as on the web (`_detectLocale` returns `'tr'`).
//! * Every string the client shows or exposes to assistive technology is a [`Msg`]. Where the web client
//!   already has the same text, the entry names the web key and must carry the web's exact translations.
//!   `prototypes/gpui-spikes/a11y/scripts/check-i18n-web-parity.mjs` checks that. Entries without a web key
//!   are GPUI-only. Their non-Turkish/English texts still need translator review (WORKSTREAM-G4.md).
//! * Selection: `BRIDGE_LOCALE`, then the POSIX `LC_ALL`, `LC_MESSAGES` and `LANG`, then on Windows and
//!   macOS the language the person chose for the system, then Turkish. [`set_locale`] overrides at run
//!   time. The tests expect Turkish; `.cargo/config.toml` sees to that on every system.
//! * None of the web locales is right-to-left. Message and composer *content* can be (Arabic, Hebrew, …), so
//!   [`base_direction`] implements the UAX #9 paragraph-level rules P2/P3, and [`isolate`] wraps user text
//!   for display inside a localised template.

pub(crate) mod catalog;

use std::sync::atomic::{AtomicU8, Ordering};

pub use catalog::Msg;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Locale {
    Tr = 0,
    En = 1,
    Es = 2,
    Ru = 3,
    Ja = 4,
    Ko = 5,
    Zh = 6,
    Pt = 7,
    De = 8,
    Fr = 9,
}

impl Locale {
    /// Same order as `SUPPORTED_LOCALES` in the web client.
    pub const ALL: [Locale; 10] = [
        Locale::Tr,
        Locale::En,
        Locale::Es,
        Locale::Ru,
        Locale::Ja,
        Locale::Ko,
        Locale::Zh,
        Locale::Pt,
        Locale::De,
        Locale::Fr,
    ];
    pub const FALLBACK: Locale = Locale::Tr;

    /// The web client's locale code (`Locale` type in index.ts).
    pub fn code(self) -> &'static str {
        ["tr", "en", "es", "ru", "ja", "ko", "zh", "pt", "de", "fr"][self as usize]
    }

    /// BCP 47 tag, as `LOCALE_TAGS` in the web client (exposed to assistive technology as the UI language).
    pub fn tag(self) -> &'static str {
        [
            "tr-TR", "en-US", "es-ES", "ru-RU", "ja-JP", "ko-KR", "zh-CN", "pt-BR", "de-DE",
            "fr-FR",
        ][self as usize]
    }

    /// The language's own name, as `SUPPORTED_LOCALES` in the web client (for a language picker).
    pub fn native_name(self) -> &'static str {
        [
            "Türkçe",
            "English",
            "Español",
            "Русский",
            "日本語",
            "한국어",
            "简体中文",
            "Português",
            "Deutsch",
            "Français",
        ][self as usize]
    }

    /// Parse a POSIX locale (`de_DE.UTF-8@euro`), a BCP 47 tag (`pt-BR`, `zh-Hans-CN`) or a bare code.
    /// Only the language subtag decides, as in the web client (`navigator.language.split('-')[0]`).
    pub fn parse(s: &str) -> Option<Locale> {
        let lang = s
            .trim()
            .split(['_', '-', '.', '@'])
            .next()?
            .to_ascii_lowercase();
        Locale::ALL.into_iter().find(|l| l.code() == lang)
    }

    fn from_index(i: u8) -> Locale {
        Locale::ALL
            .get(i as usize)
            .copied()
            .unwrap_or(Locale::FALLBACK)
    }
}

const UNSET: u8 = u8::MAX;
static CURRENT: AtomicU8 = AtomicU8::new(UNSET);

/// Locale from the environment: `BRIDGE_LOCALE`, `LC_ALL`, `LC_MESSAGES`, `LANG` (first that names a supported
/// language; `C`/`POSIX` and unsupported languages are skipped), then from the `system`, else Turkish.
pub fn detect_locale(
    var: impl Fn(&str) -> Option<String>,
    system: impl FnOnce() -> Option<String>,
) -> Locale {
    ["BRIDGE_LOCALE", "LC_ALL", "LC_MESSAGES", "LANG"]
        .into_iter()
        .filter_map(var)
        .find_map(|v| Locale::parse(&v))
        .or_else(|| system().and_then(|v| Locale::parse(&v)))
        .unwrap_or(Locale::FALLBACK)
}

/// The language of the desktop. Linux says it in the environment.
fn system_language() -> Option<String> {
    #[cfg(any(windows, target_os = "macos"))]
    return sys_locale::get_locale();
    #[cfg(not(any(windows, target_os = "macos")))]
    None
}

/// The active locale (detected from the process environment on first use).
pub fn locale() -> Locale {
    match CURRENT.load(Ordering::Relaxed) {
        UNSET => {
            let l = detect_locale(
                |k| std::env::var(k).ok().filter(|v| !v.is_empty()),
                system_language,
            );
            CURRENT.store(l as u8, Ordering::Relaxed);
            l
        }
        i => Locale::from_index(i),
    }
}

/// Switch the UI language at run time (views re-read the catalogue on their next render).
pub fn set_locale(l: Locale) {
    CURRENT.store(l as u8, Ordering::Relaxed);
}

/// Catalogue text for `msg` in locale `l`.
pub fn text(l: Locale, msg: Msg) -> &'static str {
    catalog::entry(msg).texts[l as usize]
}

/// The web client key this message mirrors (`client/js/core/i18n/*.ts`), or None for GPUI-only text.
pub fn web_key(msg: Msg) -> Option<&'static str> {
    catalog::entry(msg).web
}

/// Catalogue text in the active locale.
pub fn t(msg: Msg) -> &'static str {
    text(locale(), msg)
}

/// Fill `{name}` placeholders. Arguments are inserted verbatim (they are never re-scanned for placeholders).
pub fn fill(template: &str, args: &[(&str, &str)]) -> String {
    let mut out =
        String::with_capacity(template.len() + args.iter().map(|(_, v)| v.len()).sum::<usize>());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        match after.find('}').and_then(|close| {
            args.iter()
                .find(|(k, _)| *k == &after[..close])
                .map(|(_, v)| (*v, close))
        }) {
            Some((value, close)) => {
                out.push_str(value);
                rest = &after[close + 1..];
            }
            None => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// `value` with as many digits after the point as asked for, and the point or comma of the language.
pub fn number_in(l: Locale, value: f64, digits: usize) -> String {
    let plain = format!("{value:.digits$}");
    match l {
        Locale::En | Locale::Ja | Locale::Ko | Locale::Zh => plain,
        _ => plain.replace('.', ","),
    }
}

/// The sign stands where the web client's `percent()` puts it: "%12,5", "12.5%", "12,5 %".
pub fn percent_in(l: Locale, value: f64, digits: usize) -> String {
    let n = number_in(l, value, digits);
    match l {
        Locale::Tr => format!("%{n}"),
        Locale::En | Locale::Ja | Locale::Ko | Locale::Zh | Locale::Pt => format!("{n}%"),
        Locale::Es | Locale::Ru | Locale::De | Locale::Fr => format!("{n}\u{a0}%"),
    }
}

/// [`number_in`] the active locale.
pub fn number(value: impl Into<f64>, digits: usize) -> String {
    number_in(locale(), value.into(), digits)
}

/// [`percent_in`] the active locale.
pub fn percent(value: impl Into<f64>, digits: usize) -> String {
    percent_in(locale(), value.into(), digits)
}

/// [`t`] then [`fill`].
pub fn tf(msg: Msg, args: &[(&str, &str)]) -> String {
    fill(t(msg), args)
}

/// What is said for as long as it shows. It is kept as the message, not as its words: these are
/// looked up when it is drawn, so they follow the language that is chosen meanwhile.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Said {
    Msg(Msg),
    /// With the one number it has a place for, by the name of that place.
    Counted(Msg, &'static str, u64),
    /// The words of somebody else, which are in no catalogue.
    Words(String),
}

impl Said {
    pub fn text(&self, l: Locale) -> String {
        match self {
            Said::Msg(msg) => text(l, *msg).into(),
            Said::Counted(msg, place, count) => textf(l, *msg, &[(place, &count.to_string())]),
            Said::Words(words) => words.clone(),
        }
    }
}

impl std::fmt::Display for Said {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.text(locale()))
    }
}

impl From<Msg> for Said {
    fn from(msg: Msg) -> Self {
        Said::Msg(msg)
    }
}

impl From<&str> for Said {
    fn from(words: &str) -> Self {
        Said::Words(words.into())
    }
}

/// "What: why": an error under the name of what it happened to.
pub fn labeled(label: Msg, error: &str) -> String {
    tf(Msg::LabeledError, &[("label", t(label)), ("error", error)])
}

/// [`text`] then [`fill`] (explicit locale; used by tests and by callers that render several locales).
pub fn textf(l: Locale, msg: Msg, args: &[(&str, &str)]) -> String {
    fill(text(l, msg), args)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    LeftToRight,
    RightToLeft,
}

/// Bidi class of `c` restricted to what P2/P3 needs: `Some(RightToLeft)` for strong R/AL, `Some(LeftToRight)`
/// for strong L, `None` for everything else (digits, punctuation, marks, symbols, spaces).
///
/// Strong R/AL is approximated as an alphabetic character in the right-to-left script blocks (Hebrew, Arabic,
/// Syriac, Thaana, NKo, Samaritan, Mandaic, the Arabic extensions and presentation forms, and the
/// supplementary RTL ranges). Strong L is any other alphabetic character, which covers Latin, Cyrillic, Greek,
/// CJK, Hangul, kana, Indic scripts and so on. RLM/ALM and LRM are honoured. Known gap against the full UAX #9
/// tables: combining marks that Unicode also lists as Alphabetic (some Arabic harakat) count as strong here,
/// which only matters for text that starts with a bare mark.
pub fn strong_direction(c: char) -> Option<Direction> {
    match c {
        '\u{200E}' => return Some(Direction::LeftToRight),
        '\u{200F}' | '\u{061C}' => return Some(Direction::RightToLeft),
        _ => {}
    }
    if !c.is_alphabetic() {
        return None;
    }
    let u = c as u32;
    let rtl = matches!(u,
        0x0590..=0x08FF        // Hebrew … Arabic Extended-A
        | 0xFB1D..=0xFDFF      // Hebrew and Arabic presentation forms (A)
        | 0xFE70..=0xFEFF      // Arabic presentation forms B
        | 0x10800..=0x10FFF    // supplementary RTL scripts (Cypriot … Arabic Extended-C)
        | 0x1E800..=0x1EFFF); // Mende Kikakui, Adlam, Arabic mathematical alphabetic symbols, …
    Some(if rtl {
        Direction::RightToLeft
    } else {
        Direction::LeftToRight
    })
}

/// UAX #9 P2/P3: the direction of the first strong character, skipping text inside isolates (LRI/RLI/FSI …
/// PDI). `None` when the text has no strong character (then the caller keeps its own default: the UI
/// direction, left-to-right for every supported locale).
pub fn base_direction(text: &str) -> Option<Direction> {
    let mut isolate_depth = 0usize;
    for c in text.chars() {
        match c {
            '\u{2066}' | '\u{2067}' | '\u{2068}' => isolate_depth += 1,
            '\u{2069}' => isolate_depth = isolate_depth.saturating_sub(1),
            _ if isolate_depth == 0 => {
                if let Some(d) = strong_direction(c) {
                    return Some(d);
                }
            }
            _ => {}
        }
    }
    None
}

/// True when the first strong character of `text` is right-to-left.
pub fn is_rtl(text: &str) -> bool {
    base_direction(text) == Some(Direction::RightToLeft)
}

/// Wrap user-supplied text in FIRST STRONG ISOLATE … POP DIRECTIONAL ISOLATE so that, when it is shown inside a
/// localised template ("{author}: {content}"), an RTL name cannot reorder the surrounding punctuation or text.
/// For visual rendering only. Accessibility labels use the node's text direction instead, because some speech
/// engines spell out format characters.
pub fn isolate(user_text: &str) -> String {
    format!("\u{2068}{user_text}\u{2069}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chess_activity_name_uses_the_selected_locale() {
        assert_eq!(text(Locale::Tr, Msg::ChessActivity), "Satranç");
        assert_eq!(text(Locale::En, Msg::ChessActivity), "Chess");
    }

    #[test]
    fn parses_posix_bcp47_and_bare_codes() {
        assert_eq!(Locale::parse("de_DE.UTF-8@euro"), Some(Locale::De));
        assert_eq!(Locale::parse("pt-BR"), Some(Locale::Pt));
        assert_eq!(Locale::parse("zh-Hans-CN"), Some(Locale::Zh));
        assert_eq!(Locale::parse("JA"), Some(Locale::Ja));
        assert_eq!(Locale::parse("C"), None);
        assert_eq!(Locale::parse("ar_EG.UTF-8"), None);
        assert_eq!(Locale::parse(""), None);
    }

    fn env(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |k| {
            pairs
                .iter()
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.to_string())
        }
    }

    #[test]
    fn detection_order_and_fallback() {
        assert_eq!(detect_locale(env(&[]), || None), Locale::Tr);
        assert_eq!(
            detect_locale(env(&[("LANG", "fr_FR.UTF-8")]), || None),
            Locale::Fr
        );
        assert_eq!(
            detect_locale(
                env(&[("LANG", "fr_FR.UTF-8"), ("LC_ALL", "ko_KR.UTF-8")]),
                || None
            ),
            Locale::Ko
        );
        assert_eq!(
            detect_locale(
                env(&[("LC_ALL", "C.UTF-8"), ("LANG", "ru_RU.UTF-8")]),
                || None
            ),
            Locale::Ru
        );
        assert_eq!(
            detect_locale(env(&[("LC_ALL", "ko_KR"), ("BRIDGE_LOCALE", "en")]), || {
                None
            }),
            Locale::En
        );
        assert_eq!(
            detect_locale(env(&[("BRIDGE_LOCALE", "ar")]), || None),
            Locale::Tr
        );
        let german = || Some("de-DE".to_string());
        assert_eq!(detect_locale(env(&[]), german), Locale::De);
        assert_eq!(detect_locale(env(&[("LANG", "C")]), german), Locale::De);
        assert_eq!(detect_locale(env(&[("LANG", "fr_FR")]), german), Locale::Fr);
        let arabic = || Some("ar-SA".to_string());
        assert_eq!(detect_locale(env(&[]), arabic), Locale::Tr);
    }

    #[test]
    fn locale_tables_match_web_index() {
        let codes: Vec<_> = Locale::ALL.iter().map(|l| l.code()).collect();
        assert_eq!(
            codes,
            ["tr", "en", "es", "ru", "ja", "ko", "zh", "pt", "de", "fr"]
        );
        assert_eq!(Locale::Pt.tag(), "pt-BR");
        assert_eq!(Locale::Zh.native_name(), "简体中文");
        for l in Locale::ALL {
            assert_eq!(Locale::from_index(l as u8), l);
            assert_eq!(Locale::parse(l.tag()), Some(l));
        }
    }

    #[test]
    fn fill_replaces_only_known_placeholders_and_never_rescans() {
        assert_eq!(fill("{a} and {b}", &[("a", "1"), ("b", "2")]), "1 and 2");
        assert_eq!(
            fill("{a} {unknown} {", &[("a", "{b}"), ("b", "X")]),
            "{b} {unknown} {"
        );
        assert_eq!(fill("no placeholders", &[]), "no placeholders");
        assert_eq!(fill("{a}{a}", &[("a", "ışğ")]), "ışğışğ");
    }

    #[test]
    fn base_direction_follows_p2_p3() {
        use Direction::*;
        assert_eq!(base_direction("Merhaba"), Some(LeftToRight));
        assert_eq!(base_direction("مرحبا بالعالم"), Some(RightToLeft));
        assert_eq!(base_direction("שלום"), Some(RightToLeft));
        // Digits, punctuation and emoji are not strong; the first letter decides.
        assert_eq!(base_direction("123, 👩‍🔬 — שלום world"), Some(RightToLeft));
        assert_eq!(base_direction("١٢٣ hello"), Some(LeftToRight));
        // Text inside an isolate is skipped (P2).
        assert_eq!(
            base_direction("\u{2068}שלום\u{2069} hello"),
            Some(LeftToRight)
        );
        assert_eq!(base_direction("\u{2067}hello\u{2069}"), None);
        // Marks.
        assert_eq!(base_direction("\u{200F}abc"), Some(RightToLeft));
        assert_eq!(base_direction("\u{200E}שלום"), Some(LeftToRight));
        assert_eq!(base_direction("12345 !?"), None);
        assert_eq!(base_direction(""), None);
        // CJK, Hangul and Cyrillic are strong L.
        assert_eq!(base_direction("「こんにちは」"), Some(LeftToRight));
        assert_eq!(base_direction("안녕"), Some(LeftToRight));
        assert_eq!(base_direction("Привет"), Some(LeftToRight));
        assert!(is_rtl("  مرحبا"));
        assert!(!is_rtl("  hi مرحبا"));
    }

    #[test]
    fn isolate_wraps_with_fsi_pdi() {
        assert_eq!(isolate("שלום"), "\u{2068}שלום\u{2069}");
        assert_eq!(
            base_direction(&format!("{}: hello", isolate("שלום"))),
            Some(Direction::LeftToRight)
        );
    }

    #[test]
    fn numbers_and_percents_are_written_as_the_language_writes_them() {
        // What `Intl.NumberFormat(tag, { style: 'percent' })` gives, which the web client uses.
        let told = Locale::ALL.map(|l| percent_in(l, 12.5, 1));
        let spaced = "12,5\u{a0}%";
        let expected = [
            "%12,5", "12.5%", spaced, spaced, "12.5%", "12.5%", "12.5%", "12,5%", spaced, spaced,
        ];
        assert_eq!(told, expected);
        assert_eq!(number_in(Locale::De, 2.04, 1), "2,0");
        assert_eq!(number_in(Locale::En, 40., 0), "40");
    }

    #[test]
    fn set_locale_overrides_detection() {
        // The only test that touches the process-wide locale; every other test passes a locale explicitly.
        set_locale(Locale::Ja);
        assert_eq!(locale(), Locale::Ja);
        assert_eq!(t(Msg::MessagesList), "メッセージ");
        set_locale(Locale::En);
        assert_eq!(tf(Msg::VoiceFailed, &[("error", "x")]), "failed: x");
    }
}
