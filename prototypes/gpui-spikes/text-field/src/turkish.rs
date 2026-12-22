//! Turkish/Azeri case mapping (Unicode SpecialCasing.txt, language-sensitive rules for `tr`/`az`).
//!
//! Rust's `str::to_uppercase`/`to_lowercase` implement only the locale-independent mappings:
//!   'i'.to_uppercase() == "I"   (Turkish needs "İ", U+0130)
//!   'I'.to_lowercase() == "i"   (Turkish needs "ı", U+0131)
//!   'İ'.to_lowercase() == "i\u{307}" (Turkish needs plain "i")
//! Bridge is a Turkish-first product, so search, mention matching and "change case" commands
//! must use these helpers whenever the UI locale is `tr`.

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum CaseLocale {
    #[default]
    Root,
    Turkish,
}

pub fn to_upper(s: &str, locale: CaseLocale) -> String {
    match locale {
        CaseLocale::Root => s.to_uppercase(),
        CaseLocale::Turkish => {
            let mut out = String::with_capacity(s.len());
            for c in s.chars() {
                match c {
                    'i' => out.push('İ'),
                    // 'ı' maps to 'I' in both locales; std already does that.
                    _ => out.extend(c.to_uppercase()),
                }
            }
            out
        }
    }
}

pub fn to_lower(s: &str, locale: CaseLocale) -> String {
    match locale {
        CaseLocale::Root => s.to_lowercase(),
        CaseLocale::Turkish => {
            let mut out = String::with_capacity(s.len());
            let mut chars = s.chars().peekable();
            while let Some(c) = chars.next() {
                match c {
                    'İ' => out.push('i'),
                    // "I" + COMBINING DOT ABOVE is the decomposed form of 'İ'.
                    'I' if chars.peek() == Some(&'\u{307}') => {
                        chars.next();
                        out.push('i');
                    }
                    'I' => out.push('ı'),
                    _ => out.extend(c.to_lowercase()),
                }
            }
            out
        }
    }
}

/// Case-insensitive fold for search/mention matching.
pub fn fold(s: &str, locale: CaseLocale) -> String {
    to_lower(s, locale)
}

/// `haystack` contains `needle`, ignoring case under `locale`.
pub fn contains_ci(haystack: &str, needle: &str, locale: CaseLocale) -> bool {
    fold(haystack, locale).contains(&fold(needle, locale))
}

#[cfg(test)]
mod tests {
    use super::*;
    use CaseLocale::*;

    #[test]
    fn dotted_and_dotless_i() {
        assert_eq!(to_upper("istanbul ılık", Turkish), "İSTANBUL ILIK");
        assert_eq!(to_lower("İSTANBUL ILIK", Turkish), "istanbul ılık");
        assert_eq!(to_lower("I\u{307}zmir", Turkish), "izmir");
        // Root locale keeps the Unicode default, which is wrong for Turkish text:
        assert_eq!(to_upper("istanbul", Root), "ISTANBUL");
        assert_eq!(to_lower("İ", Root), "i\u{307}");
    }

    #[test]
    fn other_turkish_letters_roundtrip() {
        let lower = "şğüöç ı i";
        let upper = "ŞĞÜÖÇ I İ";
        assert_eq!(to_upper(lower, Turkish), upper);
        assert_eq!(to_lower(upper, Turkish), lower);
    }

    #[test]
    fn search_folding() {
        assert!(contains_ci("Bugün DİYARBAKIR'dayım", "diyarbakır", Turkish));
        assert!(!contains_ci(
            "Bugün DİYARBAKIR'dayım",
            "diyarbakir",
            Turkish
        ));
        // Root folding gets this wrong (İ -> i̇, I -> i):
        assert!(!contains_ci("DİYARBAKIR", "diyarbakır", Root));
    }
}
