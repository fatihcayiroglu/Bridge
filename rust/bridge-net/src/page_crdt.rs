//! The shared text of a page typed together (D10-11-11, D10-12-11, ADR-0020), as the server
//! (`server/lib/pageCrdt.ts`) and the web (`client/js/core/workspace/page-crdt.ts`) keep it, for the phones and the
//! desktop. The server's copy decides; this one must agree with it to the character, so that a change made here names
//! the same letters there.
//!
//! JavaScript counts text in UTF-16 units, and so do the ids of the characters: a run's text is kept here as UTF-16
//! units for the same reason. Where this device turns an edit into changes it never cuts a pair of units that make one
//! character (an emoji), so what it sends is always whole text; what comes from elsewhere is taken as it is.

use serde::de::{self, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// A session's name: 4 to 32 of `A-Za-z0-9_-`.
pub fn replica_ok(r: &str) -> bool {
    (4..=32).contains(&r.len())
        && r.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub const MAX_CHARS: u64 = 200_000;
pub const MAX_OP_TEXT: usize = 20_000;
/// JavaScript's largest safe integer: counters above it are refused, as there.
pub const MAX_SAFE: u64 = (1 << 53) - 1;

/// The id of one character: the session that typed it and its counter.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CharId(pub String, pub u64);

impl Serialize for CharId {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        (&self.0, self.1).serialize(s)
    }
}

impl<'de> Deserialize<'de> for CharId {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Pair;
        impl<'de> Visitor<'de> for Pair {
            type Value = CharId;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("[session, counter]")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<CharId, A::Error> {
                let r: String = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(0, &self))?;
                let c: u64 = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(1, &self))?;
                if seq.next_element::<de::IgnoredAny>()?.is_some() {
                    return Err(de::Error::invalid_length(3, &self));
                }
                Ok(CharId(r, c))
            }
        }
        d.deserialize_seq(Pair)
    }
}

/// Characters typed in one go by one session: ids (r, c), (r, c + 1), … for the units of `s`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    pub r: String,
    pub c: u64,
    pub s: Vec<u16>,
    pub d: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CrdtDoc {
    pub runs: Vec<Run>,
    pub clock: u64,
}

/// One change of the shared text, as it goes over the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t")]
pub enum CrdtOp {
    /// `s` goes after the character `o` (none: at the start); its units get the ids (r, c), (r, c + 1), …
    #[serde(rename = "ins")]
    Ins {
        r: String,
        c: u64,
        o: Option<CharId>,
        s: String,
    },
    /// The characters (r, c) … (r, c + n - 1) are deleted.
    #[serde(rename = "del")]
    Del { r: String, c: u64, n: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrdtError {
    UnknownChar,
    BadOp,
    TooBig,
}

impl std::fmt::Display for CrdtError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::UnknownChar => "unknown_char",
            Self::BadOp => "bad_op",
            Self::TooBig => "too_big",
        })
    }
}

impl std::error::Error for CrdtError {}

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

/// A page that has text already: one run of it, typed by `replica`, so that every device starts from the same ids.
pub fn doc_from_text(text: &str, replica: &str) -> CrdtDoc {
    let s = units(text);
    if s.is_empty() {
        return CrdtDoc::default();
    }
    CrdtDoc {
        clock: s.len() as u64,
        runs: vec![Run {
            r: replica.to_owned(),
            c: 1,
            s,
            d: false,
        }],
    }
}

/// The visible text as UTF-16 units.
pub fn units_of(doc: &CrdtDoc) -> Vec<u16> {
    doc.runs
        .iter()
        .filter(|run| !run.d)
        .flat_map(|run| run.s.iter().copied())
        .collect()
}

/// The visible text; a unit that is half of a character (only ever typed elsewhere) is shown as U+FFFD.
pub fn text_of(doc: &CrdtDoc) -> String {
    String::from_utf16_lossy(&units_of(doc))
}

/// a before b: by counter, then by session (as JavaScript compares the strings: by UTF-16 units, here ASCII).
pub fn compare_ids(ar: &str, ac: u64, br: &str, bc: u64) -> std::cmp::Ordering {
    ac.cmp(&bc).then_with(|| ar.cmp(br))
}

fn locate(doc: &CrdtDoc, r: &str, c: u64) -> Option<(usize, usize)> {
    doc.runs.iter().enumerate().find_map(|(at, run)| {
        (run.r == r && c >= run.c && c < run.c + run.s.len() as u64)
            .then(|| (at, (c - run.c) as usize))
    })
}

fn split_at(doc: &mut CrdtDoc, at: usize, offset: usize) -> usize {
    let run = &mut doc.runs[at];
    if offset == 0 {
        return at;
    }
    if offset >= run.s.len() {
        return at + 1;
    }
    let right = Run {
        r: run.r.clone(),
        c: run.c + offset as u64,
        s: run.s.split_off(offset),
        d: run.d,
    };
    doc.runs.insert(at + 1, right);
    at + 1
}

fn valid_range(c: u64, n: u64) -> bool {
    c > 0 && c <= MAX_SAFE && n > 0 && n <= MAX_SAFE && c <= MAX_SAFE - n
}

fn overlap_of(run: &Run, r: &str, c: u64, n: u64) -> Option<(u64, u64)> {
    if run.r != r {
        return None;
    }
    let from = run.c.max(c);
    let to = (run.c + run.s.len() as u64).min(c + n);
    (from < to).then_some((from, to))
}

/// A retry must cover exactly the already known characters with the same contents.
fn is_replay(doc: &CrdtDoc, r: &str, c: u64, s: &[u16]) -> Result<bool, CrdtError> {
    let mut covered = 0u64;
    for run in &doc.runs {
        let Some((from, to)) = overlap_of(run, r, c, s.len() as u64) else {
            continue;
        };
        let known = &run.s[(from - run.c) as usize..(to - run.c) as usize];
        let sent = &s[(from - c) as usize..(to - c) as usize];
        if known != sent {
            return Err(CrdtError::BadOp);
        }
        covered += to - from;
    }
    if covered == 0 {
        return Ok(false);
    }
    if covered != s.len() as u64 {
        return Err(CrdtError::BadOp);
    }
    Ok(true)
}

fn char_count(doc: &CrdtDoc) -> u64 {
    doc.runs.iter().map(|run| run.s.len() as u64).sum()
}

/// Takes one operation in. An operation already taken in changes nothing, so it may arrive twice.
pub fn apply_op(doc: &mut CrdtDoc, op: &CrdtOp) -> Result<(), CrdtError> {
    match op {
        CrdtOp::Ins { r, c, o, s } => {
            let s = units(s);
            if s.is_empty() {
                return Ok(());
            }
            let (c, len) = (*c, s.len() as u64);
            if !valid_range(c, len)
                || s.len() > MAX_OP_TEXT
                || o.as_ref().is_some_and(|o| c <= o.1)
                || c.saturating_sub(doc.clock) > MAX_CHARS
            {
                return Err(CrdtError::BadOp);
            }
            if is_replay(doc, r, c, &s)? {
                return Ok(());
            }
            if char_count(doc) + len > MAX_CHARS {
                return Err(CrdtError::TooBig);
            }
            let mut pos = 0;
            let mut after: Option<usize> = None;
            if let Some(origin) = o {
                let (at, offset) =
                    locate(doc, &origin.0, origin.1).ok_or(CrdtError::UnknownChar)?;
                pos = split_at(doc, at, offset + 1);
                after = pos.checked_sub(1);
            }
            let start = pos;
            while pos < doc.runs.len()
                && compare_ids(&doc.runs[pos].r, doc.runs[pos].c, r, c).is_gt()
            {
                pos += 1;
            }
            let joins = pos == start
                && after.is_some_and(|a| {
                    let run = &doc.runs[a];
                    let end = run.c + run.s.len() as u64;
                    !run.d
                        && run.r == *r
                        && end == c
                        && o.as_ref().is_some_and(|o| o.0 == run.r && o.1 == end - 1)
                });
            if joins {
                doc.runs[after.expect("joins only after a run")]
                    .s
                    .extend_from_slice(&s);
            } else {
                doc.runs.insert(
                    pos,
                    Run {
                        r: r.clone(),
                        c,
                        s,
                        d: false,
                    },
                );
            }
            doc.clock = doc.clock.max(c + len - 1);
            Ok(())
        }
        CrdtOp::Del { r, c, n } => {
            let (c, n) = (*c, *n);
            if !valid_range(c, n) || n > MAX_CHARS {
                return Err(CrdtError::BadOp);
            }
            let covered: u64 = doc
                .runs
                .iter()
                .filter_map(|run| overlap_of(run, r, c, n))
                .map(|(from, to)| to - from)
                .sum();
            if covered != n {
                return Err(CrdtError::UnknownChar);
            }
            let end = c + n;
            let mut at_c = c;
            while at_c < end {
                let (at, offset) = locate(doc, r, at_c).ok_or(CrdtError::UnknownChar)?;
                let first = split_at(doc, at, offset);
                let take = (doc.runs[first].s.len() as u64).min(end - at_c);
                split_at(doc, first, take as usize);
                doc.runs[first].d = true;
                at_c += take;
            }
            doc.clock = doc.clock.max(c + n - 1);
            Ok(())
        }
    }
}

/// The id of the visible unit at `index` (0-based), or none outside the text.
pub fn id_at(doc: &CrdtDoc, index: usize) -> Option<CharId> {
    let mut left = index;
    for run in doc.runs.iter().filter(|run| !run.d) {
        if left < run.s.len() {
            return Some(CharId(run.r.clone(), run.c + left as u64));
        }
        left -= run.s.len();
    }
    None
}

/// How many visible units come before the character `id` (deleted or not); none when it is not there.
pub fn index_of_id(doc: &CrdtDoc, id: &CharId) -> Option<usize> {
    let mut index = 0usize;
    for run in &doc.runs {
        if run.r == id.0 && id.1 >= run.c && id.1 < run.c + run.s.len() as u64 {
            return Some(index + if run.d { 0 } else { (id.1 - run.c) as usize });
        }
        if !run.d {
            index += run.s.len();
        }
    }
    None
}

/// Inserts `s` where the visible text has `index` units before it; answers the operation to send.
pub fn local_insert(doc: &mut CrdtDoc, replica: &str, index: usize, s: &[u16]) -> Option<CrdtOp> {
    if s.is_empty() {
        return None;
    }
    let op = CrdtOp::Ins {
        r: replica.to_owned(),
        c: doc.clock + 1,
        o: index.checked_sub(1).and_then(|i| id_at(doc, i)),
        s: String::from_utf16_lossy(s),
    };
    apply_op(doc, &op).ok()?;
    Some(op)
}

/// Deletes `n` visible units from `index`; answers the operations to send, one for each run they were in.
pub fn local_delete(doc: &mut CrdtDoc, index: usize, n: usize) -> Vec<CrdtOp> {
    let mut ops = Vec::new();
    let (mut skip, mut left) = (index, n);
    for run in doc.runs.iter().filter(|run| !run.d) {
        if left == 0 {
            break;
        }
        if skip >= run.s.len() {
            skip -= run.s.len();
            continue;
        }
        let take = (run.s.len() - skip).min(left);
        ops.push(CrdtOp::Del {
            r: run.r.clone(),
            c: run.c + skip as u64,
            n: take as u64,
        });
        left -= take;
        skip = 0;
    }
    for op in &ops {
        apply_op(doc, op).expect("a deletion of visible characters applies");
    }
    ops
}

fn is_high(u: u16) -> bool {
    (0xD800..0xDC00).contains(&u)
}

fn is_low(u: u16) -> bool {
    (0xDC00..0xE000).contains(&u)
}

/// The operations that turn the document's text into `next`: what changed between the same start and the same end,
/// never cutting the two units of one character apart.
pub fn ops_to_text(doc: &mut CrdtDoc, replica: &str, next: &str) -> Vec<CrdtOp> {
    let now = units_of(doc);
    let next = units(next);
    if now == next {
        return Vec::new();
    }
    let mut start = 0;
    while start < now.len() && start < next.len() && now[start] == next[start] {
        start += 1;
    }
    // A pair of units is one character: if the two texts part inside one, they part before it.
    if start > 0 && is_high(now[start - 1]) {
        start -= 1;
    }
    let (mut end_now, mut end_next) = (now.len(), next.len());
    while end_now > start && end_next > start && now[end_now - 1] == next[end_next - 1] {
        end_now -= 1;
        end_next -= 1;
    }
    if end_now < now.len() && is_low(now[end_now]) && end_now > start {
        end_now += 1;
        end_next += 1;
    }
    let mut ops = local_delete(doc, start, end_now - start);
    let inserted = &next[start..end_next];
    let mut at = 0;
    while at < inserted.len() {
        let mut to = (at + MAX_OP_TEXT).min(inserted.len());
        if to < inserted.len() && is_high(inserted[to - 1]) {
            to -= 1;
        }
        if let Some(op) = local_insert(doc, replica, start + at, &inserted[at..to]) {
            ops.push(op);
        }
        at = to;
    }
    ops
}

/// Clears out deleted characters and joins runs that follow on.
pub fn compact(doc: &CrdtDoc) -> CrdtDoc {
    let mut runs: Vec<Run> = Vec::new();
    for run in doc.runs.iter().filter(|run| !run.d) {
        match runs.last_mut() {
            Some(last) if last.r == run.r && last.c + last.s.len() as u64 == run.c => {
                last.s.extend_from_slice(&run.s)
            }
            _ => runs.push(run.clone()),
        }
    }
    CrdtDoc {
        runs,
        clock: doc.clock,
    }
}

/// One operation from outside, checked as the server checks it; none when it is not one.
pub fn check_op(op: CrdtOp) -> Option<CrdtOp> {
    match &op {
        CrdtOp::Ins { r, c, o, s } => {
            let len = s.encode_utf16().count();
            let origin_ok = o
                .as_ref()
                .is_none_or(|o| replica_ok(&o.0) && o.1 > 0 && o.1 <= MAX_SAFE && *c > o.1);
            (replica_ok(r)
                && len <= MAX_OP_TEXT
                && valid_range(*c, len.max(1) as u64)
                && !s.contains('\0')
                && origin_ok)
                .then_some(op)
        }
        CrdtOp::Del { r, c, n } => {
            (replica_ok(r) && *n <= MAX_CHARS && valid_range(*c, *n)).then_some(op)
        }
    }
}

#[derive(Serialize)]
struct Encoded<'a> {
    v: u8,
    clock: u64,
    sessions: Vec<&'a str>,
    runs: Vec<serde_json::Value>,
}

/// The document in the form the server keeps and sends it: the sessions once, then each run as
/// [session, counter, text, deleted].
pub fn encode_doc(doc: &CrdtDoc) -> String {
    let mut sessions: Vec<&str> = Vec::new();
    let runs = doc
        .runs
        .iter()
        .map(|run| {
            let i = sessions
                .iter()
                .position(|s| *s == run.r)
                .unwrap_or_else(|| {
                    sessions.push(&run.r);
                    sessions.len() - 1
                });
            let text = String::from_utf16_lossy(&run.s);
            if run.d {
                serde_json::json!([i, run.c, text, 1])
            } else {
                serde_json::json!([i, run.c, text])
            }
        })
        .collect();
    serde_json::to_string(&Encoded {
        v: 1,
        clock: doc.clock,
        sessions,
        runs,
    })
    .expect("a document serializes")
}

/// Reads the server's form of the document, refusing anything the server would not have written.
pub fn decode_doc(text: &str) -> Option<CrdtDoc> {
    #[derive(Deserialize)]
    struct Raw {
        v: u8,
        clock: u64,
        sessions: Vec<String>,
        runs: Vec<Vec<serde_json::Value>>,
    }
    let raw: Raw = serde_json::from_str(text)
        .or_else(|_| serde_json::from_str(&crate::rest::mend_lone_surrogates(text)))
        .ok()?;
    if raw.v != 1 || raw.clock > MAX_SAFE || !raw.sessions.iter().all(|s| replica_ok(s)) {
        return None;
    }
    let mut unique = raw.sessions.clone();
    unique.sort();
    unique.dedup();
    if unique.len() != raw.sessions.len() {
        return None;
    }
    let mut chars = 0u64;
    let mut runs = Vec::with_capacity(raw.runs.len());
    let mut ranges: std::collections::HashMap<usize, Vec<(u64, u64)>> = Default::default();
    for one in raw.runs {
        if one.len() < 3 || one.len() > 4 {
            return None;
        }
        let i = usize::try_from(one[0].as_u64()?).ok()?;
        let c = one[1].as_u64()?;
        let s = units(one[2].as_str()?);
        let d = match one.get(3) {
            None => false,
            Some(v) if v.as_u64() == Some(1) => true,
            Some(_) => return None,
        };
        if i >= raw.sessions.len()
            || !valid_range(c, s.len() as u64)
            || c + s.len() as u64 - 1 > raw.clock
        {
            return None;
        }
        ranges.entry(i).or_default().push((c, c + s.len() as u64));
        chars += s.len() as u64;
        if chars > MAX_CHARS {
            return None;
        }
        runs.push(Run {
            r: raw.sessions[i].clone(),
            c,
            s,
            d,
        });
    }
    for seen in ranges.values_mut() {
        seen.sort_unstable();
        if seen.windows(2).any(|w| w[1].0 < w[0].1) {
            return None;
        }
    }
    Some(CrdtDoc {
        runs,
        clock: raw.clock,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ins(r: &str, c: u64, o: Option<(&str, u64)>, s: &str) -> CrdtOp {
        CrdtOp::Ins {
            r: r.into(),
            c,
            o: o.map(|(r, c)| CharId(r.into(), c)),
            s: s.into(),
        }
    }

    #[test]
    fn two_sessions_typing_at_the_same_place_agree_in_either_order() {
        let base = doc_from_text("ab", "srvr");
        let one = ins("aaaa", 3, Some(("srvr", 1)), "X");
        let two = ins("bbbb", 3, Some(("srvr", 1)), "Y");
        let mut left = base.clone();
        apply_op(&mut left, &one).unwrap();
        apply_op(&mut left, &two).unwrap();
        let mut right = base;
        apply_op(&mut right, &two).unwrap();
        apply_op(&mut right, &one).unwrap();
        assert_eq!(text_of(&left), text_of(&right));
        assert_eq!(text_of(&left), "aYXb");
        apply_op(&mut left, &one).unwrap();
        assert_eq!(
            text_of(&left),
            "aYXb",
            "an operation taken twice changes nothing"
        );
    }

    #[test]
    fn an_edit_becomes_changes_that_never_cut_an_emoji() {
        let mut doc = doc_from_text("hi 😀!", "srvr");
        let ops = ops_to_text(&mut doc, "mine", "hi 😁!");
        assert_eq!(text_of(&doc), "hi 😁!");
        for op in &ops {
            if let CrdtOp::Ins { s, .. } = op {
                assert_eq!(s, "😁", "the whole character is sent");
            }
        }
        assert_eq!(
            ops.iter()
                .filter(|op| matches!(op, CrdtOp::Del { .. }))
                .map(|op| match op {
                    CrdtOp::Del { n, .. } => *n,
                    _ => 0,
                })
                .sum::<u64>(),
            2
        );
    }

    #[test]
    fn what_the_server_would_refuse_is_refused() {
        let mut doc = doc_from_text("abc", "srvr");
        assert_eq!(
            apply_op(&mut doc, &ins("mine", 2, Some(("srvr", 2)), "x")),
            Err(CrdtError::BadOp)
        );
        assert_eq!(
            apply_op(&mut doc, &ins("mine", 9, Some(("gone", 1)), "x")),
            Err(CrdtError::UnknownChar)
        );
        let before = doc.clone();
        assert_eq!(
            apply_op(
                &mut doc,
                &CrdtOp::Del {
                    r: "srvr".into(),
                    c: 2,
                    n: 5
                }
            ),
            Err(CrdtError::UnknownChar)
        );
        assert_eq!(doc, before, "a refused deletion changes nothing");
        assert!(check_op(ins("no", 1, None, "x")).is_none());
        assert!(check_op(ins("mine", 1, None, "a\0b")).is_none());
    }

    #[test]
    fn the_server_form_is_read_and_written_the_same() {
        let mut doc = doc_from_text("Merhaba dünya", "srvr");
        ops_to_text(&mut doc, "mine", "Merhaba güzel dünya 🌍");
        let text = encode_doc(&doc);
        assert_eq!(decode_doc(&text), Some(doc.clone()));
        assert!(decode_doc(r#"{"v":1,"clock":1,"sessions":["srvr","srvr"],"runs":[]}"#).is_none());
        assert!(
            decode_doc(r#"{"v":1,"clock":1,"sessions":["srvr"],"runs":[[0,1,"ab"]]}"#).is_none()
        );
    }

    #[test]
    fn half_a_character_from_elsewhere_keeps_its_place() {
        let doc = decode_doc(
            r#"{"v":1,"clock":3,"sessions":["srvr"],"runs":[[0,1,"a\ud83d"],[0,3,"b"]]}"#,
        )
        .expect("a lone half is taken");
        assert_eq!(
            units_of(&doc).len(),
            3,
            "the half counts as one unit, as in JavaScript"
        );
        assert_eq!(text_of(&doc), "a\u{fffd}b");
    }
}
