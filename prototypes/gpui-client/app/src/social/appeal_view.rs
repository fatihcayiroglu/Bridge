//! The panel of decisions about this account and of appeals.

use bridge_net::{APPEAL_ANSWER_MAX, APPEAL_TEXT_MAX, Decision, OpenAppeal, Verdict};
use gpui::{AnyElement, Context, IntoElement, div, prelude::*};

use super::view::{GREEN, GREY, YELLOW, heading, line, panel, row, state_of};
use super::{AppealPage, AppealStep};
use crate::i18n::{self, Msg, t, tf};
use crate::kit;
use crate::ui::{ClientView, date_of, now_ms};

fn what(action: &str) -> String {
    match action {
        "ban" => t(Msg::DecisionBan).into(),
        "timeout" => t(Msg::DecisionTimeout).into(),
        "kick" => t(Msg::DecisionKick).into(),
        // Of a newer server.
        other => other.into(),
    }
}

fn why(code: Option<&str>) -> Option<Msg> {
    Some(match code? {
        "mistaken" => Msg::AppealMistaken,
        "disproportionate" => Msg::AppealTooHarsh,
        "new_information" => Msg::AppealNewInformation,
        _ => return None,
    })
}

impl ClientView {
    pub(crate) fn step_appeal(&mut self, step: Option<AppealStep>, cx: &mut Context<Self>) {
        let most = match step {
            Some(AppealStep::Decide(_)) => APPEAL_ANSWER_MAX,
            _ => APPEAL_TEXT_MAX,
        };
        self.state.step_appeal(step);
        self.fill_now(cx);
        self.appeal_field
            .update(cx, |f, _| f.model.max_chars = Some(most));
    }

    pub(crate) fn submit_appeal(&mut self, cx: &mut Context<Self>) {
        let text = self.appeal_field.read(cx).text().to_string();
        self.act(|s| s.send_appeal(&text, now_ms() as i64), cx);
        cx.notify();
    }

    pub(crate) fn submit_verdict(&mut self, verdict: Verdict, cx: &mut Context<Self>) {
        let answer = self.appeal_field.read(cx).text().to_string();
        self.act(|s| s.decide_appeal(verdict, &answer, now_ms() as i64), cx);
        cx.notify();
    }

    pub(crate) fn appeals_panel(&self, cx: &Context<Self>) -> AnyElement {
        let appeals = &self.state.social.appeals;
        let nothing = AppealPage::default();
        let page = appeals.page().unwrap_or(&nothing);
        let form = crate::forms::appeal(i18n::locale(), &self.state);
        let at = |step: AppealStep| appeals.step.as_ref() == Some(&step);
        let written = |here: bool| {
            let form = form.as_ref().filter(|_| here)?;
            Some(self.form_card(form, None, cx))
        };
        let mut view = panel("appeals-panel");
        if !page.open.is_empty() || page.for_others > 0 {
            view = view.child(heading(t(Msg::AppealsWaiting)));
            for appeal in &page.open {
                let here = at(AppealStep::Decide(appeal.id.clone()));
                view = view.child(self.open_appeal(appeal, here, cx).children(written(here)));
            }
            if page.for_others > 0 {
                let count = page.for_others.to_string();
                view = view.child(line(tf(Msg::AppealsForOthers, &[("count", &count)]), GREY));
            }
        }
        view = view.child(heading(t(Msg::DecisionsAboutMe)));
        view = view.children(state_of(
            &appeals.list,
            page.mine.is_empty(),
            Msg::AppealsLoadFailed,
            Msg::DecisionsNone,
        ));
        for decision in &page.mine {
            let here = at(AppealStep::Write(decision.id.clone()));
            view = view.child(self.decision(decision, here, cx).children(written(here)));
        }
        view.into_any_element()
    }

    fn open_appeal(&self, appeal: &OpenAppeal, here: bool, cx: &Context<Self>) -> gpui::Div {
        let name = appeal.appellant_name.as_deref();
        let name = name.unwrap_or_else(|| t(Msg::UnknownUser)).to_string();
        let about = format!("{name} · {}", what(&appeal.action));
        let step = AppealStep::Decide(appeal.id.clone());
        let place = format!("{} · {}", appeal.server_name, date_of(appeal.decided_at));
        kit::card()
            .child(kit::title(about.clone()))
            .child(line(place, GREY))
            .children(reason(&appeal.reason))
            .child(div().child(appeal.statement.clone()))
            .when(!here, |card| {
                let key = format!("appeal-review-{}", appeal.id);
                card.child(row().child(self.small(
                    key,
                    Msg::AppealReview,
                    &about,
                    cx,
                    move |v, cx| v.step_appeal(Some(step.clone()), cx),
                )))
            })
    }

    fn decision(&self, decision: &Decision, here: bool, cx: &Context<Self>) -> gpui::Div {
        let about = format!("{} · {}", what(&decision.action), decision.server_name);
        let card = kit::card()
            .child(kit::title(about.clone()))
            .child(line(date_of(decision.at), GREY))
            .children(reason(&decision.reason));
        let Some(appeal) = &decision.appeal else {
            if here {
                return card;
            }
            if decision.until <= now_ms() as i64 {
                return card.child(line(t(Msg::AppealTooLate), GREY));
            }
            let step = AppealStep::Write(decision.id.clone());
            let key = format!("appeal-write-{}", decision.id);
            let until = tf(Msg::AppealUntil, &[("date", &date_of(decision.until))]);
            let write = self.small(key, Msg::AppealWrite, &about, cx, move |v, cx| {
                v.step_appeal(Some(step.clone()), cx)
            });
            return card.child(line(until, GREY)).child(row().child(write));
        };
        let (state, paint) = match appeal.state.as_str() {
            "upheld" => (Msg::AppealUpheld, GREY),
            "overturned" => (Msg::AppealOverturned, GREEN),
            "withdrawn" => (Msg::AppealWithdrawn, GREY),
            _ => (Msg::AppealWaiting, YELLOW),
        };
        let because = why(appeal.reason_code.as_deref());
        let words = |label, text: &str| {
            let text = Some(text).filter(|text| !text.is_empty())?;
            Some(div().child(format!("{}: {text}", t(label))))
        };
        card.child(line(t(state), paint))
            .children(because.map(|why| line(t(why), GREY)))
            .children(words(Msg::AppealMine, &appeal.statement))
            .children(words(
                Msg::AppealAnswered,
                appeal.answer.as_deref().unwrap_or_default(),
            ))
            .when(appeal.state == "submitted", |card| {
                let id = appeal.id.clone();
                let key = format!("appeal-withdraw-{id}");
                card.child(row().child(self.small(
                    key,
                    Msg::AppealWithdraw,
                    &about,
                    cx,
                    move |v, cx| v.act(|s| s.withdraw_appeal(&id, now_ms() as i64), cx),
                )))
            })
    }
}

/// What the moderator wrote, if anything.
fn reason(text: &str) -> Option<gpui::Div> {
    let text = Some(text.trim()).filter(|text| !text.is_empty())?;
    Some(div().child(format!("{}: {text}", t(Msg::ModerationReason))))
}
