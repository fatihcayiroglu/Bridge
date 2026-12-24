//! The security of one's own account: the password, the second factor, the address a forgotten
//! password is reset with, passkeys, every session, and the end of the account.

use bridge_net::{
    AccountSessions, Enrolment, PASSWORD_MAX, PASSWORD_MIN, Passkey, Proof, TwoFactor, User,
};

use super::{Cmd, Listing, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel, Secret};

const RETRY_MS: i64 = 30_000;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SecurityPage {
    pub two_factor: TwoFactor,
    pub passkeys: Vec<Passkey>,
    /// `None` with a server that cannot tell them apart.
    pub sessions: Option<AccountSessions>,
}

/// What is being done now, with the form it needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecurityStep {
    Password,
    TwoFactorOn,
    /// The code that shows that the authenticator app has the key.
    TwoFactorConfirm,
    TwoFactorOff,
    BackupCodes,
    Email,
    PasskeyName(String),
    PasskeyDelete(String),
    Everywhere,
    DeleteAccount,
}

impl SecurityStep {
    /// Whether the server wants to know who is asking.
    pub fn proves(&self) -> bool {
        !matches!(
            self,
            Self::TwoFactorConfirm | Self::PasskeyName(_) | Self::Everywhere
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecurityChange {
    Password { old: Secret, new: Secret },
    TwoFactorOn(Proof),
    TwoFactorConfirm(Secret),
    TwoFactorOff(Proof),
    BackupCodes(Proof),
    Email { address: String, proof: Proof },
    ResendEmail,
    PasskeyName { id: String, name: String },
    PasskeyDelete { id: String, proof: Proof },
    SessionEnd(String),
    OtherSessionsEnd,
    Everywhere,
    DeleteAccount(Proof),
}

/// What came of a change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecurityDone {
    Nothing,
    Password,
    /// A message is on its way to the address.
    Email,
    Enrolment(Enrolment),
    /// Backup codes, which the server says only once.
    Codes(Vec<Secret>),
    /// This session is over too.
    Over,
}

/// What stands in the fields.
#[derive(Default)]
pub struct SecurityWords {
    pub password: String,
    pub new: String,
    pub repeat: String,
    pub code: String,
    /// The address, or the name of a passkey.
    pub text: String,
}

#[derive(Debug, Default)]
pub struct Security {
    asked_at: Option<i64>,
    pub list: Listing<SecurityPage>,
    pub step: Option<SecurityStep>,
    pub refused: Option<String>,
    pub enrolment: Option<Enrolment>,
    pub codes: Option<Vec<Secret>>,
    pub(crate) clear_fields: bool,
}

impl Security {
    pub(super) fn of_another_account() -> Self {
        Security {
            clear_fields: true,
            ..Security::default()
        }
    }

    pub fn changing(&self) -> bool {
        self.list.changing
    }

    pub fn two_factor(&self) -> bool {
        self.list
            .items
            .as_ref()
            .is_some_and(|page| page.two_factor.enabled)
    }
}

impl AppState {
    pub fn own_email(&self) -> Option<(&str, bool)> {
        let me = self.me.as_ref()?;
        let email = me.extra.get("email")?.as_str().filter(|e| !e.is_empty())?;
        let confirmed = me.extra.get("emailVerified").and_then(|v| v.as_bool());
        Some((email, confirmed == Some(true)))
    }

    /// False for an account that only signs in through another service.
    pub fn has_password(&self) -> bool {
        let me = self.me.as_ref();
        me.and_then(|me| me.extra.get("hasPassword")?.as_bool()) != Some(false)
    }

    /// Read everything again.
    pub fn open_security(&mut self, now: i64) -> Vec<Command> {
        self.social.security.asked_at = None;
        self.step_security(None);
        self.security_due(now)
    }

    pub(super) fn security_due(&mut self, now: i64) -> Vec<Command> {
        let open = self.is_panel_open(Panel::Security);
        // It shows how things are, and changes nothing.
        let shown = self.is_panel_open(Panel::Center);
        let security = &mut self.social.security;
        if !open {
            // Keys and codes do not stay in memory behind a closed panel.
            (security.enrolment, security.codes) = (None, None);
            if security.step.take().is_some() {
                security.clear_fields = true;
            }
        }
        if !open && !shown {
            return vec![];
        }
        let failed = security.list.error.is_some();
        let due = security
            .asked_at
            .is_none_or(|at| failed && now - at >= RETRY_MS);
        if !due {
            return vec![];
        }
        security.asked_at = Some(now);
        self.security(None)
    }

    fn security(&mut self, change: Option<SecurityChange>) -> Vec<Command> {
        let generation = self.social.next();
        let security = &mut self.social.security;
        if !security.list.ask(generation, change.is_some()) {
            return vec![];
        }
        security.refused = None;
        s(Cmd::Security { generation, change })
    }

    pub fn step_security(&mut self, step: Option<SecurityStep>) {
        let security = &mut self.social.security;
        if security.list.changing {
            return;
        }
        (security.step, security.refused) = (step, None);
        security.enrolment = None;
        security.clear_fields = true;
    }

    pub fn resend_email(&mut self) -> Vec<Command> {
        self.security(Some(SecurityChange::ResendEmail))
    }

    /// End another sign-in of this account. The own one ends by signing out.
    pub fn end_session(&mut self, id: String) -> Vec<Command> {
        self.security(Some(SecurityChange::SessionEnd(id)))
    }

    pub fn end_other_sessions(&mut self) -> Vec<Command> {
        self.security(Some(SecurityChange::OtherSessionsEnd))
    }

    pub fn submit_security(&mut self, words: SecurityWords) -> Vec<Command> {
        match self.security_change(words) {
            Ok(change) => self.security(change),
            Err(why) => {
                self.social.security.refused = Some(i18n::t(why).into());
                vec![]
            }
        }
    }

    fn security_change(&self, words: SecurityWords) -> Result<Option<SecurityChange>, Msg> {
        let security = &self.social.security;
        let Some(step) = security.step.clone() else {
            return Ok(None);
        };
        let code = words.code.trim().to_string();
        let text = words.text.trim().to_string();
        let second = security.two_factor() && step != SecurityStep::Password;
        if step.proves() && !(1..=PASSWORD_MAX).contains(&words.password.chars().count()) {
            return Err(Msg::PasswordLength);
        }
        if (step.proves() && second || step == SecurityStep::TwoFactorConfirm) && code.is_empty() {
            return Err(Msg::TwoFactorCodeNeeded);
        }
        let proof = Proof {
            password: words.password,
            code: second.then(|| code.clone()),
        };
        Ok(Some(match step {
            SecurityStep::Password => {
                if !(PASSWORD_MIN..=PASSWORD_MAX).contains(&words.new.chars().count()) {
                    return Err(Msg::PasswordNewLength);
                }
                if words.new != words.repeat {
                    return Err(Msg::PasswordsDiffer);
                }
                SecurityChange::Password {
                    old: Secret::new(proof.password),
                    new: Secret::new(words.new),
                }
            }
            SecurityStep::TwoFactorOn => SecurityChange::TwoFactorOn(proof),
            SecurityStep::TwoFactorConfirm => SecurityChange::TwoFactorConfirm(Secret::new(code)),
            SecurityStep::TwoFactorOff => SecurityChange::TwoFactorOff(proof),
            SecurityStep::BackupCodes => SecurityChange::BackupCodes(proof),
            SecurityStep::Email if !text.contains('@') => return Err(Msg::EmailNeeded),
            SecurityStep::Email => SecurityChange::Email {
                address: text,
                proof,
            },
            SecurityStep::PasskeyName(_) if text.is_empty() => return Err(Msg::AssetNameNeeded),
            SecurityStep::PasskeyName(id) => SecurityChange::PasskeyName { id, name: text },
            SecurityStep::PasskeyDelete(id) => SecurityChange::PasskeyDelete { id, proof },
            SecurityStep::Everywhere => SecurityChange::Everywhere,
            SecurityStep::DeleteAccount => SecurityChange::DeleteAccount(proof),
        }))
    }

    pub(super) fn apply_security(
        &mut self,
        generation: u64,
        made: Result<SecurityDone, String>,
        me: Option<User>,
        result: Result<SecurityPage, String>,
    ) -> Vec<Command> {
        let changed = self.social.security.list.changing;
        if !self.social.security.list.answer(generation, result) {
            return vec![];
        }
        let own = self.me.as_ref().map(|me| me.id.clone());
        if let Some(me) = me.filter(|me| own.as_ref() == Some(&me.id)) {
            self.me = Some(me);
        }
        if !changed {
            return vec![];
        }
        let done = match made {
            Ok(done) => done,
            Err(why) => {
                // Said in the form, or without one where everything else is said.
                if self.social.security.step.is_some() {
                    self.social.security.refused = Some(why);
                } else {
                    self.inbox.notice = Some(why);
                }
                return vec![];
            }
        };
        self.step_security(None);
        let security = &mut self.social.security;
        match done {
            SecurityDone::Nothing => {}
            SecurityDone::Password => self.say(Msg::PasswordChanged),
            SecurityDone::Email => self.say(Msg::EmailSent),
            SecurityDone::Enrolment(enrolment) => {
                security.enrolment = Some(enrolment);
                security.step = Some(SecurityStep::TwoFactorConfirm);
            }
            SecurityDone::Codes(codes) => security.codes = Some(codes),
            SecurityDone::Over => return vec![Command::SignOut],
        }
        vec![]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ConnState;

    fn state(two_factor: bool) -> AppState {
        let mut s = AppState::default();
        s.conn = Some(ConnState::Online);
        s.me = Some(serde_json::from_str(r#"{"_id":"u1","username":"ayse"}"#).unwrap());
        s.toggle_panel(Panel::Security);
        let asked = s.open_security(0);
        assert!(s.open_security(0).len() == asked.len());
        let generation = s.social.security.list.generation;
        let page = SecurityPage {
            two_factor: TwoFactor {
                enabled: two_factor,
                backup_remaining: 8,
            },
            ..SecurityPage::default()
        };
        s.apply_security(generation, Ok(SecurityDone::Nothing), None, Ok(page));
        s
    }

    fn words(password: &str, new: &str, repeat: &str, code: &str, text: &str) -> SecurityWords {
        let [password, new, repeat, code, text] =
            [password, new, repeat, code, text].map(str::to_string);
        SecurityWords {
            password,
            new,
            repeat,
            code,
            text,
        }
    }

    fn sent(commands: &[Command]) -> &SecurityChange {
        match commands {
            [
                Command::Social(Cmd::Security {
                    change: Some(change),
                    ..
                }),
            ] => change,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_password_is_changed_only_when_it_is_the_same_twice() {
        let mut s = state(false);
        s.step_security(Some(SecurityStep::Password));
        for (words, why) in [
            (
                words("", "yeni-parola", "yeni-parola", "", ""),
                Msg::PasswordLength,
            ),
            (
                words("eski", "kisa", "kisa", "", ""),
                Msg::PasswordNewLength,
            ),
            (
                words("eski", "yeni-parola", "baska-parola", "", ""),
                Msg::PasswordsDiffer,
            ),
        ] {
            assert!(s.submit_security(words).is_empty());
            assert_eq!(s.social.security.refused.as_deref(), Some(i18n::t(why)));
        }
        let commands = s.submit_security(words("eski", "yeni-parola", "yeni-parola", "", ""));
        assert!(matches!(sent(&commands), SecurityChange::Password { .. }));
        let printed = format!("{commands:?}");
        assert!(!printed.contains("eski") && !printed.contains("yeni"));
        // Nothing twice, and the form stays with what the server said.
        assert!(
            s.submit_security(words("eski", "yeni-parola", "yeni-parola", "", ""))
                .is_empty()
        );
        let generation = s.social.security.list.generation;
        let page = Ok(SecurityPage::default());
        s.apply_security(generation, Err("wrong".into()), None, page);
        assert_eq!(s.social.security.refused.as_deref(), Some("wrong"));
        assert_eq!(s.social.security.step, Some(SecurityStep::Password));
    }

    #[test]
    fn a_second_factor_goes_on_with_a_key_a_code_and_backup_codes() {
        let mut s = state(false);
        s.step_security(Some(SecurityStep::TwoFactorOn));
        let commands = s.submit_security(words("parola", "", "", "", ""));
        let SecurityChange::TwoFactorOn(proof) = sent(&commands) else {
            panic!()
        };
        assert_eq!(proof.code, None);
        let enrolment = Enrolment {
            secret: "JBSW".into(),
            picture: None,
        };
        let generation = s.social.security.list.generation;
        let page = Ok(SecurityPage::default());
        s.apply_security(
            generation,
            Ok(SecurityDone::Enrolment(enrolment)),
            None,
            page.clone(),
        );
        assert_eq!(s.social.security.step, Some(SecurityStep::TwoFactorConfirm));
        assert!(s.submit_security(SecurityWords::default()).is_empty());
        let commands = s.submit_security(words("", "", "", " 123456 ", ""));
        assert_eq!(
            sent(&commands),
            &SecurityChange::TwoFactorConfirm(Secret::new("123456"))
        );
        let generation = s.social.security.list.generation;
        let codes = SecurityDone::Codes(vec![Secret::new("aaaa-bbbb")]);
        s.apply_security(generation, Ok(codes), None, page);
        assert!(s.social.security.enrolment.is_none());
        assert!(s.social.security.codes.is_some());
        // Closing the panel forgets them.
        s.toggle_panel(Panel::Security);
        s.security_due(1);
        assert!(s.social.security.codes.is_none());
    }

    #[test]
    fn with_a_second_factor_its_code_is_asked_for_and_the_end_signs_out() {
        let mut s = state(true);
        s.step_security(Some(SecurityStep::DeleteAccount));
        assert!(
            s.submit_security(words("parola", "", "", "", ""))
                .is_empty()
        );
        let commands = s.submit_security(words("parola", "", "", "123456", ""));
        let SecurityChange::DeleteAccount(proof) = sent(&commands) else {
            panic!()
        };
        assert_eq!(proof.code.as_deref(), Some("123456"));
        let generation = s.social.security.list.generation;
        let over = s.apply_security(generation, Ok(SecurityDone::Over), None, Err("401".into()));
        assert_eq!(over, [Command::SignOut]);
    }

    #[test]
    fn the_control_center_asks_and_leaves_no_secret_behind() {
        let mut s = state(false);
        s.step_security(Some(SecurityStep::Password));
        s.social.security.codes = Some(vec![Secret::new("12345678")]);
        s.toggle_panel(Panel::Center);
        assert_eq!(s.open_security(0).len(), 1, "it shows how things are");
        let security = &s.social.security;
        assert!(security.step.is_none() && security.codes.is_none());
        s.step_security(Some(SecurityStep::Password));
        s.security_due(1);
        assert!(s.social.security.step.is_none(), "nothing is changed there");
    }

    #[test]
    fn a_session_is_ended_once_and_a_refusal_is_said() {
        let mut s = state(false);
        let commands = s.end_session("s2".into());
        assert_eq!(sent(&commands), &SecurityChange::SessionEnd("s2".into()));
        assert!(s.end_other_sessions().is_empty(), "one thing at a time");
        let generation = s.social.security.list.generation;
        let page = Ok(SecurityPage::default());
        s.apply_security(generation, Err("gone".into()), None, page);
        assert_eq!(s.inbox.notice.as_deref(), Some("gone"));
        let commands = s.end_other_sessions();
        assert_eq!(sent(&commands), &SecurityChange::OtherSessionsEnd);
    }
}
