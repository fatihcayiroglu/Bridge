//! The panel of an encrypted conversation, its button above the conversation, and the strip that
//! says when something has to be decided.

use std::sync::Arc;

use gpui::{AnyElement, Context, IntoElement, PathPromptOptions, div, prelude::*};

use bridge_e2ee::Trust;

use super::{Asking, Off, Person, Standing, View};
use crate::forms;
use crate::i18n::{self, Msg, t, tf};
use crate::icons::{Icon, icon};
use crate::kit;
use crate::messaging::ConvKey;
use crate::press::Press;
use crate::social::security_view::client_name;
use crate::social::view::{GREY, RED, line, panel, part, row};
use crate::state::{AppState, Panel};
use crate::theme::{self, Paint};
use crate::ui::ClientView;

/// A backup larger than this is not one of Bridge's.
const LARGEST_BACKUP: u64 = 512 * 1024 * 1024;

impl AppState {
    /// How the open conversation is protected: what is true now, never what is hoped for.
    pub(crate) fn sealed_words(&self) -> Option<(Msg, Paint)> {
        let (key, view) = self.sealed_view()?;
        if !self.is_sealed(key) {
            return Some((Msg::SealedPlain, theme::MUTED));
        }
        if let Some(off) = self.sealed.off {
            let msg = match off {
                Off::NoKeys => Msg::SealedNoKeys,
                Off::Broken => Msg::SealedBroken,
            };
            return Some((msg, theme::BAD));
        }
        let Some(view) = view else {
            return Some((Msg::Loading, theme::MUTED));
        };
        Some(match view.standing {
            Standing::Plain => (Msg::SealedPlain, theme::MUTED),
            Standing::Outside => (Msg::SealedOutside, theme::WARN),
            Standing::Replaced => (Msg::SealedReplaced, theme::BAD),
            Standing::Behind => (Msg::SealedBehind, theme::WARN),
            Standing::Stopped => (Msg::SealedStopped, theme::BAD),
            Standing::Active if view.people.iter().any(|p| p.trust == Trust::Changed) => {
                (Msg::SealedKeysChanged, theme::BAD)
            }
            Standing::Active if view.people.iter().all(|p| p.trust == Trust::Verified) => {
                (Msg::SealedOn, theme::GOOD)
            }
            Standing::Active => (Msg::SealedOn, theme::SIGN),
        })
    }
}

impl ClientView {
    /// Always there: whether a conversation is encrypted is nothing to be arranged away.
    pub(crate) fn sealed_button(&self, cx: &Context<Self>) -> Option<AnyElement> {
        let (words, paint) = self.state.sealed_words()?;
        let on = self.state.is_panel_open(Panel::Sealed);
        let name = format!("{}: {}", t(Msg::SealedTitle), t(words));
        let press = Press::new("panel-sealed", name).on(on);
        let button = self.signed_button(press, Icon::Lock, paint, on, cx, |v, _, cx| {
            v.toggle_panel(Panel::Sealed, cx)
        });
        Some(button.into_any_element())
    }

    /// The place where one writes says that what is written there is encrypted.
    pub(crate) fn name_composer(&self, cx: &mut Context<Self>) {
        let key = self.state.inbox.selected.as_ref();
        let words = if key.is_some_and(|key| self.state.is_sealed(key)) {
            Msg::SealedWrite
        } else {
            Msg::ComposerPlaceholder
        };
        if self.composer.read(cx).placeholder != t(words) {
            self.composer
                .update(cx, |field, _| field.placeholder = t(words).into());
        }
    }

    /// Why nothing goes through, where one writes.
    pub(crate) fn sealed_strip(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let (words, paint) = self.state.sealed_words()?;
        if matches!(words, Msg::SealedPlain | Msg::SealedOn | Msg::Loading) {
            return None;
        }
        let open = self.state.is_panel_open(Panel::Sealed);
        let more = (!open).then(|| {
            self.small("sealed-more".into(), Msg::SealedTitle, "", cx, |v, cx| {
                v.toggle_panel(Panel::Sealed, cx)
            })
        });
        let words = div().flex_1().min_w_0().child(t(words));
        Some(
            div()
                .flex_none()
                .flex()
                .items_center()
                .gap_2()
                .px_4()
                .py_1()
                .bg(theme::rgb(theme::WARN_BACK))
                .text_size(kit::text(kit::LABEL))
                .child(icon(Icon::Lock, 15., theme::rgb(paint)))
                .child(words)
                .children(more),
        )
    }

    pub(crate) fn sealed_panel(&self, cx: &Context<Self>) -> AnyElement {
        let mut view = panel("sealed-panel").gap_3().children(
            forms::sealed(i18n::locale(), &self.state).map(|form| self.form_view(&form, cx)),
        );
        if let Some((words, paint)) = self.state.sealed_words() {
            let mut now = part(Icon::Lock, paint, Msg::SealedTitle)
                .child(line(t(words), paint_of(paint)))
                .children(self.sealed_steps(cx));
            if self
                .state
                .sealed_view()
                .is_some_and(|(k, _)| self.state.is_sealed(k))
            {
                now = now.child(line(t(Msg::SealedMeta), GREY));
            }
            view = view.child(now);
        } else {
            // A channel, not a conversation: what is written there the server can read.
            let plain = part(Icon::Lock, theme::MUTED, Msg::SealedTitle);
            view = view.child(plain.child(line(t(Msg::SealedPlain), paint_of(theme::MUTED))));
        }
        if let Some((_, Some(shown))) = self.state.sealed_view() {
            view = view.children(shown.people.iter().map(|p| self.person_part(p, cx)));
            if shown.standing != Standing::Plain {
                view = view.child(self.own_devices(shown, cx));
            }
        }
        view.children(self.backup_part("sealed", cx))
            .into_any_element()
    }

    /// What can be done about how the conversation stands.
    fn sealed_steps(&self, cx: &Context<Self>) -> Vec<AnyElement> {
        let Some((key, Some(view))) = self.state.sealed_view() else {
            return vec![];
        };
        if self.state.sealed.code.is_none() {
            return vec![];
        }
        let restart = || {
            self.small(
                "sealed-restart".into(),
                Msg::SealedRestart,
                "",
                cx,
                |v, cx| v.act(|s| s.restart_sealing(), cx),
            )
        };
        match view.standing {
            Standing::Active => vec![],
            Standing::Plain => self.offer(key, view, cx),
            Standing::Replaced => {
                let join = self.small(
                    "sealed-rejoin".into(),
                    Msg::SealedRejoin,
                    "",
                    cx,
                    |v, cx| v.act(|s| s.rejoin_sealed(), cx),
                );
                vec![row().child(join).child(restart()).into_any_element()]
            }
            Standing::Outside | Standing::Behind | Standing::Stopped => {
                vec![row().child(restart()).into_any_element()]
            }
        }
    }

    /// There is no way back, so that it is asked for twice.
    fn offer(&self, key: &ConvKey, view: &View, cx: &Context<Self>) -> Vec<AnyElement> {
        let mut all = vec![line(t(Msg::SealedAbout), GREY).into_any_element()];
        if !view.ready {
            all.push(line(t(Msg::SealedNobodyReady), theme::WARN).into_any_element());
        } else if self.state.sealed.asking == Some(Asking::Begin(key.clone())) {
            let yes = self.small("sealed-yes".into(), Msg::SealedConfirm, "", cx, |v, cx| {
                v.state.sealed.asking = None;
                v.act(|s| s.begin_sealing(), cx)
            });
            let no = self.small(
                "sealed-no".into(),
                Msg::ModerationCancel,
                "",
                cx,
                |v, cx| {
                    v.state.sealed.asking = None;
                    cx.notify();
                },
            );
            all.push(row().child(yes).child(no).into_any_element());
        } else {
            let key = key.clone();
            let ask = self.small(
                "sealed-begin".into(),
                Msg::SealedBegin,
                "",
                cx,
                move |v, cx| {
                    v.state.sealed.asking = Some(Asking::Begin(key.clone()));
                    cx.notify();
                },
            );
            all.push(row().child(ask).into_any_element());
        }
        all
    }

    fn person_part(&self, person: &Person, cx: &Context<Self>) -> gpui::Div {
        let name = self.state.inbox.names.get(&person.user);
        let name = name.map_or("?", String::as_str).to_string();
        let (sign, paint, words) = match person.trust {
            Trust::Verified => (Icon::ShieldCheck, theme::GOOD, Msg::SealedVerified),
            Trust::Unverified => (Icon::Shield, theme::SIGN, Msg::SealedUnverified),
            Trust::Changed => (Icon::Warning, theme::BAD, Msg::SealedKeysChanged),
        };
        let same = (person.trust != Trust::Verified).then(|| {
            let person = person.clone();
            let key = format!("sealed-same-{}", person.user);
            self.small(key, Msg::SealedSame, &name, cx, move |v, cx| {
                v.act(|s| s.trust_person(&person, true), cx)
            })
        });
        let go_on = (person.trust == Trust::Changed).then(|| {
            let person = person.clone();
            let key = format!("sealed-accept-{}", person.user);
            self.small(key, Msg::SealedGoOn, &name, cx, move |v, cx| {
                v.act(|s| s.trust_person(&person, false), cx)
            })
        });
        let title = kit::strong(tf(Msg::SealedCodeWith, &[("name", &name)]));
        kit::card()
            .child(row().child(icon(sign, 18., theme::rgb(paint))).child(title))
            .child(line(t(words), paint_of(paint)))
            .child(code(&person.code))
            .child(line(t(Msg::SealedCompare), GREY))
            .child(row().children(same).children(go_on))
    }

    fn own_devices(&self, view: &View, cx: &Context<Self>) -> gpui::Div {
        let rows = view.devices.iter().map(|device| {
            let state = match (device.this, device.inside) {
                (true, _) => line(t(Msg::SessionThis), theme::GOOD),
                (false, true) => line(t(Msg::SealedVerified), GREY),
                (false, false) => line(t(Msg::SealedWaiting), theme::WARN),
            };
            let name = client_name(device.client.as_deref());
            row().child(kit::strong(name).flex_1()).child(state)
        });
        let waiting = view.devices.iter().any(|d| !d.this && !d.inside);
        let admit = waiting && view.standing == Standing::Active;
        let admit = admit.then(|| {
            self.small("sealed-admit".into(), Msg::SealedAdmit, "", cx, |v, cx| {
                v.ask_sealed(Some(Asking::Admit), cx)
            })
        });
        let own = self.state.sealed.code.as_deref().map(|own| {
            div()
                .child(line(t(Msg::SealedThisDevice), GREY))
                .child(code(own))
        });
        part(Icon::Screen, theme::SIGN, Msg::SealedDevices)
            .children(rows)
            .children(admit.map(|b| row().child(b)))
            .children(own)
    }

    /// Making a backup of the keys and opening one; `at` names its buttons, as it is in the panel of an
    /// encrypted conversation and in the control center.
    pub(crate) fn backup_part(&self, at: &str, cx: &Context<Self>) -> Option<gpui::Div> {
        self.state.sealed.code.as_ref()?;
        let shown = self.state.sealed.backup.as_ref().map(|(path, key)| {
            let secret = key.expose().to_string();
            let copy = self.small(format!("{at}-copy"), Msg::CopyText, "", cx, move |v, cx| {
                cx.write_to_clipboard(gpui::ClipboardItem::new_string(secret.clone()));
                v.state.inbox.notice = Some(t(Msg::Copied).into());
                cx.notify();
            });
            let hide = self.small(
                format!("{at}-hide"),
                Msg::SealedBackupSaved,
                "",
                cx,
                |v, cx| {
                    v.state.sealed.backup = None;
                    cx.notify();
                },
            );
            div()
                .flex()
                .flex_col()
                .gap_1()
                .child(line(path.clone(), GREY))
                .child(line(t(Msg::SealedBackupKey), theme::WARN))
                .child(code(key.expose()))
                .child(row().child(copy).child(hide))
        });
        let make = self.small(
            format!("{at}-backup"),
            Msg::SealedBackup,
            "",
            cx,
            |v, cx| v.act(|s| s.back_up_sealed(), cx),
        );
        let restore = self.small(
            format!("{at}-restore"),
            Msg::SealedRestore,
            "",
            cx,
            |v, cx| v.choose_backup(cx),
        );
        Some(
            part(Icon::Box, theme::SIGN, Msg::SealedBackup)
                .children(shown)
                .child(row().child(make).child(restore)),
        )
    }

    fn choose_backup(&self, cx: &mut Context<Self>) {
        let paths = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: None,
        });
        cx.spawn(async move |this, cx| {
            let Ok(Ok(Some(mut paths))) = paths.await else {
                return;
            };
            let Some(path) = paths.pop() else { return };
            let read = cx.background_executor().spawn(async move {
                let size = std::fs::metadata(&path).ok()?.len();
                (size <= LARGEST_BACKUP).then_some(())?;
                std::fs::read(&path).ok()
            });
            let read = read.await;
            let _ = this.update(cx, |v, cx| match read {
                Some(bytes) => v.ask_sealed(Some(Asking::Restore(Arc::new(bytes))), cx),
                None => {
                    v.state.inbox.notice = Some(t(Msg::SealedBadBackup).into());
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(crate) fn ask_sealed(&mut self, asking: Option<Asking>, cx: &mut Context<Self>) {
        self.state.sealed.asking = asking;
        self.sealed_field
            .update(cx, |f, cx| f.clear_submitted_text(cx));
        cx.notify();
    }

    pub(crate) fn submit_sealed(&mut self, cx: &mut Context<Self>) {
        let words = self.sealed_field.read(cx).text().to_string();
        if words.trim().is_empty() {
            return;
        }
        let asking = self.state.sealed.asking.clone();
        self.ask_sealed(None, cx);
        match asking {
            Some(Asking::Admit) => self.act(|s| s.admit_device(&words), cx),
            Some(Asking::Restore(bytes)) => self.act(|s| s.restore_sealed(bytes, &words), cx),
            Some(Asking::Begin(_)) | None => {}
        }
    }
}

/// The colour of a sign is too faint for words where nothing is wrong.
fn paint_of(paint: Paint) -> Paint {
    if paint.hex() == RED.hex() || paint.hex() == theme::WARN.hex() {
        paint
    } else {
        theme::TEXT
    }
}

fn code(text: &str) -> gpui::Div {
    div()
        .font_family("monospace")
        .text_size(kit::text(kit::WORDS))
        .text_color(theme::rgb(theme::STRONG))
        .child(text.to_string())
}
