//! The few marks people type into a message to make a word stand out: `**bold**`, `*slanted*` or
//! `_slanted_`, `__underlined__`, `~~struck~~`, `` `code` `` and blocks of code between three backticks. The same marks
//! the web client knows. What is not closed is shown as it was typed, a backslash keeps the next mark
//! as a letter, and nothing inside code is read as a mark.

/// How a run of letters looks.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Look {
    pub bold: bool,
    pub slanted: bool,
    pub struck: bool,
    pub underlined: bool,
    pub code: bool,
}

/// A run of text that looks one way, or a block of code on lines of its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Run {
    Text(String, Look),
    Block(String),
}

/// Splits a message into runs. Lines stay as they were typed; only the marks are taken out.
pub fn runs(text: &str) -> Vec<Run> {
    let mut out = vec![];
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        let after = &rest[start + 3..];
        let Some(end) = after.find("```") else {
            break;
        };
        inline(&rest[..start], &mut out);
        let body = &after[..end];
        // A language name on the first line is not part of the code.
        let body = match body.split_once('\n') {
            Some((first, code)) if !first.trim().is_empty() && !first.contains(' ') => code,
            _ => body.strip_prefix('\n').unwrap_or(body),
        };
        out.push(Run::Block(
            body.strip_suffix('\n').unwrap_or(body).to_string(),
        ));
        rest = &after[end + 3..];
        rest = rest.strip_prefix('\n').unwrap_or(rest);
    }
    inline(rest, &mut out);
    out
}

/// The marks inside a line, one character at a time.
fn inline(text: &str, out: &mut Vec<Run>) {
    let chars: Vec<char> = text.chars().collect();
    let mut look = Look::default();
    let mut now = String::new();
    let mut at = 0;
    let flush = |now: &mut String, look: Look, out: &mut Vec<Run>| {
        if now.is_empty() {
            return;
        }
        match out.last_mut() {
            Some(Run::Text(last, was)) if *was == look => last.push_str(now),
            _ => out.push(Run::Text(now.clone(), look)),
        }
        now.clear();
    };
    while at < chars.len() {
        let c = chars[at];
        if c == '\\' && chars.get(at + 1).is_some_and(|n| "*_~`\\".contains(*n)) && !look.code {
            now.push(chars[at + 1]);
            at += 2;
            continue;
        }
        if c == '`' && (look.code || closes(&chars, at + 1, &['`'])) {
            flush(&mut now, look, out);
            look.code = !look.code;
            at += 1;
            continue;
        }
        if look.code {
            now.push(c);
            at += 1;
            continue;
        }
        let two = |m: char| c == m && chars.get(at + 1) == Some(&m);
        if two('*') && (look.bold || closes(&chars, at + 2, &['*', '*'])) {
            flush(&mut now, look, out);
            look.bold = !look.bold;
            at += 2;
            continue;
        }
        if two('~') && (look.struck || closes(&chars, at + 2, &['~', '~'])) {
            flush(&mut now, look, out);
            look.struck = !look.struck;
            at += 2;
            continue;
        }
        // An underscore only marks at the edge of a word, so that snake_case stays as it is.
        let edge = |at: usize| {
            chars
                .get(at)
                .is_none_or(|c| !c.is_alphanumeric() && *c != '_')
        };
        let under = match look.underlined {
            true => edge(at + 2),
            false => at == 0 || edge(at - 1),
        };
        if two('_') && under && (look.underlined || closes(&chars, at + 2, &['_', '_'])) {
            flush(&mut now, look, out);
            look.underlined = !look.underlined;
            at += 2;
            continue;
        }
        let slants = match c {
            '*' => true,
            '_' if look.slanted => edge(at + 1),
            '_' => at == 0 || edge(at - 1),
            _ => false,
        };
        if slants && (look.slanted || closes(&chars, at + 1, &[c])) {
            flush(&mut now, look, out);
            look.slanted = !look.slanted;
            at += 1;
            continue;
        }
        now.push(c);
        at += 1;
    }
    // What was opened and never closed was taken for a mark only if it was closed; so here the
    // look is plain again, and nothing is lost.
    flush(&mut now, look, out);
}

/// Whether the mark comes again later, with something between, and before the end of the line.
fn closes(chars: &[char], from: usize, mark: &[char]) -> bool {
    // A single mark right after itself is two of them, which is another mark.
    let first = chars.get(from);
    if first.is_none_or(|c| c.is_whitespace() || (mark.len() == 1 && *c == mark[0])) {
        return false;
    }
    let mut at = from + 1;
    while at + mark.len() <= chars.len() {
        if chars[at] == '\n' && mark[0] != '`' {
            return false;
        }
        if chars[at] == '\\' {
            at += 2;
            continue;
        }
        if chars[at..at + mark.len()] == *mark && !chars[at - 1].is_whitespace() {
            return true;
        }
        at += 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(t: &str, look: Look) -> Run {
        Run::Text(t.into(), look)
    }
    const PLAIN: Look = Look {
        bold: false,
        slanted: false,
        struck: false,
        underlined: false,
        code: false,
    };
    const BOLD: Look = Look {
        bold: true,
        ..PLAIN
    };
    const SLANTED: Look = Look {
        slanted: true,
        ..PLAIN
    };
    const CODE: Look = Look {
        code: true,
        ..PLAIN
    };

    #[test]
    fn plain_words_stay_one_run() {
        assert_eq!(runs("merhaba dünya"), [text("merhaba dünya", PLAIN)]);
        assert!(runs("").is_empty());
    }

    #[test]
    fn marks_are_taken_out_and_the_words_keep_their_look() {
        assert_eq!(
            runs("a **kalın** ve *eğik* ve ~~çizik~~"),
            [
                text("a ", PLAIN),
                text("kalın", BOLD),
                text(" ve ", PLAIN),
                text("eğik", SLANTED),
                text(" ve ", PLAIN),
                text(
                    "çizik",
                    Look {
                        struck: true,
                        ..PLAIN
                    }
                ),
            ]
        );
        assert_eq!(
            runs("***both***"),
            [text(
                "both",
                Look {
                    bold: true,
                    slanted: true,
                    ..PLAIN
                }
            )]
        );
    }

    #[test]
    fn what_is_not_closed_is_shown_as_typed() {
        assert_eq!(runs("2 * 3 = 6"), [text("2 * 3 = 6", PLAIN)]);
        assert_eq!(runs("**yarım"), [text("**yarım", PLAIN)]);
        assert_eq!(runs("a ` b"), [text("a ` b", PLAIN)]);
        assert_eq!(runs("* list item"), [text("* list item", PLAIN)]);
    }

    #[test]
    fn snake_case_and_escapes_stay_letters() {
        assert_eq!(runs("my_long_name"), [text("my_long_name", PLAIN)]);
        assert_eq!(
            runs("_eğik_ yazı"),
            [text("eğik", SLANTED), text(" yazı", PLAIN)]
        );
        assert_eq!(runs(r"\*not\* bold"), [text("*not* bold", PLAIN)]);
    }

    #[test]
    fn nothing_inside_code_is_a_mark() {
        assert_eq!(
            runs("run `a **b** c` now"),
            [
                text("run ", PLAIN),
                text("a **b** c", CODE),
                text(" now", PLAIN)
            ]
        );
    }

    #[test]
    fn a_block_of_code_stands_on_its_own_without_its_language() {
        assert_eq!(
            runs("bak:\n```rust\nfn main() {\n    **x**\n}\n```\nbitti"),
            [
                text("bak:\n", PLAIN),
                Run::Block("fn main() {\n    **x**\n}".into()),
                text("bitti", PLAIN),
            ]
        );
        assert_eq!(runs("```a b```"), [Run::Block("a b".into())]);
        assert_eq!(runs("``` open"), [text("``` open", PLAIN)]);
    }

    #[test]
    fn two_underscores_underline_as_on_the_web() {
        let under = Look {
            underlined: true,
            ..PLAIN
        };
        assert_eq!(
            runs("__altı__ çizili"),
            [text("altı", under), text(" çizili", PLAIN)]
        );
        assert_eq!(runs("a__b__c"), [text("a__b__c", PLAIN)]);
    }

    #[test]
    fn marks_end_at_the_end_of_a_line() {
        assert_eq!(runs("**a\nb**"), [text("**a\nb**", PLAIN)]);
    }
}
