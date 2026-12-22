//! Incremental updates for GPUI's virtualised `list`: turn "rows before" → "rows after" into the
//! smallest set of `ListState::splice` calls, so a new message, an edit, a reaction or a delete
//! re-measures only the rows it touched and the scroll anchor survives. A full `reset` happens only
//! when the list shows a different log (channel/conversation switch) or starts empty.

use std::{
    hash::{Hash, Hasher},
    ops::Range,
};

/// One rendered row: its id and a fingerprint of everything that affects its height or content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rendered {
    pub id: String,
    pub fingerprint: u64,
}

impl Rendered {
    pub fn new(id: &str, parts: impl Hash) -> Self {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        parts.hash(&mut h);
        Self {
            id: id.to_string(),
            fingerprint: h.finish(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListPlan {
    /// Nothing changed.
    Keep,
    /// Different log or first fill: `reset(count)`.
    Reset(usize),
    /// Apply in order: each `(old_range, new_count)` is one `splice`, indices as of that moment.
    Splices(Vec<(Range<usize>, usize)>),
}

/// Plan the update. `same_log` is false after a channel/conversation switch.
pub fn plan(old: &[Rendered], new: &[Rendered], same_log: bool) -> ListPlan {
    if !same_log {
        return ListPlan::Reset(new.len());
    }
    if old.is_empty() {
        return if new.is_empty() {
            ListPlan::Keep
        } else {
            ListPlan::Reset(new.len())
        };
    }
    if old == new {
        return ListPlan::Keep;
    }
    // Common prefix and suffix by id (not overlapping).
    let prefix = old
        .iter()
        .zip(new)
        .take_while(|(a, b)| a.id == b.id)
        .count();
    let max_suffix = old.len().min(new.len()) - prefix;
    let suffix = old
        .iter()
        .rev()
        .zip(new.iter().rev())
        .take(max_suffix)
        .take_while(|(a, b)| a.id == b.id)
        .count();
    let mut out = Vec::new();
    // 1. rows kept in the prefix whose content changed (indices are not shifted yet)
    for i in 0..prefix {
        if old[i].fingerprint != new[i].fingerprint {
            out.push((i..i + 1, 1));
        }
    }
    // 2. the changed middle, as one splice
    let old_mid = old.len() - suffix - prefix;
    let new_mid = new.len() - suffix - prefix;
    if old_mid > 0 || new_mid > 0 {
        out.push((prefix..prefix + old_mid, new_mid));
    }
    // 3. rows kept in the suffix whose content changed, at their new indices
    let new_suffix_start = new.len() - suffix;
    let old_suffix_start = old.len() - suffix;
    for k in 0..suffix {
        if old[old_suffix_start + k].fingerprint != new[new_suffix_start + k].fingerprint {
            let i = new_suffix_start + k;
            out.push((i..i + 1, 1));
        }
    }
    if out.is_empty() {
        ListPlan::Keep
    } else {
        ListPlan::Splices(out)
    }
}

/// Apply a plan to a plain vector the way `ListState` applies splices (tests use it to prove a
/// plan turns `old` into `new`; `None` marks an item that was reset rather than kept).
pub fn apply_to<T: Clone>(old: &[T], new: &[T], plan: &ListPlan) -> Vec<Option<T>> {
    match plan {
        ListPlan::Keep => old.iter().cloned().map(Some).collect(),
        ListPlan::Reset(n) => vec![None; *n],
        ListPlan::Splices(s) => {
            let mut v: Vec<Option<T>> = old.iter().cloned().map(Some).collect();
            for (range, count) in s {
                let fresh: Vec<Option<T>> = (0..*count)
                    .map(|k| new.get(range.start + k).cloned())
                    .collect();
                v.splice(range.clone(), fresh);
            }
            v
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(id: &str, fp: u64) -> Rendered {
        Rendered {
            id: id.into(),
            fingerprint: fp,
        }
    }

    fn ids(v: &[Rendered]) -> Vec<String> {
        v.iter().map(|r| r.id.clone()).collect()
    }

    fn check(old: &[Rendered], new: &[Rendered]) -> ListPlan {
        let p = plan(old, new, true);
        let after: Vec<String> = apply_to(&ids(old), &ids(new), &p)
            .into_iter()
            .map(|x| x.expect("plan keeps a row it should replace"))
            .collect();
        assert_eq!(after, ids(new), "plan {p:?}");
        p
    }

    #[test]
    fn append_is_one_splice_at_the_end() {
        let old = [r("a", 1), r("b", 1)];
        let new = [r("a", 1), r("b", 1), r("c", 1)];
        assert_eq!(check(&old, &new), ListPlan::Splices(vec![(2..2, 1)]));
    }

    #[test]
    fn prepend_older_history_is_one_splice_at_zero() {
        let old = [r("c", 1), r("d", 1)];
        let new = [r("a", 1), r("b", 1), r("c", 1), r("d", 1)];
        assert_eq!(check(&old, &new), ListPlan::Splices(vec![(0..0, 2)]));
    }

    #[test]
    fn edit_or_reaction_remeasures_only_that_row() {
        let old = [r("a", 1), r("b", 1), r("c", 1)];
        let new = [r("a", 1), r("b", 2), r("c", 1)];
        assert_eq!(check(&old, &new), ListPlan::Splices(vec![(1..2, 1)]));
    }

    #[test]
    fn delete_in_the_middle() {
        let old = [r("a", 1), r("b", 1), r("c", 1)];
        let new = [r("a", 1), r("c", 1)];
        assert_eq!(check(&old, &new), ListPlan::Splices(vec![(1..2, 0)]));
    }

    #[test]
    fn ack_replaces_the_pending_row_and_a_new_message_lands_above_it() {
        // local echo acked into m3 while m2 arrived: [m1, local] → [m1, m2, m3]
        let old = [r("m1", 1), r("local:k", 1)];
        let new = [r("m1", 1), r("m2", 1), r("m3", 1)];
        assert_eq!(check(&old, &new), ListPlan::Splices(vec![(1..2, 2)]));
    }

    #[test]
    fn changes_in_prefix_and_suffix_with_a_middle_insert() {
        let old = [r("a", 1), r("b", 1), r("d", 1), r("e", 1)];
        let new = [r("a", 9), r("b", 1), r("c", 1), r("d", 1), r("e", 7)];
        assert_eq!(
            check(&old, &new),
            ListPlan::Splices(vec![(0..1, 1), (2..2, 1), (4..5, 1)])
        );
    }

    #[test]
    fn identical_lists_keep() {
        let v = [r("a", 1), r("b", 1)];
        assert_eq!(plan(&v, &v, true), ListPlan::Keep);
    }

    #[test]
    fn switch_or_first_fill_resets() {
        let v = [r("a", 1)];
        assert_eq!(plan(&v, &v, false), ListPlan::Reset(1));
        assert_eq!(plan(&[], &v, true), ListPlan::Reset(1));
        assert_eq!(plan(&[], &[], true), ListPlan::Keep);
        assert_eq!(plan(&v, &[], false), ListPlan::Reset(0));
    }

    #[test]
    fn fingerprint_depends_on_parts() {
        assert_eq!(Rendered::new("a", ("x", 1)), Rendered::new("a", ("x", 1)));
        assert_ne!(Rendered::new("a", ("x", 1)), Rendered::new("a", ("x", 2)));
    }
}
