//! The panel of the games: who plays along, and how the games of this community ended.

use bridge_game_core::games;
use gpui::{AnyElement, Context, IntoElement, ParentElement, Styled, div};

use super::games::title;
use super::view::{GREY, YELLOW, heading, line, panel, row};
use crate::i18n::{self, Msg, t};
use crate::kit;
use crate::press::Press;
use crate::ui::ClientView;

/// How many are offered at once.
const PEOPLE: usize = 24;

impl ClientView {
    pub(crate) fn games_panel(&self, cx: &Context<Self>) -> AnyElement {
        let view = panel("games-panel");
        if !self.state.games_offered() {
            return view
                .child(line(t(Msg::GamesOff), YELLOW))
                .into_any_element();
        }
        if self.state.selected_server.is_none() {
            return view
                .child(line(t(Msg::GamesNoServer), GREY))
                .into_any_element();
        }
        let of = &self.state.social.games;
        let rows = games::CATALOG.iter().map(|info| {
            let [min, max] = [info.min_players, info.max_players].map(|n| n.to_string());
            let seats = match min == max {
                true => i18n::tf(Msg::GamesPlayersExactly, &[("n", &max)]),
                false => i18n::tf(Msg::GamesPlayers, &[("min", &min), ("max", &max)]),
            };
            let looked = of.seeking.as_ref().is_some_and(|(w, _)| w.game == info.id);
            let words = div()
                .child(kit::strong(info.title))
                .child(line(seats, GREY));
            let find = (!looked).then(|| {
                let key = format!("game-find-{}", info.id);
                self.small(key, Msg::GamesFind, info.title, cx, |v, cx| {
                    v.act(|s| s.seek_players(info), cx)
                })
            });
            let choosing = of.choosing == Some(info.id);
            let key = format!("game-invite-{}", info.id);
            let ask = self.small(key, Msg::GamesInvite, info.title, cx, move |v, cx| {
                v.state.social.games.choosing = (!choosing).then_some(info.id);
                cx.notify();
            });
            kit::card()
                .child(words)
                .child(row().children(find).child(ask))
                .children(choosing.then(|| self.people_to_ask(info, cx)))
        });
        let results = of.results.as_ref().map(|(_, results)| results);
        let results = crate::world_ui::results(i18n::locale(), results);
        let said = results.join(" · ");
        let again = self.press(
            div().flex().flex_col().gap_1().children(results),
            Press::new("games-results", said),
            cx,
            |v, _, cx| v.act(|s| s.open_games(), cx),
        );
        view.children(self.match_card(cx))
            .children(self.seek_card(cx))
            .child(line(t(Msg::GamesSeekHint), GREY))
            .children(rows)
            .children(self.cups_part(cx))
            .child(heading(t(Msg::GamesResults)))
            .child(again)
            .into_any_element()
    }

    /// Whoever is there first.
    fn people_to_ask(&self, info: &'static games::Info, cx: &Context<Self>) -> gpui::Div {
        let me = self.state.me.as_ref().map(|me| me.id.as_str());
        let people = self.state.social.members.found("").into_iter();
        let people = people.filter(|m| Some(m.id.as_str()) != me).take(PEOPLE);
        let people = people.map(|m| {
            let (id, name) = (m.id.clone(), m.name.clone());
            let key = format!("game-ask-{}-{id}", info.id);
            self.chip_about(key, &m.name, info.title, false, cx, move |v, cx| {
                let server = v.state.selected_server.clone().unwrap_or_default();
                v.act(|s| s.invite_to_game(&server, info.id, &id, &name), cx)
            })
        });
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(line(t(Msg::GamesInviteWho), GREY))
            .child(row().children(people))
    }

    fn seek_card(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let (wanted, waiting) = self.state.social.games.seeking.as_ref()?;
        let game = title(wanted.game);
        let mut words = i18n::tf(Msg::GamesSeeking, &[("game", game)]);
        if let Some(n) = waiting {
            words = format!(
                "{words} {}",
                i18n::tf(Msg::GamesWaiting, &[("n", &n.to_string())])
            );
        }
        let stop = self.small(
            "game-stop".into(),
            Msg::GamesStopSeeking,
            game,
            cx,
            |v, cx| v.act(|s| s.stop_seeking(), cx),
        );
        Some(kit::card().child(words).child(row().child(stop)))
    }

    fn match_card(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let found = self.state.social.games.found.as_ref()?;
        let game = title(found.game);
        let me = self.state.me.as_ref().map(|me| me.id.as_str());
        let others = found
            .players
            .iter()
            .filter(|(id, _)| Some(id.as_str()) != me);
        let others: Vec<&str> = others.map(|(_, name)| name.as_str()).collect();
        let others = others.join(", ");
        let channels = self.state.voice_channels(&found.server_id);
        let place = channels.into_iter().find(|c| c.id == found.channel_id);
        let place = place.map(super::view::channel_name).unwrap_or_default();
        let about = match others.is_empty() {
            true => format!("{}, {place}", found.words()),
            false => format!("{game}, {others}, {place}"),
        };
        let join = self.small("game-join".into(), Msg::GamesJoin, &about, cx, |v, cx| {
            v.navigate(|s| s.accept_match(), cx);
            cx.notify();
        });
        let not = self.small(
            "game-not-now".into(),
            Msg::GamesNotNow,
            game,
            cx,
            |v, cx| {
                v.state.refuse_match();
                cx.notify();
            },
        );
        Some(
            kit::card()
                .child(div().child(found.words()))
                .children((!others.is_empty()).then(|| line(others, GREY)))
                .child(line(place, GREY))
                .child(row().child(join).child(not)),
        )
    }
}
