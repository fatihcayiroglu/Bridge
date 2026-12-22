//! Masked (password) display: one [`MASK_CHAR`] per character of the secret.
//!
//! The model keeps the real text (byte offsets into it). The shaped line holds only mask
//! characters, so a caret, selection or hit-test offset has to be translated between the two.
//! Translation needs only the model's character boundaries, so the layout keeps those and never
//! a copy of the secret.

/// The character drawn for every character of a masked value.
pub const MASK_CHAR: char = '•';
const W: usize = MASK_CHAR.len_utf8();

/// The displayed form of `text`.
pub fn masked(text: &str) -> String {
    MASK_CHAR.to_string().repeat(text.chars().count())
}

/// Model byte offsets of every character boundary of `text`, ending with `text.len()`.
pub fn boundaries(text: &str) -> Vec<usize> {
    text.char_indices()
        .map(|(i, _)| i)
        .chain(std::iter::once(text.len()))
        .collect()
}

/// Display offset for model offset `model` (a model offset inside a character maps to that
/// character's start).
pub fn display_from(bounds: &[usize], model: usize) -> usize {
    let ix = bounds.partition_point(|&b| b <= model).saturating_sub(1);
    ix * W
}

/// Model offset for display offset `display` (an offset inside a mask character snaps to its
/// start; past the end clamps to the end).
pub fn model_from(bounds: &[usize], display: usize) -> usize {
    let last = bounds.len().saturating_sub(1);
    bounds.get((display / W).min(last)).copied().unwrap_or(0)
}

/// [`display_from`] for a text.
pub fn display_offset(text: &str, model: usize) -> usize {
    display_from(&boundaries(text), model)
}

/// [`model_from`] for a text.
pub fn model_offset(text: &str, display: usize) -> usize {
    model_from(&boundaries(text), display)
}
