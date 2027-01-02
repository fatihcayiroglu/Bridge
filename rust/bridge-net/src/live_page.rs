//! Typing in a channel's page together with others (D10-11-11, ADR-0020), for the phones and the desktop: the same
//! exchange as the web's `client/js/core/workspace/live-page.ts`. What the person types becomes changes of the shared
//! text at once, so the screen never waits; [`LivePage::send`] sends them in order, one batch at a time; the room's
//! `channel:pages` word with a newer number makes [`LivePage::heard`] ask for what others typed. When the server has
//! cleared out changes this device still needed, the text is loaded again and what the person typed and the server did
//! not have yet is put back on top of it (see [`rebase`]).
//!
//! No timers here: the caller decides when to send (a quarter of a second after typing, and again later when there is
//! no connection), so that the same code serves a phone and the desktop.

use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::page_crdt::{
    CharId, CrdtDoc, CrdtOp, apply_op, decode_doc, id_at, index_of_id, ops_to_text, units_of,
};
use crate::rest::url_encode;
use crate::{Api, ApiError, Result};

/// At most this many changes go in one batch, as the server takes them.
pub const MAX_BATCH: usize = 200;

/// A random name for this editing session: it says nothing about the person.
pub fn new_replica() -> String {
    const LETTERS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
    let bytes: [u8; 12] = rand::random();
    bytes
        .iter()
        .map(|b| LETTERS[(*b % 64) as usize] as char)
        .collect()
}

/// The ids of `doc` in order, up to `id`; none when it is not there.
fn ids_up_to(doc: &CrdtDoc, id: &CharId) -> Option<Vec<CharId>> {
    let mut ids = Vec::new();
    for run in &doc.runs {
        for i in 0..run.s.len() as u64 {
            ids.push(CharId(run.r.clone(), run.c + i));
            if run.r == id.0 && run.c + i == id.1 {
                return Some(ids);
            }
        }
    }
    None
}

/// The changes still waiting on this device, made to apply to `loaded`, a newer shared text from the server: each one
/// as it is where it still applies; an insertion next to the nearest letter before it that `loaded` still has; a
/// deletion of the letters that are still there. Applies them to `loaded` and answers with what is to be sent.
pub fn rebase(local: &CrdtDoc, loaded: &mut CrdtDoc, ops: &[CrdtOp]) -> Vec<CrdtOp> {
    let mut kept = Vec::new();
    for op in ops {
        match op {
            CrdtOp::Ins { r, c, o, s } => {
                let mut moved = op.clone();
                if let Some(origin) = o
                    && index_of_id(loaded, origin).is_none()
                {
                    let before = ids_up_to(local, origin).unwrap_or_default();
                    let nearest = before
                        .into_iter()
                        .rev()
                        .find(|id| index_of_id(loaded, id).is_some());
                    moved = CrdtOp::Ins {
                        r: r.clone(),
                        c: *c,
                        o: nearest,
                        s: s.clone(),
                    };
                }
                if apply_op(loaded, &moved).is_ok() {
                    kept.push(moved);
                }
            }
            CrdtOp::Del { r, c, n } => {
                for at in *c..c + n {
                    if index_of_id(loaded, &CharId(r.clone(), at)).is_none() {
                        continue;
                    }
                    let one = CrdtOp::Del {
                        r: r.clone(),
                        c: at,
                        n: 1,
                    };
                    if apply_op(loaded, &one).is_ok() {
                        kept.push(one);
                    }
                }
            }
        }
    }
    kept
}

/// The title and tags of the page, and its version, as the server last said them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LiveMeta {
    pub version: u32,
    pub title: String,
    pub tags: Vec<String>,
}

/// What came of sending, or of asking for what others typed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveStatus {
    /// Everything typed here is on the server.
    Saved,
    /// Some is still waiting here.
    Waiting,
    /// No connection, or the server asked to wait: it is kept and sent again later.
    Offline,
    /// The rules of the channel refused what was typed; the text is back as the server has it.
    Refused,
    /// The page would be too long; the text is back as the server has it.
    TooLong,
    /// Another page has this title; the text goes on without the title.
    TitleTaken,
    /// The page is gone, or may no longer be read or written here.
    Gone,
    Error,
}

/// One page being typed in.
#[derive(Debug)]
pub struct LivePage {
    channel_id: String,
    page_id: String,
    replica: String,
    doc: CrdtDoc,
    seq: u64,
    queue: Vec<CrdtOp>,
    meta: LiveMeta,
    wanted: Option<(Option<String>, Option<Vec<String>>)>,
    may_write: bool,
}

#[derive(Deserialize)]
struct Live {
    seq: u64,
    version: u32,
    title: String,
    #[serde(default)]
    tags: Vec<String>,
    state: String,
    #[serde(default)]
    may: Option<crate::pages::MayWrite>,
}

#[derive(Deserialize)]
struct Change {
    replica: String,
    ops: Vec<CrdtOp>,
}

#[derive(Deserialize)]
struct Taken {
    seq: u64,
    version: Option<u32>,
    title: Option<String>,
    tags: Option<Vec<String>>,
    #[serde(default, alias = "changes")]
    missed: Vec<Change>,
}

/// The code of a refusal (`RESYNC`, `TITLE_TAKEN`), from the body the error kept.
fn code_of(body: &str) -> Option<String> {
    serde_json::from_str::<Value>(body)
        .ok()?
        .get("code")?
        .as_str()
        .map(str::to_owned)
}

impl LivePage {
    fn path(channel_id: &str, page_id: &str, rest: &str) -> String {
        format!(
            "/channels/{}/pages/{}/{rest}",
            url_encode(channel_id),
            url_encode(page_id)
        )
    }

    async fn load(api: &Api, token: &str, channel_id: &str, page_id: &str) -> Result<Live> {
        api.get(&Self::path(channel_id, page_id, "live"), token)
            .await
    }

    /// Opens a page to type in: its shared text as the server has it now.
    pub async fn open(api: &Api, token: &str, channel_id: &str, page_id: &str) -> Result<Self> {
        let live = Self::load(api, token, channel_id, page_id).await?;
        let doc = decode_doc(&live.state)
            .ok_or_else(|| ApiError::Decode("the page's shared text".into()))?;
        Ok(Self {
            channel_id: channel_id.to_owned(),
            page_id: page_id.to_owned(),
            replica: new_replica(),
            doc,
            seq: live.seq,
            queue: Vec::new(),
            meta: LiveMeta {
                version: live.version,
                title: live.title,
                tags: live.tags,
            },
            wanted: None,
            may_write: live.may.is_some_and(|m| m.write),
        })
    }

    pub fn page_id(&self) -> &str {
        &self.page_id
    }

    /// The name of this editing session, as its changes and its caret are told.
    pub fn replica(&self) -> &str {
        &self.replica
    }

    pub fn channel_id(&self) -> &str {
        &self.channel_id
    }

    pub fn text(&self) -> String {
        crate::page_crdt::text_of(&self.doc)
    }

    /// The text's length in UTF-16 units, as carets are counted.
    pub fn len(&self) -> usize {
        units_of(&self.doc).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn seq(&self) -> u64 {
        self.seq
    }

    pub fn meta(&self) -> LiveMeta {
        let mut meta = self.meta.clone();
        if let Some((title, tags)) = &self.wanted {
            if let Some(title) = title {
                meta.title = title.clone();
            }
            if let Some(tags) = tags {
                meta.tags = tags.clone();
            }
        }
        meta
    }

    pub fn may_write(&self) -> bool {
        self.may_write
    }

    /// Changes and a title not yet on the server.
    pub fn pending(&self) -> usize {
        self.queue.len() + usize::from(self.wanted.is_some())
    }

    /// The field now reads `text`: what changed is queued. Answers whether anything did.
    pub fn edit(&mut self, text: &str) -> bool {
        let ops = ops_to_text(&mut self.doc, &self.replica, text);
        let changed = !ops.is_empty();
        self.queue.extend(ops);
        changed
    }

    /// The person changed the title or the tags: they go with the last batch of what was typed before.
    pub fn retitle(&mut self, title: Option<String>, tags: Option<Vec<String>>) {
        let (old_title, old_tags) = self.wanted.take().unwrap_or_default();
        self.wanted = Some((title.or(old_title), tags.or(old_tags)));
    }

    /// Where a caret `caret` units into the text stands, as the letter before it, so that it stays next to the same
    /// letter when others type.
    pub fn anchor(&self, caret: usize) -> Option<CharId> {
        caret.checked_sub(1).and_then(|i| id_at(&self.doc, i))
    }

    /// Where a caret anchored at `anchor` (and `was` units in before) is now.
    pub fn place(&self, anchor: Option<&CharId>, was: usize) -> usize {
        let len = self.len();
        match anchor {
            None => was.min(len).min(if was == 0 { 0 } else { len }),
            Some(id) => index_of_id(&self.doc, id).map_or(was.min(len), |i| (i + 1).min(len)),
        }
    }

    /// Where a caret that follows `anchor` is now, as `placeOf` in the web's live-page.ts: after the letter when it is
    /// there, where it stood when it was deleted, at the start for none; `None` when this device has not heard of it.
    pub fn caret_of(&self, anchor: Option<&CharId>) -> Option<usize> {
        let Some(id) = anchor else { return Some(0) };
        let at = index_of_id(&self.doc, id)?;
        Some(if id_at(&self.doc, at).as_ref() == Some(id) {
            at + 1
        } else {
            at
        })
    }

    /// D10-04-05: tells the channel's room where this session's caret is (the letter it follows, or the start), or,
    /// with `gone`, that it left the page. Nothing of it is kept.
    pub async fn tell_caret(
        &self,
        api: &Api,
        token: &str,
        caret: Option<Option<&CharId>>,
    ) -> Result<()> {
        let path = Self::path(&self.channel_id, &self.page_id, "caret");
        let body = match caret {
            Some(at) => json!({ "replica": self.replica, "at": at }),
            None => json!({ "replica": self.replica, "gone": true }),
        };
        api.mutate::<Value>(Method::POST, &path, token, body)
            .await
            .map(|_| ())
    }

    fn took(&mut self, version: Option<u32>, title: Option<String>, tags: Option<Vec<String>>) {
        if let Some(version) = version {
            self.meta.version = version;
        }
        if let Some(title) = title {
            self.meta.title = title;
        }
        if let Some(tags) = tags {
            self.meta.tags = tags;
        }
    }

    fn take_in(&mut self, changes: Vec<Change>) -> bool {
        let mut changed = false;
        for change in changes {
            if change.replica == self.replica {
                continue;
            }
            for op in &change.ops {
                // The server ordered them; one that cannot be taken in means this copy is behind, and the next
                // answer with a newer number loads the text again.
                let _ = apply_op(&mut self.doc, op);
            }
            changed = true;
        }
        changed
    }

    /// Loads the shared text again; `keep` puts what was typed here and not yet sent back on top of it.
    async fn reload(&mut self, api: &Api, token: &str, keep: bool) -> Result<()> {
        let live = Self::load(api, token, &self.channel_id, &self.page_id).await?;
        let mut loaded = decode_doc(&live.state)
            .ok_or_else(|| ApiError::Decode("the page's shared text".into()))?;
        self.queue = if keep {
            rebase(&self.doc, &mut loaded, &self.queue)
        } else {
            Vec::new()
        };
        self.doc = loaded;
        self.seq = live.seq;
        self.took(Some(live.version), Some(live.title), Some(live.tags));
        Ok(())
    }

    fn lost(error: &ApiError) -> LiveStatus {
        match error {
            ApiError::Http {
                status: 403 | 404, ..
            } => LiveStatus::Gone,
            ApiError::Http { status: 429, .. } | ApiError::Transport(_) => LiveStatus::Offline,
            ApiError::Http { status, .. } if *status >= 500 => LiveStatus::Offline,
            _ => LiveStatus::Error,
        }
    }

    /// Sends one batch of what is waiting. Answers the status and whether the text changed under the person (others'
    /// changes came with the answer, or it was loaded again).
    pub async fn send(&mut self, api: &Api, token: &str) -> (LiveStatus, bool) {
        if self.queue.is_empty() && self.wanted.is_none() {
            return (LiveStatus::Saved, false);
        }
        let take = self.queue.len().min(MAX_BATCH);
        let along = (take == self.queue.len())
            .then(|| self.wanted.clone())
            .flatten();
        let mut body = json!({
            "replica": self.replica,
            "since": self.seq,
            "ops": &self.queue[..take],
        });
        if let Some((title, tags)) = &along {
            if let Some(title) = title {
                body["title"] = title.clone().into();
            }
            if let Some(tags) = tags {
                body["tags"] = json!(tags);
            }
        }
        let path = Self::path(&self.channel_id, &self.page_id, "changes");
        let answer: Result<Taken> = api.mutate(Method::POST, &path, token, body).await;
        match answer {
            Ok(taken) => {
                self.queue.drain(..take);
                if along.is_some() && self.wanted == along {
                    self.wanted = None;
                }
                let changed = self.take_in(taken.missed);
                self.seq = taken.seq;
                self.took(taken.version, taken.title, taken.tags);
                let status = if self.pending() == 0 {
                    LiveStatus::Saved
                } else {
                    LiveStatus::Waiting
                };
                (status, changed)
            }
            Err(ApiError::Http { status: 409, body })
                if code_of(&body).as_deref() == Some("RESYNC") =>
            {
                match self.reload(api, token, true).await {
                    Ok(()) => (LiveStatus::Waiting, true),
                    Err(error) => (Self::lost(&error), false),
                }
            }
            Err(ApiError::Http { status: 409, body })
                if code_of(&body).as_deref() == Some("TITLE_TAKEN") =>
            {
                // The text that came with the title was not kept either: it goes again, without the title.
                self.wanted = None;
                (LiveStatus::TitleTaken, true)
            }
            Err(ApiError::Http {
                status: status @ (413 | 422),
                ..
            }) => {
                // The server keeps nothing of a refused batch: the text goes back to what it has.
                self.wanted = None;
                let reloaded = self.reload(api, token, false).await.is_ok();
                let why = if status == 422 {
                    LiveStatus::Refused
                } else {
                    LiveStatus::TooLong
                };
                (why, reloaded)
            }
            Err(error) => (Self::lost(&error), false),
        }
    }

    /// Sends until everything waiting is on the server, or it cannot be sent now.
    pub async fn flush(&mut self, api: &Api, token: &str) -> (LiveStatus, bool) {
        let mut changed = false;
        loop {
            let (status, moved) = self.send(api, token).await;
            changed |= moved;
            if status != LiveStatus::Waiting || self.pending() == 0 {
                let status = if status == LiveStatus::Waiting {
                    LiveStatus::Saved
                } else {
                    status
                };
                return (status, changed);
            }
        }
    }

    /// The room said that the page is now at `seq`: takes in what others typed. Answers whether the text changed.
    pub async fn heard(&mut self, api: &Api, token: &str, seq: u64) -> Result<bool> {
        if seq <= self.seq {
            return Ok(false);
        }
        let path = Self::path(
            &self.channel_id,
            &self.page_id,
            &format!("changes?since={}", self.seq),
        );
        match api.get::<Taken>(&path, token).await {
            Ok(taken) => {
                let changed = self.take_in(taken.missed);
                self.seq = self.seq.max(taken.seq);
                self.took(taken.version, taken.title, taken.tags);
                Ok(changed)
            }
            Err(ApiError::Http { status: 409, .. }) => {
                self.reload(api, token, true).await?;
                Ok(true)
            }
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page_crdt::{doc_from_text, text_of};

    #[test]
    fn what_was_typed_goes_back_next_to_the_nearest_letter_still_there() {
        let mut local = doc_from_text("abcdef", "srvr0");
        let ops = ops_to_text(&mut local, "mine0", "abcdXef");
        // The server cleared out "cd" meanwhile: the insertion after "d" goes after "b".
        let mut loaded = doc_from_text("abcdef", "srvr0");
        apply_op(
            &mut loaded,
            &CrdtOp::Del {
                r: "srvr0".into(),
                c: 3,
                n: 2,
            },
        )
        .unwrap();
        let loaded_doc = crate::page_crdt::compact(&loaded);
        let mut loaded = loaded_doc;
        let kept = rebase(&local, &mut loaded, &ops);
        assert_eq!(text_of(&loaded), "abXef");
        assert_eq!(kept.len(), 1);
    }

    #[test]
    fn a_caret_stays_next_to_its_letter() {
        let mut page = LivePage {
            channel_id: "c".into(),
            page_id: "p".into(),
            replica: "mine0".into(),
            doc: doc_from_text("hello world", "srvr0"),
            seq: 1,
            queue: Vec::new(),
            meta: LiveMeta::default(),
            wanted: None,
            may_write: true,
        };
        let anchor = page.anchor(5);
        page.take_in(vec![Change {
            replica: "other".into(),
            ops: vec![CrdtOp::Ins {
                r: "other".into(),
                c: 12,
                o: None,
                s: ">> ".into(),
            }],
        }]);
        assert_eq!(page.text(), ">> hello world");
        assert_eq!(page.place(anchor.as_ref(), 5), 8);
        assert_eq!(page.place(None, 0), 0);
        let replica = new_replica();
        assert!(crate::page_crdt::replica_ok(&replica));
        assert_ne!(replica, new_replica());
    }
}
