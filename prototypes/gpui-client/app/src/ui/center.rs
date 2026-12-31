//! The control center: what there is to know about safety, privacy, speed and storage in one place.
//! It says only what this program knows, and leads to the panels where things are changed.

use gpui::AnyElement;

use super::*;
use crate::forms::{self, Line};
use crate::icons::{Icon, icon};
use crate::parts;
use crate::social::view::{line, part, row};
use crate::storage::{self, Pile};
use crate::ui::modules::Module;

/// The pages of the control center.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum CenterPage {
    #[default]
    Overview,
    Speed,
    Connection,
    Security,
    Privacy,
    Storage,
    Parts,
}

impl CenterPage {
    const ALL: [(CenterPage, Icon, Msg); 7] = [
        (CenterPage::Overview, Icon::Grid, Msg::CenterOverview),
        (CenterPage::Speed, Icon::Screen, Msg::CenterSpeed),
        (CenterPage::Connection, Icon::Globe, Msg::CenterConnection),
        (CenterPage::Security, Icon::ShieldCheck, Msg::Security),
        (CenterPage::Privacy, Icon::User, Msg::CenterPrivacy),
        (CenterPage::Storage, Icon::Box, Msg::CenterStorage),
        (CenterPage::Parts, Icon::Grid, Msg::Modules),
    ];
}

/// Something that is so, and whether that is good.
/// Below this many backup codes, more are asked for before the last ones are used up.
const FEW_CODES: u32 = 2;

/// The ways back into the account (D12-06-14): a confirmed address for a forgotten password, and while the second
/// step is on, the backup codes for when it cannot be done. Each with whether it is enough.
fn recovery(
    email: Option<(&str, bool)>,
    second_step: Option<(bool, u32)>,
) -> Vec<(Option<bool>, String)> {
    let mut found = vec![match email {
        Some((email, true)) => (
            Some(true),
            i18n::tf(Msg::RecoveryByEmail, &[("email", email)]),
        ),
        _ => (Some(false), i18n::t(Msg::RecoveryNoEmail).into()),
    }];
    if let Some((true, left)) = second_step {
        let n = left.to_string();
        found.push(match left <= FEW_CODES {
            true => (Some(false), i18n::tf(Msg::RecoveryFewCodes, &[("n", &n)])),
            false => (Some(true), i18n::tf(Msg::RecoveryCodes, &[("n", &n)])),
        });
    }
    found
}

fn fact(good: Option<bool>, words: impl Into<String>) -> gpui::Div {
    let (sign, paint) = match good {
        Some(true) => (Icon::Check, theme::GOOD),
        Some(false) => (Icon::Warning, theme::WARN),
        None => (Icon::Info, theme::MUTED),
    };
    div()
        .flex()
        .items_start()
        .gap_2()
        .child(
            div()
                .flex_none()
                .pt(px(2.))
                .child(icon(sign, 15., theme::rgb(paint))),
        )
        .child(line(words, theme::TEXT).flex_1().min_w_0())
}

impl ClientView {
    pub(super) fn open_center(&mut self, cx: &mut Context<Self>) -> Vec<Command> {
        self.measure_storage(false, cx);
        self.watch_vitals(cx);
        self.state.open_security(now_ms() as i64)
    }

    /// See what is kept on this computer; with `clear`, first take away what nobody needs.
    pub(super) fn measure_storage(&mut self, clear: bool, cx: &mut Context<Self>) {
        let Some(dir) = self.studio.data_dir() else {
            return;
        };
        let used = self.state.looks.pictures();
        let seen = cx.background_spawn(async move {
            let cleared = !clear || storage::clear(&dir, &used).is_ok();
            let fault = crate::kept::Fault::last(&dir);
            (cleared, storage::measure(&dir, &used), fault)
        });
        cx.spawn(async move |this, cx| {
            let (cleared, stored, fault) = seen.await;
            let _ = this.update(cx, |v, cx| {
                v.studio.stored = Some(stored);
                v.studio.fault = fault;
                if !cleared {
                    v.state.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// The way to where it is changed.
    fn lead(&self, panel: Panel, name: Msg, cx: &Context<Self>) -> AnyElement {
        let key = format!("center-{panel:?}");
        self.small(key, name, "", cx, move |v, cx| v.toggle_panel(panel, cx))
    }

    pub(super) fn center_panel(&self, cx: &Context<Self>) -> AnyElement {
        let open = self.shell.center;
        let tabs = CenterPage::ALL.into_iter().map(|(page, sign, msg)| {
            let (on, name) = (page == open, i18n::t(msg));
            let color = theme::rgb(if on { theme::STRONG } else { theme::MUTED });
            let look = kit::chip(name, on)
                .gap_1p5()
                .child(icon(sign, 15., color))
                .flex_row_reverse();
            let press = Press::new(format!("center-page-{page:?}"), name).on(on);
            self.press(look, press, cx, move |v, _, cx| {
                v.shell.center = page;
                cx.notify();
            })
        });
        let body = super::manage::page("center-panel").gap_3();
        let body = match open {
            CenterPage::Overview => body.child(self.attention(cx)).child(self.gauge_tiles()),
            CenterPage::Speed => body.children(self.vitals_part()).child(self.speed_part(cx)),
            CenterPage::Connection => body.child(self.connection_part()),
            CenterPage::Security => body.child(self.safety_part(cx)),
            CenterPage::Privacy => body.child(self.privacy_part(cx)),
            CenterPage::Storage => body.children(self.storage_part(cx)),
            CenterPage::Parts => body
                .child(line(i18n::t(Msg::PartKeeps), theme::MUTED))
                .children(Module::ALL.iter().map(|part| self.module_part(*part, cx))),
        };
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .flex_none()
                    .flex_wrap()
                    .gap_1()
                    .px_3()
                    .pt_1()
                    .children(tabs),
            )
            .child(div().flex_1().min_h_0().child(body))
            .into_any_element()
    }

    /// One part of Bridge: whether it runs, what it makes use of, and the switch.
    fn module_part(&self, module: Module, cx: &Context<Self>) -> gpui::Div {
        let t = i18n::t;
        let name = t(module.title());
        let on = self.state.part_on(module);
        let state = match (on, self.state.part_runs(module)) {
            (false, _) => Msg::PartOff,
            (true, true) => Msg::VitalOn,
            (true, false) => Msg::PartRests,
        };
        let all = |of: &[Msg]| of.iter().map(|msg| t(*msg)).collect::<Vec<_>>().join(", ");
        let uses = i18n::tf(Msg::PartUses, &[("what", &all(parts::uses(module)))]);
        let mut needs = vec![];
        if module.needs_voice() {
            needs.push(Msg::NeedsVoice);
        }
        if module.needs_community() {
            needs.push(Msg::NeedsCommunity);
        }
        let needs = (!needs.is_empty())
            .then(|| i18n::tf(Msg::PartNeeds, &[("what", &all(&needs))]))
            .map(|words| line(words, theme::MUTED));
        let switch = parts::may_go(module).then(|| {
            let words = if on {
                Msg::PartSwitchOff
            } else {
                Msg::PartSwitchOn
            };
            let words = i18n::tf(words, &[("name", name)]);
            let press = Press::new(format!("part-{}", module.key()), words.clone());
            let look = if on {
                kit::Look::Soft
            } else {
                kit::Look::Primary
            };
            row().child(self.press(kit::button(words, look), press, cx, {
                move |v, _, cx| v.act(|s| s.switch_part(module, !on), cx)
            }))
        });
        part(module.sign(), theme::SIGN, module.title())
            .child(line(t(state), if on { theme::TEXT } else { theme::MUTED }))
            .child(line(uses, theme::MUTED))
            .children(needs)
            .children(switch)
    }

    /// What somebody should look at, and the way there. Nothing is invented to fill it.
    fn attention(&self, cx: &Context<Self>) -> gpui::Div {
        let t = i18n::t;
        let mut found: Vec<(String, &'static str, CenterPage)> = vec![];
        if forms::line_to(&self.state.address) == Some(Line::Open) {
            found.push((t(Msg::LineOpen).into(), "line", CenterPage::Security));
        }
        let security = &self.state.social.security.list;
        if security.items.is_some() && !self.state.social.security.two_factor() {
            let words = format!("{}: {}", t(Msg::TwoFactor), t(Msg::TwoFactorIsOff));
            found.push((words, "factor", CenterPage::Security));
        }
        if !self
            .state
            .own_email()
            .is_some_and(|(_, confirmed)| confirmed)
        {
            let words = format!("{}: {}", t(Msg::AccountEmail), t(Msg::EmailNone));
            let words = match self.state.own_email() {
                Some((email, _)) => i18n::tf(Msg::EmailUnconfirmed, &[("email", email)]),
                None => words,
            };
            found.push((words, "email", CenterPage::Security));
        }
        let second_step = security.items.as_ref().map(|p| &p.two_factor);
        if let Some(two) =
            second_step.filter(|two| two.enabled && two.backup_remaining <= FEW_CODES)
        {
            let n = two.backup_remaining.to_string();
            found.push((
                i18n::tf(Msg::RecoveryFewCodes, &[("n", &n)]),
                "codes",
                CenterPage::Security,
            ));
        }
        if let Some(unkept) = self.unkept {
            let words = t(unkept.why.words()).into();
            found.push((words, "drafts", CenterPage::Storage));
        }
        if self.too_warm() {
            let words = format!("{}: {}", t(Msg::VitalHeat), t(Msg::HeatSerious));
            found.push((words, "heat", CenterPage::Speed));
        }
        // An account that could not be read is not a safe one.
        let unread = security.items.is_none();
        let card = match found.is_empty() && !unread {
            true => part(Icon::ShieldCheck, theme::GOOD, Msg::CenterAllGood),
            false => part(Icon::Info, theme::SIGN, Msg::CenterAttention),
        };
        let unread = unread.then(|| {
            let failed = security.error.is_some();
            let words = if failed {
                Msg::SecurityLoadFailed
            } else {
                Msg::Loading
            };
            fact(None, t(words))
        });
        let lines = found.into_iter().map(|(words, key, page)| {
            let look = self.small(format!("center-see-{key}"), Msg::CenterSee, "", cx, {
                move |v, cx| {
                    v.shell.center = page;
                    cx.notify();
                }
            });
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(fact(Some(false), words).flex_1().min_w_0())
                .child(look)
        });
        card.children(unread).children(lines)
    }

    fn safety_part(&self, cx: &Context<Self>) -> gpui::Div {
        let t = i18n::t;
        let way = match forms::line_to(&self.state.address) {
            Some(Line::Closed) => Some(fact(Some(true), t(Msg::LineClosed))),
            Some(Line::Here) => Some(fact(None, t(Msg::LineHere))),
            Some(Line::Open) => Some(fact(Some(false), t(Msg::LineOpen))),
            None => None,
        };
        let security = &self.state.social.security.list;
        let about = |title, words: &str| format!("{}: {words}", t(title));
        let factor = |words: &str| about(Msg::TwoFactor, words);
        let second = match (&security.items, &security.error) {
            (Some(page), _) if page.two_factor.enabled => {
                let left = page.two_factor.backup_remaining.to_string();
                fact(
                    Some(true),
                    factor(&i18n::tf(Msg::TwoFactorIsOn, &[("n", &left)])),
                )
            }
            (Some(_), _) => fact(Some(false), factor(t(Msg::TwoFactorIsOff))),
            (None, Some(_)) => fact(None, t(Msg::SecurityLoadFailed)),
            (None, None) => fact(None, factor(t(Msg::Loading))),
        };
        let email = match self.state.own_email() {
            None => fact(Some(false), about(Msg::AccountEmail, t(Msg::EmailNone))),
            Some((email, confirmed)) => {
                let msg = if confirmed {
                    Msg::EmailConfirmed
                } else {
                    Msg::EmailUnconfirmed
                };
                fact(
                    Some(confirmed),
                    about(Msg::AccountEmail, &i18n::tf(msg, &[("email", email)])),
                )
            }
        };
        let sessions = security.items.as_ref().and_then(|p| p.sessions.as_ref());
        let sessions = sessions.map(|all| {
            let n = all.sessions.len().to_string();
            fact(None, i18n::tf(Msg::CenterSessions, &[("n", &n)]))
        });
        let own_keys = match (&self.state.sealed.code, self.state.sealed.off) {
            (Some(_), _) => fact(Some(true), t(Msg::CenterKeysReady)),
            (None, Some(_)) => fact(Some(false), t(Msg::CenterKeysMissing)),
            (None, None) => fact(None, t(Msg::CenterKeysUnused)),
        };
        part(Icon::ShieldCheck, theme::SIGN, Msg::Security)
            .children(way)
            .child(fact(None, t(Msg::ServerReads)))
            .child(second)
            .child(email)
            .children(sessions)
            .child(own_keys)
            .children(self.backup_part("center-keys", cx))
            .child(kit::overline(t(Msg::CenterRecovery)))
            .children(self.recovery_facts())
            .child(row().child(self.lead(Panel::Security, Msg::Security, cx)))
    }

    fn recovery_facts(&self) -> Vec<gpui::Div> {
        let second = self.state.social.security.list.items.as_ref();
        let second = second.map(|p| (p.two_factor.enabled, p.two_factor.backup_remaining));
        let found = recovery(self.state.own_email(), second);
        found
            .into_iter()
            .map(|(good, words)| fact(good, words))
            .collect()
    }

    fn privacy_part(&self, cx: &Context<Self>) -> gpui::Div {
        part(Icon::User, theme::SIGN, Msg::CenterPrivacy)
            .child(line(i18n::t(Msg::DmFrom), theme::MUTED))
            .child(self.dm_from_choices(cx))
            .child(self.hidden_tick(cx))
            .child(self.notices_tick(cx))
            .child(self.quiet_hours(cx))
            .child(line(i18n::t(Msg::NoticesSayLittle), theme::MUTED))
            .child(row().child(self.lead(Panel::Portability, Msg::Portability, cx)))
    }

    fn speed_part(&self, cx: &Context<Self>) -> gpui::Div {
        part(Icon::Screen, theme::SIGN, Msg::CenterSpeed)
            .child(line(self.pace_words(), theme::TEXT))
            .children(self.power_facts())
            .children(self.load_view())
            .child(row().child(self.lead(Panel::Appearance, Msg::Appearance, cx)))
    }

    fn storage_part(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let dir = self.studio.data_dir()?;
        let words = |msg, pile: Pile| {
            let (files, size) = (pile.files.to_string(), storage::size(pile.bytes));
            i18n::tf(msg, &[("n", &files), ("size", &size)])
        };
        let mut card = part(Icon::Box, theme::SIGN, Msg::CenterStorage);
        let mut buttons = row();
        if let Some(stored) = self.studio.stored {
            let kept = self.drafts.as_ref().is_some_and(|d| d.is_durable());
            let drafts = if kept {
                fact(Some(true), words(Msg::DraftsKept, stored.drafts))
            } else {
                let why = self.unkept.map_or(Msg::DraftsNotKept, |u| u.why.words());
                buttons = buttons.children(self.mend_button("center-mend", cx));
                fact(Some(false), i18n::t(why))
            };
            card = card
                .child(drafts)
                .child(fact(None, words(Msg::StoredPictures, stored.pictures)))
                .child(fact(None, words(Msg::StoredOther, stored.other)));
            if stored.left.files > 0 {
                card = card.child(fact(None, words(Msg::StoredLeft, stored.left)));
                buttons = buttons.child(self.small(
                    "center-clear".into(),
                    Msg::StoredClear,
                    "",
                    cx,
                    |v, cx| v.measure_storage(true, cx),
                ));
            }
        } else {
            card = card.child(line(i18n::t(Msg::Loading), theme::MUTED));
        }
        if let Some(fault) = &self.studio.fault {
            let words = [("when", date_of(fault.at)), ("place", fault.place.clone())];
            let words = words.each_ref().map(|(name, word)| (*name, word.as_str()));
            card = card.child(fact(None, i18n::tf(Msg::LastFault, &words)));
        }
        let show = Msg::StoredShow;
        let show = self.small("center-folder".into(), show, "", cx, move |_, cx| {
            cx.reveal_path(&dir)
        });
        Some(card.child(buttons.child(show)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::social::ProfileChange;
    use gpui::{TestAppContext, VisualTestContext};

    fn there(view: &Entity<ClientView>, cx: &mut VisualTestContext, key: &str) -> bool {
        cx.run_until_parked();
        view.read_with(cx, |v, _| v.press_bounds(key).is_some())
    }

    fn press(view: &Entity<ClientView>, cx: &mut VisualTestContext, key: &str) {
        view.update_in(cx, |v, window, cx| {
            assert!(v.press_named(key, window, cx), "{key} is not on screen");
        });
        cx.run_until_parked();
    }

    #[test]
    fn the_ways_back_in_say_what_is_missing_and_ask_for_codes_before_the_last() {
        // In whatever language another test left: the address and the count are in every one.
        let found = recovery(Some(("ben@example.org", true)), Some((true, 8)));
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].0, Some(true));
        assert!(found[0].1.contains("ben@example.org"), "{}", found[0].1);
        assert_eq!(found[1].0, Some(true));
        assert!(found[1].1.contains('8'), "{}", found[1].1);
        let found = recovery(Some(("ben@example.org", false)), Some((true, FEW_CODES)));
        assert_eq!(found[0].0, Some(false));
        assert!(!found[0].1.contains("ben@example.org"));
        assert_eq!(found[1].0, Some(false));
        assert!(
            found[1].1.contains(&FEW_CODES.to_string()),
            "{}",
            found[1].1
        );
        // Without the second step there are no codes to speak of.
        assert_eq!(recovery(None, Some((false, 0))).len(), 1);
        assert_eq!(
            recovery(None, None),
            vec![(Some(false), recovery(None, None)[0].1.clone())]
        );
    }

    #[gpui::test]
    fn everything_is_looked_after_in_one_place(cx: &mut TestAppContext) {
        let dir = tempfile::tempdir().unwrap();
        let looks = dir.path().join("looks");
        std::fs::create_dir(&looks).unwrap();
        let copy = looks.join("00000000000000dd.png");
        let file = std::fs::File::create(&copy).unwrap();
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(600);
        file.set_modified(long_ago).unwrap();
        drop(file);

        let kept_in = dir.path().to_path_buf();
        cx.update(bind_keys);
        cx.executor().allow_parking();
        let (ui_link, mut peer) = crate::backend::link();
        let commands = ui_link.commands.clone();
        let (view, cx) = cx.add_window_view(move |window, cx| {
            let mut v = ClientView::new(commands, window, cx);
            let me = serde_json::json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
            v.state.apply(NetEvent::LoggedIn {
                user: serde_json::from_value(me).unwrap(),
            });
            v.state.conn = Some(ConnState::Online);
            v.keep_looks_in(&kept_in, cx);
            v
        });
        cx.simulate_resize(gpui::size(px(1300.), px(1600.)));
        view.update(cx, |v, cx| v.toggle_panel(Panel::Center, cx));
        assert!(there(&view, cx, "center-see-email"));
        assert!(!there(&view, cx, "center-clear"));
        press(&view, cx, "center-page-Storage");
        assert!(there(&view, cx, "center-clear"));
        press(&view, cx, "center-clear");
        assert!(!copy.exists());
        assert!(!there(&view, cx, "center-clear"), "there is nothing left");
        assert!(there(&view, cx, "center-folder"));

        // A part that is switched off is gone from the menu of all parts, and comes back.
        let offered = |cx: &mut VisualTestContext| {
            view.read_with(cx, |v, _| {
                let items = v.module_items();
                items.iter().any(|item| item.key == "module-knowledge")
            })
        };
        press(&view, cx, "center-page-Parts");
        assert!(offered(cx) && !there(&view, cx, "part-center"));
        press(&view, cx, "part-knowledge");
        assert!(!offered(cx));
        view.update(cx, |v, cx| v.toggle_panel(Panel::Pages, cx));
        cx.run_until_parked();
        view.read_with(cx, |v, _| assert!(v.state.is_panel_open(Panel::Center)));
        press(&view, cx, "part-knowledge");
        assert!(offered(cx));

        // What is chosen here is the same as in the profile.
        while peer.commands.try_recv().is_ok() {}
        press(&view, cx, "center-page-Privacy");
        press(&view, cx, "profile-friends");
        let sent = std::iter::from_fn(|| peer.commands.try_recv().ok());
        let sent = format!("{:?}", sent.collect::<Vec<_>>());
        let wanted = format!("{:?}", ProfileChange::DmFrom("friends".into()));
        assert!(sent.contains(&wanted), "{sent}");
        let on = view.read_with(cx, |v, _| v.state.alerts.on());
        press(&view, cx, "system-notices");
        assert_eq!(view.read_with(cx, |v, _| v.state.alerts.on()), !on);
        // D10-23-02: quiet hours, moved by an hour each way.
        press(&view, cx, "quiet-hours");
        assert_eq!(
            view.read_with(cx, |v, _| v.state.alerts.quiet),
            Some((22, 8))
        );
        press(&view, cx, "quiet-from-later");
        press(&view, cx, "quiet-to-earlier");
        assert_eq!(
            view.read_with(cx, |v, _| v.state.alerts.quiet),
            Some((23, 7))
        );
        press(&view, cx, "quiet-hours");
        assert_eq!(view.read_with(cx, |v, _| v.state.alerts.quiet), None);
        assert!(!there(&view, cx, "quiet-from-later"));

        // D10-28-35: the keys are backed up, and a backup opened, from here too, once there are keys.
        press(&view, cx, "center-page-Security");
        assert!(
            !there(&view, cx, "center-keys-backup"),
            "no keys, nothing to back up"
        );
        view.update(cx, |v, cx| {
            v.state.sealed.code = Some("1234 5678".into());
            cx.notify();
        });
        while peer.commands.try_recv().is_ok() {}
        press(&view, cx, "center-keys-backup");
        assert!(there(&view, cx, "center-keys-restore"));
        let sent = std::iter::from_fn(|| peer.commands.try_recv().ok());
        let sent = format!("{:?}", sent.collect::<Vec<_>>());
        assert!(sent.contains("Backup"), "{sent}");

        for (page, panel) in [
            (CenterPage::Security, Panel::Security),
            (CenterPage::Privacy, Panel::Portability),
            (CenterPage::Speed, Panel::Appearance),
        ] {
            press(&view, cx, &format!("center-page-{page:?}"));
            press(&view, cx, &format!("center-{panel:?}"));
            view.update(cx, |v, cx| {
                assert!(v.state.is_panel_open(panel));
                v.toggle_panel(Panel::Center, cx);
            });
            cx.run_until_parked();
        }
    }

    #[test]
    fn an_open_line_is_called_open() {
        let line = |address: &str| forms::line_to(address);
        assert_eq!(line("https://bridge.example"), Some(Line::Closed));
        assert_eq!(line("http://127.0.0.1:3901"), Some(Line::Here));
        assert_eq!(line("http://bridge.example"), Some(Line::Open));
        assert_eq!(line("http://localhost.example"), Some(Line::Open));
        assert_eq!(line("http://localhost@bridge.example"), Some(Line::Open));
        assert_eq!(line(""), None);
    }
}
