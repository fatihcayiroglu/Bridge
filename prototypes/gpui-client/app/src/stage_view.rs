//! The stage this person is at: who speaks, who listens, and what they may do.

use gpui::{Context, FontWeight, IntoElement, div, prelude::*, px};

use crate::i18n::{self, Msg, t};
use crate::icons::{Icon, icon};
use crate::kit;
use crate::social::view::{GREY, RED, heading, line, row};
use crate::stage::{Act, Person, Stage};
use crate::theme;
use crate::ui::ClientView;

/// More rows would fill the window; how many there are is said.
const LISTED: usize = 50;

impl ClientView {
    fn stage_act(
        &self,
        key: String,
        label: Msg,
        about: &str,
        act: Act,
        cx: &Context<Self>,
    ) -> gpui::AnyElement {
        self.small(key, label, about, cx, move |v, cx| {
            v.act(|s| s.act_on_stage(act.clone()), cx);
            cx.notify();
        })
    }

    pub(crate) fn stage_panel(&self, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let stage = self.state.stage.as_ref()?;
        let channel = self.state.channel(&stage.channel_id);
        let name = channel.map_or(stage.channel_id.as_str(), |c| c.name.as_str());
        let live = stage.room.live.then(|| {
            div()
                .px_2()
                .rounded(px(9.))
                .bg(theme::rgb(theme::BADGE))
                .text_color(theme::rgb(theme::ON_BADGE))
                .text_size(kit::text(kit::CAPTION))
                .font_weight(FontWeight::SEMIBOLD)
                .child(t(Msg::StageLive))
                .into_any_element()
        });
        let waiting = !stage.entered && stage.refused.is_none();
        let leave = self.small("stage-leave".into(), Msg::StageLeave, name, cx, |v, cx| {
            v.act(|s| s.leave_voice(), cx);
            cx.notify();
        });
        let form = crate::forms::stage(i18n::locale(), &self.state);
        Some(
            kit::scene("stage", Icon::Stage, name.to_string(), live)
                .children((!stage.room.topic.is_empty()).then(|| line(&stage.room.topic, GREY)))
                .children(stage.refused.as_ref().map(|why| line(why, RED)))
                .children(waiting.then(|| line(t(Msg::Loading), GREY)))
                .children(form.map(|form| self.form_card(&form, None, cx)))
                .children(stage.entered.then(|| self.stage_people(stage, cx)))
                .child(row().children(self.stage_own(stage, cx)).child(leave))
                .into_any_element(),
        )
    }

    /// What this person can do for themselves, and for the whole stage.
    fn stage_own(&self, stage: &Stage, cx: &Context<Self>) -> Vec<gpui::AnyElement> {
        let act = |key: &str, label, act| self.stage_act(key.into(), label, "", act, cx);
        let mut buttons = vec![];
        let speaks = self.state.speaks_on_stage();
        match speaks {
            None => return buttons,
            Some(true) => buttons.push(act("stage-listen", Msg::StageListen, Act::Speak(false))),
            Some(false) => {
                let raised = self.state.own_hand();
                let label = if raised {
                    Msg::StageHandDown
                } else {
                    Msg::StageHandUp
                };
                buttons.push(act("stage-hand", label, Act::Hand(!raised)));
            }
        }
        if !stage.manages {
            return buttons;
        }
        if speaks == Some(false) {
            buttons.push(act("stage-speak", Msg::StageSpeak, Act::Speak(true)));
        }
        let label = if stage.room.live {
            Msg::StageLiveEnd
        } else {
            Msg::StageLiveStart
        };
        buttons.push(act("stage-live", label, Act::Live(!stage.room.live)));
        if !stage.writing {
            buttons.push(self.small(
                "stage-topic".into(),
                Msg::StageTopicChange,
                "",
                cx,
                |v, cx| v.write_stage_topic(true, cx),
            ));
        }
        buttons
    }

    fn stage_people(&self, stage: &Stage, cx: &Context<Self>) -> gpui::Div {
        let part = |label, people: &[Person], speakers: bool| {
            let count = people.len();
            let rows = people.iter().take(LISTED);
            let rows = rows.map(|p| self.stage_person(p, speakers, stage.manages, cx));
            div()
                .child(heading(format!("{} ({count})", t(label))))
                .child(div().flex().flex_wrap().gap_2().children(rows))
        };
        div()
            .child(part(Msg::StageSpeakers, &stage.room.speakers, true))
            .child(part(Msg::StageListeners, &stage.room.listeners, false))
    }

    fn stage_person(
        &self,
        person: &Person,
        speaker: bool,
        manages: bool,
        cx: &Context<Self>,
    ) -> impl IntoElement + use<> {
        let mark = match (speaker, person.muted, person.speaking) {
            (true, true, _) => Some((Icon::MicOff, theme::BAD)),
            (true, false, true) => Some((Icon::Speaker, theme::GOOD)),
            (true, false, false) => Some((Icon::Mic, theme::MUTED)),
            _ => None,
        };
        let speaks = speaker && person.speaking && !person.muted;
        let name = &person.display_name;
        let id = person.user_id.clone();
        let button = match speaker {
            true => ("stage-demote", Msg::StageDemote, Act::Demote(id.clone())),
            false => ("stage-promote", Msg::StagePromote, Act::Promote(id.clone())),
        };
        let own = self.state.me_id() == Some(&id);
        row()
            .gap_2()
            .p_2()
            .rounded(kit::corner(kit::ROUND))
            .bg(theme::rgb(theme::RAISED))
            .border_2()
            .border_color(theme::rgb(if speaks { theme::LIVE } else { theme::RAISED }))
            .child(self.face(name, None, 32.))
            .child(name.clone())
            .children(mark.map(|(sign, color)| icon(sign, 16., theme::rgb(color))))
            .children(person.hand_raised.then_some("✋"))
            .children((manages && !own).then(|| {
                let (key, label, act) = button;
                self.stage_act(format!("{key}-{id}"), label, name, act, cx)
            }))
    }

    pub(crate) fn write_stage_topic(&mut self, on: bool, cx: &mut Context<Self>) {
        if let Some(stage) = &mut self.state.stage {
            stage.writing = on;
            stage.refused = None;
            let topic = stage.room.topic.clone();
            self.stage_topic.update(cx, |f, cx| f.set_text(&topic, cx));
        }
        cx.notify();
    }

    pub(crate) fn submit_stage_topic(&mut self, cx: &mut Context<Self>) {
        let topic = self.stage_topic.read(cx).text().trim().to_string();
        self.act(|s| s.act_on_stage(Act::Topic(topic)), cx);
        cx.notify();
    }
}
