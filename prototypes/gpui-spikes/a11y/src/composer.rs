use bridge_text_field::{TextField, TextModel};
use gpui::accessibility::accesskit::{
    Action, ActionData, ActionRequest, Node, NodeId, Rect, Role, TextPosition, TextSelection,
};
use gpui::{App, Bounds, Entity, Focusable, Pixels, Window, point, px, size};
use unicode_segmentation::UnicodeSegmentation;

const ACTIONS: [Action; 4] = [
    Action::Focus,
    Action::SetValue,
    Action::ReplaceSelectedText,
    Action::SetTextSelection,
];

/// Add a `TextField` and its editable text runs to a window's AccessKit tree.
///
/// The window owns its tree and action routing. Allocate a unique input ID and a
/// consecutive range beginning at `first_text_run` for this adapter's child IDs.
pub struct AccessibleComposer {
    id: NodeId,
    first_text_run: NodeId,
    label: String,
}

impl AccessibleComposer {
    pub fn new(id: NodeId, first_text_run: NodeId, label: impl Into<String>) -> Self {
        Self {
            id,
            first_text_run,
            label: label.into(),
        }
    }

    pub fn id(&self) -> NodeId {
        self.id
    }

    /// Describe the field with the same model that renders it and receives input.
    pub fn nodes(&self, field: &TextField, bounds: Option<Bounds<Pixels>>) -> Vec<(NodeId, Node)> {
        let model = &field.model;
        let mapping = TextMapping::new(model);
        let layout = field.layout();
        let mut input = Node::new(if field.multiline {
            Role::MultilineTextInput
        } else {
            Role::TextInput
        });
        input.set_label(self.label.clone());
        input.set_value(model.text());
        if model.text().is_empty() {
            input.set_placeholder(field.placeholder.to_string());
        }
        if let Some(bounds) = bounds.or_else(|| layout.map(|layout| layout.bounds)) {
            input.set_bounds(window_rect(bounds));
        }
        for action in ACTIONS {
            input.add_action(action);
        }

        let mut nodes = Vec::with_capacity(mapping.runs.len() + 1);
        let mut children = Vec::with_capacity(mapping.runs.len());
        for (index, run) in mapping.runs.iter().enumerate() {
            let id = self.run_id(index);
            let mut node = Node::new(Role::TextRun);
            node.set_value(&model.text()[run.start..run.end]);
            node.set_character_lengths(run.lengths.clone());
            node.set_word_starts(run.word_starts.clone());
            if let Some((layout, line, y)) = layout.and_then(|layout| {
                let (_, line, y) = layout.lines.get(run.line)?;
                Some((layout, line, *y))
            }) {
                let origin = point(layout.bounds.left(), layout.bounds.top() + y);
                let height = line.size(layout.line_height).height.max(layout.line_height);
                node.set_bounds(window_rect(Bounds::new(
                    origin,
                    size(line.width().max(px(1.)), height),
                )));
            }
            children.push(id);
            nodes.push((id, node));
        }
        input.set_children(children);
        input.set_text_selection(TextSelection {
            anchor: self.position_for_offset(&mapping, model.anchor()),
            focus: self.position_for_offset(&mapping, model.cursor()),
        });
        nodes.push((self.id, input));
        nodes
    }

    /// Route a validated action through the GPUI field's normal editing commands.
    pub fn handle_action(
        &self,
        request: &ActionRequest,
        composer: &Entity<TextField>,
        window: &mut Window,
        cx: &mut App,
    ) -> bool {
        if request.target_node != self.id {
            return false;
        }
        match (request.action, &request.data) {
            (Action::Focus, _) => window.focus(&composer.read(cx).focus_handle(cx)),
            (Action::SetValue, Some(ActionData::Value(value))) => {
                composer.update(cx, |field, cx| field.set_text(value, cx));
            }
            (Action::ReplaceSelectedText, Some(ActionData::Value(value))) => {
                composer.update(cx, |field, cx| field.replace_selection(value, cx));
            }
            (Action::SetTextSelection, Some(ActionData::SetTextSelection(selection))) => {
                let mapping = TextMapping::new(&composer.read(cx).model);
                let Some(anchor) = self.offset_for_position(&mapping, selection.anchor) else {
                    return false;
                };
                let Some(focus) = self.offset_for_position(&mapping, selection.focus) else {
                    return false;
                };
                composer.update(cx, |field, cx| field.set_selection(anchor, focus, cx));
            }
            _ => return false,
        }
        true
    }

    fn run_id(&self, index: usize) -> NodeId {
        NodeId(
            self.first_text_run
                .0
                .checked_add(index as u64)
                .expect("AccessKit text run ID space"),
        )
    }

    fn position_for_offset(&self, mapping: &TextMapping, offset: usize) -> TextPosition {
        let index = mapping.run_index(offset);
        TextPosition {
            node: self.run_id(index),
            character_index: mapping.runs[index].char_index(offset),
        }
    }

    fn offset_for_position(&self, mapping: &TextMapping, position: TextPosition) -> Option<usize> {
        let index = usize::try_from(position.node.0.checked_sub(self.first_text_run.0)?).ok()?;
        mapping.runs.get(index)?.offset(position.character_index)
    }
}

pub fn window_rect(bounds: Bounds<Pixels>) -> Rect {
    Rect {
        x0: f64::from(f32::from(bounds.left())),
        y0: f64::from(f32::from(bounds.top())),
        x1: f64::from(f32::from(bounds.right())),
        y1: f64::from(f32::from(bounds.bottom())),
    }
}

// AccessKit stores character byte lengths and word-start indices in u8 slots.
const MAX_RUN_CHARS: usize = u8::MAX as usize + 1;

struct TextRun {
    start: usize,
    end: usize,
    line: usize,
    lengths: Vec<u8>,
    word_starts: Vec<u8>,
}

impl TextRun {
    fn new(start: usize, line: usize) -> Self {
        Self {
            start,
            end: start,
            line,
            lengths: Vec::new(),
            word_starts: Vec::new(),
        }
    }

    fn offset(&self, index: usize) -> Option<usize> {
        Some(
            self.start
                + self
                    .lengths
                    .get(..index)?
                    .iter()
                    .copied()
                    .map(usize::from)
                    .sum::<usize>(),
        )
    }

    fn char_index(&self, offset: usize) -> usize {
        self.lengths
            .iter()
            .scan(self.start, |end, &length| {
                *end += usize::from(length);
                Some(*end)
            })
            .take_while(|&end| end <= offset)
            .count()
    }
}

struct TextMapping {
    runs: Vec<TextRun>,
}

impl TextMapping {
    fn new(model: &TextModel) -> Self {
        let mut runs = Vec::new();
        let text = model.text();
        let trailing_line = (text.is_empty() || text.ends_with('\n')).then_some("");
        let mut start = 0;
        for (line, value) in text.split_inclusive('\n').chain(trailing_line).enumerate() {
            let mut run = TextRun::new(start, line);
            for grapheme in value.graphemes(true) {
                if let Ok(length) = u8::try_from(grapheme.len()) {
                    Self::push_character(&mut runs, &mut run, length);
                } else {
                    // An overlong cluster cannot fit in a single AccessKit length slot.
                    for scalar in grapheme.chars() {
                        Self::push_character(&mut runs, &mut run, scalar.len_utf8() as u8);
                    }
                }
            }
            start = run.end;
            runs.push(run);
        }
        let mut mapping = Self { runs };
        for offset in model.word_starts() {
            let index = mapping.run_index(offset);
            let run = &mut mapping.runs[index];
            let character = run.char_index(offset);
            if let Ok(character) = u8::try_from(character)
                && run.word_starts.last().copied() != Some(character)
            {
                run.word_starts.push(character);
            }
        }
        mapping
    }

    fn push_character(runs: &mut Vec<TextRun>, run: &mut TextRun, length: u8) {
        if run.lengths.len() == MAX_RUN_CHARS {
            let next = TextRun::new(run.end, run.line);
            runs.push(std::mem::replace(run, next));
        }
        run.lengths.push(length);
        run.end += usize::from(length);
    }

    fn run_index(&self, offset: usize) -> usize {
        self.runs
            .partition_point(|run| run.start <= offset)
            .saturating_sub(1)
    }
}
