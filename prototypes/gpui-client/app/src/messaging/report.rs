//! Reporting a message to the moderators of its channel: `POST /messages/:id/report`, or
//! `POST /threads/:tid/messages/:id/report` for a reply (`server/lib/reportRequest.ts`).

use super::{Cmd, Event};
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Delivery};

/// The server's reasons (`MessageReportReason`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Spam,
    Harassment,
    Hate,
    Sexual,
    Violence,
    Other,
}

impl Reason {
    pub const ALL: [Reason; 6] = [
        Reason::Spam,
        Reason::Harassment,
        Reason::Hate,
        Reason::Sexual,
        Reason::Violence,
        Reason::Other,
    ];

    pub fn code(self) -> &'static str {
        match self {
            Reason::Spam => "spam",
            Reason::Harassment => "harassment",
            Reason::Hate => "hate",
            Reason::Sexual => "sexual",
            Reason::Violence => "violence",
            Reason::Other => "other",
        }
    }

    /// What a code from the server is shown as; an unknown one is "other", as on the web.
    pub fn of(code: &str) -> Reason {
        let known = Self::ALL.into_iter().find(|r| r.code() == code);
        known.unwrap_or(Reason::Other)
    }

    pub fn label(self) -> Msg {
        match self {
            Reason::Spam => Msg::ReportSpam,
            Reason::Harassment => Msg::ReportHarassment,
            Reason::Hate => Msg::ReportHate,
            Reason::Sexual => Msg::ReportSexual,
            Reason::Violence => Msg::ReportViolence,
            Reason::Other => Msg::ReportOther,
        }
    }
}

/// The longest note the server takes, in UTF-16 units (`REPORT_DETAIL_MAX`).
pub const DETAIL_MAX: usize = 500;

/// A report being written, about one message whatever else is opened meanwhile.
#[derive(Debug, Clone, PartialEq)]
pub struct ReportDraft {
    pub message_id: String,
    pub thread_id: Option<String>,
    pub author: String,
    pub reason: Reason,
    pub busy: bool,
    pub error: Option<String>,
}

impl AppState {
    /// Someone else's delivered message in a channel or in the open thread. Conversations have
    /// no moderators, and the server refuses a report about oneself.
    fn reportable(&self, row_id: &str, in_thread: bool) -> Option<ReportDraft> {
        let (log, thread_id) = if in_thread {
            let pane = self.inbox.thread.as_ref()?;
            (&pane.log, Some(pane.thread.as_ref()?.id.clone()))
        } else if self.inbox.selected.is_some() {
            return None;
        } else {
            (self.logs.get(self.selected_channel.as_ref()?)?, None)
        };
        let row = log.rows.iter().find(|r| r.id == row_id)?;
        let author = log.meta.get(row_id)?.author_id.as_ref()?;
        let me = &self.me.as_ref()?.id;
        (row.delivery == Delivery::Sent && author != me).then(|| ReportDraft {
            message_id: row_id.to_string(),
            thread_id,
            author: row.author.clone(),
            reason: Reason::Spam,
            busy: false,
            error: None,
        })
    }

    pub fn can_report(&self, row_id: &str, in_thread: bool) -> bool {
        self.reportable(row_id, in_thread).is_some()
    }

    /// Open the form. One that is being sent stays until the server answered.
    pub fn begin_report(&mut self, row_id: &str, in_thread: bool) -> bool {
        let draft = self.reportable(row_id, in_thread);
        if draft.is_none() || self.inbox.report.as_ref().is_some_and(|r| r.busy) {
            return false;
        }
        self.inbox.report = draft;
        true
    }

    pub fn choose_report_reason(&mut self, reason: Reason) {
        if let Some(draft) = self.inbox.report.as_mut().filter(|r| !r.busy) {
            draft.reason = reason;
        }
    }

    /// Close the form. A report already on its way still ends in a notice.
    pub fn cancel_report(&mut self) -> bool {
        self.inbox.report.take().is_some()
    }

    pub fn submit_report(&mut self, detail: &str) -> Vec<Command> {
        let Some(draft) = self.inbox.report.as_mut().filter(|r| !r.busy) else {
            return vec![];
        };
        let detail = detail.trim();
        if detail.encode_utf16().count() > DETAIL_MAX {
            draft.error = Some(i18n::t(Msg::ReportDetailTooLong).to_string());
            return vec![];
        }
        draft.busy = true;
        draft.error = None;
        vec![Command::Messaging(Cmd::Report {
            message_id: draft.message_id.clone(),
            thread_id: draft.thread_id.clone(),
            reason: draft.reason,
            detail: detail.to_string(),
        })]
    }

    /// `Event::Reported` and `Event::ReportFailed`.
    pub(crate) fn report_answered(&mut self, event: Event) {
        let (message_id, msg, done) = match event {
            Event::Reported {
                message_id,
                created: true,
            } => (message_id, Msg::ReportSent, true),
            Event::Reported { message_id, .. } => (message_id, Msg::ReportAlready, true),
            Event::ReportFailed {
                message_id,
                refused: true,
            } => (message_id, Msg::ReportRefused, false),
            Event::ReportFailed { message_id, .. } => (message_id, Msg::ReportFailed, false),
            _ => return,
        };
        let text = i18n::t(msg).to_string();
        let mine = |r: &&mut super::ReportDraft| r.busy && r.message_id == message_id;
        match self.inbox.report.as_mut().filter(mine) {
            Some(draft) if !done => {
                draft.busy = false;
                draft.error = Some(text);
                return;
            }
            Some(_) => self.inbox.report = None,
            None => {}
        }
        self.inbox.notice = Some(text);
    }
}
