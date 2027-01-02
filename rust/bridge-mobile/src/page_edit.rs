//! Writing a channel's page on the phone, together with whoever types in it at the same moment (A7, D10-11-11,
//! ADR-0020): the same exchange as the web's, through `bridge_net::live_page`. What the person types is kept at once
//! and goes to the server a quarter of a second after they stop; what others type comes in when the channel's room
//! says the page changed, and the caret stays next to the letter it was next to. Without a connection what was typed
//! waits here and goes when there is one again, as long as the page stays open.
//!
//! D10-04-05: where the others are writing is shown by line and column, each caret told as the letter it follows, as the
//! web tells it; this phone tells where its own caret is half a second after it rests, and that it left the page.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bridge_net::live_page::{LivePage, LiveStatus};
use bridge_net::page_crdt::CharId;

use crate::Trouble;
use crate::bridge::{Bridge, Inner};
use crate::views::Changed;

/// How long typing waits before what was typed goes.
const SEND_AFTER: Duration = Duration::from_millis(250);
/// How long a caret rests before where it is is told.
const CARET_AFTER: Duration = Duration::from_millis(500);
/// How long a caret nobody hears of again is still shown.
const CARET_FADES: Duration = Duration::from_secs(30);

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
    /// The others writing in this page, where this phone knows the letter their caret follows.
    pub others: Vec<OtherWriter>,
}

/// Somebody else writing in the page: who, and the line and column (from 1, columns in UTF-16 units) of their caret.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct OtherWriter {
    pub name: String,
    pub line: u32,
    pub column: u32,
}

#[derive(Debug)]
struct Other {
    name: String,
    at: Option<CharId>,
    heard: Instant,
}

#[derive(Debug)]
pub(crate) struct Editing {
    live: LivePage,
    caret: Option<usize>,
    status: PageEditStatus,
    /// Each edit counts up; a send waits for the last one.
    typed: u64,
    retry: u32,
    /// The others by their editing session.
    others: HashMap<String, Other>,
    /// Each move of the caret counts up; telling where it is waits for the last one.
    moved: u64,
    /// What was told last: `None` when nothing was told yet.
    told: Option<Option<CharId>>,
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
            others: self.writers(),
        }
    }

    /// The others whose caret this phone can place, in the order of the text.
    fn writers(&self) -> Vec<OtherWriter> {
        let units: Vec<u16> = self.live.text().encode_utf16().collect();
        let mut out: Vec<(usize, OtherWriter)> = self
            .others
            .values()
            .filter(|o| o.heard.elapsed() <= CARET_FADES)
            .filter_map(|o| {
                let index = self.live.caret_of(o.at.as_ref())?.min(units.len());
                let before = &units[..index];
                let lines = before.iter().filter(|u| **u == u16::from(b'\n')).count();
                let start = before
                    .iter()
                    .rposition(|u| *u == u16::from(b'\n'))
                    .map_or(0, |i| i + 1);
                Some((
                    index,
                    OtherWriter {
                        name: o.name.clone(),
                        line: u32::try_from(lines + 1).unwrap_or(u32::MAX),
                        column: u32::try_from(index - start + 1).unwrap_or(u32::MAX),
                    },
                ))
            })
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.name.cmp(&b.1.name)));
        out.into_iter().map(|(_, w)| w).collect()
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

    /// Tells where the caret is once it has rested, if it moved to another letter since it was last told.
    fn tell_caret_later(self: &Arc<Self>, moved: u64) {
        let this = self.clone();
        crate::spawn(async move {
            tokio::time::sleep(CARET_AFTER).await;
            let Ok(token) = this.session() else { return };
            let mut guard = this.pages.lock().await;
            let Some(editing) = guard.as_mut() else {
                return;
            };
            let Some(caret) = editing.caret.filter(|_| editing.moved == moved) else {
                return;
            };
            let at = editing.live.anchor(caret);
            if editing.told.as_ref() == Some(&at) {
                return;
            }
            // Told at most once; a caret that could not be told is told with the next move.
            if editing
                .live
                .tell_caret(&this.api, &token, Some(at.as_ref()))
                .await
                .is_ok()
            {
                editing.told = Some(at);
            }
        });
    }

    /// The room said where somebody's caret is in a page (`channel:page-caret`), or that they left it.
    pub(crate) fn page_caret_event(self: &Arc<Self>, payload: &serde_json::Value) {
        let text = |key: &str| payload.get(key).and_then(|v| v.as_str()).map(str::to_owned);
        let (Some(page), Some(replica)) = (text("id"), text("replica")) else {
            return;
        };
        let gone = payload.get("gone").and_then(serde_json::Value::as_bool) == Some(true);
        let name = text("name");
        let at = payload
            .get("at")
            .map(|v| serde_json::from_value::<Option<CharId>>(v.clone()));
        let this = self.clone();
        crate::spawn(async move {
            let mut guard = this.pages.lock().await;
            let Some(editing) = guard
                .as_mut()
                .filter(|e| e.live.page_id() == page && e.live.replica() != replica)
            else {
                return;
            };
            match (gone, name, at) {
                (true, _, _) => {
                    editing.others.remove(&replica);
                }
                (false, Some(name), Some(Ok(at))) => {
                    editing.others.insert(
                        replica,
                        Other {
                            name,
                            at,
                            heard: Instant::now(),
                        },
                    );
                }
                _ => return,
            }
            this.show_page(Some(editing));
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
            others: HashMap::new(),
            moved: 0,
            told: None,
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
        if editing.caret.is_some() {
            editing.moved += 1;
            inner.tell_caret_later(editing.moved);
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
        let closed = inner.pages.lock().await.take();
        // The others see this phone leave, if they were told it was here.
        if let (Some(editing), Ok(token)) = (closed.as_ref(), inner.session())
            && editing.told.is_some()
        {
            let _ = editing.live.tell_caret(&inner.api, &token, None).await;
        }
        inner.show_page(None);
        left
    }
}
