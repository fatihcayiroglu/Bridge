//! The forms that ask for a secret: sign-in, its second factor, and the password asked again
//! before a protected action. One description of what a form offers now, read by the drawing
//! and by the accessibility tree, so neither shows something the other does not.

use gpui::{
    ClickEvent, Context, Entity, Focusable, FontWeight, IntoElement, Window,
    accessibility::accesskit::{Action, Live, Node, NodeId, Role},
    div,
    prelude::*,
    px, rgb,
};

use bridge_text_field::TextField;

use crate::a11y;
use crate::i18n::{self, Locale, Msg};
use crate::state::{AppState, SignIn};
use crate::ui::ClientView;

const BASE: u64 = 9_000_300;
pub const FORM: NodeId = NodeId(BASE);
/// What went wrong. There as long as the form is, so that a change is announced.
pub const ERROR: NodeId = NodeId(BASE + 1);
const HINT: NodeId = NodeId(BASE + 2);
const FIELD_BASE: u64 = BASE + 10;
const BUTTON_BASE: u64 = BASE + 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Field {
    User,
    Password,
    Code,
    StepUpPassword,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    SignIn,
    Verify,
    Back,
    StepUp,
    CancelStepUp,
}

impl Field {
    pub const ALL: [Field; 4] = [
        Field::User,
        Field::Password,
        Field::Code,
        Field::StepUpPassword,
    ];

    pub fn id(self) -> NodeId {
        NodeId(FIELD_BASE + self as u64)
    }

    fn label(self) -> Msg {
        match self {
            Field::User => Msg::SignInUser,
            Field::Password => Msg::SignInPassword,
            Field::Code => Msg::TwoFactorCode,
            Field::StepUpPassword => Msg::StepUpPassword,
        }
    }
}

impl Button {
    pub const ALL: [Button; 5] = [
        Button::SignIn,
        Button::Verify,
        Button::Back,
        Button::StepUp,
        Button::CancelStepUp,
    ];

    pub fn id(self) -> NodeId {
        NodeId(BUTTON_BASE + self as u64)
    }

    fn label(self) -> Msg {
        match self {
            Button::SignIn => Msg::SignIn,
            Button::Verify => Msg::TwoFactorVerify,
            Button::Back => Msg::TwoFactorBack,
            Button::StepUp => Msg::StepUpContinue,
            Button::CancelStepUp => Msg::ModerationCancel,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Form {
    pub title: String,
    pub hint: Option<String>,
    pub fields: Vec<Field>,
    pub buttons: Vec<Button>,
    pub error: Option<String>,
}

/// The form on screen now, if any.
pub fn current(l: Locale, state: &AppState) -> Option<Form> {
    let tx = |m| i18n::text(l, m).to_string();
    let form = |hint, fields: &[Field], buttons: &[Button], error: &Option<String>| Form {
        title: tx(Msg::SignIn),
        hint,
        fields: fields.to_vec(),
        buttons: buttons.to_vec(),
        error: error.clone(),
    };
    Some(match &state.sign_in {
        SignIn::Pending => form(Some(tx(Msg::SignInPending)), &[], &[], &None),
        SignIn::Credentials { error } => form(
            None,
            &[Field::User, Field::Password],
            &[Button::SignIn],
            error,
        ),
        SignIn::TwoFactor { error } => form(
            Some(tx(Msg::TwoFactorHint)),
            &[Field::Code],
            &[Button::Verify, Button::Back],
            error,
        ),
        SignIn::SignedIn => {
            let prompt = state.moderation.as_ref()?.step_up_prompt.as_ref()?;
            let all = [Button::StepUp, Button::CancelStepUp];
            Form {
                title: tx(Msg::StepUpTitle),
                hint: Some(prompt.action.clone()),
                fields: vec![Field::StepUpPassword],
                // Nothing to send twice while the server answers.
                buttons: all[usize::from(prompt.busy)..].to_vec(),
                error: prompt.error.clone(),
            }
        }
    })
}

/// What an assistive technology asked a form for.
pub enum Intent {
    FocusField(Field),
    Fill(Field, String),
    FocusButton(Button),
    Press(Button),
}

/// `None` when `node` is not part of the form on screen or cannot do that.
pub fn interpret(
    state: &AppState,
    node: NodeId,
    action: Action,
    value: Option<String>,
) -> Option<Intent> {
    let form = current(i18n::locale(), state)?;
    if let Some(field) = form.fields.iter().find(|f| f.id() == node) {
        return match action {
            Action::Focus | Action::Click => Some(Intent::FocusField(*field)),
            Action::SetValue => value.map(|text| Intent::Fill(*field, text)),
            _ => None,
        };
    }
    let button = *form.buttons.iter().find(|b| b.id() == node)?;
    match action {
        Action::Focus => Some(Intent::FocusButton(button)),
        Action::Click => Some(Intent::Press(button)),
        _ => None,
    }
}

impl ClientView {
    fn form_field(&self, field: Field) -> &Entity<TextField> {
        match field {
            Field::User => &self.sign_in_user,
            Field::Password => &self.sign_in_password,
            Field::Code => &self.sign_in_code,
            Field::StepUpPassword => &self.step_up_password,
        }
    }

    pub fn form_intent(&mut self, intent: Intent, window: &mut Window, cx: &mut Context<Self>) {
        match intent {
            Intent::FocusField(field) => {
                window.focus(&self.form_field(field).read(cx).focus_handle(cx))
            }
            Intent::Fill(field, text) => {
                let field = self.form_field(field).clone();
                field.update(cx, |f, cx| f.set_text(&text, cx));
            }
            Intent::FocusButton(button) => window.focus(&self.form_focus[button as usize]),
            Intent::Press(button) => self.press_form_button(button, cx),
        }
    }

    fn press_form_button(&mut self, button: Button, cx: &mut Context<Self>) {
        match button {
            Button::SignIn => self.submit_sign_in(cx),
            Button::Verify => self.submit_two_factor(cx),
            Button::Back => self.cancel_two_factor(cx),
            Button::StepUp => self.submit_step_up(cx),
            Button::CancelStepUp => {
                self.state.cancel_step_up();
                self.step_up_password
                    .update(cx, |f, cx| f.clear_submitted_text(cx));
                cx.notify();
            }
        }
    }

    /// Send the password asked again; the field is cleared either way.
    pub(crate) fn submit_step_up(&mut self, cx: &mut Context<Self>) {
        let password = self.step_up_password.read(cx).text().to_string();
        self.step_up_password
            .update(cx, |f, cx| f.clear_submitted_text(cx));
        let commands = self.state.submit_step_up(&password);
        self.dispatch(commands, cx);
        cx.notify();
    }

    /// The part of `form` that has the keyboard.
    pub(crate) fn form_focused(
        &self,
        form: &Form,
        window: &Window,
        cx: &gpui::App,
    ) -> Option<NodeId> {
        let field = |f: &&Field| {
            let handle = self.form_field(**f).read(cx).focus_handle(cx);
            handle.is_focused(window)
        };
        let button = |b: &&Button| self.form_focus[**b as usize].is_focused(window);
        let fields = form.fields.iter().find(field).map(|f| f.id());
        fields.or_else(|| form.buttons.iter().find(button).map(|b| b.id()))
    }

    pub(crate) fn form_view(&self, form: &Form, cx: &Context<Self>) -> gpui::AnyElement {
        let map = &self.bounds;
        let button = |button: Button| {
            let at = button as usize;
            div()
                .id(("form-button", at))
                .relative()
                .px_3()
                .py_1()
                .border_1()
                .border_color(rgb(0x404249))
                .bg(rgb(0x404249))
                .cursor_pointer()
                .track_focus(&self.form_focus[at])
                .focus(|d| d.border_color(rgb(0xffffff)))
                .child(i18n::t(button.label()))
                .child(a11y::track(button.id().0, map))
                .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                    v.press_form_button(button, cx);
                }))
        };
        let field = |f: &Field| {
            div()
                .relative()
                .child(self.form_field(*f).clone())
                .child(a11y::track(f.id().0, map))
        };
        div()
            .relative()
            .flex()
            .flex_col()
            .gap_2()
            .text_size(px(13.))
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(form.title.clone()),
            )
            .children(form.hint.clone())
            .children(form.fields.iter().map(field))
            .children(
                form.error
                    .as_ref()
                    .map(|e| div().text_color(rgb(0xf87171)).child(format!("✗ {e}"))),
            )
            .child(
                div()
                    .flex()
                    .gap_2()
                    .children(form.buttons.iter().copied().map(button)),
            )
            .child(a11y::track(FORM.0, map))
            .into_any_element()
    }

    /// The nodes of `form`; the first one holds the others.
    pub(crate) fn form_nodes(&self, form: &Form, l: Locale, cx: &gpui::App) -> Vec<(NodeId, Node)> {
        let bounds = self.bounds.borrow();
        let place = |id: NodeId, node: &mut Node| {
            if let Some(b) = bounds.get(&id.0) {
                node.set_bounds(a11y::rect(b));
            }
        };
        let mut nodes = vec![];
        if let Some(hint) = &form.hint {
            let mut node = Node::new(Role::Label);
            node.set_value(hint.clone());
            nodes.push((HINT, node));
        }
        for field in &form.fields {
            let input = self.form_field(*field).read(cx);
            // The value of a masked field stays in the field: not even its length is told.
            let mut node = Node::new(if input.is_masked() {
                Role::PasswordInput
            } else {
                Role::TextInput
            });
            if !input.is_masked() {
                node.set_value(input.text().to_string());
            }
            node.set_label(i18n::text(l, field.label()));
            node.add_action(Action::Focus);
            node.add_action(Action::SetValue);
            place(field.id(), &mut node);
            nodes.push((field.id(), node));
        }
        let mut error = Node::new(Role::Alert);
        error.set_live(Live::Assertive);
        if let Some(text) = &form.error {
            error.set_label(text.clone());
        }
        nodes.push((ERROR, error));
        for button in &form.buttons {
            let mut node = Node::new(Role::Button);
            node.set_label(i18n::text(l, button.label()));
            node.add_action(Action::Focus);
            node.add_action(Action::Click);
            place(button.id(), &mut node);
            nodes.push((button.id(), node));
        }
        let mut group = Node::new(Role::Form);
        group.set_label(form.title.clone());
        group.set_children(nodes.iter().map(|(id, _)| *id).collect::<Vec<_>>());
        place(FORM, &mut group);
        nodes.insert(0, (FORM, group));
        nodes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_do_not_overlap() {
        let mut ids = vec![FORM, ERROR, HINT];
        ids.extend(Field::ALL.map(Field::id));
        ids.extend(Button::ALL.map(Button::id));
        let unique: std::collections::BTreeSet<_> = ids.iter().map(|id| id.0).collect();
        assert_eq!(unique.len(), ids.len());
        assert!(unique.first() > Some(&(a11y::world_id(crate::world_ui::SLOTS).0)));
    }

    #[test]
    fn only_what_is_on_screen_can_be_used() {
        let mut state = AppState::default();
        let can = |state: &AppState, id, action| interpret(state, id, action, None).is_some();
        assert!(!can(&state, Button::SignIn.id(), Action::Click), "pending");
        state.sign_in = SignIn::Credentials { error: None };
        assert!(can(&state, Button::SignIn.id(), Action::Click));
        assert!(!can(&state, Button::Verify.id(), Action::Click));
        assert!(can(&state, Field::User.id(), Action::Focus));
        assert!(!can(&state, Field::User.id(), Action::SetValue), "no value");
        assert!(!can(&state, Field::Code.id(), Action::Focus));
        state.sign_in = SignIn::SignedIn;
        assert_eq!(current(Locale::Tr, &state), None);
        assert!(!can(&state, Button::SignIn.id(), Action::Click));
    }
}
