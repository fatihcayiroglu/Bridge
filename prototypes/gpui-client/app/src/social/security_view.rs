//! The panel of the account's security.

use std::sync::Arc;

use gpui::{AnyElement, Context, Image, ImageFormat, IntoElement, div, img, prelude::*, px};

use super::view::{GREY, RED, line, panel, row, state_of};
use super::{SecurityStep, SecurityWords};
use crate::i18n::{self, Msg, t, tf};
use crate::icons::{Icon, icon};
use crate::kit;
use crate::press::Press;
use crate::state::Command;
use crate::theme;
use crate::ui::ClientView;

/// One concern of the panel.
fn part(sign: Icon, paint: theme::Paint, title: Msg) -> gpui::Div {
    let head = div()
        .flex()
        .items_center()
        .gap_2()
        .child(icon(sign, 18., theme::rgb(paint)))
        .child(kit::strong(t(title)));
    kit::card().child(head)
}

impl ClientView {
    pub(crate) fn step_security(&mut self, step: Option<SecurityStep>, cx: &mut Context<Self>) {
        self.state.step_security(step);
        self.fill_now(cx);
    }

    pub(crate) fn submit_security(&mut self, cx: &mut Context<Self>) {
        let [password, new, repeat, code, text] =
            (self.security_fields.each_ref()).map(|field| field.read(cx).text().to_string());
        let words = SecurityWords {
            password,
            new,
            repeat,
            code,
            text,
        };
        self.act(|s| s.submit_security(words), cx);
        cx.notify();
    }

    fn step_button(
        &self,
        key: &str,
        label: Msg,
        about: &str,
        step: SecurityStep,
        cx: &Context<Self>,
    ) -> AnyElement {
        self.small(format!("security-{key}"), label, about, cx, move |v, cx| {
            v.step_security(Some(step.clone()), cx)
        })
    }

    pub(crate) fn security_panel(&self, cx: &Context<Self>) -> AnyElement {
        let security = &self.state.social.security;
        let mut view = panel("security-panel")
            .gap_3()
            .children(
                crate::forms::security(i18n::locale(), &self.state)
                    .map(|form| self.form_view(&form, cx)),
            )
            .children(self.enrolment(cx))
            .children(self.backup_codes(cx))
            .children(state_of(
                &security.list,
                false,
                Msg::SecurityLoadFailed,
                Msg::Loading,
            ));
        let own = self.state.has_password();
        if !own {
            view = view.child(line(t(Msg::NoPassword), GREY));
        }
        if let Some(page) = &security.list.items {
            let on = page.two_factor.enabled;
            let left = page.two_factor.backup_remaining.to_string();
            let two = if on {
                tf(Msg::TwoFactorIsOn, &[("n", &left)])
            } else {
                t(Msg::TwoFactorIsOff).to_string()
            };
            let mut buttons = row();
            if own && on {
                buttons = buttons
                    .child(self.step_button(
                        "codes",
                        Msg::BackupCodesNew,
                        "",
                        SecurityStep::BackupCodes,
                        cx,
                    ))
                    .child(self.step_button(
                        "two-off",
                        Msg::TwoFactorStop,
                        "",
                        SecurityStep::TwoFactorOff,
                        cx,
                    ));
            } else if own {
                buttons = buttons.child(self.step_button(
                    "two-on",
                    Msg::TwoFactorStart,
                    "",
                    SecurityStep::TwoFactorOn,
                    cx,
                ));
            }
            let sign = if on { Icon::ShieldCheck } else { Icon::Shield };
            let paint = if on { theme::GOOD } else { theme::WARN };
            view = view.child(
                part(sign, paint, Msg::TwoFactor)
                    .child(line(two, GREY))
                    .child(buttons),
            );
            let none = page.passkeys.is_empty();
            let none = none.then(|| line(t(Msg::PasskeysNone), GREY));
            let keys = page.passkeys.iter().map(|key| {
                let id = &key.id;
                let name = SecurityStep::PasskeyName(id.clone());
                let gone = SecurityStep::PasskeyDelete(id.clone());
                let rename = format!("passkey-name-{id}");
                let delete = format!("passkey-delete-{id}");
                row()
                    .child(kit::strong(key.name.clone()).flex_1())
                    .child(self.step_button(&rename, Msg::AssetRename, &key.name, name, cx))
                    .when(own, |row| {
                        row.child(self.step_button(&delete, Msg::Delete, &key.name, gone, cx))
                    })
            });
            view = view.child(
                part(Icon::Lock, theme::SIGN, Msg::Passkeys)
                    .children(none)
                    .children(keys),
            );
        }
        let email = match self.state.own_email() {
            None => t(Msg::EmailNone).to_string(),
            Some((email, true)) => tf(Msg::EmailConfirmed, &[("email", email)]),
            Some((email, false)) => tf(Msg::EmailUnconfirmed, &[("email", email)]),
        };
        let resend = matches!(self.state.own_email(), Some((_, false)));
        let resend = resend.then(|| {
            self.small(
                "security-resend".into(),
                Msg::EmailResend,
                "",
                cx,
                |v, cx| v.act(|s| s.resend_email(), cx),
            )
        });
        let email_buttons = row()
            .when(own, |row| {
                let step = SecurityStep::Email;
                row.child(self.step_button("email", Msg::EmailChange, "", step, cx))
            })
            .children(resend);
        let out = self.small("sign-out".into(), Msg::SignOut, "", cx, |v, cx| {
            v.act(|_| vec![Command::SignOut], cx)
        });
        let all = SecurityStep::Everywhere;
        let end = SecurityStep::DeleteAccount;
        let sessions = row()
            .when(own, |row| {
                let step = SecurityStep::Password;
                row.child(self.step_button("password", Msg::PasswordChange, "", step, cx))
            })
            .child(out)
            .child(self.step_button("everywhere", Msg::SignOutEverywhere, "", all, cx));
        let gone = own.then(|| {
            let name = t(Msg::AccountDelete);
            let look = kit::button(name, kit::Look::Danger);
            let press = Press::new("security-delete", name);
            let button = self.press(look, press, cx, move |v, _, cx| {
                v.step_security(Some(end.clone()), cx)
            });
            part(Icon::Warning, theme::BAD, Msg::AccountDelete).child(row().child(button))
        });
        view.child(
            part(Icon::Message, theme::SIGN, Msg::AccountEmail)
                .child(line(email, GREY))
                .child(email_buttons),
        )
        .child(part(Icon::User, theme::SIGN, Msg::Sessions).child(sessions))
        .children(gone)
        .into_any_element()
    }

    /// The key as a picture to be photographed by the authenticator app. Its letters stand in the
    /// form.
    fn enrolment(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let enrolment = self.state.social.security.enrolment.as_ref()?;
        let secret = enrolment.secret.clone();
        let copy = self.small(
            "two-key-copy".into(),
            Msg::BotSecretCopy,
            "",
            cx,
            move |v, cx| v.copy_secret(secret.clone(), cx),
        );
        let picture = enrolment.picture.clone().map(|png| {
            let picture = Arc::new(Image::from_bytes(ImageFormat::Png, png));
            div()
                .bg(gpui::rgb(0xffffff))
                .child(img(picture).size(px(200.)))
                .size(px(200.))
        });
        Some(div().children(picture).child(row().child(copy)))
    }

    fn copy_secret(&mut self, text: String, cx: &mut Context<Self>) {
        cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
        self.state.inbox.notice = Some(t(Msg::Copied).into());
        cx.notify();
    }

    fn backup_codes(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let codes = self.state.social.security.codes.as_ref()?;
        let codes: Vec<String> = codes.iter().map(|c| c.expose().to_string()).collect();
        let text = codes.join("\n");
        let copy = self.small(
            "backup-copy".into(),
            Msg::BotSecretCopy,
            "",
            cx,
            move |v, cx| v.copy_secret(text.clone(), cx),
        );
        let close = self.small("backup-done".into(), Msg::Close, "", cx, |v, cx| {
            v.state.social.security.codes = None;
            cx.notify();
        });
        Some(
            div()
                .child(line(t(Msg::BackupCodesOnce), RED))
                .child(line(codes.join("   "), theme::STRONG))
                .child(row().child(copy).child(close)),
        )
    }
}
