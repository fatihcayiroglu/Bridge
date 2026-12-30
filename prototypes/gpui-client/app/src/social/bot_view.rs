//! The panel of bots, their commands, the catalog, and webhooks.

use bridge_net::{
    BotCommand, CommandGate, FEED_EVENTS, Feed, FeedDraft, ListedBot, ServerBot, Webhook,
};
use gpui::{AnyElement, Context, Focusable, IntoElement, div, prelude::*, px};

use super::view::{GREY, RED, heading, line, panel, row, state_of};
use super::{BotChange, BotWriting};
use crate::i18n::{self, Msg, t};
use crate::icons::{Icon, icon};
use crate::kit;
use crate::moderation::{COMMAND_PERMISSIONS, permission_called};
use crate::press::Press;
use crate::theme;
use crate::ui::ClientView;

/// Says that there is nothing under a heading.
fn none(empty: bool, words: Msg) -> Option<gpui::Div> {
    empty.then(|| kit::quiet(t(words)))
}

/// The sign and the name of a program, and what is said about it.
fn program(sign: AnyElement, name: &str, about: String) -> gpui::Div {
    let words = div()
        .min_w_0()
        .flex_1()
        .child(kit::strong(name.to_string()))
        .children((!about.is_empty()).then(|| kit::quiet(about)));
    div()
        .flex()
        .items_center()
        .gap_2p5()
        .child(
            div()
                .flex_none()
                .size(px(36.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(kit::corner(kit::SMALL))
                .bg(theme::rgb(theme::BUTTON))
                .child(sign),
        )
        .child(words)
}

fn drawn(sign: Icon) -> AnyElement {
    icon(sign, 20., theme::rgb(theme::SIGN)).into_any_element()
}

impl ClientView {
    pub(crate) fn write_bot(&mut self, writing: Option<BotWriting>, cx: &mut Context<Self>) {
        self.state.write_bot(writing);
        self.fill_now(cx);
    }

    pub(crate) fn submit_bot(&mut self, cx: &mut Context<Self>) {
        let texts = [0, 1, 2, 3].map(|i| self.bot_fields[i].read(cx).text().to_string());
        let [name, about, address, secret] = texts;
        let feed = matches!(self.state.social.bots.writing, Some(BotWriting::Feed(_)));
        self.act(
            |s| match feed {
                true => s.submit_feed(&name, &address, &secret),
                false => s.submit_bot(&name, &about),
            },
            cx,
        );
        cx.notify();
    }

    fn bot_button(
        &self,
        key: &str,
        label: Msg,
        about: &str,
        change: BotChange,
        cx: &Context<Self>,
    ) -> AnyElement {
        self.small(key.into(), label, about, cx, move |v, cx| {
            v.act(|s| s.change_bots(change.clone()), cx);
            cx.notify();
        })
    }

    /// `question` stands beside the button while it waits for a second press.
    fn bot_ask(
        &self,
        key: &str,
        (label, name): (Msg, &str),
        question: Option<String>,
        change: BotChange,
        cx: &Context<Self>,
    ) -> gpui::Div {
        if self.state.social.bots.asking.as_ref() != Some(&change) {
            return row().child(self.bot_button(key, label, &format!("{name}…"), change, cx));
        }
        let question = question.unwrap_or_else(|| format!("{}: {name}?", t(label)));
        let no = self.small(
            format!("{key}-no"),
            Msg::ModerationCancel,
            "",
            cx,
            |v, cx| {
                v.state.social.bots.asking = None;
                cx.notify();
            },
        );
        row()
            .child(line(question, RED))
            .child(self.bot_button(&format!("{key}-yes"), label, name, change, cx))
            .child(no)
    }

    pub(crate) fn bots_panel(&self, cx: &Context<Self>) -> AnyElement {
        let bots = &self.state.social.bots;
        let page = bots.list.items.as_ref();
        let form = crate::forms::bot(i18n::locale(), &self.state);
        let manage = self.state.may_manage_bots();
        let hooks = self.state.webhook_channel().is_some();
        let new = [
            (manage, BotWriting::Bot, "bot-new", Msg::BotNew),
            (hooks, BotWriting::Hook, "webhook-new", Msg::WebhookNew),
            (manage, BotWriting::Feed(None), "feed-new", Msg::FeedNew),
        ];
        let new = new
            .into_iter()
            .filter(|(may, ..)| *may && form.is_none())
            .map(|(_, writing, key, label)| {
                self.small(key.into(), label, "", cx, move |v, cx| {
                    v.write_bot(Some(writing.clone()), cx)
                })
            });
        let mut view = panel("bots-panel")
            .child(row().children(new))
            .children(form.map(|form| self.form_view(&form, cx)))
            .children(self.feed_events(cx))
            .children(self.bot_secret(cx))
            .children(state_of(
                &bots.list,
                false,
                Msg::BotsLoadFailed,
                Msg::BotsNone,
            ));
        let Some(page) = page else {
            return view.into_any_element();
        };
        view = view.child(heading(t(Msg::BotCommands)));
        if page.commands.is_empty() {
            let why = if self.state.may_command_bots() {
                Msg::BotCommandsNone
            } else {
                Msg::BotCommandsForbidden
            };
            view = view.child(line(t(why), GREY));
        }
        view = view.children(page.commands.iter().map(|c| self.bot_command(c, cx)));
        if manage {
            view = view
                .child(heading(t(Msg::BotsOwn)))
                .children(none(page.own.is_empty(), Msg::BotsOwnNone))
                .children(page.own.iter().map(|bot| self.own_bot(bot, cx)))
                .children((!page.gates.is_empty()).then(|| heading(t(Msg::CommandGates))))
                .children(page.gates.iter().map(|gate| self.command_gate(gate, cx)))
                .child(heading(t(Msg::BotsListed)));
            if page.listed.is_empty() {
                view = view.child(line(t(Msg::BotsNone), GREY));
            }
            view = view.children(page.listed.iter().map(|bot| {
                let here = page.installed.contains(&bot.id);
                self.listed_bot(bot, here, cx)
            }));
        }
        if manage {
            view = view
                .child(heading(t(Msg::Feeds)))
                .children(none(page.feeds.is_empty(), Msg::FeedsNone))
                .children(page.feeds.iter().map(|feed| self.feed(feed, cx)));
        }
        if hooks {
            view = view
                .child(heading(t(Msg::Webhooks)))
                .children(none(page.hooks.is_empty(), Msg::WebhooksNone))
                .children(page.hooks.iter().map(|hook| self.webhook(hook, cx)));
        }
        view.into_any_element()
    }

    /// The token or address itself stays off the screen: others may see it. It is only copied.
    fn bot_secret(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let secret = self.state.social.bots.secret.clone()?;
        let copy = self.small("bot-secret".into(), Msg::BotSecretCopy, "", cx, {
            move |v, cx| {
                let text = secret.expose().to_string();
                cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
                v.state.inbox.notice = Some(t(Msg::Copied).into());
                cx.notify();
            }
        });
        let close = self.small("bot-secret-done".into(), Msg::Close, "", cx, |v, cx| {
            v.state.social.bots.secret = None;
            cx.notify();
        });
        Some(
            div()
                .child(line(t(Msg::BotSecretOnce), RED))
                .child(row().child(copy).child(close)),
        )
    }

    fn bot_command(&self, command: &BotCommand, cx: &Context<Self>) -> gpui::Div {
        let written = format!("/{}", command.name);
        let look = kit::button(written.clone(), kit::Look::Soft);
        let label = i18n::tf(Msg::BotCommandWrite, &[("name", &written)]);
        let press = Press::new(format!("bot-command-{}-{written}", command.bot), label);
        let write = self.press(look, press, cx, move |v, window, cx| {
            v.state.set_composer_target(false);
            let text = format!("{written} ");
            v.composer.update(cx, |f, cx| f.set_text(&text, cx));
            window.focus(&v.composer.focus_handle(cx));
            cx.notify();
        });
        let about = [&command.usage, &command.description, &command.bot];
        let about: Vec<&str> = about
            .into_iter()
            .map(String::as_str)
            .filter(|text| !text.is_empty())
            .collect();
        row().child(write).child(line(about.join(" · "), GREY))
    }

    fn own_bot(&self, bot: &ServerBot, cx: &Context<Self>) -> gpui::Div {
        let (id, name) = (&bot.id, bot.name.as_str());
        let publish = BotChange::Publish {
            id: id.clone(),
            on: !bot.public,
        };
        let public = {
            let press = Press::new(
                format!("bot-public-{id}"),
                format!("{}: {name}", t(Msg::BotPublic)),
            );
            let look = kit::tick(t(Msg::BotPublic), bot.public);
            self.press(look, press.on(bot.public), cx, move |v, _, cx| {
                v.act(|s| s.change_bots(publish.clone()), cx);
                cx.notify();
            })
        };
        let about = bot.description.clone().unwrap_or_default();
        kit::card()
            .child(program(drawn(Icon::Bot), name, about))
            .child(
                row()
                    .child(public)
                    .child(self.bot_ask(
                        &format!("bot-token-{id}"),
                        (Msg::BotNewToken, name),
                        Some(t(Msg::BotNewTokenAsk).into()),
                        BotChange::NewToken(id.clone()),
                        cx,
                    ))
                    .child(self.bot_ask(
                        &format!("bot-delete-{id}"),
                        (Msg::Delete, name),
                        None,
                        BotChange::Delete(id.clone()),
                        cx,
                    )),
            )
    }

    /// What a command needs, and what else this server may ask for.
    fn command_gate(&self, gate: &CommandGate, cx: &Context<Self>) -> gpui::Div {
        let slash = if gate.kind == "slash" { "/" } else { "" };
        let name = format!("{slash}{}", gate.name);
        let needs: Vec<_> = gate.asks.iter().chain(&gate.rule).collect();
        let needs: Vec<_> = needs.iter().map(|one| permission_called(one)).collect();
        let about = if needs.is_empty() {
            t(Msg::CommandGateOpen).to_string()
        } else {
            i18n::tf(Msg::CommandGateNeeds, &[("what", &needs.join(", "))])
        };
        let key = format!("gate-{}-{}-{}", gate.bot_id, gate.kind, gate.name);
        let open = self.state.social.bots.gating.as_ref() == Some(gate);
        let choose = {
            let gate = gate.clone();
            let label = if open {
                Msg::Close
            } else {
                Msg::CommandGateChoose
            };
            self.small(key.clone(), label, &name, cx, move |v, cx| {
                v.state.social.bots.gating = (!open).then(|| gate.clone());
                cx.notify();
            })
        };
        let choices = COMMAND_PERMISSIONS
            .iter()
            .map(|(permission, words)| (Some(permission.to_string()), *words));
        let choices = std::iter::once((None, Msg::CommandGateNothing)).chain(choices);
        let choices = open.then(|| {
            row().children(choices.map(|(permission, words)| {
                let on = gate.rule == permission;
                let label = format!("{name}: {}", t(words));
                let id = permission.as_deref().unwrap_or("none");
                let press = Press::new(format!("{key}-{id}"), label).on(on);
                let gate = gate.clone();
                self.press(kit::tick(t(words), on), press, cx, move |v, _, cx| {
                    let (gate, permission) = (gate.clone(), permission.clone());
                    v.act(|s| s.change_bots(BotChange::Gate { gate, permission }), cx);
                    cx.notify();
                })
            }))
        });
        let warn = gate.suggested.as_ref().map(|suggested| {
            let what = permission_called(suggested);
            line(i18n::tf(Msg::CommandGateWarn, &[("what", what)]), RED)
        });
        kit::card()
            .child(program(
                drawn(Icon::Bot),
                &format!("{name} · {}", gate.bot_name),
                about,
            ))
            .children(warn)
            .child(row().child(choose))
            .children(choices)
    }

    fn listed_bot(&self, bot: &ListedBot, here: bool, cx: &Context<Self>) -> gpui::Div {
        let (id, name) = (&bot.id, bot.name.as_str());
        let may = bot.requested_scopes.iter().map(|scope| {
            let known = match scope.as_str() {
                "commands" => t(Msg::BotScopeCommands),
                "messages:reply" => t(Msg::BotScopeReply),
                other => other,
            };
            known.to_string()
        });
        let may = may.collect::<Vec<_>>().join(", ");
        let button = if here {
            Some(self.bot_ask(
                &format!("bot-remove-{id}"),
                (Msg::BotRemove, name),
                None,
                BotChange::Uninstall(id.clone()),
                cx,
            ))
        } else {
            bot.installable.then(|| {
                let question = i18n::tf(Msg::BotAddAsk, &[("name", name), ("may", &may)]);
                let change = BotChange::Install {
                    id: id.clone(),
                    scopes: bot.requested_scopes.clone(),
                };
                let key = format!("bot-add-{id}");
                self.bot_ask(&key, (Msg::BotAdd, name), Some(question), change, cx)
            })
        };
        let sign = div()
            .text_size(kit::text(kit::EMOJI))
            .child(bot.avatar.clone());
        kit::card()
            .child(program(sign.into_any_element(), name, bot.author.clone()))
            .child(div().child(bot.description.clone()))
            .children(button)
    }

    fn webhook(&self, hook: &Webhook, cx: &Context<Self>) -> gpui::Div {
        let delete = self.bot_ask(
            &format!("webhook-delete-{}", hook.id),
            (Msg::Delete, &hook.name),
            None,
            BotChange::DeleteHook(hook.id.clone()),
            cx,
        );
        kit::card()
            .child(program(drawn(Icon::Send), &hook.name, String::new()))
            .child(delete)
    }

    /// Chosen under the form of a program that is told about them.
    fn feed_events(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let bots = &self.state.social.bots;
        let form = crate::forms::bot(i18n::locale(), &self.state);
        let shown = form.is_some() && matches!(bots.writing, Some(BotWriting::Feed(_)));
        let events = FEED_EVENTS.iter().map(|event| {
            let on = bots.feed_events.iter().any(|chosen| chosen == event);
            let name = event_name(event);
            let look = kit::tick(name.clone(), on);
            let press = Press::new(format!("feed-event-{event}"), name);
            self.press(look, press.on(on), cx, move |v, _, cx| {
                v.state.toggle_feed_event(event);
                cx.notify();
            })
        });
        shown.then(|| row().children(events))
    }

    fn feed(&self, feed: &Feed, cx: &Context<Self>) -> gpui::Div {
        let (id, name) = (&feed.id, feed.name.as_str());
        let turn = BotChange::Feed {
            id: Some(id.clone()),
            draft: FeedDraft {
                enabled: Some(!feed.enabled),
                ..FeedDraft::default()
            },
        };
        let on = {
            let label = format!("{}: {name}", t(Msg::FeedOn));
            let press = Press::new(format!("feed-on-{id}"), label).on(feed.enabled);
            let look = kit::tick(t(Msg::FeedOn), feed.enabled);
            self.press(look, press, cx, move |v, _, cx| {
                v.act(|s| s.change_bots(turn.clone()), cx);
                cx.notify();
            })
        };
        let edit = self.small(format!("feed-edit-{id}"), Msg::Edit, name, cx, {
            let writing = BotWriting::Feed(Some(id.clone()));
            move |v, cx| v.write_bot(Some(writing.clone()), cx)
        });
        let try_it = self.bot_button(
            &format!("feed-try-{id}"),
            Msg::FeedTry,
            name,
            BotChange::TryFeed(id.clone()),
            cx,
        );
        let delete = self.bot_ask(
            &format!("feed-delete-{id}"),
            (Msg::Delete, name),
            None,
            BotChange::DeleteFeed(id.clone()),
            cx,
        );
        let events: Vec<_> = feed.events.iter().map(|event| event_name(event)).collect();
        let status = feed.last_status.filter(|status| *status > 0);
        let last = match (&feed.last_error, status) {
            (Some(why), _) if feed.consecutive_failures > 0 => {
                Some(line(i18n::tf(Msg::FeedFailed, &[("why", why)]), RED))
            }
            (_, Some(status)) => {
                let status = format!("HTTP {status}");
                let said = i18n::tf(Msg::FeedDelivered, &[("status", &status)]);
                Some(line(said, GREY))
            }
            _ => None,
        };
        let about = format!("{} · {}", feed.host(), events.join(", "));
        kit::card()
            .child(program(drawn(Icon::Globe), name, about))
            .children(last)
            .child(row().child(on).child(edit).child(try_it).child(delete))
    }
}

/// An event this version does not know is shown as the server writes it.
fn event_name(event: &str) -> String {
    let known = [
        Msg::FeedAll,
        Msg::FeedMessage,
        Msg::FeedMessageGone,
        Msg::FeedJoin,
        Msg::FeedLeave,
        Msg::FeedChannel,
        Msg::FeedChannelGone,
    ];
    let at = FEED_EVENTS.iter().position(|one| *one == event);
    at.map_or(event.to_string(), |at| t(known[at]).to_string())
}
