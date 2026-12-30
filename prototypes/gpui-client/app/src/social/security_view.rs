//! The panel of the account's security.

use std::sync::Arc;

use bridge_net::Passkey;
use gpui::{AnyElement, Context, Image, ImageFormat, IntoElement, div, img, prelude::*, px};

use super::view::{GREY, RED, line, panel, part, row, state_of};
use super::{SecurityStep, SecurityWords};
use crate::i18n::{self, Msg, t, tf};
use crate::icons::{Icon, icon};
use crate::kit;
use crate::press::Press;
use crate::state::Command;
use crate::theme;
use crate::ui::{ClientView, date_of};

/// What a passkey lives in. `None` when that is already its name.
fn passkey_kind(key: &Passkey) -> Option<Msg> {
    let kind = match key.kind.as_str() {
        "device" => Msg::PasskeyDevice,
        "phone" => Msg::PasskeyPhone,
        "security_key" => Msg::PasskeySecurityKey,
        "password_manager" => Msg::PasskeyManager,
        _ => return None,
    };
    (!key.name.trim().is_empty()).then_some(kind)
}

/// The name its owner gave it, else what is known of it.
pub(crate) fn passkey_name(key: &Passkey) -> String {
    let given = key.name.trim();
    if !given.is_empty() {
        return given.into();
    }
    let named = Passkey {
        name: "-".into(),
        ..key.clone()
    };
    let kind = t(passkey_kind(&named).unwrap_or(Msg::PasskeyOther));
    key.product.clone().unwrap_or_else(|| kind.into())
}

fn passkey_words(key: &Passkey) -> String {
    let made = key.created_at.map_or_else(|| "—".to_string(), date_of);
    let used = match key.last_used_at {
        Some(at) => date_of(at),
        None => t(Msg::PasskeyNever).into(),
    };
    let times = tf(Msg::PasskeyTimes, &[("made", &made), ("used", &used)]);
    let kind = passkey_kind(key).map(t);
    let product = key.product.as_deref().filter(|p| *p != passkey_name(key));
    let known: Vec<&str> = [kind, product].into_iter().flatten().collect();
    match known.is_empty() {
        true => times,
        false => format!("{} · {times}", known.join(" · ")),
    }
}

/// The drawing beside a session: what it runs on, or the kind of app.
fn client_icon(label: Option<&str>) -> Icon {
    let mut parts = label.unwrap_or_default().split('/');
    match (parts.next(), parts.next()) {
        (_, Some("android" | "ios")) => Icon::Handheld,
        (Some("desktop"), _) => Icon::Screen,
        (Some("chrome" | "edge" | "firefox" | "opera" | "safari" | "samsung"), _) => Icon::Globe,
        _ => Icon::Question,
    }
}

/// `firefox/linux` as a person says it.
pub(crate) fn client_name(label: Option<&str>) -> String {
    // A third word says that it is a tablet, which its drawing shows.
    let mut parts = label.unwrap_or_default().split('/');
    let (app, system) = (
        parts.next().unwrap_or_default(),
        parts.next().unwrap_or_default(),
    );
    let app = match app {
        "desktop" => t(Msg::SessionDesktop),
        "mobile" => t(Msg::SessionMobile),
        "samsung" => "Samsung Internet",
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
pub(super) fn activity_name(kind: &str) -> Option<Msg> {
    Some(match kind {
        "sign_in" => Msg::ActivitySignIn,
        "sign_in_new" => Msg::ActivitySignInNew,
        "token_reuse" => Msg::ActivityTokenReuse,
        "many_failed_sign_ins" => Msg::ActivityManyFailed,
        "device_paired" => Msg::ActivityDevicePaired,
        "password_leaked" => Msg::ActivityPasswordLeaked,
        "recovery_email_changed" => Msg::ActivityRecoveryEmail,
        "session_ended" => Msg::ActivitySessionEnded,
        "other_sessions_ended" => Msg::ActivityOthersEnded,
        "signed_out_everywhere" => Msg::ActivityEverywhere,
        "password_changed" => Msg::ActivityPassword,
        "password_removed" => Msg::ActivityPasswordRemoved,
        "two_factor_on" => Msg::ActivityTwoOn,
        "two_factor_off" => Msg::ActivityTwoOff,
        "backup_codes_new" => Msg::ActivityCodes,
        "passkey_added" => Msg::ActivityKeyAdded,
        "passkey_removed" => Msg::ActivityKeyRemoved,
        "session_trusted" => Msg::ActivitySessionTrusted,
        "session_untrusted" => Msg::ActivitySessionUntrusted,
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
                let called = passkey_name(key);
                let words = div().flex_1().child(kit::strong(called.clone()));
                row()
                    .child(words.child(line(passkey_words(key), GREY)))
                    .child(self.step_button(&rename, Msg::AssetRename, &called, name, cx))
                    .when(own, |row| {
                        row.child(self.step_button(&delete, Msg::Delete, &called, gone, cx))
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
            .child(self.step_button("everywhere", Msg::SignOutEverywhere, "", all, cx))
            .when(own, |row| {
                let step = SecurityStep::Pair;
                row.child(self.step_button("pair", Msg::PairEnter, "", step, cx))
            });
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
        .children(self.activity_rows(cx))
        .children(gone)
        .into_any_element()
    }

    fn session_rows(&self, cx: &Context<Self>) -> Vec<AnyElement> {
        let page = self.state.social.security.list.items.as_ref();
        let Some(all) = page.and_then(|page| page.sessions.as_ref()) else {
            return vec![];
        };
        let time = |at: Option<i64>| at.map_or_else(|| "—".to_string(), date_of);
        let mut rows: Vec<AnyElement> = vec![line(t(Msg::SessionsUnsure), GREY).into_any_element()];
        let mut ends = row();
        if all.sessions.iter().any(|session| !session.current) {
            let step = SecurityStep::OtherSessions;
            ends = ends.child(self.step_button("end-others", Msg::SessionsEndOthers, "", step, cx));
        }
        // Only where some are marked: otherwise it would end the same ones as the button before it.
        let marked = all.sessions.iter().any(|one| one.trusted);
        if marked && all.sessions.iter().any(|one| !one.current && !one.trusted) {
            let step = SecurityStep::UntrustedSessions;
            ends = ends.child(self.step_button(
                "end-untrusted",
                Msg::SessionsEndUntrusted,
                "",
                step,
                cx,
            ));
        }
        rows.push(ends.into_any_element());
        // The one in use first, then as they were last used.
        let mut sessions: Vec<_> = all.sessions.iter().collect();
        sessions.sort_by_key(|one| (!one.current, std::cmp::Reverse(one.used_at)));
        rows.extend(sessions.into_iter().map(|session| {
            let client = client_name(session.client.as_deref());
            // A device the owner marked goes by the name they gave it, with what it is below.
            let named = session.name.as_deref().filter(|_| session.trusted);
            let name = named.map_or_else(|| client.clone(), str::to_string);
            let (start, used) = (time(session.started_at), time(session.used_at));
            let times = tf(Msg::SessionTimes, &[("start", &start), ("used", &used)]);
            let id = session.id.clone();
            let end = if session.current {
                line(t(Msg::SessionThis), theme::GOOD).into_any_element()
            } else {
                let key = format!("session-end-{id}");
                let about = format!("{name}, {times}");
                self.small(key, Msg::SessionEnd, &about, cx, move |v, cx| {
                    v.step_security(Some(SecurityStep::Session(id.clone())), cx)
                })
            };
            let mut words = div().flex_1().child(kit::strong(name.clone()));
            if named.is_some() {
                words = words.child(line(client.clone(), GREY));
            }
            if session.trusted {
                words = words.child(line(t(Msg::DeviceMine), theme::GOOD));
            }
            let sign = client_icon(session.client.as_deref());
            let mark = if session.trusted {
                let id = session.id.clone();
                let key = format!("session-untrust-{id}");
                self.small(key, Msg::DeviceUntrust, &name, cx, move |v, cx| {
                    v.act(|s| s.untrust_session(&id), cx)
                })
            } else {
                let step = SecurityStep::Trust(session.id.clone());
                let key = format!("session-trust-{}", session.id);
                self.step_button(&key, Msg::DeviceTrust, &name, step, cx)
            };
            row()
                .child(icon(sign, 20., theme::rgb(GREY)).mr_1())
                .child(words.child(line(times, GREY)))
                .child(mark)
                .child(end)
                .into_any_element()
        }));
        rows
    }

    fn activity_rows(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let security = &self.state.social.security;
        let (shown, more) = security.shown();
        let rows: Vec<_> = shown
            .into_iter()
            .map(|(what, happened)| {
                let from = happened.client.as_deref();
                let from =
                    from.map_or_else(String::new, |c| format!(" · {}", client_name(Some(c))));
                let words = format!("{} · {}{from}", date_of(happened.created_at), t(what));
                line(words, GREY)
            })
            .collect();
        let older = (more && !security.older_busy).then(|| {
            let key = "activity-older".to_string();
            self.small(key, Msg::ActivityOlder, "", cx, |v, cx| {
                v.act(|s| s.older_activity(), cx)
            })
        });
        (!rows.is_empty()).then(|| {
            part(Icon::Shield, theme::SIGN, Msg::SecurityActivity)
                .children(rows)
                .children(older.map(|button| row().child(button)))
        })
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
