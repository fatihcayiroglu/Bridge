//! The control center: what there is to know about safety, privacy, speed and storage in one place.
//! It says only what this program knows, and leads to the panels where things are changed.

use gpui::AnyElement;

use super::*;
use crate::forms::{self, Line};
use crate::icons::{Icon, icon};
use crate::social::view::{line, part, row, when};
use crate::storage::{self, Pile};

/// Something that is so, and whether that is good.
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
        super::manage::page("center-panel")
            .gap_3()
            .child(self.safety_part(cx))
            .child(self.privacy_part(cx))
            .children(self.vitals_part())
            .child(self.speed_part(cx))
            .children(self.storage_part(cx))
            .into_any_element()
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
        part(Icon::ShieldCheck, theme::SIGN, Msg::Security)
            .children(way)
            .child(fact(None, t(Msg::ServerReads)))
            .child(second)
            .child(email)
            .child(row().child(self.lead(Panel::Security, Msg::Security, cx)))
    }

    fn privacy_part(&self, cx: &Context<Self>) -> gpui::Div {
        part(Icon::User, theme::SIGN, Msg::CenterPrivacy)
            .child(line(i18n::t(Msg::DmFrom), theme::MUTED))
            .child(self.dm_from_choices(cx))
            .child(self.hidden_tick(cx))
            .child(self.notices_tick(cx))
            .child(line(i18n::t(Msg::NoticesSayLittle), theme::MUTED))
            .child(row().child(self.lead(Panel::Portability, Msg::Portability, cx)))
    }

    fn speed_part(&self, cx: &Context<Self>) -> gpui::Div {
        part(Icon::Screen, theme::SIGN, Msg::CenterSpeed)
            .child(line(self.pace_words(), theme::TEXT))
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
            let words = [("when", when(fault.at)), ("place", fault.place.clone())];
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
        assert!(there(&view, cx, "center-clear"));
        press(&view, cx, "center-clear");
        assert!(!copy.exists());
        assert!(!there(&view, cx, "center-clear"), "there is nothing left");
        assert!(there(&view, cx, "center-folder"));

        // What is chosen here is the same as in the profile.
        while peer.commands.try_recv().is_ok() {}
        press(&view, cx, "profile-friends");
        let sent = std::iter::from_fn(|| peer.commands.try_recv().ok());
        let sent = format!("{:?}", sent.collect::<Vec<_>>());
        let wanted = format!("{:?}", ProfileChange::DmFrom("friends".into()));
        assert!(sent.contains(&wanted), "{sent}");
        let on = view.read_with(cx, |v, _| v.state.alerts.on());
        press(&view, cx, "system-notices");
        assert_eq!(view.read_with(cx, |v, _| v.state.alerts.on()), !on);

        for panel in [Panel::Security, Panel::Portability, Panel::Appearance] {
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
