//! The messaging reducer: `AppState` methods for conversations, threads, reactions, edits,
//! deletes, attachments and unread state. Pure (no GPUI, no I/O); see `messaging/mod.rs`.

use std::sync::Arc;

use bridge_net::{
    DmConversation, GroupDm, Message, MessagingEvent, Reactions,
    messaging::{check_upload, mime_for_file_name},
};

use super::{
    AttachmentState, Cmd, ComposerTarget, ConvKey, ConvSummary, EditDraft, Event, Quote,
    ReactTarget, ThreadPane,
};
use crate::state::{AppState, ChannelLog, Command, Delivery, Panel, Row};

fn m(cmd: Cmd) -> Command {
    Command::Messaging(cmd)
}

/// A badge is a hint, not a ledger: cap runaway counts so the tray text stays drawable.
const MAX_UNREAD_PER_CHANNEL: u32 = 9_999;

fn dm_summary(c: &DmConversation, me: Option<&str>) -> ConvSummary {
    let peer = c.other.as_ref();
    let peer_id = peer.map(|u| u.id.clone()).or_else(|| {
        c.participants
            .iter()
            .find(|p| Some(p.as_str()) != me)
            .cloned()
    });
    ConvSummary {
        key: ConvKey::Dm(c.id.clone()),
        title: peer
            .map(|u| {
                if u.display_name.is_empty() {
                    u.username.clone()
                } else {
                    u.display_name.clone()
                }
            })
            .unwrap_or_else(|| "?".into()),
        face: peer
            .map(|u| super::Face {
                picture: u.avatar_url.clone(),
                ..super::Face::of(&u.extra)
            })
            .unwrap_or_default(),
        peer_id,
        unread: c.unread_count,
        last_at: c.last_message_at,
        encrypted: c.encrypted,
    }
}

fn group_summary(g: &GroupDm) -> ConvSummary {
    ConvSummary {
        key: ConvKey::Group(g.id.clone()),
        title: if g.name.is_empty() {
            "Grup".into()
        } else {
            g.name.clone()
        },
        face: super::Face::default(),
        peer_id: None,
        unread: g.unread_count,
        last_at: g.last_message_at,
        encrypted: g.encrypted,
    }
}

/// Outcome of re-surfacing one durable upload session (see `recover_upload_session`).
/// The durable record is removed ONLY on `Gone`/`Changed` here, on SendAcked, or on
/// explicit user cancellation — never merely for having surfaced (a second crash before
/// retry must still find it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UploadRecovery {
    /// Row + pending session inserted; record kept until ack/cancel.
    Surfaced,
    /// This session already shows the row; record kept until ack/cancel.
    AlreadyPresent,
    /// Channel not (yet) in the permission-filtered listing; keep the record and retry
    /// recovery at the next listing/online transition.
    NotYetAccessible,
    /// Source file no longer exists; nothing can resume — drop the record.
    Gone,
    /// Source file exists but size/mtime no longer match the queued identity — it is not
    /// the file that was queued; drop the record and surface nothing.
    Changed,
}

impl AppState {
    pub(crate) fn me_id(&self) -> Option<&str> {
        self.me.as_ref().map(|u| u.id.as_str())
    }

    fn sort_convs(&mut self) {
        self.inbox.convs.sort_by(|a, b| {
            b.last_at
                .total_cmp(&a.last_at)
                .then_with(|| a.key.cmp(&b.key))
        });
    }

    fn upsert_summary(&mut self, s: ConvSummary) {
        match self.inbox.convs.iter_mut().find(|c| c.key == s.key) {
            Some(c) => *c = s,
            None => self.inbox.convs.push(s),
        }
        self.sort_convs();
    }

    pub(crate) fn learn_names(&mut self, users: impl IntoIterator<Item = (String, String)>) {
        for (id, name) in users {
            if !name.is_empty() {
                self.inbox.names.insert(id, name);
            }
        }
    }

    /// The selected conversation's summary.
    pub fn selected_conversation(&self) -> Option<&ConvSummary> {
        let key = self.inbox.selected.as_ref()?;
        self.inbox.convs.iter().find(|c| &c.key == key)
    }

    /// The tray badge reports the unread messages currently tracked by the inbox, plus unread
    /// live messages on the account's accessible channels.
    pub fn unread_messages(&self) -> u32 {
        let conversations = self.inbox.convs.iter().fold(0u32, |total, conversation| {
            total.saturating_add(conversation.unread.try_into().unwrap_or(u32::MAX))
        });
        let channels = self
            .channel_unread
            .iter()
            .filter(|(id, _)| self.channel_is_accessible(id))
            .fold(0u32, |total, (_, unread)| total.saturating_add(*unread));
        conversations.saturating_add(channels)
    }

    /// A channel is accessible when the server returned it in a channel listing for this
    /// account. Channels the account may not read never reach the client, so counting only
    /// listed channels is the permission filter.
    pub(crate) fn channel_is_accessible(&self, channel_id: &str) -> bool {
        self.servers.iter().any(|server| {
            self.allowed_channels(&server.id)
                .iter()
                .any(|channel| channel.id == channel_id)
        })
    }

    /// Count a live message toward the channel badge unless the user is looking at that
    /// channel (or the message is their own). A hidden window keeps counting so the tray badge
    /// still reports what arrived while it was away.
    pub(crate) fn track_channel_unread(&mut self, msg: &Message) {
        if msg.channel_id.is_empty() || msg.author_id.as_deref() == self.me_id() {
            return;
        }
        if !self.channel_is_accessible(&msg.channel_id) {
            return;
        }
        let viewing = !self.hidden_in_tray
            && self.inbox.selected.is_none()
            && self.selected_channel.as_deref() == Some(msg.channel_id.as_str());
        if viewing {
            self.channel_unread.remove(&msg.channel_id);
            return;
        }
        let unread = self
            .channel_unread
            .entry(msg.channel_id.clone())
            .or_insert(0);
        *unread = unread.saturating_add(1).min(MAX_UNREAD_PER_CHANNEL);
    }

    /// A hidden conversation stops marking incoming messages read. Returning
    /// to it advances the normal read cursor for messages received in the tray.
    pub fn set_hidden_in_tray(&mut self, hidden: bool) -> Vec<Command> {
        let was_hidden = std::mem::replace(&mut self.hidden_in_tray, hidden);
        if !was_hidden || hidden {
            return vec![];
        }
        let refresh = std::mem::take(&mut self.refresh_history_on_restore);
        if self.inbox.selected.is_none()
            && let Some(channel_id) = &self.selected_channel
            && self.channel_is_accessible(channel_id)
        {
            // Visible again: the badge for the open channel is gone; restoring refetches its
            // newest page when hidden messages arrived, which advances the read cursor.
            self.channel_unread.remove(channel_id);
        }
        if let Some(key) = self.inbox.selected.clone()
            && let Some(conversation) = self
                .inbox
                .convs
                .iter_mut()
                .find(|row| row.key == key && row.unread > 0)
        {
            conversation.unread = 0;
            if !refresh {
                return vec![m(Cmd::MarkConvRead(key))];
            }
        }
        if refresh {
            self.refresh_open_history()
        } else {
            vec![]
        }
    }

    /// Open a conversation in the message list. Its newest page is (re)fetched: loading it also
    /// advances the server-side read cursor, so the local unread count drops to zero.
    pub fn select_conversation(&mut self, key: &ConvKey) -> Vec<Command> {
        if self.inbox.selected.as_ref() == Some(key) {
            return vec![];
        }
        self.inbox.selected = Some(key.clone());
        self.inbox.editing = None;
        self.inbox.target = ComposerTarget::Main;
        if self.hidden_in_tray {
            self.refresh_history_on_restore = true;
            return vec![m(Cmd::JoinConv(key.clone()))];
        }
        if let Some(c) = self.inbox.convs.iter_mut().find(|c| &c.key == key) {
            c.unread = 0;
        }
        let mut commands = vec![m(Cmd::JoinConv(key.clone()))];
        commands.extend(self.load_conversation(key));
        if self.is_panel_open(Panel::Sealed) {
            commands.extend(self.refresh_sealed());
        }
        commands
    }

    /// Back to channels (called by channel/server selection).
    pub(crate) fn leave_conversation_view(&mut self) {
        if self.inbox.selected.take().is_some() {
            self.inbox.editing = None;
        }
    }

    /// Start (or open) a DM with a user id: `POST /dm/:userId`, then select it.
    pub fn open_dm(&mut self, user_id: &str) -> Vec<Command> {
        let user_id = user_id.trim();
        if user_id.is_empty() || Some(user_id) == self.me_id() {
            return vec![];
        }
        vec![m(Cmd::OpenDm {
            user_id: user_id.to_string(),
        })]
    }

    /// Create a group with other user ids: `POST /gdm` (at least one other member, ≤ 19).
    pub fn create_group(&mut self, name: &str, member_ids: &[String]) -> Vec<Command> {
        let me = self.me_id().map(str::to_string);
        let mut ids: Vec<String> = Vec::new();
        for id in member_ids.iter().map(|s| s.trim()) {
            if !id.is_empty() && Some(id) != me.as_deref() && !ids.iter().any(|x| x == id) {
                ids.push(id.to_string());
            }
        }
        if name.trim().is_empty() || ids.is_empty() || ids.len() > 19 {
            return vec![];
        }
        vec![m(Cmd::CreateGroup {
            name: name.trim().to_string(),
            member_ids: ids,
        })]
    }

    /// Load the next older page of the open thread (thread pane scrolled to the top; the
    /// reducer merge and `has_more` handling mirror conversations in `ThreadHistory`).
    pub fn load_older_thread(&mut self) -> Vec<Command> {
        let Some(pane) = self.inbox.thread.as_mut() else {
            return vec![];
        };
        let Some(thread) = pane.thread.as_ref() else {
            return vec![];
        };
        if pane.log.loading_older || !pane.log.has_more {
            return vec![];
        }
        let Some(before) = pane.log.oldest_cursor() else {
            return vec![];
        };
        pane.log.loading_older = true;
        vec![m(Cmd::LoadThread {
            thread_id: thread.id.clone(),
            before: Some(before),
        })]
    }

    pub(crate) fn load_older_conversation(&mut self) -> Vec<Command> {
        let Some(key) = self.inbox.selected.clone() else {
            return vec![];
        };
        let log = self.inbox.logs.entry(key.clone()).or_default();
        if log.loading_older || !log.has_more {
            return vec![];
        }
        let Some(before) = log.oldest_cursor() else {
            return vec![];
        };
        log.loading_older = true;
        if let Some(commands) = self.older_sealed(&key, &before.id) {
            return commands;
        }
        vec![m(Cmd::LoadConv {
            key,
            before: Some(before),
        })]
    }

    /// A channel message arrived live: tell the server the open channel saw it (web parity:
    /// `POST /channels/:cid/read`). Own messages and other channels need nothing.
    pub(crate) fn seen_live(&mut self, msg: &Message) -> Vec<Command> {
        let viewing = self.inbox.selected.is_none()
            && self.selected_channel.as_deref() == Some(msg.channel_id.as_str());
        if viewing && msg.author_id.as_deref() != self.me_id() && !msg.channel_id.is_empty() {
            if self.hidden_in_tray {
                self.refresh_history_on_restore = true;
                return vec![];
            }
            return vec![m(Cmd::MarkChannelRead {
                channel_id: msg.channel_id.clone(),
                message_id: msg.id.clone(),
            })];
        }
        vec![]
    }

    /// Composer submit routed to conversations, threads or edits. `None` = a plain channel send.
    pub(crate) fn submit_messaging(&mut self, text: &str, now_ms: f64) -> Option<Vec<Command>> {
        let content = text.trim();
        if self.inbox.editing.is_none()
            && let Some(cmds) = self.conversation_command(content)
        {
            return Some(cmds);
        }
        if let Some(edit) = self.inbox.editing.take() {
            if content.is_empty() || content == edit.original.trim() {
                return Some(vec![]);
            }
            if let Some(commands) = self.submit_sealed_edit(&edit.message_id, content) {
                return Some(commands);
            }
            let nonce = self.next_nonce(now_ms);
            return Some(vec![m(Cmd::Edit {
                channel_id: edit.channel_id,
                message_id: edit.message_id,
                content: content.to_string(),
                base_version: edit.base_version,
                nonce,
            })]);
        }
        if self.inbox.target == ComposerTarget::Thread {
            let pane = self.inbox.thread.as_ref()?;
            let Some(thread_id) = pane.thread.as_ref().map(|t| t.id.clone()) else {
                // It is being opened. What was written stays, and does not go to the channel.
                return Some(vec![]);
            };
            if content.is_empty() {
                return Some(vec![]);
            }
            let nonce = self.next_nonce(now_ms);
            let row = self.local_row(&nonce, content, now_ms);
            self.inbox.thread.as_mut()?.log.rows.push(row);
            return Some(vec![m(Cmd::ThreadReply {
                thread_id,
                content: content.to_string(),
                nonce,
            })]);
        }
        let key = self.inbox.selected.clone()?;
        if content.is_empty() {
            return Some(vec![]);
        }
        let to_user_id = match &key {
            ConvKey::Dm(_) => Some(self.selected_conversation()?.peer_id.clone()?),
            ConvKey::Group(_) => None,
        };
        let nonce = self.next_nonce(now_ms);
        let row = self.local_row(&nonce, content, now_ms);
        self.inbox
            .logs
            .entry(key.clone())
            .or_default()
            .rows
            .push(row);
        Some(self.send_to_conversation(key, to_user_id, content.to_string(), nonce))
    }

    /// Composer commands that open conversations (keeps the keyboard focus order unchanged):
    /// `/dm <userId>` and `/grup <name>: <userId>, <userId>…`. A malformed command is not sent as
    /// a message; it leaves a hint instead.
    fn conversation_command(&mut self, content: &str) -> Option<Vec<Command>> {
        if let Some(rest) = content.strip_prefix("/dm ") {
            let cmds = self.open_dm(rest);
            if cmds.is_empty() {
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::DmUsage).into());
            }
            return Some(cmds);
        }
        if let Some(rest) = content.strip_prefix("/grup ") {
            let cmds = match rest.split_once(':') {
                Some((name, ids)) => {
                    let ids: Vec<String> = ids
                        .split([',', ' '])
                        .filter(|x| !x.is_empty())
                        .map(str::to_string)
                        .collect();
                    self.create_group(name, &ids)
                }
                None => vec![],
            };
            if cmds.is_empty() {
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::GroupUsage).into());
            }
            return Some(cmds);
        }
        None
    }

    pub(crate) fn local_row(&self, nonce: &str, content: &str, now_ms: f64) -> Row {
        Row {
            id: format!("local:{nonce}"),
            author: self
                .me
                .as_ref()
                .map(|u| u.display_name.clone())
                .unwrap_or_default(),
            content: content.to_string(),
            created_at: now_ms,
            delivery: Delivery::Sending {
                ack_id: nonce.to_string(),
            },
        }
    }

    /// Retry a failed conversation or thread row with the SAME nonce (server idempotency).
    pub fn retry_messaging(&mut self, nonce: &str) -> Vec<Command> {
        let failed = |log: &mut ChannelLog| -> Option<String> {
            let r = log.rows.iter_mut().find(
                |r| matches!(&r.delivery, Delivery::Failed { ack_id, .. } if ack_id == nonce),
            )?;
            r.delivery = Delivery::Sending {
                ack_id: nonce.to_string(),
            };
            Some(r.content.clone())
        };
        let keys: Vec<ConvKey> = self.inbox.logs.keys().cloned().collect();
        for key in keys {
            let content = failed(self.inbox.logs.get_mut(&key).unwrap());
            if let Some(content) = content {
                let to_user_id = match &key {
                    ConvKey::Dm(_) => self
                        .inbox
                        .convs
                        .iter()
                        .find(|c| c.key == key)
                        .and_then(|c| c.peer_id.clone()),
                    ConvKey::Group(_) => None,
                };
                return self.send_to_conversation(key, to_user_id, content, nonce.to_string());
            }
        }
        if let Some(pane) = self.inbox.thread.as_mut()
            && let Some(thread_id) = pane.thread.as_ref().map(|t| t.id.clone())
            && let Some(content) = failed(&mut pane.log)
        {
            return vec![m(Cmd::ThreadReply {
                thread_id,
                content,
                nonce: nonce.to_string(),
            })];
        }
        vec![]
    }

    // ── row actions (message list) ───────────────────────────────────────────

    /// The meta of a row in the visible log.
    pub fn row_meta(&self, row_id: &str) -> Option<&super::RowMeta> {
        self.current_log()?.meta.get(row_id)
    }

    /// Toggle `emoji` on a row of the visible log. Channel rows use the desired-state contract;
    /// DM rows the DM toggle. Group conversations have no reaction contract on the server, so
    /// nothing is offered there. Nothing is applied locally: the server's broadcast is the truth.
    pub fn toggle_reaction(&mut self, row_id: &str, emoji: &str, now_ms: f64) -> Vec<Command> {
        let me = self.me_id().unwrap_or_default().to_string();
        let Some(meta) = self.row_meta(row_id) else {
            return vec![];
        };
        // The server would have to know which message is meant and what is thought of it.
        if crate::sealed::is_sealed_row(row_id) {
            return vec![];
        }
        let active = !meta.reactions.get(emoji).is_some_and(|u| u.contains(&me));
        let target = match &self.inbox.selected {
            None => match &self.selected_channel {
                Some(cid) => ReactTarget::Channel {
                    channel_id: cid.clone(),
                    message_id: row_id.into(),
                },
                None => return vec![],
            },
            Some(ConvKey::Dm(dm)) => ReactTarget::Dm {
                dm_id: dm.clone(),
                message_id: row_id.into(),
            },
            Some(ConvKey::Group(_)) => return vec![],
        };
        let nonce = self.next_nonce(now_ms);
        vec![m(Cmd::React {
            target,
            emoji: emoji.to_string(),
            active,
            nonce,
        })]
    }

    /// Whether the signed-in user wrote this row of the visible log.
    pub fn is_own(&self, row_id: &str) -> bool {
        let me = self.me_id();
        me.is_some() && self.row_meta(row_id).and_then(|m| m.author_id.as_deref()) == me
    }

    /// Whether the signed-in user owns the selected server (owners hold MANAGE_MESSAGES; the
    /// server still decides, this only chooses which actions to offer).
    pub fn owns_selected_server(&self) -> bool {
        let (Some(me), Some(sid)) = (self.me_id(), self.selected_server.as_deref()) else {
            return false;
        };
        self.servers
            .iter()
            .any(|s| s.id == sid && s.owner_id.as_deref() == Some(me))
    }

    /// Edit: only own, delivered channel messages (the server's rule; DMs have no edit contract).
    /// Returns the text to put in the composer.
    pub fn begin_edit(&mut self, row_id: &str) -> Option<String> {
        if self.inbox.selected.is_some() {
            return self.begin_sealed_edit(row_id);
        }
        if !self.is_own(row_id) {
            return None;
        }
        let cid = self.selected_channel.clone()?;
        let log = self.logs.get(&cid)?;
        let row = log
            .rows
            .iter()
            .find(|r| r.id == row_id && r.delivery == Delivery::Sent)?;
        let meta = log.meta.get(row_id)?;
        if meta.kind != "normal" && meta.kind != "text" {
            return None;
        }
        self.inbox.target = ComposerTarget::Main;
        self.inbox.answering = None;
        self.inbox.editing = Some(EditDraft {
            channel_id: cid,
            message_id: row_id.to_string(),
            base_version: meta.version,
            original: row.content.clone(),
        });
        Some(row.content.clone())
    }

    /// The next message to this channel answers this one.
    pub fn begin_answer(&mut self, row_id: &str) -> bool {
        let Some(cid) = self.selected_channel.clone() else {
            return false;
        };
        if self.inbox.selected.is_some() {
            return false;
        }
        let row = self.logs.get(&cid).and_then(|log| {
            let mut rows = log.rows.iter();
            rows.find(|r| r.id == row_id && r.delivery == Delivery::Sent)
        });
        let Some(row) = row else { return false };
        let quote = Quote {
            id: row.id.clone(),
            name: row.author.clone(),
            words: Quote::beginning(&row.content),
            gone: false,
        };
        self.inbox.editing = None;
        self.inbox.target = ComposerTarget::Main;
        self.inbox.answering = Some((cid, quote));
        true
    }

    /// What the next message answers. It waits in its channel while one looks elsewhere.
    pub fn answering(&self) -> Option<&Quote> {
        let (channel, quote) = self.inbox.answering.as_ref()?;
        let here = self.inbox.selected.is_none() && self.selected_channel.as_ref() == Some(channel);
        here.then_some(quote)
    }

    pub fn cancel_answer(&mut self) -> bool {
        self.answering().is_some() && self.inbox.answering.take().is_some()
    }

    pub fn cancel_edit(&mut self) -> bool {
        self.inbox.editing.take().is_some()
    }

    /// Delete a channel row: own messages, or any as the server owner.
    pub fn delete_row(&mut self, row_id: &str, now_ms: f64) -> Vec<Command> {
        if self.inbox.selected.is_some() {
            return self.delete_sealed(row_id);
        }
        if !(self.is_own(row_id) || self.owns_selected_server()) {
            return vec![];
        }
        let Some(cid) = self.selected_channel.clone() else {
            return vec![];
        };
        if !self
            .logs
            .get(&cid)
            .is_some_and(|l| l.meta.contains_key(row_id))
        {
            return vec![];
        }
        let nonce = self.next_nonce(now_ms);
        vec![m(Cmd::Delete {
            channel_id: cid,
            message_id: row_id.to_string(),
            nonce,
        })]
    }

    /// Open the thread of a delivered channel row in the side pane.
    pub fn open_thread(&mut self, row_id: &str) -> Vec<Command> {
        if self.inbox.selected.is_some() {
            return vec![];
        }
        let Some(cid) = self.selected_channel.clone() else {
            return vec![];
        };
        if !self
            .logs
            .get(&cid)
            .is_some_and(|l| l.meta.contains_key(row_id))
        {
            return vec![];
        }
        let mut cmds = self.close_thread();
        self.inbox.thread = Some(ThreadPane {
            root_id: row_id.to_string(),
            channel_id: cid,
            ..ThreadPane::default()
        });
        // Whoever opens a thread means to answer in it.
        self.inbox.target = ComposerTarget::Thread;
        cmds.push(m(Cmd::OpenThread {
            parent_message_id: row_id.to_string(),
        }));
        cmds
    }

    pub fn close_thread(&mut self) -> Vec<Command> {
        self.inbox.target = ComposerTarget::Main;
        match self.inbox.thread.take().and_then(|p| p.thread) {
            Some(t) => vec![m(Cmd::LeaveThread { thread_id: t.id })],
            None => vec![],
        }
    }

    /// Route the composer to the open thread (true) or back to the main view.
    pub fn set_composer_target(&mut self, thread: bool) {
        self.inbox.target = if thread
            && self
                .inbox
                .thread
                .as_ref()
                .is_some_and(|p| p.thread.is_some())
        {
            ComposerTarget::Thread
        } else {
            ComposerTarget::Main
        };
    }

    /// Attach a file to the selected channel: the local pre-flight (size, type), a pending row,
    /// then upload + `message:send` type `file`. Of conversations only encrypted ones take files.
    pub fn attach_file(&mut self, file_name: &str, bytes: Vec<u8>, now_ms: f64) -> Vec<Command> {
        let size = bytes.len() as u64;
        self.attach_source(file_name, super::UploadSource::Bytes(bytes), size, now_ms)
    }

    /// Attach a file by path WITHOUT reading it: pre-flight uses the metadata size, and the
    /// backend streams the file in bounded chunks at upload time (see `bridge-net`
    /// `upload_file`). This is the file-picker path — a 500 MB pick never enters RAM whole.
    pub fn attach_file_path(
        &mut self,
        file_name: &str,
        path: std::path::PathBuf,
        size: u64,
        now_ms: f64,
    ) -> Vec<Command> {
        self.attach_source(file_name, super::UploadSource::Path(path), size, now_ms)
    }

    fn attach_source(
        &mut self,
        file_name: &str,
        source: super::UploadSource,
        size: u64,
        now_ms: f64,
    ) -> Vec<Command> {
        let private = self.inbox.selected.clone();
        if private.as_ref().is_some_and(|key| !self.is_sealed(key)) {
            self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::FilesOnlyInChannels).into());
            return vec![];
        }
        if private.is_none() && self.forum_channel().is_some() {
            self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::ForumChoosePost).into());
            return vec![];
        }
        let Some(mime) = mime_for_file_name(file_name) else {
            self.inbox.notice = Some(crate::i18n::tf(
                crate::i18n::Msg::FileUnsupported,
                &[("file", file_name)],
            ));
            return vec![];
        };
        if let Err(e) = check_upload(file_name, mime, size) {
            self.inbox.notice = Some(format!("{file_name}: {e}"));
            return vec![];
        }
        if let Some(key) = private {
            if size > crate::sealed::files::LARGEST {
                self.inbox.notice = Some(crate::sealed::files::too_large());
                return vec![];
            }
            let file = crate::sealed::files::Attached {
                name: file_name.into(),
                mime: mime.into(),
                source,
                voice: None,
            };
            return self.attach_sealed(key, file, now_ms);
        }
        let (Some(sid), Some(cid)) = (self.selected_server.clone(), self.selected_channel.clone())
        else {
            return vec![];
        };
        let ack_id = self.next_nonce(now_ms);
        let upload_id = bridge_net::random_id("up");
        let mut row = self.local_row(&ack_id, &format!("📎 {file_name}"), now_ms);
        row.id = format!("local:{ack_id}");
        self.logs.entry(cid.clone()).or_default().rows.push(row);
        self.inbox.notice = None;
        self.pending_uploads.insert(
            ack_id.clone(),
            crate::state::PendingUpload {
                server_id: sid.clone(),
                channel_id: cid.clone(),
                file_name: file_name.to_string(),
                mime: mime.to_string(),
                source: source.clone(),
                upload_id: upload_id.clone(),
                expected_sha256: String::new(),
            },
        );
        vec![m(Cmd::UploadAndSend {
            server_id: sid,
            channel_id: cid,
            file_name: file_name.to_string(),
            mime: mime.to_string(),
            source,
            caption: String::new(),
            ack_id,
            upload_id,
            resume: false,
            expected_sha256: None,
        })]
    }

    /// Re-surface one durable upload session after a restart (G2): the row reappears as
    /// (see `recover_upload_session`)
    /// failed/interrupted and its Retry resumes the recorded chunk session. `Gone` (source
    /// file deleted) and `AlreadyPresent` (this session already shows it) are terminal for
    /// the record; `NotYetAccessible` keeps it until the channel listing proves permission.
    pub fn recover_upload_session(
        &mut self,
        record: &crate::upload_sessions::UploadSessionRecord,
        now_ms: f64,
    ) -> UploadRecovery {
        let already = self.pending_uploads.contains_key(&record.ack_id)
            || self.logs.values().any(|log| {
                log.rows.iter().any(|r| matches!(&r.delivery, Delivery::Failed { ack_id, .. } | Delivery::Sending { ack_id } if ack_id == &record.ack_id))
            });
        if already {
            return UploadRecovery::AlreadyPresent;
        }
        if !record.path.exists() {
            return UploadRecovery::Gone;
        }
        // File identity: size must match, and mtime too when it was recorded at dispatch.
        // A changed file is a different upload — never silently resume it under the old
        // session (the backend's whole-file digest would refuse at the server manifest,
        // but recovery must not even offer the retry).
        match std::fs::metadata(&record.path) {
            Ok(meta) => {
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as f64)
                    .unwrap_or(0.0);
                if meta.len() != record.size
                    || (record.modified_at_ms > 0.0 && mtime_ms != record.modified_at_ms)
                {
                    self.inbox.notice = Some(crate::i18n::tf(
                        crate::i18n::Msg::UploadFileChanged,
                        &[("file", &record.file_name)],
                    ));
                    return UploadRecovery::Changed;
                }
            }
            Err(_) => return UploadRecovery::Gone,
        }
        if !self.channel_is_accessible(&record.channel_id) {
            return UploadRecovery::NotYetAccessible;
        }
        self.pending_uploads.insert(
            record.ack_id.clone(),
            crate::state::PendingUpload {
                server_id: record.server_id.clone(),
                channel_id: record.channel_id.clone(),
                file_name: record.file_name.clone(),
                mime: record.mime.clone(),
                source: super::UploadSource::Path(record.path.clone()),
                upload_id: record.upload_id.clone(),
                expected_sha256: record.file_sha256.clone(),
            },
        );
        let mut row = self.local_row(&record.ack_id, &format!("📎 {}", record.file_name), now_ms);
        row.id = format!("local:{}", record.ack_id);
        row.delivery = Delivery::Failed {
            ack_id: record.ack_id.clone(),
            error: crate::i18n::t(crate::i18n::Msg::UploadUnfinished).into(),
        };
        self.logs
            .entry(record.channel_id.clone())
            .or_default()
            .rows
            .push(row);
        UploadRecovery::Surfaced
    }

    /// Explicit terminal cancellation of a pending/failed upload (the row's cancel
    /// action): drops the in-memory session and its failed row. True when the ack_id
    /// named a pending upload. The caller removes the durable record on `true`.
    pub fn cancel_pending_upload(&mut self, ack_id: &str) -> bool {
        if self.pending_uploads.remove(ack_id).is_none() {
            return false;
        }
        for log in self.logs.values_mut() {
            log.rows.retain(
                |r| !matches!(&r.delivery, Delivery::Failed { ack_id: a, .. } if a == ack_id),
            );
        }
        true
    }

    pub fn save_attachment(&mut self, row_id: &str) -> Vec<Command> {
        let Some(a) = self.row_meta(row_id).and_then(|m| m.attachment.clone()) else {
            return vec![];
        };
        vec![m(Cmd::SaveAttachment {
            url: a.url,
            file_name: a.file_name,
        })]
    }

    /// What messages seen for the first time lack: images (one request per URL) and the length of
    /// voice messages.
    pub(crate) fn drain_image_fetches(&mut self) -> Vec<Command> {
        let (mut urls, mut voices) = (Vec::<String>::new(), vec![]);
        for log in self
            .logs
            .values_mut()
            .chain(self.inbox.logs.values_mut())
            .chain(self.inbox.thread.as_mut().map(|p| &mut p.log))
        {
            urls.append(&mut log.new_images);
            voices.append(&mut log.new_voices);
        }
        urls.append(&mut self.pictures);
        let mut out = Vec::from_iter(self.notes.ask(voices));
        for url in urls {
            if !self.inbox.attachments.contains_key(&url) {
                self.inbox
                    .attachments
                    .insert(url.clone(), AttachmentState::Loading);
                out.push(m(Cmd::FetchAttachment { url }));
            }
        }
        out
    }

    /// Every log a message id may be in (channels, conversations, the thread pane).
    fn logs_mut(&mut self) -> impl Iterator<Item = &mut ChannelLog> {
        self.logs
            .values_mut()
            .chain(self.inbox.logs.values_mut())
            .chain(self.inbox.thread.as_mut().map(|p| &mut p.log))
    }

    fn set_reactions(log: &mut ChannelLog, message_id: &str, reactions: &Reactions) -> bool {
        match log.meta.get_mut(message_id) {
            Some(meta) => {
                meta.reactions = reactions.clone();
                true
            }
            None => false,
        }
    }

    /// A conversation message (live or own echo).
    fn conversation_message(&mut self, msg: Message) -> Vec<Command> {
        let Some(key) = ConvKey::of(&msg) else {
            return vec![];
        };
        let mine = msg.author_id.as_deref() == self.me_id() && self.me.is_some();
        if let Some(a) = msg.author_id.clone() {
            self.learn_names([(a, msg.author_name.clone())]);
        }
        self.inbox
            .logs
            .entry(key.clone())
            .or_default()
            .upsert_message(&msg);
        let viewing = !self.hidden_in_tray && self.inbox.selected.as_ref() == Some(&key);
        let mut cmds = vec![];
        match self.inbox.convs.iter_mut().find(|c| c.key == key) {
            Some(c) => {
                c.last_at = c.last_at.max(msg.created_at);
                if !viewing && !mine {
                    c.unread = c.unread.saturating_add(1);
                }
            }
            // A conversation this client has not listed yet (a new DM or group): refresh the list.
            None => cmds.push(m(Cmd::LoadInbox)),
        }
        self.sort_convs();
        if viewing && !mine {
            cmds.push(m(Cmd::MarkConvRead(key)));
        }
        cmds
    }

    /// Apply a messaging event.
    pub(crate) fn apply_messaging(&mut self, ev: Event) -> Vec<Command> {
        match ev {
            Event::Inbox { dms, groups } => {
                let me = self.me_id().map(str::to_string);
                self.learn_names(
                    dms.iter()
                        .filter_map(|c| c.other.as_ref())
                        .map(|u| (u.id.clone(), u.display_name.clone())),
                );
                self.learn_names(
                    groups
                        .iter()
                        .flat_map(|g| g.members.iter())
                        .map(|u| (u.id.clone(), u.display_name.clone())),
                );
                let mut convs: Vec<ConvSummary> = dms
                    .iter()
                    .map(|c| dm_summary(c, me.as_deref()))
                    .chain(groups.iter().map(group_summary))
                    .collect();
                // The open conversation is being read: the server count lags our own reads.
                if !self.hidden_in_tray
                    && let Some(sel) = &self.inbox.selected
                {
                    for c in convs.iter_mut().filter(|c| &c.key == sel) {
                        c.unread = 0;
                    }
                }
                self.inbox.convs = std::mem::take(&mut convs);
                self.inbox.groups = groups.into_iter().map(|g| (g.id.clone(), g)).collect();
                self.sort_convs();
                self.inbox.loaded = true;
                // A selected conversation that vanished (removed from a group) is closed.
                if let Some(sel) = self.inbox.selected.clone()
                    && !self.inbox.convs.iter().any(|c| c.key == sel)
                {
                    self.inbox.selected = None;
                }
                self.sealed_rooms()
            }
            Event::DmOpened(c) => {
                let s = dm_summary(&c, self.me_id());
                if let Some(u) = &c.other {
                    self.learn_names([(u.id.clone(), u.display_name.clone())]);
                }
                let key = s.key.clone();
                let unread = self
                    .inbox
                    .convs
                    .iter()
                    .find(|x| x.key == key)
                    .map(|x| x.unread)
                    .unwrap_or(0);
                self.upsert_summary(ConvSummary { unread, ..s });
                let mut commands = self.sealed_rooms();
                commands.extend(self.select_conversation(&key));
                commands
            }
            Event::GroupCreated(g) => {
                self.learn_names(
                    g.members
                        .iter()
                        .map(|u| (u.id.clone(), u.display_name.clone())),
                );
                let s = group_summary(&g);
                let key = s.key.clone();
                let known = self.inbox.convs.iter().any(|c| c.key == key);
                self.upsert_summary(s);
                self.inbox.groups.insert(g.id.clone(), g.clone());
                // The creator opens it; for the others it just appears (and is joined for live
                // messages, since the server joined group rooms at connect time).
                let mut commands = self.sealed_rooms();
                if g.owner_id.as_deref() == self.me_id() && !known {
                    commands.extend(self.select_conversation(&key));
                } else {
                    commands.push(m(Cmd::JoinConv(key)));
                }
                commands
            }
            Event::History {
                key,
                messages,
                older,
            } => {
                for msg in &messages {
                    if let Some(a) = msg.author_id.clone() {
                        self.learn_names([(a, msg.author_name.clone())]);
                    }
                }
                let log = self.inbox.logs.entry(key).or_default();
                let first_fill = !log.loaded;
                for msg in &messages {
                    log.upsert_message(msg);
                }
                log.loaded = true;
                log.loading_older = false;
                if older || first_fill {
                    log.has_more = messages.len() as u32 >= super::CONV_PAGE;
                }
                vec![]
            }
            Event::ConvSent { message, .. } => self.conversation_message(message),
            Event::ConvSendFailed { key, nonce, error } => {
                if let Some(log) = self.inbox.logs.get_mut(&key) {
                    log.fail_pending(&nonce, &error);
                }
                vec![]
            }
            Event::MutationFailed { what, error } => {
                self.last_error = Some(format!("{what}: {error}"));
                vec![]
            }
            event @ (Event::Reported { .. } | Event::ReportFailed { .. }) => {
                self.report_answered(event);
                vec![]
            }
            Event::ThreadOpened(t) => {
                let Some(pane) = self
                    .inbox
                    .thread
                    .as_mut()
                    .filter(|p| p.root_id == *t.parent_message_id.as_ref().unwrap_or(&t.id))
                else {
                    // The pane was closed or moved on while the request ran: leave the room.
                    return vec![m(Cmd::LeaveThread { thread_id: t.id })];
                };
                pane.thread = Some(t);
                pane.error = None;
                vec![]
            }
            Event::ThreadOpenFailed { root_id, error } => {
                if let Some(p) = self.inbox.thread.as_mut().filter(|p| p.root_id == root_id) {
                    p.error = Some(error);
                }
                vec![]
            }
            Event::ThreadHistory {
                thread_id,
                messages,
                older,
            } => {
                if let Some(p) = self
                    .inbox
                    .thread
                    .as_mut()
                    .filter(|p| p.thread.as_ref().is_some_and(|t| t.id == thread_id))
                {
                    let first_fill = !p.log.loaded;
                    for msg in &messages {
                        p.log.upsert_message(msg);
                    }
                    p.log.loaded = true;
                    p.log.loading_older = false;
                    if older || first_fill {
                        p.log.has_more = messages.len() as u32 >= super::CONV_PAGE;
                    }
                }
                vec![]
            }
            Event::ThreadReplied {
                thread_id,
                nonce,
                message,
            } => {
                self.thread_message(&thread_id, &message, Some(&nonce));
                vec![]
            }
            Event::ThreadReplyFailed {
                thread_id,
                nonce,
                error,
            } => {
                if let Some(p) = self
                    .inbox
                    .thread
                    .as_mut()
                    .filter(|p| p.thread.as_ref().is_some_and(|t| t.id == thread_id))
                {
                    p.log.fail_pending(&nonce, &error);
                }
                vec![]
            }
            Event::Attachment { url, mime, bytes } => {
                self.inbox
                    .attachments
                    .insert(url, AttachmentState::Loaded { mime, bytes });
                vec![]
            }
            Event::AttachmentFailed { url, error } => {
                self.inbox
                    .attachments
                    .insert(url, AttachmentState::Failed(error));
                vec![]
            }
            Event::Saved { path } => {
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::Downloaded,
                    &[("path", &path)],
                ));
                vec![]
            }
            Event::Live(live) => self.apply_live(live),
        }
    }

    /// A thread reply (own REST answer or the room's broadcast). Counted once on the parent.
    fn thread_message(&mut self, thread_id: &str, msg: &Message, nonce: Option<&str>) {
        let Some(pane) = self
            .inbox
            .thread
            .as_mut()
            .filter(|p| p.thread.as_ref().is_some_and(|t| t.id == thread_id))
        else {
            return;
        };
        if let Some(n) = nonce {
            pane.log.rows.retain(|r| !matches!(&r.delivery, Delivery::Sending { ack_id } | Delivery::Failed { ack_id, .. } if ack_id == n));
        }
        let fresh = !pane.log.meta.contains_key(&msg.id);
        pane.log.upsert_message(msg);
        if fresh {
            let (cid, parent) = (pane.channel_id.clone(), pane.root_id.clone());
            if let Some(meta) = self
                .logs
                .get_mut(&cid)
                .and_then(|l| l.meta.get_mut(&parent))
            {
                meta.thread_count += 1;
            }
            self.count_reply(thread_id);
        }
    }

    /// Its name, its owner or who is in it. What is read and how new it is stay as they are.
    pub(crate) fn group_updated(&mut self, group: GroupDm) -> Vec<Command> {
        let members = group.members.iter();
        self.learn_names(members.map(|u| (u.id.clone(), u.display_name.clone())));
        let new = group_summary(&group);
        let mut convs = self.inbox.convs.iter_mut();
        if let Some(known) = convs.find(|c| c.key == new.key) {
            known.title = new.title;
            self.inbox.groups.insert(group.id.clone(), group);
        }
        vec![]
    }

    pub(crate) fn group_removed(&mut self, group_id: String) -> Vec<Command> {
        self.inbox.groups.remove(&group_id);
        let key = ConvKey::Group(group_id);
        self.inbox.convs.retain(|c| c.key != key);
        self.inbox.logs.remove(&key);
        if self.inbox.selected.as_ref() == Some(&key) {
            self.inbox.selected = None;
        }
        vec![]
    }

    fn apply_live(&mut self, live: MessagingEvent) -> Vec<Command> {
        match live {
            MessagingEvent::Dm(msg) | MessagingEvent::Group(msg) => self.conversation_message(msg),
            MessagingEvent::Edited(msg) => {
                // Replace in place wherever it is shown (channel log or thread pane).
                for log in self.logs_mut() {
                    if log.meta.contains_key(&msg.id) {
                        log.upsert_message(&msg);
                    }
                    log.requote(&msg.id, Some(&msg.content));
                }
                vec![]
            }
            MessagingEvent::Deleted { id } => {
                for log in self.logs_mut() {
                    log.remove_message(&id);
                }
                if self
                    .inbox
                    .answering
                    .as_ref()
                    .is_some_and(|(_, q)| q.id == id)
                {
                    self.inbox.answering = None;
                }
                if self
                    .inbox
                    .editing
                    .as_ref()
                    .is_some_and(|e| e.message_id == id)
                {
                    self.inbox.editing = None;
                }
                if self.inbox.thread.as_ref().is_some_and(|p| p.root_id == id) {
                    return self.close_thread();
                }
                vec![]
            }
            MessagingEvent::Reaction {
                message_id,
                reactions,
            } => {
                for log in self.logs_mut() {
                    Self::set_reactions(log, &message_id, &reactions);
                }
                vec![]
            }
            MessagingEvent::ForumChanged { deleted } => self.forum_changed(deleted.as_deref()),
            MessagingEvent::PollsChanged { channel_id } => {
                self.polls_changed(&channel_id);
                vec![]
            }
            MessagingEvent::PagesChanged { channel_id, id } => {
                self.pages_changed(&channel_id, &id);
                vec![]
            }
            MessagingEvent::SoundsChanged { server_id } => {
                self.sounds_changed(&server_id);
                vec![]
            }
            MessagingEvent::SoundPlayed {
                channel_id,
                url,
                name,
                by,
            } => self.sound_played(&channel_id, url, &name, by),
            MessagingEvent::EventsChanged => {
                self.events_changed();
                vec![]
            }
            MessagingEvent::EventInvited => {
                self.event_invited();
                vec![]
            }
            MessagingEvent::Pinned { message_id, pinned } => self.pin_changed(&message_id, pinned),
            MessagingEvent::Transcript { message_id, text } => {
                for log in self.logs_mut() {
                    if let Some(meta) = log.meta.get_mut(&message_id) {
                        meta.transcript = Some(text.clone());
                    }
                }
                vec![]
            }
            MessagingEvent::DmReaction {
                dm_id,
                message_id,
                reactions,
            } => {
                if let Some(log) = self.inbox.logs.get_mut(&ConvKey::Dm(dm_id)) {
                    Self::set_reactions(log, &message_id, &reactions);
                }
                vec![]
            }
            MessagingEvent::ThreadMessage { thread_id, message } => {
                let nonce = message.client_nonce.clone();
                self.thread_message(&thread_id, &message, nonce.as_deref());
                vec![]
            }
            MessagingEvent::GroupCreated(g) => self.apply_messaging(Event::GroupCreated(g)),
            MessagingEvent::GroupUpdated(g) => self.group_updated(g),
            MessagingEvent::GroupRemoved { group_id } => self.group_removed(group_id),
            // Reads, DMs and group messages are tracked locally; anything else (a reply
            // notification, a removal) refreshes the counters from the server.
            MessagingEvent::InboxChanged { reason } => match reason.as_str() {
                "dm" | "gdm" | "dm-read" | "gdm-read" => vec![],
                _ => vec![m(Cmd::LoadInbox)],
            },
            MessagingEvent::Mention(v) => {
                let channel = v.get("channelId").and_then(serde_json::Value::as_str);
                let viewing = self.inbox.selected.is_none()
                    && channel.is_some()
                    && channel == self.selected_channel.as_deref();
                if !viewing {
                    self.inbox.mentions += 1;
                }
                vec![]
            }
        }
    }

    /// Mentions-of-me counter seen (the user looked at it).
    pub fn clear_mentions(&mut self) {
        self.inbox.mentions = 0;
    }

    /// The bytes of a loaded image attachment.
    pub fn attachment_bytes(&self, url: &str) -> Option<(&str, &Arc<Vec<u8>>)> {
        match self.inbox.attachments.get(url) {
            Some(AttachmentState::Loaded { mime, bytes }) => Some((mime, bytes)),
            _ => None,
        }
    }
}

#[cfg(test)]
mod unread_tests {
    use crate::state::{AppState, ConnState, NetEvent};
    use serde_json::json;

    fn said(id: &str, channel: &str, author: &str) -> NetEvent {
        let m = json!({"_id": id, "channelId": channel, "userId": author, "displayName": author,
            "content": id, "createdAt": 1});
        NetEvent::Message(serde_json::from_value(m).unwrap())
    }

    /// Signed in, channel `c1` of server `s1` open; `c2` is listed too, `c9` is not.
    fn open() -> AppState {
        let mut s = AppState::default();
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u1"})).unwrap());
        s.conn = Some(ConnState::Online);
        s.servers = vec![serde_json::from_value(json!({"_id": "s1", "name": "s1"})).unwrap()];
        let channel = |id: &str| serde_json::from_value(json!({"_id": id, "name": id})).unwrap();
        s.channels
            .insert("s1".into(), vec![channel("c1"), channel("c2")]);
        s.selected_server = Some("s1".into());
        s.selected_channel = Some("c1".into());
        s
    }

    /// What is unread is counted where it is not looked at, once, never for one's own words or for a channel
    /// that is not listed, and the count goes when the channel is opened (D29-04-07).
    #[test]
    fn unread_is_counted_where_nobody_looks_and_goes_when_it_is_looked_at() {
        let mut s = open();
        s.apply(said("m1", "c1", "u2"));
        assert_eq!(
            s.channel_unread.get("c1"),
            None,
            "the open channel is being read"
        );
        s.apply(said("m2", "c2", "u2"));
        s.apply(said("m3", "c2", "u3"));
        s.apply(said("m3", "c2", "u3"));
        assert_eq!(
            s.channel_unread.get("c2"),
            Some(&2),
            "a message that comes twice is one"
        );
        s.apply(said("m4", "c2", "u1"));
        assert_eq!(
            s.channel_unread.get("c2"),
            Some(&2),
            "one's own words are not unread"
        );
        s.apply(said("m5", "c9", "u2"));
        assert_eq!(
            s.channel_unread.get("c9"),
            None,
            "what may not be read is not counted"
        );
        assert_eq!(s.unread_messages(), 2, "the tray counts the same");
        // Hidden in the tray, the open channel counts too, and showing the window again clears it.
        s.set_hidden_in_tray(true);
        s.apply(said("m6", "c1", "u2"));
        assert_eq!(s.channel_unread.get("c1"), Some(&1));
        s.set_hidden_in_tray(false);
        assert_eq!(s.channel_unread.get("c1"), None);
        // Opening the other channel clears its count.
        s.select_channel("c2");
        assert_eq!(s.channel_unread.get("c2"), None);
        assert_eq!(s.unread_messages(), 0);
    }
}
