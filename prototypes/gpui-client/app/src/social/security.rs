//! The security of one's own account: the password, the second factor, the address a forgotten
//! password is reset with, passkeys, every session, and the end of the account.

use bridge_net::{
    AccountActivity, AccountSessions, ActivityPage, Enrolment, PASSWORD_MAX, PASSWORD_MIN,
    PairingDevice, Passkey, Proof, TwoFactor, User, tidy_pair_code,
};

use super::{Cmd, Listing, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel, Secret};

const RETRY_MS: i64 = 30_000;
/// The longest name of a device, as the server takes it.
pub const DEVICE_NAME_MAX: usize = 40;

/// A name the server takes: one line of at most forty characters with nothing invisible in it.
pub fn device_name_fits(name: &str) -> bool {
    let name = name.trim();
    name.chars().count() <= DEVICE_NAME_MAX
        && !name.chars().any(|c| c.is_control() || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}'))
}
/// How many events are shown at first, and with each step further back.
pub(super) const ACTIVITY_STEP: usize = 10;
/// How many the server sends with the page. Fewer mean that there are no older ones.
const ACTIVITY_SENT: usize = 30;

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
    Session(String),
    OtherSessions,
    /// Marking one session as the owner's own device, under the name in the field.
    Trust(String),
    /// Ending every other session that is not marked as the owner's device.
    UntrustedSessions,
    Everywhere,
    DeleteAccount,
    /// The code that a new device shows.
    Pair,
    /// Whether that device may come in.
    PairAllow {
        code: String,
        device: PairingDevice,
    },
}

impl SecurityStep {
    /// Whether the server wants to know who is asking.
    pub fn proves(&self) -> bool {
        !matches!(
            self,
            Self::TwoFactorConfirm
                | Self::PasskeyName(_)
                | Self::Session(_)
                | Self::OtherSessions
                | Self::UntrustedSessions
                | Self::Everywhere
                | Self::Pair
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecurityChange {
    Password {
        old: Secret,
        new: Secret,
    },
    TwoFactorOn(Proof),
    TwoFactorConfirm(Secret),
    TwoFactorOff(Proof),
    BackupCodes(Proof),
    Email {
        address: String,
        proof: Proof,
    },
    ResendEmail,
    PasskeyName {
        id: String,
        name: String,
    },
    PasskeyDelete {
        id: String,
        proof: Proof,
    },
    SessionEnd(String),
    OtherSessionsEnd,
    SessionTrust {
        id: String,
        name: Option<String>,
        proof: Proof,
    },
    SessionUntrust(String),
    UntrustedEnd,
    Everywhere,
    DeleteAccount(Proof),
    PairLook(String),
    PairAllow {
        code: String,
        request: String,
        proof: Proof,
    },
    PairRefuse(String),
}

/// What came of a change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SecurityDone {
    Nothing,
    Said(Msg),
    Password,
    /// A message is on its way to the address.
    Email,
    Enrolment(Enrolment),
    /// Backup codes, which the server says only once.
    Codes(Vec<Secret>),
    /// The device that asks with a code.
    PairAsks {
        code: String,
        device: PairingDevice,
    },
    PairAllowed(Option<String>),
    /// The server did not do it, for a reason that has words of its own.
    Refused(Msg),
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
    /// Activity from before what came with the page.
    older: Vec<AccountActivity>,
    /// `None` until the server has said whether there is more.
    older_more: Option<bool>,
    pub(super) older_busy: bool,
    /// Steps shown beyond the first.
    older_steps: usize,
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

    fn happened(&self) -> impl Iterator<Item = &AccountActivity> {
        let page = self.list.items.as_ref();
        let sent = page.and_then(|page| page.sessions.as_ref());
        sent.into_iter()
            .flat_map(|all| &all.activity)
            .chain(&self.older)
    }

    /// The events to show, the newest first. Those only a newer server knows are left out.
    pub(super) fn shown(&self) -> (Vec<(Msg, &AccountActivity)>, bool) {
        let known = |one: &'_ AccountActivity| super::security_view::activity_name(&one.kind);
        let mut all: Vec<_> = self
            .happened()
            .filter_map(|one| Some((known(one)?, one)))
            .collect();
        let most = ACTIVITY_STEP * (self.older_steps + 1);
        let more = all.len() > most || self.server_has_more();
        all.truncate(most);
        (all, more)
    }

    fn server_has_more(&self) -> bool {
        self.older_more
            .unwrap_or_else(|| self.happened().count() >= ACTIVITY_SENT)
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

    /// Takes the mark of the owner's device off a session; asks for nothing.
    pub fn untrust_session(&mut self, id: &str) -> Vec<Command> {
        self.security(Some(SecurityChange::SessionUntrust(id.to_string())))
    }

    pub fn resend_email(&mut self) -> Vec<Command> {
        self.security(Some(SecurityChange::ResendEmail))
    }

    /// The device that asks is not let in, and its code is worth nothing from now on.
    pub fn refuse_pairing(&mut self) -> Vec<Command> {
        match self.social.security.step.clone() {
            Some(SecurityStep::PairAllow { code, .. }) => {
                self.security(Some(SecurityChange::PairRefuse(code)))
            }
            _ => vec![],
        }
    }

    pub fn older_activity(&mut self) -> Vec<Command> {
        let security = &mut self.social.security;
        if security.older_busy {
            return vec![];
        }
        security.older_steps += 1;
        let known = security.shown().0.len();
        let oldest = security.happened().last().map(|one| one.created_at);
        match oldest {
            Some(before)
                if known < ACTIVITY_STEP * (security.older_steps + 1)
                    && security.server_has_more() =>
            {
                security.older_busy = true;
                let generation = security.list.generation;
                s(Cmd::OlderActivity { generation, before })
            }
            _ => vec![],
        }
    }

    pub(super) fn apply_older(&mut self, generation: u64, result: Result<ActivityPage, String>) {
        let security = &mut self.social.security;
        // The page was read again meanwhile, and begins anew.
        if generation != security.list.generation {
            return;
        }
        security.older_busy = false;
        match result {
            Ok(page) => {
                security.older_more = Some(page.more && !page.activity.is_empty());
                security.older.extend(page.activity);
            }
            Err(why) => {
                security.older_steps -= 1;
                self.inbox.notice = Some(why);
            }
        }
    }

    /// Said at once, and kept in the history that an open panel then reads again.
    pub(super) fn account_notice(&mut self, kind: &str, client: Option<&str>) -> Vec<Command> {
        let Some(what) = super::security_view::activity_name(kind) else {
            return vec![];
        };
        let from = client.map_or_else(String::new, |c| {
            format!(": {}", super::security_view::client_name(Some(c)))
        });
        let where_to = i18n::t(Msg::SecurityActivity);
        self.inbox.notice = Some(format!("{}{from} · {where_to}", i18n::t(what)));
        if self.is_panel_open(Panel::Security) && self.social.security.step.is_none() {
            return self.security(None);
        }
        vec![]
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
            // The own one ends by signing out.
            SecurityStep::Session(id) => SecurityChange::SessionEnd(id),
            SecurityStep::OtherSessions => SecurityChange::OtherSessionsEnd,
            SecurityStep::Trust(_) if !device_name_fits(&text) => {
                return Err(Msg::DeviceNameTooLong);
            }
            SecurityStep::Trust(id) => SecurityChange::SessionTrust {
                id,
                name: (!text.is_empty()).then_some(text),
                proof,
            },
            SecurityStep::UntrustedSessions => SecurityChange::UntrustedEnd,
            SecurityStep::Everywhere => SecurityChange::Everywhere,
            SecurityStep::DeleteAccount => SecurityChange::DeleteAccount(proof),
            SecurityStep::Pair => {
                SecurityChange::PairLook(tidy_pair_code(&text).ok_or(Msg::PairUnknown)?)
            }
            SecurityStep::PairAllow { code, device } => SecurityChange::PairAllow {
                code,
                request: device.request,
                proof,
            },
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
        let security = &mut self.social.security;
        security.older.clear();
        (security.older_more, security.older_busy) = (None, false);
        security.older_steps = 0;
        let own = self.me.as_ref().map(|me| me.id.clone());
        if let Some(me) = me.filter(|me| own.as_ref() == Some(&me.id)) {
            self.me = Some(me);
        }
        if !changed {
            return vec![];
        }
        let made = made.and_then(|done| match done {
            SecurityDone::Refused(why) => Err(i18n::t(why).into()),
            done => Ok(done),
        });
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
            SecurityDone::Nothing | SecurityDone::Refused(_) => {}
            SecurityDone::Said(what) => self.say(what),
            SecurityDone::Password => self.say(Msg::PasswordChanged),
            SecurityDone::Email => self.say(Msg::EmailSent),
            SecurityDone::Enrolment(enrolment) => {
                security.enrolment = Some(enrolment);
                security.step = Some(SecurityStep::TwoFactorConfirm);
            }
            SecurityDone::Codes(codes) => security.codes = Some(codes),
            SecurityDone::PairAsks { code, device } => {
                security.step = Some(SecurityStep::PairAllow { code, device });
            }
            SecurityDone::PairAllowed(client) => {
                let client = super::security_view::client_name(client.as_deref());
                self.inbox.notice = Some(i18n::tf(Msg::PairAllowed, &[("client", &client)]));
            }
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
    fn a_device_is_let_in_only_after_it_was_named_and_the_owner_has_proved_it() {
        let mut s = state(false);
        let answer = |s: &mut AppState, done| {
            let generation = s.social.security.list.generation;
            s.apply_security(generation, Ok(done), None, Ok(SecurityPage::default()))
        };
        s.step_security(Some(SecurityStep::Pair));
        assert!(s.submit_security(words("", "", "", "", "BCDF")).is_empty());
        assert!(s.social.security.refused.is_some());
        let asked = s.submit_security(words("", "", "", "", "bcdf-ghjk"));
        assert_eq!(*sent(&asked), SecurityChange::PairLook("BCDFGHJK".into()));
        answer(&mut s, SecurityDone::Refused(Msg::PairUnknown));
        assert_eq!(s.social.security.step, Some(SecurityStep::Pair));
        assert!(s.social.security.refused.is_some());

        let asks = || SecurityDone::PairAsks {
            code: "BCDFGHJK".into(),
            device: PairingDevice {
                client: Some("firefox/linux".into()),
                request: "r1".into(),
                other_network: true,
            },
        };
        s.submit_security(words("", "", "", "", "bcdfghjk"));
        answer(&mut s, asks());
        let form = crate::forms::security(i18n::Locale::En, &s).unwrap();
        let hint = form.hint.unwrap();
        assert!(hint.contains("Firefox · Linux") && hint.contains("BCDF-GHJK"));
        assert!(hint.contains(i18n::text(i18n::Locale::En, Msg::PairOtherNetwork)));
        assert!(
            s.submit_security(words("", "", "", "", "")).is_empty(),
            "no proof"
        );
        let refused = s.refuse_pairing();
        assert_eq!(
            *sent(&refused),
            SecurityChange::PairRefuse("BCDFGHJK".into())
        );
        answer(&mut s, SecurityDone::Said(Msg::PairRefusedHere));
        assert_eq!(s.social.security.step, None);
        assert!(s.refuse_pairing().is_empty());

        s.step_security(Some(SecurityStep::Pair));
        s.submit_security(words("", "", "", "", "bcdfghjk"));
        answer(&mut s, asks());
        let allowed = s.submit_security(words("parola", "", "", "", ""));
        assert!(
            matches!(sent(&allowed), SecurityChange::PairAllow { proof, request, .. } if proof.password == "parola" && request == "r1")
        );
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
        // Only after a second look: the first press opens the question.
        s.step_security(Some(SecurityStep::Session("s2".into())));
        let commands = s.submit_security(SecurityWords::default());
        assert_eq!(sent(&commands), &SecurityChange::SessionEnd("s2".into()));
        let again = s.submit_security(SecurityWords::default());
        assert!(again.is_empty(), "one thing at a time");
        let generation = s.social.security.list.generation;
        let page = Ok(SecurityPage::default());
        s.apply_security(generation, Err("gone".into()), None, page);
        // In the form that asked, which stays open.
        assert_eq!(s.social.security.refused.as_deref(), Some("gone"));
        // All the others only after a second look, and without a password.
        s.step_security(Some(SecurityStep::OtherSessions));
        let commands = s.submit_security(SecurityWords::default());
        assert_eq!(sent(&commands), &SecurityChange::OtherSessionsEnd);
        let generation = s.social.security.list.generation;
        let page = Ok(SecurityPage::default());
        let done = Ok(SecurityDone::Said(Msg::SessionsEndedOthers));
        s.apply_security(generation, done, None, page);
        let said = i18n::t(Msg::SessionsEndedOthers);
        assert_eq!(s.inbox.notice.as_deref(), Some(said));
        assert!(s.social.security.step.is_none());
    }

    #[test]
    fn a_device_is_marked_only_with_a_proof_and_a_fitting_name_and_unmarked_without_one() {
        let mut s = state(false);
        s.step_security(Some(SecurityStep::Trust("s2".into())));
        // Marking proves who asks: without the password nothing is sent.
        assert!(s.submit_security(SecurityWords::default()).is_empty());
        let long = words("pw", "", "", "", &"x".repeat(41));
        assert!(s.submit_security(long).is_empty());
        assert_eq!(
            s.social.security.refused.as_deref(),
            Some(i18n::t(Msg::DeviceNameTooLong))
        );
        let hidden = words("pw", "", "", "", "iş\u{200b}bilgisayarı");
        assert!(s.submit_security(hidden).is_empty());
        let commands = s.submit_security(words("pw", "", "", "", "  Work laptop "));
        let SecurityChange::SessionTrust { id, name, proof } = sent(&commands) else {
            panic!("{commands:?}");
        };
        assert_eq!(
            (id.as_str(), name.as_deref(), proof.password.as_str()),
            ("s2", Some("Work laptop"), "pw")
        );
        // No name is no name, not an empty one.
        let mut s = state(false);
        s.step_security(Some(SecurityStep::Trust("s3".into())));
        let commands = s.submit_security(words("pw", "", "", "", "   "));
        assert!(matches!(
            sent(&commands),
            SecurityChange::SessionTrust { name: None, .. }
        ));
        // The mark comes off at once and asks for nothing.
        let mut s = state(false);
        let commands = s.untrust_session("s2");
        assert_eq!(
            sent(&commands),
            &SecurityChange::SessionUntrust("s2".into())
        );
        // The others not marked end after a second look, without a password.
        let mut s = state(false);
        s.step_security(Some(SecurityStep::UntrustedSessions));
        assert!(
            !SecurityStep::UntrustedSessions.proves()
                && SecurityStep::Trust(String::new()).proves()
        );
        let commands = s.submit_security(SecurityWords::default());
        assert_eq!(sent(&commands), &SecurityChange::UntrustedEnd);
    }

    #[test]
    fn a_name_fits_when_it_is_one_short_line() {
        assert!(
            device_name_fits("Work laptop")
                && device_name_fits("")
                && device_name_fits(&"ş".repeat(40))
        );
        for wrong in [
            &"x".repeat(41),
            "two\nlines",
            "zero\u{200b}width",
            "bidi\u{202e}",
        ] {
            assert!(!device_name_fits(wrong), "{wrong:?}");
        }
    }

    fn events(from: i64, count: i64) -> Vec<AccountActivity> {
        (0..count)
            .map(|i| AccountActivity {
                kind: "sign_in".into(),
                client: None,
                created_at: from - i,
            })
            .collect()
    }

    fn with_activity(activity: Vec<AccountActivity>) -> AppState {
        let mut s = state(false);
        let page = s.social.security.list.items.as_mut().unwrap();
        page.sessions = Some(AccountSessions {
            sessions: vec![],
            activity,
        });
        s
    }

    #[test]
    fn the_history_goes_on_step_by_step_and_asks_only_for_what_it_lacks() {
        let mut s = with_activity(events(1000, 30));
        let shown = |s: &AppState| {
            (
                s.social.security.shown().0.len(),
                s.social.security.shown().1,
            )
        };
        assert_eq!(shown(&s), (10, true));
        assert!(s.older_activity().is_empty());
        assert!(s.older_activity().is_empty());
        assert_eq!(shown(&s), (30, true));
        let asked = s.older_activity();
        let generation = s.social.security.list.generation;
        let Command::Social(Cmd::OlderActivity { before, .. }) = &asked[0] else {
            panic!("{asked:?}")
        };
        assert_eq!(*before, 971);
        assert!(s.older_activity().is_empty(), "one page at a time");
        s.apply_older(generation, Err("offline".into()));
        assert_eq!(s.inbox.notice.as_deref(), Some("offline"));
        assert_eq!(shown(&s), (30, true));
        s.older_activity();
        let page = ActivityPage {
            activity: events(970, 4),
            more: false,
        };
        s.apply_older(generation + 1, Ok(page.clone()));
        assert_eq!(shown(&s), (30, true), "of a page that is gone");
        s.apply_older(generation, Ok(page));
        assert_eq!(shown(&s), (34, false));
        // A short history offers nothing more.
        assert_eq!(shown(&with_activity(events(5, 3))), (3, false));
    }

    #[test]
    fn a_warning_is_said_at_once_and_an_open_page_is_read_again() {
        let mut s = state(false);
        assert!(s.account_notice("of a newer server", None).is_empty());
        assert_eq!(s.inbox.notice, None);
        let read = s.account_notice("sign_in_new", Some("firefox/linux"));
        assert!(matches!(
            read[..],
            [Command::Social(Cmd::Security { change: None, .. })]
        ));
        let said = s.inbox.notice.clone().unwrap();
        assert!(said.contains(i18n::t(Msg::ActivitySignInNew)) && said.contains("Firefox · Linux"));
        s.toggle_panel(Panel::Security);
        assert!(s.account_notice("token_reuse", None).is_empty());
    }
}
