//! Writing a channel's page on the phone, together with whoever types in it at the same moment (A7, D10-11-11,
//! ADR-0020): the same exchange as the web's, through `bridge_net::live_page`. What the person types is kept at once
//! and goes to the server a quarter of a second after they stop; what others type comes in when the channel's room
//! says the page changed, and the caret stays next to the letter it was next to. Without a connection what was typed
//! waits here and goes when there is one again, as long as the page stays open.

use std::sync::Arc;
use std::time::Duration;

use bridge_net::live_page::{LivePage, LiveStatus};
use bridge_net::page_crdt::CharId;

use crate::Trouble;
use crate::bridge::{Bridge, Inner};
use crate::views::Changed;

/// How long typing waits before what was typed goes.
const SEND_AFTER: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum PageEditStatus {
    Saved,
    /// What was typed is on its way, or waits a moment.
    Sending,
    /// No connection: what was typed waits here and goes later.
    Offline,
    /// The rules of the channel refused what was typed; the page is back as the server has it.
    Refused,
    /// The page would be longer than a page may be; it is back as the server has it.
    TooLong,
    /// Another page has this title; the words were kept without it.
    TitleTaken,
    /// The page is gone, or may no longer be written here.
    Gone,
    Error,
}

/// The page being written, as a screen draws it. `caret` counts UTF-16 units, as Android's and iOS's fields do.
#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PageEditView {
    pub channel_id: String,
    pub page_id: String,
    pub title: String,
    pub text: String,
    pub caret: Option<u32>,
    pub status: PageEditStatus,
    pub may_write: bool,
    /// Changes typed here and not yet on the server.
    pub pending: u32,
}

#[derive(Debug)]
pub(crate) struct Editing {
    live: LivePage,
    caret: Option<usize>,
    status: PageEditStatus,
    /// Each edit counts up; a send waits for the last one.
    typed: u64,
    retry: u32,
}

impl Editing {
    fn view(&self) -> PageEditView {
        let meta = self.live.meta();
        PageEditView {
            channel_id: self.live.channel_id().to_owned(),
            page_id: self.live.page_id().to_owned(),
            title: meta.title,
            text: self.live.text(),
            caret: self.caret.map(|c| c as u32),
            status: self.status,
            may_write: self.live.may_write(),
            pending: self.live.pending() as u32,
        }
    }

    fn anchor(&self) -> Option<(Option<CharId>, usize)> {
        self.caret.map(|c| (self.live.anchor(c), c))
    }

    fn replace(&mut self, anchor: Option<(Option<CharId>, usize)>) {
        self.caret = anchor.map(|(id, was)| self.live.place(id.as_ref(), was));
    }
}

fn status_of(status: LiveStatus) -> PageEditStatus {
    match status {
        LiveStatus::Saved => PageEditStatus::Saved,
        LiveStatus::Waiting => PageEditStatus::Sending,
        LiveStatus::Offline => PageEditStatus::Offline,
        LiveStatus::Refused => PageEditStatus::Refused,
        LiveStatus::TooLong => PageEditStatus::TooLong,
        LiveStatus::TitleTaken => PageEditStatus::TitleTaken,
        LiveStatus::Gone => PageEditStatus::Gone,
        LiveStatus::Error => PageEditStatus::Error,
    }
}

impl Inner {
    fn show_page(&self, editing: Option<&Editing>) {
        *self.page_view() = editing.map(Editing::view);
        self.tell(Changed::PageEdit);
    }

    /// Sends what waits once typing has rested, and again later while there is no connection.
    fn send_page_later(self: &Arc<Self>, after: Duration, typed: u64) {
        let this = self.clone();
        crate::spawn(async move {
            tokio::time::sleep(after).await;
            let Ok(token) = this.session() else { return };
            let mut guard = this.pages.lock().await;
            let Some(editing) = guard.as_mut() else {
                return;
            };
            if editing.typed != typed || editing.live.pending() == 0 {
                return;
            }
            let anchor = editing.anchor();
            let (status, moved) = editing.live.flush(&this.api, &token).await;
            if moved {
                editing.replace(anchor);
            }
            editing.status = status_of(status);
            let again = match status {
                LiveStatus::Offline => {
                    editing.retry = (editing.retry + 1).min(6);
                    Some(Duration::from_millis((500u64 << editing.retry).min(30_000)))
                }
                LiveStatus::TitleTaken if editing.live.pending() > 0 => Some(Duration::ZERO),
                _ => {
                    editing.retry = 0;
                    None
                }
            };
            let typed = editing.typed;
            this.show_page(Some(editing));
            drop(guard);
            if let Some(after) = again {
                this.send_page_later(after, typed);
            }
        });
    }

    /// The room said a page changed (`channel:pages`): if it is the one being written, what others typed comes in.
    pub(crate) fn page_event(self: &Arc<Self>, payload: &serde_json::Value) {
        let (Some(page), Some(seq)) = (
            payload
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::to_owned),
            payload.get("seq").and_then(serde_json::Value::as_u64),
        ) else {
            return;
        };
        let this = self.clone();
        crate::spawn(async move {
            let Ok(token) = this.session() else { return };
            let mut guard = this.pages.lock().await;
            let Some(editing) = guard.as_mut().filter(|e| e.live.page_id() == page) else {
                return;
            };
            let anchor = editing.anchor();
            match editing.live.heard(&this.api, &token, seq).await {
                Ok(true) => {
                    editing.replace(anchor);
                    this.show_page(Some(editing));
                }
                Ok(false) => {}
                Err(error) => {
                    if matches!(
                        error,
                        bridge_net::ApiError::Http {
                            status: 403 | 404,
                            ..
                        }
                    ) {
                        editing.status = PageEditStatus::Gone;
                        this.show_page(Some(editing));
                    }
                }
            }
        });
    }
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// Opens a page of a channel to write in; the page stays open here until [`Bridge::close_page`].
    pub async fn open_page(
        &self,
        channel_id: String,
        page_id: String,
    ) -> Result<PageEditView, Trouble> {
        let inner = self.inner_arc().clone();
        let token = inner.session()?;
        let live = inner.heard(LivePage::open(&inner.api, &token, &channel_id, &page_id).await)?;
        // The room of the channel says when somebody else typed.
        if let Ok(realtime) = inner.live() {
            let _ = realtime.join_channel(&channel_id).await;
        }
        let editing = Editing {
            live,
            caret: None,
            status: PageEditStatus::Saved,
            typed: 0,
            retry: 0,
        };
        let view = editing.view();
        let mut guard = inner.pages.lock().await;
        *guard = Some(editing);
        inner.show_page(guard.as_ref());
        Ok(view)
    }

    /// The page as the phone has it now, or none when no page is open.
    pub fn page_editing(&self) -> Option<PageEditView> {
        self.inner().page_view().clone()
    }

    /// The field now reads `text`, with the caret `caret` units in.
    pub async fn edit_page(
        &self,
        text: String,
        caret: Option<u32>,
    ) -> Result<PageEditView, Trouble> {
        let inner = self.inner_arc().clone();
        let mut guard = inner.pages.lock().await;
        let editing = guard.as_mut().ok_or(Trouble::Gone)?;
        if !editing.live.may_write() {
            return Err(Trouble::NotAllowed);
        }
        editing.caret = caret.map(|c| c as usize);
        if editing.live.edit(&text) {
            editing.typed += 1;
            editing.status = PageEditStatus::Sending;
            inner.send_page_later(SEND_AFTER, editing.typed);
        }
        let view = editing.view();
        inner.show_page(Some(editing));
        Ok(view)
    }

    /// A new title: it goes after what was typed before it.
    pub async fn retitle_page(&self, title: String) -> Result<PageEditView, Trouble> {
        let title = title.trim().to_owned();
        if title.is_empty() {
            return Err(Trouble::Refused {
                code: "TITLE_NEEDED".into(),
            });
        }
        if title.chars().count() > bridge_net::PAGE_TITLE_MAX {
            return Err(Trouble::TooLong);
        }
        let inner = self.inner_arc().clone();
        let mut guard = inner.pages.lock().await;
        let editing = guard.as_mut().ok_or(Trouble::Gone)?;
        if !editing.live.may_write() {
            return Err(Trouble::NotAllowed);
        }
        editing.live.retitle(Some(title), None);
        editing.typed += 1;
        editing.status = PageEditStatus::Sending;
        inner.send_page_later(SEND_AFTER, editing.typed);
        let view = editing.view();
        inner.show_page(Some(editing));
        Ok(view)
    }

    /// Sends what waits now (leaving the page, or Done), and answers how it went.
    pub async fn save_page(&self) -> Result<PageEditView, Trouble> {
        let inner = self.inner_arc().clone();
        let token = inner.session()?;
        let mut guard = inner.pages.lock().await;
        let editing = guard.as_mut().ok_or(Trouble::Gone)?;
        let anchor = editing.anchor();
        let (status, moved) = editing.live.flush(&inner.api, &token).await;
        if moved {
            editing.replace(anchor);
        }
        editing.status = status_of(status);
        let view = editing.view();
        inner.show_page(Some(editing));
        Ok(view)
    }

    /// Closes the page after sending what waits; answers the page as it was left. What could not be sent (no
    /// connection) is lost with it, so a screen says so first when `pending` is not zero.
    pub async fn close_page(&self) -> Option<PageEditView> {
        let left = self.save_page().await.ok();
        let inner = self.inner_arc().clone();
        *inner.pages.lock().await = None;
        inner.show_page(None);
        left
    }
}
