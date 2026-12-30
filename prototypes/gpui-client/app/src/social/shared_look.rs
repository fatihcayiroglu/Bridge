//! One look on every device of a person, when they ask for it. It is kept in their account; what
//! belongs to one computer (its speed, its picture, the names of its profiles) stays there.
//!
//! What another device chose becomes a profile of its own here, so that nothing somebody made on
//! this computer is written over.

use serde_json::{Value, json};

use super::{Cmd, s};
use crate::appearance::{Dial, Look, Pick};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command};

/// Stands where a look says which package it came from. No package is called so: they all have a dot.
const FROM_ACCOUNT: &str = "account";

/// What this computer remembers about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Shared {
    /// The account that shares its look; another one on this computer does not.
    of: String,
    /// The last one that was the same here and there.
    revision: u64,
    look: String,
}

impl Shared {
    pub(crate) fn from_json(value: &Value) -> Option<Self> {
        Some(Self {
            of: value["of"].as_str()?.to_string(),
            revision: value["revision"].as_u64()?,
            look: value["look"].as_str()?.to_string(),
        })
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({ "of": self.of, "revision": self.revision, "look": self.look })
    }
}

/// What goes on now.
#[derive(Debug, Default)]
pub struct SharedLook {
    generation: Option<u64>,
    /// The account was read since the last connection.
    read: bool,
    sent: String,
    /// Not taken by the server; it is not sent again before something changes.
    refused: Option<String>,
}

impl SharedLook {
    pub(super) fn interrupted(&mut self) {
        *self = Self::default();
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LookAsk {
    Read,
    Keep { revision: u64, look: String },
    Remove,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LookAnswer {
    Read {
        revision: u64,
        look: Option<Value>,
    },
    Kept(u64),
    /// Another device was faster.
    Behind,
    Removed,
}

/// What of `look` goes to other devices.
fn common(look: &Look) -> String {
    let mut look = look.clone();
    let usual = Look::default();
    look.name.clone_from(&usual.name);
    look.pace_like(&usual);
    if look.picture.take().is_some() {
        look.choose(Pick::GROUND, usual.pick(Pick::GROUND));
        look.turn(Dial::PANELS, usual.dial(Dial::PANELS));
    }
    look.export()
}

impl AppState {
    fn shared(&self) -> Option<&Shared> {
        let me = self.me.as_ref()?;
        self.looks.shared.as_ref().filter(|s| s.of == me.id)
    }

    pub fn look_is_shared(&self) -> bool {
        self.shared().is_some()
    }

    /// Profiles that change with the time of the day are a matter of this computer.
    pub(crate) fn look_waits(&self) -> bool {
        !self.looks.rules.is_empty()
    }

    /// Wear one look on every device, or no longer. The copy in the account goes with the choice; a
    /// device that still wants one puts it there again.
    pub fn share_look(&mut self, on: bool) -> Vec<Command> {
        let Some(me) = self.me.as_ref().map(|me| me.id.clone()) else {
            return vec![];
        };
        self.social.shared_look = SharedLook::default();
        self.looks.shared = on.then(|| Shared {
            of: me,
            revision: 0,
            look: String::new(),
        });
        self.keep_looks();
        if on {
            return self.look_due();
        }
        let generation = self.social.next();
        self.social.shared_look.generation = Some(generation);
        s(Cmd::Look {
            generation,
            ask: LookAsk::Remove,
        })
    }

    /// Read the account after a connection, then send what was changed here. Not while somebody
    /// tries something out.
    pub(crate) fn look_due(&mut self) -> Vec<Command> {
        let online = self.conn == Some(crate::state::ConnState::Online);
        let now = &self.social.shared_look;
        if !online || now.generation.is_some() || self.look_waits() || self.look_unkept() {
            return vec![];
        }
        let Some(shared) = self.shared() else {
            return vec![];
        };
        let mine = common(self.looks.kept());
        let ask = if !now.read {
            LookAsk::Read
        } else if mine != shared.look && now.refused.as_ref() != Some(&mine) {
            LookAsk::Keep {
                revision: shared.revision,
                look: mine.clone(),
            }
        } else {
            return vec![];
        };
        let generation = self.social.next();
        self.social.shared_look.generation = Some(generation);
        self.social.shared_look.sent = mine;
        s(Cmd::Look { generation, ask })
    }

    /// Another device kept one.
    pub(super) fn look_moved(&mut self, revision: u64) {
        if self.shared().is_some_and(|s| s.revision < revision) {
            self.social.shared_look.read = false;
        }
    }

    pub(super) fn apply_look_answer(
        &mut self,
        generation: u64,
        answer: Result<LookAnswer, String>,
    ) {
        if self.social.shared_look.generation != Some(generation) {
            return;
        }
        self.social.shared_look.generation = None;
        let sent = std::mem::take(&mut self.social.shared_look.sent);
        match answer {
            Ok(LookAnswer::Kept(revision)) => self.agree(revision, sent),
            Ok(LookAnswer::Behind) => self.social.shared_look.read = false,
            Ok(LookAnswer::Read { revision, look }) => {
                self.social.shared_look.read = true;
                match look {
                    // Nothing there yet, or no longer: what is worn here goes there.
                    None => self.agree(0, String::new()),
                    Some(look) => self.take_shared(revision, &look),
                }
            }
            Ok(LookAnswer::Removed) => {}
            Err(why) => {
                // Read again after the next connection; asking on and on would not help.
                self.social.shared_look.read = true;
                self.social.shared_look.refused = Some(sent);
                eprintln!("the look of the account: {why}");
                self.say(Msg::LookNotShared);
            }
        }
    }

    fn agree(&mut self, revision: u64, look: String) {
        if let Some(shared) = &mut self.looks.shared {
            (shared.revision, shared.look) = (revision, look);
            self.keep_looks();
        }
    }

    fn take_shared(&mut self, revision: u64, look: &Value) {
        let Ok((look, _)) = Look::read(look.to_string().as_bytes()) else {
            // Of a later Bridge: this one keeps its own and does not write over that one.
            self.social.shared_look.refused = Some(common(self.looks.kept()));
            return self.say(Msg::LookNewer);
        };
        let (theirs, mine) = (common(&look), common(self.looks.kept()));
        let Some(shared) = self.shared().cloned() else {
            return;
        };
        if theirs != mine {
            if theirs == shared.look {
                // Only this device changed; that goes there next.
                return self.agree(revision, theirs);
            }
            let changed_here = mine != shared.look;
            if !self.wear_shared(look, changed_here) {
                return self.say(Msg::ActionFailed);
            }
            self.social.packages.look_changed = true;
        }
        self.agree(revision, theirs);
    }

    /// Wear a look of the account beside the profiles made here. With `keep` the one that came from
    /// there before and was changed here becomes one of them.
    fn wear_shared(&mut self, mut look: Look, keep: bool) -> bool {
        let mine = self.looks.kept();
        look.pace_like(mine);
        look.picture = None;
        look.name = i18n::t(Msg::LookOfAccount).into();
        if keep && mine.package.as_deref() == Some(FROM_ACCOUNT) {
            self.change_look(|look| look.package = None);
        }
        look.package = Some(FROM_ACCOUNT.into());
        self.replace_package(FROM_ACCOUNT, look)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{ConnState, NetEvent};
    use crate::theme::Theme;

    fn device(dir: &std::path::Path, name: &str) -> AppState {
        let mut state = AppState::default();
        state.keep_looks_in(dir.join(name));
        let me = json!({"_id": "u1", "username": "ada", "displayName": "Ada"});
        state.me = Some(serde_json::from_value(me).unwrap());
        state.conn = Some(ConnState::Online);
        state
    }

    /// The account, as the server keeps it.
    #[derive(Default)]
    struct Account(u64, Option<Value>);

    impl Account {
        /// Answer everything that is asked for.
        fn serve(&mut self, state: &mut AppState, mut asked: Vec<Command>) -> usize {
            let mut kept = 0;
            for turn in 0.. {
                assert!(turn < 6, "it goes on and on");
                let [Command::Social(Cmd::Look { generation, ask })] = &asked[..] else {
                    assert!(asked.is_empty(), "{asked:?}");
                    break;
                };
                let answer = match ask {
                    LookAsk::Read => LookAnswer::Read {
                        revision: self.0,
                        look: self.1.clone(),
                    },
                    LookAsk::Keep { revision, .. } if *revision != self.0 => LookAnswer::Behind,
                    LookAsk::Keep { look, .. } => {
                        kept += 1;
                        self.0 += 1;
                        self.1 = Some(serde_json::from_str(look).unwrap());
                        LookAnswer::Kept(self.0)
                    }
                    LookAsk::Remove => {
                        *self = Self::default();
                        LookAnswer::Removed
                    }
                };
                state.apply_look_answer(*generation, Ok(answer));
                asked = state.look_due();
            }
            kept
        }

        fn sync(&mut self, state: &mut AppState) -> usize {
            state.look_moved(self.0);
            let asked = state.look_due();
            self.serve(state, asked)
        }
    }

    #[test]
    fn nothing_leaves_a_device_that_was_not_asked_to() {
        let dir = tempfile::tempdir().unwrap();
        let mut one = device(dir.path(), "one.json");
        one.change_look(|look| look.dress(Some(Theme::Midnight)));
        assert!(one.look_due().is_empty() && !one.look_is_shared());
        let mut nobody = AppState::default();
        assert!(nobody.share_look(true).is_empty());
    }

    #[test]
    fn a_look_follows_from_device_to_device_and_nothing_made_there_is_lost() {
        let dir = tempfile::tempdir().unwrap();
        let mut account = Account::default();
        let mut one = device(dir.path(), "one.json");
        one.change_look(|look| {
            look.dress(Some(Theme::Midnight));
            look.choose(Pick::PACE, "saver");
        });
        let asked = one.share_look(true);
        assert_eq!(account.serve(&mut one, asked), 1);

        // The second takes it as a profile of its own, and keeps its own pace.
        let mut two = device(dir.path(), "two.json");
        two.change_look(|look| look.dress(Some(Theme::Light)));
        let asked = two.share_look(true);
        assert_eq!(account.serve(&mut two, asked), 0, "taken, not sent back");
        assert_eq!(two.looks.kept().theme, Some(Theme::Midnight));
        assert_eq!(two.looks.kept().pick(Pick::PACE), "auto");
        assert_eq!(two.looks.profiles()[0].theme, Some(Theme::Light));
        assert!(std::mem::take(&mut two.social.packages.look_changed));

        // A change goes the other way; what is only tried does not.
        two.try_look("", |look| look.dress(Some(Theme::Amoled)));
        assert!(two.look_due().is_empty());
        two.apply_look();
        assert_eq!(account.sync(&mut two), 1);
        assert_eq!(account.sync(&mut one), 0);
        assert_eq!(one.looks.kept().theme, Some(Theme::Amoled));
        assert_eq!(one.looks.kept().pick(Pick::PACE), "saver");
        assert_eq!(one.looks.profiles().len(), 2);

        // Both change it while apart: the first counts, the other stays as a profile.
        two.change_look(|look| look.dress(Some(Theme::Aurora)));
        one.change_look(|look| look.dress(Some(Theme::Glass)));
        assert_eq!(account.sync(&mut one), 1);
        assert_eq!(account.sync(&mut two), 0);
        assert_eq!(two.looks.kept().theme, Some(Theme::Glass));
        let themes: Vec<_> = two.looks.profiles().iter().map(|l| l.theme).collect();
        assert!(themes.contains(&Some(Theme::Aurora)), "{themes:?}");

        // It goes on after the next start, and asks once.
        let mut later = device(dir.path(), "one.json");
        assert!(later.look_is_shared());
        assert_eq!(account.sync(&mut later), 0);
        assert_eq!(later.looks.kept().theme, Some(Theme::Glass));
        // Somebody else on this computer shares nothing.
        later.me.as_mut().unwrap().id = "u2".into();
        later.social.interrupted();
        assert!(!later.look_is_shared() && later.look_due().is_empty());

        // Without the choice the copy is gone, and another device that wants one brings it back.
        let asked = one.share_look(false);
        account.serve(&mut one, asked);
        assert_eq!(account.1, None);
        two.change_look(|look| look.dress(Some(Theme::Classic)));
        assert_eq!(account.sync(&mut two), 1);
    }

    #[test]
    fn a_refusal_is_said_once_and_rules_of_this_computer_stay_here() {
        let dir = tempfile::tempdir().unwrap();
        let mut one = device(dir.path(), "one.json");
        let asked = one.share_look(true);
        let [Command::Social(Cmd::Look { generation, .. })] = asked[..] else {
            panic!("{asked:?}")
        };
        one.apply_look_answer(generation + 9, Err("late".into()));
        assert!(one.inbox.notice.is_none());
        one.apply_look_answer(generation, Err("down".into()));
        assert!(one.inbox.notice.take().is_some());
        assert!(one.look_due().is_empty(), "not again and again");
        one.apply(NetEvent::Connection(ConnState::Reconnecting));
        one.conn = Some(ConnState::Online);
        assert!(!one.look_due().is_empty());

        one.social.interrupted();
        one.set_look_rules(vec![crate::appearance::Rule {
            when: crate::appearance::When::SystemDark,
            profile: "Bridge".into(),
        }]);
        assert!(one.look_waits() && one.look_due().is_empty());
    }

    #[test]
    fn a_look_of_a_later_bridge_is_not_written_over() {
        let dir = tempfile::tempdir().unwrap();
        let mut one = device(dir.path(), "one.json");
        let newer = json!({"format": "bridge-appearance", "version": 999, "name": "x"});
        let mut account = Account(4, Some(newer.clone()));
        let asked = one.share_look(true);
        assert_eq!(account.serve(&mut one, asked), 0);
        assert_eq!(account.1, Some(newer));
        assert!(one.inbox.notice.is_some());
    }
}
