//! Drafts and messages that wait are kept on this computer. When that does not work, nothing is
//! sent behind the person's back: they are told why, and choose.

use std::path::PathBuf;

use gpui::AnyElement;

use super::*;
use crate::icons::{Icon, icon};
use crate::kept::NotKept;
use crate::social::view::row;

/// Why nothing is kept, and whether the person goes on without.
#[derive(Debug, Clone, Copy)]
pub(super) struct Unkept {
    pub(super) why: NotKept,
    accepted: bool,
}

impl ClientView {
    /// Keep drafts and waiting messages in `dir`.
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    pub fn keep_drafts_in(&mut self, dir: PathBuf) {
        let file = dir.join(crate::drafts::FILE);
        self.keep_drafts_with(file, Drafts::durable_opener(dir));
    }

    /// Keep them in `file`, which `opener` opens.
    pub fn keep_drafts_with(&mut self, file: PathBuf, opener: DraftOpener) {
        self.drafts_file = Some(file);
        self.set_draft_opener(opener);
    }

    /// The store of a person who has just signed in.
    pub(super) fn open_drafts(&mut self, user: &str) {
        self.unkept = None;
        self.drafts = (self.draft_opener)(user);
        if self.outbox_base.is_some() {
            self.open_channel_outbox(user);
        }
        if self.drafts.is_none() {
            self.not_kept();
        }
    }

    /// Something could not be read or written. Why is looked up once.
    pub(super) fn not_kept(&mut self) {
        if self.unkept.is_none() {
            let user = self.state.me.as_ref().map_or("", |me| me.id.as_str());
            let user = if user.is_empty() { "bridge" } else { user };
            let why = NotKept::find(self.drafts_file.as_deref(), self.drafts.as_ref(), user);
            self.unkept = Some(Unkept {
                why,
                accepted: false,
            });
        }
    }

    /// Something was written: there is room again.
    pub(super) fn kept_again(&mut self) {
        let durable = self.drafts.as_ref().is_some_and(Drafts::is_durable);
        if durable && self.unkept.is_some_and(|u| u.why == NotKept::NoPlace) {
            self.unkept = None;
        }
    }

    /// Go on in memory: messages are sent, and what waits is gone when Bridge closes.
    fn keep_nothing(&mut self, cx: &mut Context<Self>) {
        let Some(user) = self.state.me.as_ref().map(|u| u.id.clone()) else {
            return;
        };
        let Ok(drafts) = Drafts::in_memory(&user) else {
            return;
        };
        self.drafts = Some(drafts);
        self.open_channel_outbox(&user);
        if let Some(unkept) = &mut self.unkept {
            unkept.accepted = true;
        }
        self.save_draft(cx);
        cx.notify();
    }

    /// Open the store again, repaired first if it is broken.
    pub fn keep_after_all(&mut self, cx: &mut Context<Self>) {
        let (Some(user), Some(unkept)) = (self.state.me.as_ref(), self.unkept) else {
            return;
        };
        let user = user.id.clone();
        // What waits in memory moves along.
        let volatile = self.drafts.as_ref().is_some_and(|d| !d.is_durable());
        let waiting = match &self.outbox {
            Some(outbox) if volatile => outbox.read().unwrap_or_default(),
            _ => vec![],
        };
        let mut saved = None;
        if let (NotKept::Damaged, Some(file)) = (unkept.why, &self.drafts_file) {
            if !volatile {
                // Nobody may have the file open.
                (self.drafts, self.outbox, self.upload_sessions) = (None, None, None);
            }
            match bridge_core::device::repair(file) {
                Ok(repaired) => saved = Some(repaired.kept),
                Err(why) => eprintln!("the drafts could not be repaired: {:?}", why.kind()),
            }
        }
        let opened = (self.draft_opener)(&user);
        let gone = match (&opened, saved) {
            (Some(drafts), Some(_)) => drafts.drop_unreadable(),
            _ => Ok(0),
        };
        match (opened, gone) {
            (Some(drafts), Ok(gone)) => {
                self.drafts = Some(drafts);
                self.unkept = None;
                self.open_channel_outbox(&user);
                if let Some(outbox) = &self.outbox {
                    for e in &waiting {
                        let (server, channel, ack) = (e.server_id(), e.channel_id(), e.ack_id());
                        let more = crate::outbox::More {
                            reply_to: crate::outbox::reply_to(e),
                            ..Default::default()
                        };
                        let kept =
                            outbox.queue_with(server, channel, e.content(), ack, now_ms(), more);
                        if kept.is_ok() && self.outbox_dispatched.contains(ack) {
                            outbox.mark_sending(ack, now_ms());
                        }
                    }
                }
                if let Some(kept) = saved {
                    let n = kept.saturating_sub(gone).to_string();
                    let words = i18n::tf(Msg::DraftsRepaired, &[("n", &n)]);
                    self.state.inbox.notice = Some(words);
                }
                // What is being written comes first; an empty field takes what was saved.
                if self.composer.read(cx).text().is_empty() {
                    self.restore_draft(cx);
                } else {
                    self.save_draft(cx);
                }
                self.start_outbox_replay(cx);
            }
            _ => {
                let accepted = volatile && unkept.accepted;
                self.unkept = None;
                self.not_kept();
                if let Some(unkept) = &mut self.unkept {
                    unkept.accepted = accepted;
                }
                self.state.inbox.notice = Some(i18n::t(Msg::ActionFailed).into());
            }
        }
        self.measure_storage(false, cx);
        cx.notify();
    }

    /// The button that mends it.
    pub(super) fn mend_button(&self, key: &str, cx: &Context<Self>) -> Option<AnyElement> {
        let label = match self.unkept?.why {
            NotKept::Damaged => Msg::Repair,
            _ => Msg::Retry,
        };
        let run = |v: &mut Self, cx: &mut Context<Self>| v.keep_after_all(cx);
        Some(self.small(key.into(), label, "", cx, run))
    }

    pub(super) fn unkept_bar(&self, cx: &Context<Self>) -> Option<gpui::Div> {
        let unkept = self.unkept.filter(|unkept| !unkept.accepted)?;
        let without = Msg::DraftsWithout;
        let run = |v: &mut Self, cx: &mut Context<Self>| v.keep_nothing(cx);
        let without = self.small("keep-nothing".into(), without, "", cx, run);
        Some(
            div()
                .flex_none()
                .flex()
                .flex_wrap()
                .items_center()
                .gap_2()
                .px_4()
                .py_1()
                .bg(theme::rgb(theme::WARN_BACK))
                .text_size(kit::text(kit::LABEL))
                .child(icon(Icon::Warning, 15., theme::rgb(theme::WARN)))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(220.))
                        .child(i18n::t(unkept.why.words())),
                )
                .child(
                    row()
                        .children(self.mend_button("keep-mend", cx))
                        .child(without),
                ),
        )
    }
}
