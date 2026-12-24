//! The panel of the account's security.

use std::sync::Arc;

use gpui::{AnyElement, Context, Image, ImageFormat, IntoElement, div, img, prelude::*, px};

use super::view::{GREY, RED, line, panel, part, row, state_of, when};
use super::{SecurityStep, SecurityWords};
use crate::i18n::{self, Msg, t, tf};
use crate::icons::Icon;
use crate::kit;
use crate::press::Press;
use crate::state::Command;
use crate::theme;
use crate::ui::ClientView;

const ACTIVITY_SHOWN: usize = 10;

/// `firefox/linux` as a person says it.
pub(crate) fn client_name(label: Option<&str>) -> String {
    let (app, system) = label.and_then(|l| l.split_once('/')).unwrap_or_default();
    let app = match app {
        "desktop" => t(Msg::SessionDesktop),
        "chrome" => "Chrome",
        "edge" => "Edge",
        "firefox" => "Firefox",
        "opera" => "Opera",
        "safari" => "Safari",
        _ => t(Msg::SessionUnknown),
    };
    let system = match system {
        "android" => " · Android",
        "ios" => " · iOS",
        "linux" => " · Linux",
        "macos" => " · macOS",
        "windows" => " · Windows",
        _ => "",
    };
    format!("{app}{system}")
}

/// `None` for what only a newer server knows.
fn activity_name(kind: &str) -> Option<Msg> {
    Some(match kind {
        "sign_in" => Msg::ActivitySignIn,
        "session_ended" => Msg::ActivitySessionEnded,
        "other_sessions_ended" => Msg::ActivityOthersEnded,
        "signed_out_everywhere" => Msg::ActivityEverywhere,
        "password_changed" => Msg::ActivityPassword,
        "two_factor_on" => Msg::ActivityTwoOn,
        "two_factor_off" => Msg::ActivityTwoOff,
        "backup_codes_new" => Msg::ActivityCodes,
        "passkey_added" => Msg::ActivityKeyAdded,
        "passkey_removed" => Msg::ActivityKeyRemoved,
        _ => return None,
    })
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
        .child(
            part(Icon::User, theme::SIGN, Msg::Sessions)
                .child(sessions)
                .children(self.session_rows(cx)),
        )
        .children(self.activity_rows())
        .children(gone)
        .into_any_element()
    }

    fn session_rows(&self, cx: &Context<Self>) -> Vec<AnyElement> {
        let page = self.state.social.security.list.items.as_ref();
        let Some(all) = page.and_then(|page| page.sessions.as_ref()) else {
            return vec![];
        };
        let time = |at: Option<i64>| at.map_or_else(|| "—".to_string(), when);
        let mut rows: Vec<AnyElement> = vec![line(t(Msg::SessionsUnsure), GREY).into_any_element()];
        if all.sessions.iter().any(|session| !session.current) {
            let key = "sessions-end-others".to_string();
            let others = self.small(key, Msg::SessionsEndOthers, "", cx, |v, cx| {
                v.act(|s| s.end_other_sessions(), cx)
            });
            rows.push(row().child(others).into_any_element());
        }
        rows.extend(all.sessions.iter().map(|session| {
            let name = client_name(session.client.as_deref());
            let (start, used) = (time(session.started_at), time(session.used_at));
            let times = tf(Msg::SessionTimes, &[("start", &start), ("used", &used)]);
            let id = session.id.clone();
            let end = if session.current {
                line(t(Msg::SessionThis), theme::GOOD).into_any_element()
            } else {
                let key = format!("session-end-{id}");
                let about = format!("{name}, {times}");
                self.small(key, Msg::SessionEnd, &about, cx, move |v, cx| {
                    let id = id.clone();
                    v.act(|s| s.end_session(id), cx)
                })
            };
            let words = div().flex_1().child(kit::strong(name));
            row()
                .child(words.child(line(times, GREY)))
                .child(end)
                .into_any_element()
        }));
        rows
    }

    fn activity_rows(&self) -> Option<gpui::Div> {
        let page = self.state.social.security.list.items.as_ref()?;
        let activity = &page.sessions.as_ref()?.activity;
        let rows: Vec<_> = activity
            .iter()
            .filter_map(|happened| {
                let what = t(activity_name(&happened.kind)?);
                let from = happened.client.as_deref();
                let from =
                    from.map_or_else(String::new, |c| format!(" · {}", client_name(Some(c))));
                let words = format!("{} · {what}{from}", when(happened.created_at));
                Some(line(words, GREY))
            })
            .take(ACTIVITY_SHOWN)
            .collect();
        let some = !rows.is_empty();
        some.then(|| part(Icon::Shield, theme::SIGN, Msg::SecurityActivity).children(rows))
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
