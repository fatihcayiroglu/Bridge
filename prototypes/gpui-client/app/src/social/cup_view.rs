//! The tournaments in the panel of the games.

use bridge_net::{Match, PairingState, TOURNAMENT_PLACES, Tournament, TournamentState};
use gpui::{AnyElement, Context, IntoElement, ParentElement, Styled, div};

use super::cups::{CupAsk, CupChange, duels, opponent, takes_part};
use super::games::title;
use super::view::{GREY, YELLOW, heading, line, row, state_of};
use crate::i18n::{self, Msg, t};
use crate::kit;
use crate::press::Press;
use crate::ui::ClientView;

fn name_in<'a>(cup: &'a Tournament, id: Option<&str>) -> &'a str {
    let player = cup.players.iter().find(|p| Some(p.user_id.as_str()) == id);
    player.map_or("…", |p| p.name.as_str())
}

/// Everything there is to know about a tournament, a line each.
fn lines(cup: &Tournament) -> Vec<String> {
    let n = cup.players.iter().filter(|p| p.in_it).count().to_string();
    let places = cup.places.to_string();
    let state = match cup.state {
        TournamentState::Open => i18n::tf(Msg::CupOpen, &[("n", &n), ("max", &places)]),
        TournamentState::Running => t(Msg::CupRunning).into(),
        TournamentState::Ended => match &cup.winner_id {
            Some(id) => i18n::tf(Msg::CupWinner, &[("name", name_in(cup, Some(id)))]),
            None => t(Msg::CupNobody).into(),
        },
    };
    let mut all = vec![format!("{} · {state}", title(&cup.game))];
    if cup.state == TournamentState::Open {
        let names: Vec<&str> = cup.players.iter().map(|p| p.name.as_str()).collect();
        all.extend((!names.is_empty()).then(|| names.join(", ")));
    }
    let last = cup.pairings.last().map_or(0, |p| p.round);
    for round in 0..=last {
        let of = |p: &&Match| p.round == round && p.state != PairingState::Empty;
        let pairs = cup.pairings.iter().filter(of).map(|p| {
            let side = |id: &Option<String>| {
                let won = id.is_some() && *id == p.winner;
                format!(
                    "{}{}",
                    name_in(cup, id.as_deref()),
                    if won { " ✓" } else { "" }
                )
            };
            match (&p.a, &p.b, p.state) {
                // A free pass.
                (Some(_), None, PairingState::Done) => side(&p.a),
                (None, Some(_), PairingState::Done) => side(&p.b),
                _ => format!("{} – {}", side(&p.a), side(&p.b)),
            }
        });
        let pairs: Vec<String> = pairs.collect();
        if !pairs.is_empty() {
            let n = (round + 1).to_string();
            all.push(format!(
                "{}: {}",
                i18n::tf(Msg::CupRound, &[("n", &n)]),
                pairs.join(", ")
            ));
        }
    }
    all
}

impl ClientView {
    pub(super) fn cups_part(&self, cx: &Context<Self>) -> Vec<AnyElement> {
        let cups = &self.state.social.cups;
        let manages = cups.list.items.as_ref().is_some_and(|t| t.manages);
        let mut all = vec![
            heading(t(Msg::CupsTitle)).into_any_element(),
            line(t(Msg::CupHint), GREY).into_any_element(),
        ];
        if let Some(form) = crate::forms::cup(i18n::locale(), &self.state) {
            let choices = self.cup_choices(cx).into_any_element();
            all.push(self.form_card(&form, Some(choices), cx).into_any_element());
        } else if manages && !cups.writing {
            let new = self.small("cup-new".into(), Msg::CupNew, "", cx, |v, cx| {
                v.state.write_cup(true);
                cx.notify();
            });
            all.push(row().child(new).into_any_element());
        }
        let none = state_of(
            &cups.list,
            cups.all().is_empty(),
            Msg::CupsFailed,
            Msg::CupNone,
        );
        all.extend(none.map(IntoElement::into_any_element));
        all.extend(cups.all().iter().map(|cup| self.cup_card(cup, manages, cx)));
        all
    }

    fn cup_choices(&self, cx: &Context<Self>) -> gpui::Div {
        let cups = &self.state.social.cups;
        let games = duels().map(|info| {
            let key = format!("cup-game-{}", info.id);
            self.chip(key, info.title, cups.game == info.id, cx, |v, cx| {
                v.state.social.cups.game = info.id;
                cx.notify();
            })
        });
        let places = TOURNAMENT_PLACES.map(|n| {
            let label = i18n::tf(Msg::CupPlaces, &[("n", &n.to_string())]);
            let on = cups.places == n;
            self.chip(format!("cup-places-{n}"), &label, on, cx, move |v, cx| {
                v.state.social.cups.places = n;
                cx.notify();
            })
        });
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(row().children(games))
            .child(row().children(places))
    }

    fn cup_card(&self, cup: &Tournament, manages: bool, cx: &Context<Self>) -> AnyElement {
        let me = self.state.me.as_ref().map_or("", |me| me.id.as_str());
        let lines = lines(cup);
        let next = opponent(cup, me).map(|id| {
            let name = name_in(cup, Some(id));
            (i18n::tf(Msg::CupNext, &[("name", name)]), id, name)
        });
        let mut said = vec![cup.name.clone()];
        said.extend(lines.iter().cloned());
        said.extend(next.as_ref().map(|(words, ..)| words.clone()));
        let said = said.join(", ");
        let words = div()
            .flex()
            .flex_col()
            .gap_1()
            .child(kit::strong(cup.name.clone()))
            .children(lines.into_iter().map(|l| line(l, GREY)));
        let words = self.press(words, Press::new(format!("cup-{}", cup.id), said), cx, {
            |v, _, cx| v.act(|s| s.change_cup(None), cx)
        });
        let change = |what: &str, label, change: CupChange| {
            let key = format!("cup-{what}-{}", cup.id);
            self.small(key, label, &cup.name, cx, move |v, cx| {
                let change = change.clone();
                v.act(|s| s.change_cup(Some(change)), cx)
            })
        };
        let ask = |key: String, label, about: &str, ask: CupAsk| {
            self.small(key, label, about, cx, move |v, cx| {
                v.state.social.cups.confirm = Some(ask.clone());
                cx.notify();
            })
        };
        let mut actions = row();
        let takes_part = takes_part(cup, me);
        let free = (cup.players.len() as u32) < cup.places;
        let open = cup.state == TournamentState::Open;
        if open && !takes_part && free {
            actions = actions.child(change("join", Msg::Join, CupChange::Join(cup.id.clone())));
        }
        let leave = |user_id: &str| CupAsk::Leave {
            id: cup.id.clone(),
            user_id: user_id.into(),
        };
        if takes_part {
            let key = format!("cup-leave-{}", cup.id);
            actions = actions.child(ask(key, Msg::Leave, &cup.name, leave(me)));
        }
        if manages && open && cup.players.len() > 1 {
            actions = actions.child(change(
                "start",
                Msg::CupStart,
                CupChange::Start(cup.id.clone()),
            ));
        }
        if manages {
            let key = format!("cup-remove-{}", cup.id);
            let remove = CupAsk::Remove(cup.id.clone());
            actions = actions.child(ask(key, Msg::Delete, &cup.name, remove));
        }
        let others = cup.players.iter().filter(|p| p.in_it && p.user_id != me);
        let others = others.filter(|_| manages && cup.state != TournamentState::Ended);
        let out = others.map(|p| {
            let key = format!("cup-out-{}-{}", cup.id, p.user_id);
            let label = format!("{}: {}", t(Msg::CupTakeOut), p.name);
            let out = leave(&p.user_id);
            self.chip(key, &label, false, cx, move |v, cx| {
                v.state.social.cups.confirm = Some(out.clone());
                cx.notify();
            })
        });
        let out: Vec<AnyElement> = out.collect();
        let next = next.map(|(words, id, name)| {
            let (server, user, game, name) = (
                self.state.selected_server.clone().unwrap_or_default(),
                id.to_string(),
                cup.game.clone(),
                name.to_string(),
            );
            let key = format!("cup-call-{}", cup.id);
            let call = self.small(key, Msg::GamesInvite, &name.clone(), cx, move |v, cx| {
                v.act(|s| s.invite_to_game(&server, &game, &user, &name), cx)
            });
            row().child(line(words, YELLOW)).child(call)
        });
        let confirm = &self.state.social.cups.confirm;
        let question = match confirm {
            Some(CupAsk::Remove(id)) if *id == cup.id => {
                Some((Msg::DeleteForGood, Msg::Delete, cup.name.as_str()))
            }
            Some(CupAsk::Leave { id, user_id }) if *id == cup.id => Some(match user_id == me {
                true => (Msg::CupLeaveAsk, Msg::Leave, cup.name.as_str()),
                false => (
                    Msg::CupTakeOutAsk,
                    Msg::CupTakeOut,
                    name_in(cup, Some(user_id)),
                ),
            }),
            _ => None,
        };
        let question = question.map(|(question, yes, about)| {
            let about = format!("{} {about}", t(question));
            row()
                .child(line(about.clone(), YELLOW))
                .child(self.small("cup-yes".into(), yes, &about, cx, |v, cx| {
                    v.act(|s| s.confirm_cup(), cx)
                }))
                .child(self.small(
                    "cup-no".into(),
                    Msg::ModerationCancel,
                    &about,
                    cx,
                    |v, cx| {
                        v.state.social.cups.confirm = None;
                        cx.notify();
                    },
                ))
        });
        kit::card()
            .child(words)
            .children(next)
            .child(actions)
            .children((!out.is_empty()).then(|| row().children(out)))
            .children(question)
            .into_any_element()
    }

    pub(crate) fn submit_cup(&mut self, cx: &mut Context<Self>) {
        let name = self.cup_field.read(cx).text().to_string();
        self.act(|s| s.create_cup(&name), cx);
        cx.notify();
    }
}
