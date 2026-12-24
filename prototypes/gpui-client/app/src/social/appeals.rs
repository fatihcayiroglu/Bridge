//! What moderators decided about this account, appeals against it, and those of others to decide.

use bridge_net::{ApiError, Decision, OpenAppeal, Verdict};

use super::{Cmd, Listing, s};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel};

const RETRY_MS: i64 = 30_000;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct AppealPage {
    pub mine: Vec<Decision>,
    /// To be decided by this account: in the open server, and what owners decided for an operator.
    pub open: Vec<OpenAppeal>,
    /// About this account's own decisions, which it may not judge itself.
    pub for_others: usize,
}

/// What is being written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppealStep {
    /// An appeal against this decision.
    Write(String),
    /// The end of this appeal.
    Decide(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppealChange {
    Send {
        decision_id: String,
        text: String,
    },
    Withdraw(String),
    Decide {
        server_id: String,
        id: String,
        verdict: Verdict,
        answer: String,
    },
}

/// The words for a refusal: the server only sends its name.
pub(crate) fn refusal(error: &ApiError) -> Option<Msg> {
    let ApiError::Http { body, .. } = error else {
        return None;
    };
    let body: serde_json::Value = serde_json::from_str(body).ok()?;
    Some(match body.get("code")?.as_str()? {
        "APPEAL_WINDOW_CLOSED" => Msg::AppealTooLate,
        "ALREADY_APPEALED" => Msg::AppealAlready,
        "APPEAL_ENDED" | "APPEAL_NOT_FOUND" | "DECISION_NOT_FOUND" => Msg::AppealGone,
        "NOT_THIS_REVIEWER" | "MISSING_PERMISSION" => Msg::AppealNotYours,
        _ => return None,
    })
}

#[derive(Debug, Default)]
pub struct Appeals {
    pub list: Listing<AppealPage>,
    pub step: Option<AppealStep>,
    pub refused: Option<String>,
    /// The server the list is about, and when it was asked for.
    asked: Option<(Option<String>, i64)>,
    /// The field belongs to something else now, or was used.
    pub(crate) clear_fields: bool,
}

impl Appeals {
    pub(super) fn of_another_account() -> Self {
        Appeals {
            clear_fields: true,
            ..Appeals::default()
        }
    }

    pub(super) fn interrupted(&mut self) {
        (self.list.changing, self.list.loading) = (false, false);
        self.asked = None;
    }

    pub fn changing(&self) -> bool {
        self.list.changing
    }

    pub fn page(&self) -> Option<&AppealPage> {
        self.list.items.as_ref()
    }
}

impl AppState {
    pub fn open_appeals(&mut self, now: i64) -> Vec<Command> {
        self.social.appeals.asked = None;
        self.step_appeal(None);
        self.appeals_due(now)
    }

    /// While the panel is open: for the first time, in another server, and again after a failure.
    pub(super) fn appeals_due(&mut self, now: i64) -> Vec<Command> {
        if !self.is_panel_open(Panel::Appeals) {
            self.step_appeal(None);
            return vec![];
        }
        let failed = self.social.appeals.list.error.is_some();
        let known = self.social.appeals.asked.as_ref();
        let fresh = known.is_some_and(|(server, at)| {
            *server == self.selected_server && !(failed && now - at >= RETRY_MS)
        });
        if fresh {
            return vec![];
        }
        self.read_appeals(None, now)
    }

    fn read_appeals(&mut self, change: Option<AppealChange>, now: i64) -> Vec<Command> {
        let server_id = self.selected_server.clone();
        let generation = self.social.next();
        let appeals = &mut self.social.appeals;
        if !appeals.list.ask(generation, change.is_some()) {
            return vec![];
        }
        appeals.asked = Some((server_id.clone(), now));
        appeals.refused = None;
        s(Cmd::Appeals {
            generation,
            server_id,
            change,
        })
    }

    pub fn step_appeal(&mut self, step: Option<AppealStep>) {
        let appeals = &mut self.social.appeals;
        if appeals.changing() || appeals.step == step {
            return;
        }
        (appeals.step, appeals.refused, appeals.clear_fields) = (step, None, true);
    }

    pub fn send_appeal(&mut self, text: &str, now: i64) -> Vec<Command> {
        let Some(AppealStep::Write(decision_id)) = self.social.appeals.step.clone() else {
            return vec![];
        };
        let text = text.trim().to_string();
        if text.is_empty() {
            self.social.appeals.refused = Some(i18n::t(Msg::AppealTextNeeded).into());
            return vec![];
        }
        self.read_appeals(Some(AppealChange::Send { decision_id, text }), now)
    }

    pub fn withdraw_appeal(&mut self, id: &str, now: i64) -> Vec<Command> {
        self.read_appeals(Some(AppealChange::Withdraw(id.into())), now)
    }

    pub fn decide_appeal(&mut self, verdict: Verdict, answer: &str, now: i64) -> Vec<Command> {
        let appeals = &self.social.appeals;
        let Some(AppealStep::Decide(id)) = &appeals.step else {
            return vec![];
        };
        let open = appeals.page().map_or(&[][..], |page| &page.open);
        let Some(appeal) = open.iter().find(|one| one.id == *id) else {
            return vec![];
        };
        let change = AppealChange::Decide {
            server_id: appeal.server_id.clone(),
            id: id.clone(),
            verdict,
            answer: answer.trim().into(),
        };
        self.read_appeals(Some(change), now)
    }

    /// An appeal of this account came to an end.
    pub(super) fn appeal_decided(&mut self) {
        self.social.appeals.asked = None;
        self.inbox.notice = Some(i18n::t(Msg::AppealDecidedNotice).into());
    }

    pub(super) fn apply_appeals(
        &mut self,
        generation: u64,
        change: Option<AppealChange>,
        refused: Option<String>,
        result: Result<AppealPage, String>,
    ) {
        let appeals = &mut self.social.appeals;
        if !appeals.list.answer(generation, result) {
            return;
        }
        match (change, refused) {
            (None, _) => {}
            (Some(AppealChange::Withdraw(_)), Some(why)) => self.inbox.notice = Some(why),
            // What was written stays where it was.
            (Some(_), Some(why)) => appeals.refused = Some(why),
            (Some(change), None) => {
                self.step_appeal(None);
                let done = match change {
                    AppealChange::Send { .. } => Msg::AppealSent,
                    AppealChange::Withdraw(_) => Msg::AppealWithdrawn,
                    AppealChange::Decide { .. } => Msg::AppealDone,
                };
                self.inbox.notice = Some(i18n::t(done).into());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::Event;

    const NOW: i64 = 1_800_000_000_000;

    fn asked(commands: &[Command]) -> Option<(u64, Option<String>, Option<AppealChange>)> {
        commands.iter().find_map(|c| match c {
            Command::Social(Cmd::Appeals {
                generation,
                server_id,
                change,
            }) => Some((*generation, server_id.clone(), change.clone())),
            _ => None,
        })
    }

    fn page() -> AppealPage {
        let decision = json!({"id": "d1", "serverId": "s1", "serverName": "Bahçe", "action": "ban",
            "reason": "spam", "at": NOW, "until": NOW + 1, "appeal": null});
        let open = json!({"id": "a1", "serverId": "s9", "serverName": "Orman", "action": "kick",
            "reason": "", "statement": "neden?", "appellantName": "Cem", "decidedAt": NOW});
        AppealPage {
            mine: vec![serde_json::from_value(decision).unwrap()],
            open: vec![serde_json::from_value(open).unwrap()],
            for_others: 1,
        }
    }

    fn answer(s: &mut AppState, sent: &[Command], refused: Option<&str>) {
        let (generation, _, change) = asked(sent).unwrap();
        s.apply_social(Event::Appeals {
            generation,
            change,
            refused: refused.map(str::to_string),
            result: Ok(page()),
        });
    }

    fn open() -> AppState {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        s.toggle_panel(Panel::Appeals);
        let sent = s.open_appeals(NOW);
        assert_eq!(asked(&sent).unwrap().1.as_deref(), Some("s1"));
        answer(&mut s, &sent, None);
        s
    }

    #[test]
    fn it_is_read_again_in_another_server_after_a_failure_and_when_one_is_decided() {
        let mut s = open();
        assert!(s.appeals_due(NOW + 99_000).is_empty());
        s.selected_server = None;
        let sent = s.appeals_due(NOW);
        let (generation, server, _) = asked(&sent).unwrap();
        assert_eq!(server, None, "somebody who was banned may be in no server");
        s.apply_social(Event::Appeals {
            generation,
            change: None,
            refused: None,
            result: Err("kapalı".into()),
        });
        assert!(s.appeals_due(NOW + 1_000).is_empty());
        let sent = s.appeals_due(NOW + RETRY_MS);
        answer(&mut s, &sent, None);
        s.apply_social(Event::AppealDecided);
        assert!(s.inbox.notice.is_some());
        assert!(asked(&s.appeals_due(NOW + RETRY_MS)).is_some());
        s.toggle_panel(Panel::Appeals);
        s.social.interrupted();
        assert!(s.appeals_due(NOW).is_empty(), "the panel is closed");
    }

    #[test]
    fn an_appeal_says_why_and_stays_written_when_it_is_refused() {
        let mut s = open();
        assert!(s.send_appeal("x", NOW).is_empty(), "against nothing");
        s.step_appeal(Some(AppealStep::Write("d1".into())));
        assert!(std::mem::take(&mut s.social.appeals.clear_fields));
        assert!(s.send_appeal("  ", NOW).is_empty());
        assert!(s.social.appeals.refused.is_some());

        let sent = s.send_appeal(" ben değildim ", NOW);
        let change = AppealChange::Send {
            decision_id: "d1".into(),
            text: "ben değildim".into(),
        };
        assert_eq!(asked(&sent).unwrap().2, Some(change));
        assert!(s.send_appeal("x", NOW).is_empty(), "one at a time");
        answer(&mut s, &sent, Some("çok geç"));
        let appeals = &s.social.appeals;
        assert_eq!(appeals.refused.as_deref(), Some("çok geç"));
        assert!(appeals.step.is_some() && !appeals.clear_fields);

        let sent = s.send_appeal("ben değildim", NOW);
        answer(&mut s, &sent, None);
        assert!(s.social.appeals.step.is_none() && s.social.appeals.clear_fields);
        let sent = s.withdraw_appeal("a0", NOW);
        answer(&mut s, &sent, Some("bitti"));
        assert_eq!(s.inbox.notice.as_deref(), Some("bitti"));
    }

    #[test]
    fn a_refusal_is_explained() {
        let http = |body: &str| ApiError::Http {
            status: 409,
            body: body.into(),
        };
        let named = http(r#"{"error":"ALREADY_APPEALED","code":"ALREADY_APPEALED"}"#);
        assert_eq!(refusal(&named), Some(Msg::AppealAlready));
        assert_eq!(refusal(&http(r#"{"code":"NEW_ONE"}"#)), None);
        assert_eq!(refusal(&http("<html>")), None);
        assert_eq!(refusal(&ApiError::SessionEnded), None);
    }

    #[test]
    fn a_verdict_goes_to_the_server_of_the_appeal() {
        let mut s = open();
        s.step_appeal(Some(AppealStep::Decide("gone".into())));
        assert!(s.decide_appeal(Verdict::Correct, "", NOW).is_empty());
        s.step_appeal(Some(AppealStep::Decide("a1".into())));
        assert!(s.send_appeal("x", NOW).is_empty(), "no appeal is written");
        let sent = s.decide_appeal(Verdict::Mistaken, " Haklısın. ", NOW);
        let change = AppealChange::Decide {
            server_id: "s9".into(),
            id: "a1".into(),
            verdict: Verdict::Mistaken,
            answer: "Haklısın.".into(),
        };
        assert_eq!(asked(&sent).unwrap().2, Some(change));
        answer(&mut s, &sent, None);
        assert_eq!(s.inbox.notice.as_deref(), Some(i18n::t(Msg::AppealDone)));
    }
}
