//! a11y-demo: GPUI window exposed to screen readers through AccessKit (spike 2).
//!
//! The window shows a Bridge-like channel: heading, message list (polite live region),
//! the spike-1 composer (multi-line text input with text runs + selection) and a send button.
//! The AccessKit tree is rebuilt from app state after each paint and pushed only if changed.
//! Assistive-technology actions handled: Focus, Click, SetValue, ReplaceSelectedText,
//! SetTextSelection.
//!
//!   a11y-demo [--exit-after SECS]

use std::{cell::RefCell, collections::HashMap, rc::Rc, time::Duration};

use bridge_text_field::{EditKind, TextField, TextFieldEvent, bind_keys};
use gpui::accessibility::accesskit::{
    Action, ActionData, ActionRequest, Affine, Live, Node, NodeId, Rect, Role, TextPosition,
    TextSelection, Tree, TreeId, TreeUpdate,
};
use gpui::{
    App, Application, Bounds, Context, Entity, FocusHandle, Focusable, FontWeight, KeyBinding,
    MouseButton, Pixels, SharedString, Window, WindowBounds, WindowOptions, actions, canvas, div,
    prelude::*, px, rgb, size,
};
use unicode_segmentation::UnicodeSegmentation;

actions!(a11y_demo, [FocusNext, FocusPrev]);

const ROOT: NodeId = NodeId(1);
const HEADING: NodeId = NodeId(2);
const LIST: NodeId = NodeId(3);
const COMPOSER: NodeId = NodeId(4);
const SEND: NodeId = NodeId(5);
const MSG_BASE: u64 = 100;
const RUN_BASE: u64 = 10_000;

type BoundsMap = Rc<RefCell<HashMap<u64, Bounds<Pixels>>>>;

struct Message {
    author: SharedString,
    text: SharedString,
}

struct Demo {
    composer: Entity<TextField>,
    send_focus: FocusHandle,
    messages: Vec<Message>,
    bounds: BoundsMap,
    last_pushed: Option<String>,
    pub log: Vec<String>,
}

/// Overlay that records its parent's bounds for node `id` (parent must be `.relative()`).
fn track(id: NodeId, map: &BoundsMap) -> impl IntoElement {
    let map = map.clone();
    canvas(
        move |b, _, _| {
            map.borrow_mut().insert(id.0, b);
        },
        |_, _, _, _| {},
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

fn rect(b: &Bounds<Pixels>) -> Rect {
    Rect {
        x0: f32::from(b.left()) as f64,
        y0: f32::from(b.top()) as f64,
        x1: f32::from(b.right()) as f64,
        y1: f32::from(b.bottom()) as f64,
    }
}

impl Demo {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let composer = cx.new(|cx| {
            let mut f = TextField::new(cx);
            f.placeholder = "#genel kanalına mesaj gönder".into();
            f
        });
        cx.subscribe(&composer, |this, _, ev: &TextFieldEvent, cx| {
            if let TextFieldEvent::Submitted(t) = ev {
                this.messages.push(Message {
                    author: "Sen".into(),
                    text: t.clone().into(),
                });
            }
            cx.notify();
        })
        .detach();
        window.focus(&composer.read(cx).focus_handle(cx));
        let this = cx.entity().downgrade();
        window.on_accessibility_action(cx, move |req, window, cx| {
            this.update(cx, |demo, cx| demo.handle_action(req, window, cx))
                .ok();
        });
        Self {
            composer,
            send_focus: cx.focus_handle().tab_index(1).tab_stop(true),
            messages: vec![
                Message {
                    author: "Ayşe".into(),
                    text: "Günaydın! Bugün toplantı var mı?".into(),
                },
                Message {
                    author: "Ömer".into(),
                    text: "Evet, 14:00'te İstanbul ofisinde 👍".into(),
                },
                Message {
                    author: "Çağrı".into(),
                    text: "שלום — RTL test / مرحبا".into(),
                },
            ],
            bounds: Rc::new(RefCell::new(HashMap::new())),
            last_pushed: None,
            log: vec![],
        }
    }

    fn send(&mut self, cx: &mut Context<Self>) {
        let text = self.composer.read(cx).text().trim().to_string();
        if text.is_empty() {
            return;
        }
        self.composer.update(cx, |f, cx| {
            f.model.reset("");
            cx.notify();
        });
        self.messages.push(Message {
            author: "Sen".into(),
            text: text.into(),
        });
        cx.notify();
    }

    fn handle_action(&mut self, req: ActionRequest, window: &mut Window, cx: &mut Context<Self>) {
        let line = format!("{:?} -> {:?} {:?}", req.action, req.target_node, req.data);
        eprintln!("[a11y-action] {line}");
        self.log.push(line);
        match (req.action, req.target_node) {
            (Action::Focus, COMPOSER) => window.focus(&self.composer.read(cx).focus_handle(cx)),
            (Action::Focus, SEND) => window.focus(&self.send_focus),
            (Action::Click, SEND) => self.send(cx),
            (Action::SetValue, COMPOSER) => {
                if let Some(ActionData::Value(v)) = req.data {
                    self.composer.update(cx, |f, cx| {
                        let len = f.model.text().len();
                        f.model.replace(0..len, &v, EditKind::Other);
                        cx.notify();
                    });
                }
            }
            (Action::ReplaceSelectedText, COMPOSER) => {
                if let Some(ActionData::Value(v)) = req.data {
                    self.composer.update(cx, |f, cx| {
                        f.model.insert(&v, EditKind::Paste);
                        cx.notify();
                    });
                }
            }
            (Action::SetTextSelection, COMPOSER) => {
                if let Some(ActionData::SetTextSelection(sel)) = req.data {
                    self.composer.update(cx, |f, cx| {
                        let a = offset_for_position(f.model.text(), &sel.anchor);
                        let b = offset_for_position(f.model.text(), &sel.focus);
                        f.model.select_range(a..b);
                        cx.notify();
                    });
                }
            }
            _ => {}
        }
        cx.notify();
    }

    /// Build the full AccessKit tree from current state.
    fn tree(&self, window: &Window, cx: &App) -> TreeUpdate {
        let bounds = self.bounds.borrow();
        let b = |id: NodeId| bounds.get(&id.0).map(rect);
        let mut nodes = vec![];

        let mut root = Node::new(Role::Window);
        root.set_label("Bridge — #genel");
        root.set_transform(Affine::scale(window.scale_factor() as f64));
        root.set_children(vec![HEADING, LIST, COMPOSER, SEND]);
        nodes.push((ROOT, root));

        let mut heading = Node::new(Role::Heading);
        heading.set_label("#genel");
        heading.set_level(1);
        if let Some(r) = b(HEADING) {
            heading.set_bounds(r)
        }
        nodes.push((HEADING, heading));

        let mut list = Node::new(Role::List);
        list.set_label("Mesajlar");
        list.set_live(Live::Polite);
        if let Some(r) = b(LIST) {
            list.set_bounds(r)
        }
        let ids: Vec<NodeId> = (0..self.messages.len())
            .map(|i| NodeId(MSG_BASE + i as u64))
            .collect();
        list.set_children(ids.clone());
        nodes.push((LIST, list));
        for (id, m) in ids.iter().zip(&self.messages) {
            let mut item = Node::new(Role::ListItem);
            item.set_label(format!("{}: {}", m.author, m.text));
            if let Some(r) = b(*id) {
                item.set_bounds(r)
            }
            nodes.push((*id, item));
        }

        // Composer: multi-line text input; one TextRun per logical line, grapheme "characters".
        let field = self.composer.read(cx);
        let text = field.model.text().to_string();
        let mut composer = Node::new(Role::MultilineTextInput);
        composer.set_label("Mesaj");
        if text.is_empty() {
            composer.set_placeholder(field.placeholder.to_string());
        }
        composer.set_value(text.clone());
        for a in [
            Action::Focus,
            Action::SetValue,
            Action::ReplaceSelectedText,
            Action::SetTextSelection,
        ] {
            composer.add_action(a);
        }
        let layout_bounds = field.layout().map(|l| l.bounds);
        if let Some(r) = b(COMPOSER).or(layout_bounds.as_ref().map(rect)) {
            composer.set_bounds(r)
        }
        let lines: Vec<&str> = text.split('\n').collect();
        let run_ids: Vec<NodeId> = (0..lines.len())
            .map(|i| NodeId(RUN_BASE + i as u64))
            .collect();
        for (i, (id, line)) in run_ids.iter().zip(&lines).enumerate() {
            let mut run = Node::new(Role::TextRun);
            let value = if i + 1 < lines.len() {
                format!("{line}\n")
            } else {
                line.to_string()
            };
            let lens: Vec<u8> = value
                .graphemes(true)
                .map(|g| g.len().min(255) as u8)
                .collect();
            let words = word_starts(&value);
            run.set_value(value);
            run.set_character_lengths(lens);
            run.set_word_starts(words);
            if let Some(r) = layout_bounds.as_ref().map(rect) {
                run.set_bounds(r)
            }
            nodes.push((*id, run));
        }
        composer.set_children(run_ids);
        let (anchor, focus) = (field.model.anchor(), field.model.cursor());
        composer.set_text_selection(TextSelection {
            anchor: position_for_offset(&text, anchor),
            focus: position_for_offset(&text, focus),
        });
        nodes.push((COMPOSER, composer));

        let mut send = Node::new(Role::Button);
        send.set_label("Gönder");
        send.add_action(Action::Click);
        send.add_action(Action::Focus);
        if let Some(r) = b(SEND) {
            send.set_bounds(r)
        }
        nodes.push((SEND, send));

        let focus = if field.focus_handle(cx).is_focused(window) {
            COMPOSER
        } else if self.send_focus.is_focused(window) {
            SEND
        } else {
            ROOT
        };
        let mut tree = Tree::new(ROOT);
        tree.toolkit_name = Some("GPUI (Bridge spike)".into());
        tree.toolkit_version = Some("0.2.2".into());
        TreeUpdate {
            nodes,
            tree: Some(tree),
            tree_id: TreeId::ROOT,
            focus,
        }
    }
}

fn word_starts(s: &str) -> Vec<u8> {
    // AccessKit word starts are character (grapheme) indices within the run.
    let mut out = vec![];
    let mut ix = 0usize;
    for w in s.split_word_bounds() {
        if w.chars().any(char::is_alphanumeric) {
            out.push(ix.min(255) as u8);
        }
        ix += w.graphemes(true).count();
    }
    out
}

fn position_for_offset(text: &str, offset: usize) -> TextPosition {
    let line = text[..offset].matches('\n').count();
    let line_start = text[..offset].rfind('\n').map(|i| i + 1).unwrap_or(0);
    TextPosition {
        node: NodeId(RUN_BASE + line as u64),
        character_index: text[line_start..offset].graphemes(true).count(),
    }
}

fn offset_for_position(text: &str, p: &TextPosition) -> usize {
    let line = (p.node.0.saturating_sub(RUN_BASE)) as usize;
    let mut start = 0;
    for (i, l) in text.split('\n').enumerate() {
        if i == line {
            return start
                + l.grapheme_indices(true)
                    .nth(p.character_index)
                    .map(|(o, _)| o)
                    .unwrap_or(l.len());
        }
        start += l.len() + 1;
    }
    text.len()
}

impl Render for Demo {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let map = self.bounds.clone();
        let entity = cx.entity();
        let send_focused = self.send_focus.is_focused(window);
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(0x313338))
            .text_color(rgb(0xdbdee1))
            .text_size(px(15.))
            .on_action(|_: &FocusNext, window, _| window.focus_next())
            .on_action(|_: &FocusPrev, window, _| window.focus_prev())
            .child(
                div()
                    .relative()
                    .px_4()
                    .py_2()
                    .font_weight(FontWeight::BOLD)
                    .child("#genel")
                    .child(track(HEADING, &map)),
            )
            .child(
                div()
                    .relative()
                    .flex_1()
                    .px_4()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .children(self.messages.iter().enumerate().map(|(i, m)| {
                        div()
                            .relative()
                            .child(format!("{}: {}", m.author, m.text))
                            .child(track(NodeId(MSG_BASE + i as u64), &map))
                    }))
                    .child(track(LIST, &map)),
            )
            .child(
                div()
                    .px_4()
                    .py_2()
                    .flex()
                    .gap_2()
                    .child(
                        div()
                            .relative()
                            .flex_1()
                            .child(self.composer.clone())
                            .child(track(COMPOSER, &map)),
                    )
                    .child(
                        div()
                            .id("send")
                            .relative()
                            .track_focus(&self.send_focus)
                            .px_3()
                            .py_2()
                            .rounded(px(6.))
                            .bg(if send_focused {
                                rgb(0x4752c4)
                            } else {
                                rgb(0x5865f2)
                            })
                            .border_2()
                            .border_color(if send_focused {
                                rgb(0xffffff)
                            } else {
                                rgb(0x5865f2)
                            })
                            .child("Gönder")
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| this.send(cx)),
                            )
                            .child(track(SEND, &map)),
                    ),
            )
            .child(
                div()
                    .px_4()
                    .pb_2()
                    .text_size(px(12.))
                    .text_color(rgb(0x949ba4))
                    .child(format!(
                        "AT-SPI etkin: {} · son eylem: {}",
                        window.accessibility_is_active(),
                        self.log.last().cloned().unwrap_or_default()
                    )),
            )
            // Last element: publish the tree once every tracked bound of this frame is known.
            .child(
                canvas(
                    |_, _, _| {},
                    move |_, _, window, cx| {
                        let (tree, key) = {
                            let demo = entity.read(cx);
                            let t = demo.tree(window, cx);
                            let key = format!("{t:?}");
                            (t, key)
                        };
                        let changed = entity.read(cx).last_pushed.as_deref() != Some(key.as_str());
                        if changed {
                            window.set_accessibility_tree(tree);
                            entity.update(cx, |d, _| d.last_pushed = Some(key));
                        }
                    },
                )
                .size_0(),
            )
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let exit_after: Option<u64> = args
        .iter()
        .position(|a| a == "--exit-after")
        .and_then(|i| args.get(i + 1))
        .and_then(|s| s.parse().ok());
    Application::new().run(move |cx: &mut App| {
        bind_keys(cx);
        cx.bind_keys([
            KeyBinding::new("tab", FocusNext, None),
            KeyBinding::new("shift-tab", FocusPrev, None),
        ]);
        let bounds = Bounds::centered(None, size(px(720.), px(480.)), cx);
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                app_id: Some("bridge-a11y-spike".into()),
                titlebar: Some(gpui::TitlebarOptions {
                    title: Some("Bridge a11y spike".into()),
                    ..Default::default()
                }),
                ..Default::default()
            },
            |window, cx| cx.new(|cx| Demo::new(window, cx)),
        )
        .unwrap();
        cx.activate(true);
        if let Some(secs) = exit_after {
            cx.spawn(async move |cx| {
                cx.background_executor()
                    .timer(Duration::from_secs(secs))
                    .await;
                cx.update(|cx| cx.quit()).ok();
            })
            .detach();
        }
    });
}
