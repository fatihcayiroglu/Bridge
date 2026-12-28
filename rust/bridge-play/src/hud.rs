//! The games' own lines in the reader's language.
//!
//! The rules, shared with the server and compared with the TypeScript games word for word, write
//! score, clock and events in English with player ids. The catalogue's English text of a line is
//! also its pattern: it finds the line and its parts, which then go into the translation.
//! Only what the game itself wrote is matched; names come in last, so a name changes nothing.
//! The texts are the desktop client's catalogue (`hud_texts.rs`, written by `native-mobile/tools/strings.mjs`).

use crate::hud_texts::HUD;

/// The ten languages, in the order of the catalogue and of the web client's `SUPPORTED_LOCALES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Locale {
    Tr = 0,
    #[default]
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
    pub const ALL: [Self; 10] = [
        Self::Tr,
        Self::En,
        Self::Es,
        Self::Ru,
        Self::Ja,
        Self::Ko,
        Self::Zh,
        Self::Pt,
        Self::De,
        Self::Fr,
    ];

    /// From a language tag such as `tr`, `pt-BR` or `zh_Hans`; English for any other.
    pub fn from_tag(tag: &str) -> Self {
        let language = tag
            .split(['-', '_'])
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        let codes = ["tr", "en", "es", "ru", "ja", "ko", "zh", "pt", "de", "fr"];
        let at = codes.iter().position(|c| *c == language);
        at.map_or(Self::En, |i| Self::ALL[i])
    }
}

/// `template` with each `{name}` that `args` knows replaced by its value; nothing is read twice.
pub fn fill(template: &str, args: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let known = after.find('}').and_then(|close| {
            let value = args.iter().find(|(k, _)| *k == &after[..close]);
            value.map(|(_, v)| (*v, close))
        });
        match known {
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

/// Every line a game can write.
fn patterns() -> &'static [[&'static str; 10]] {
    &HUD
}

type Parts<'a> = Vec<(&'static str, &'a str)>;

fn fits(name: &str, value: &str) -> bool {
    match name {
        // Text of its own.
        "event" | "clues" | "levers" | "name" | "names" | "team" | "group" => !value.is_empty(),
        "lives" => value
            .chars()
            .all(|c| c == '♥' || c == ' ' || c.is_ascii_digit()),
        _ => !value.is_empty() && !value.contains(char::is_whitespace),
    }
}

/// The parts of `line`, if it is this pattern.
fn read<'a>(pattern: &'static str, line: &'a str) -> Option<Parts<'a>> {
    let (start, mut pattern) = pattern.split_at(pattern.find('{').unwrap_or(pattern.len()));
    let mut line = line.strip_prefix(start)?;
    let mut parts = Parts::new();
    while !pattern.is_empty() {
        let (name, after) = pattern.strip_prefix('{')?.split_once('}')?;
        let next = after.find('{').unwrap_or(after.len());
        let (literal, rest) = after.split_at(next);
        let end = if rest.is_empty() {
            line.strip_suffix(literal)?.len()
        } else {
            line.find(literal)?
        };
        let value = &line[..end];
        let same = |(old, before): &(&str, &str)| *old != name || *before == value;
        if !fits(name, value) || !parts.iter().all(same) {
            return None;
        }
        parts.push((name, value));
        line = &line[end + literal.len()..];
        pattern = rest;
    }
    line.is_empty().then_some(parts)
}

/// `line` in this language, with `named` putting names in place of ids. `None` if no pattern fits.
fn translated(l: Locale, line: &str, named: &dyn Fn(&str) -> String) -> Option<String> {
    let english = |e: &'static [&'static str; 10]| e[Locale::En as usize];
    // "Turn: x" is also "{who}: …": the pattern with more words of its own is meant.
    let words = |parts: &Parts| line.len() - parts.iter().map(|(_, v)| v.len()).sum::<usize>();
    let (entry, parts) = patterns()
        .iter()
        .filter_map(|e| Some((e, read(english(e), line)?)))
        .max_by_key(|(_, parts)| words(parts))?;
    let list = |text: &str, separator: &str| {
        let each = text.split(separator).map(|t| hud_line(l, t, named));
        each.collect::<Vec<_>>().join(separator)
    };
    let shown: Vec<(&str, String)> = parts
        .into_iter()
        .map(|(name, value)| {
            let value = match name {
                "clues" => list(value, " | "),
                "levers" => list(value, " · "),
                "event" | "team" | "group" => hud_line(l, value, named),
                "who" | "whom" | "names" => named(value),
                _ => value.to_owned(),
            };
            (name, value)
        })
        .collect();
    let args: Vec<(&str, &str)> = shown.iter().map(|(k, v)| (*k, v.as_str())).collect();
    Some(fill(entry[l as usize], &args))
}

/// One line of a game. A line this client does not know (a newer server) stays as it is.
pub fn hud_line(l: Locale, line: &str, named: &dyn Fn(&str) -> String) -> String {
    translated(l, line, named)
        .or_else(|| {
            // Tower Chaos lists all players in one line.
            let each = line.split(" · ").map(|part| translated(l, part, named));
            Some(each.collect::<Option<Vec<_>>>()?.join(" · "))
        })
        .unwrap_or_else(|| named(line))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use serde_json::Value;

    use super::*;

    fn as_is(text: &str) -> String {
        text.to_owned()
    }

    /// Every line and event in what the TypeScript games were recorded to show.
    fn recorded() -> BTreeSet<String> {
        fn walk(v: &Value, lines: &mut BTreeSet<String>) {
            match v {
                Value::Object(fields) => {
                    for (key, v) in fields {
                        match v {
                            Value::Array(hud) if key == "hud" => {
                                lines.extend(hud.iter().filter_map(|l| Some(l.as_str()?.into())));
                            }
                            Value::String(event) if key == "event" => {
                                lines.insert(event.clone());
                            }
                            _ => walk(v, lines),
                        }
                    }
                }
                Value::Array(items) => items.iter().for_each(|v| walk(v, lines)),
                _ => {}
            }
        }
        let vectors = concat!(env!("CARGO_MANIFEST_DIR"), "/../bridge-game-core/vectors");
        let mut lines = BTreeSet::new();
        for game in [
            "views",
            "dodgeball",
            "escape",
            "football",
            "golf",
            "hideseek",
            "kart-race",
            "lastone",
            "parkour",
            "pool",
            "tower-game",
        ] {
            let text = std::fs::read_to_string(format!("{vectors}/{game}.json")).unwrap();
            walk(&serde_json::from_str(&text).unwrap(), &mut lines);
        }
        lines.remove("");
        lines
    }

    #[test]
    fn every_line_the_games_were_recorded_to_write_is_translated() {
        let lines = recorded();
        assert!(lines.len() > 100, "{}", lines.len());
        for line in &lines {
            assert_eq!(&hud_line(Locale::En, line, &as_is), line, "nothing is lost");
            let known = translated(Locale::Tr, line, &as_is).is_some()
                || line
                    .split(" · ")
                    .all(|p| translated(Locale::Tr, p, &as_is).is_some());
            assert!(known, "{line}");
        }
    }

    #[test]
    fn every_pattern_finds_itself_and_not_another_one() {
        for entry in patterns() {
            let sample = |name: &str| match name {
                "event" => "kick-off",
                "clues" => "Painting: levers UP · down",
                "levers" => "UP · down",
                "team" => "Blue",
                "group" => "solids",
                "names" => "p1, p2",
                "name" => "Lantern Lane",
                "lives" => "♥♥ 3",
                "who" => "p1",
                "whom" => "p2",
                _ => "7",
            };
            let names = [
                "event", "clues", "levers", "team", "group", "names", "name", "lives", "who",
                "whom", "a", "all", "b", "digit", "falls", "n", "of", "par", "pos", "s", "speed",
                "time",
            ];
            let args: Vec<_> = names.iter().map(|n| (*n, sample(n))).collect();
            let line = fill(entry[Locale::En as usize], &args);
            assert!(!line.contains('{'), "{line}");
            assert_eq!(hud_line(Locale::En, &line, &as_is), line);
            let args: Vec<_> = args
                .iter()
                .map(|(k, v)| (*k, hud_line(Locale::De, v, &as_is)))
                .collect();
            let args: Vec<_> = args.iter().map(|(k, v)| (*k, v.as_str())).collect();
            assert_eq!(
                hud_line(Locale::De, &line, &as_is),
                fill(entry[Locale::De as usize], &args),
                "{line}"
            );
        }
    }

    #[test]
    fn parts_are_translated_and_names_are_only_filled_in() {
        let named = |id: &str| id.replace("p1", "Turn: {who} wins").replace("p2", "Ayşe");
        let tr = |line: &str| hud_line(Locale::Tr, line, &named);
        assert_eq!(
            tr("GOAL for Blue (p2) — restart in 1.5 s"),
            "GOL: Mavi (Ayşe) · 1.5 sn sonra devam"
        );
        assert_eq!(tr("Turn: p1"), "Sıra: Turn: {who} wins");
        assert_eq!(
            tr("p2 (you): ♥♥ 3 · p1:  0"),
            "Ayşe (sen): ♥♥ 3 · Turn: {who} wins:  0"
        );
        assert_eq!(
            tr(
                "Your clues: Note II: position II of the keypad code is 7 | Painting: levers UP · down"
            ),
            "İpuçların: Not II: kodun II. hanesi 7 | Tablo: kollar YUKARI · aşağı"
        );
        assert_eq!(tr("p2 does something new"), "Ayşe does something new");
    }
}

#[cfg(test)]
mod more {
    use super::*;

    #[test]
    fn a_language_tag_chooses_one_of_the_ten() {
        assert_eq!(Locale::from_tag("tr-TR"), Locale::Tr);
        assert_eq!(Locale::from_tag("zh_Hans"), Locale::Zh);
        assert_eq!(Locale::from_tag("PT-br"), Locale::Pt);
        assert_eq!(Locale::from_tag("nl"), Locale::En);
        assert_eq!(Locale::from_tag(""), Locale::En);
    }

    #[test]
    fn fill_replaces_only_known_placeholders_and_never_rescans() {
        assert_eq!(fill("{a} and {b}", &[("a", "1"), ("b", "2")]), "1 and 2");
        assert_eq!(
            fill("{a} {unknown} {", &[("a", "{b}"), ("b", "X")]),
            "{b} {unknown} {"
        );
        assert_eq!(fill("{a}{a}", &[("a", "ışğ")]), "ışğışğ");
    }
}
