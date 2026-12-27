//! Pages (notes and a wiki) and tasks of the open channel. A change names the version it was made
//! from: what somebody else wrote meanwhile is shown, and nobody writes over it unseen. A page that
//! is being written stays with its channel, whatever else is opened meanwhile.

use bridge_net::{
    ApiError, ChannelNotes, ChannelPage, ChannelTask, PageVersion, TaskPart, page_now, page_refusal,
};

use super::{Cmd, Listing, s, when};
use crate::drafts::KeptPage;
use crate::i18n::{self, Msg};
use crate::state::{AppState, Command, Panel};

/// Between two readings that news of others asks for.
const AGAIN_MS: i64 = 2_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageAsk {
    Open(String),
    Versions(String),
    /// An earlier version, to be changed and saved again.
    Bring {
        id: String,
        version: u32,
    },
    /// `from`: the page and its version; without it a new page.
    Save {
        from: Option<(String, u32)>,
        title: String,
        text: String,
    },
    Delete(String),
    AddTask(String),
    ChangeTask {
        id: String,
        version: u32,
        part: TaskPart,
    },
    DeleteTask(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageDone {
    Nothing,
    Page(ChannelPage),
    Versions(Vec<PageVersion>),
    Words { title: String, text: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PageRefused {
    pub words: String,
    /// What is there now, when somebody else was faster.
    pub now: Option<ChannelPage>,
    pub why: PageWhy,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PageWhy {
    /// The server did not answer: it can be tried again as it was.
    Unreached,
    /// The channel, or what was asked for, is not to be seen any longer.
    Closed,
    #[default]
    Other,
}

/// In the person's own language where the server gives a reason of its own.
pub(crate) fn refusal(error: &ApiError, words: String) -> PageRefused {
    let own = match page_refusal(error).as_deref() {
        Some("TITLE_TAKEN") => Some(Msg::PageTaken),
        Some("FULL") => Some(Msg::PagesFull),
        Some("CHANNEL_ENCRYPTED") => Some(Msg::PagesEncrypted),
        Some("AUTOMOD_BLOCKED") => Some(Msg::PageRefused),
        Some("CHANGED") => Some(Msg::TaskChanged),
        _ => None,
    };
    let now = page_now(error);
    let why = match error.status() {
        Some(403 | 404) => PageWhy::Closed,
        // A proxy says so of a server that is away.
        Some(502..=504) | None => PageWhy::Unreached,
        Some(_) => PageWhy::Other,
    };
    let own = match why {
        PageWhy::Unreached => Some(Msg::OfflineWaiting),
        _ => own,
    };
    let own = if now.is_some() {
        Some(Msg::PageChanged)
    } else {
        own
    };
    PageRefused {
        words: own.map_or(words, |msg| i18n::t(msg).into()),
        now,
        why,
    }
}

/// A page that is being written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Draft {
    from: Option<(String, u32)>,
    /// What it was when the writing began.
    was: [String; 2],
}

/// A task that is being changed, and the version of it that was seen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskEdit {
    pub id: String,
    version: u32,
}

/// What is asked about before it is removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Removal {
    Page(String),
    Task(String),
    /// What was written and not saved.
    Draft,
}

#[derive(Debug, Default)]
pub struct Pages {
    pub channel: Option<String>,
    pub list: Listing<ChannelNotes>,
    stale: bool,
    asked_at: i64,
    /// The tasks are shown, not the pages.
    pub tasks: bool,
    pub open: Option<ChannelPage>,
    /// The open page was changed by somebody.
    outdated: bool,
    pub versions: Option<Vec<PageVersion>>,
    pub draft: Option<Draft>,
    pub theirs: Option<ChannelPage>,
    pub refused: Option<String>,
    pub confirm: Option<Removal>,
    /// The task whose person and day are being chosen.
    pub task: Option<TaskEdit>,
    /// For the two fields of a page.
    pub(crate) fill: Option<[String; 2]>,
    pub(crate) clear_task: bool,
    /// For the title and the day of a task; nothing leaves a field as it is.
    pub(crate) fill_task: Option<[Option<String>; 2]>,
    /// What stands in the fields.
    written: Option<[String; 2]>,
    /// On its way.
    saving: Option<PageAsk>,
    /// Sent again when the connection is back.
    waiting: Option<PageAsk>,
    /// Whether this computer keeps a page for this channel is to be looked up.
    pub(crate) look_up: bool,
    /// The channel whose kept page was saved or thrown away.
    pub(crate) dropped: Option<String>,
}

impl Pages {
    pub(super) fn of_another_account() -> Self {
        Pages {
            fill: Some(Default::default()),
            clear_task: true,
            fill_task: EMPTY,
            ..Pages::default()
        }
    }

    pub(super) fn interrupted(&mut self) {
        self.list.changing = false;
        self.list.loading = false;
        (self.stale, self.outdated) = (true, true);
        // Whether it arrived is not known: it is tried again.
        self.waiting = self.waiting.take().or(self.saving.take());
    }

    pub fn changing(&self) -> bool {
        self.list.changing || self.waiting.is_some()
    }

    pub fn page_called(&self, title: &str) -> Option<&bridge_net::PageHead> {
        let title = title.trim().to_lowercase();
        let mut pages = self.list.items.iter().flat_map(|notes| &notes.pages);
        pages.find(|page| page.title.to_lowercase() == title)
    }

    fn write(&mut self, from: Option<(String, u32)>, was: [String; 2]) {
        self.fill = Some(was.clone());
        self.written = None;
        self.draft = Some(Draft { from, was });
        (self.theirs, self.refused, self.confirm, self.versions) = Default::default();
    }

    fn closed(&mut self) {
        (self.list.items, self.open, self.versions) = Default::default();
        (self.theirs, self.task) = Default::default();
    }

    /// It arrived. What was typed since goes on from there.
    fn saved(&mut self, page: ChannelPage, title: &str, text: &str) {
        let more = (self.written.as_ref()).is_some_and(|[t, w]| t.trim() != title || w != text);
        if let (true, Some(draft)) = (more, &mut self.draft) {
            draft.from = Some((page.id.clone(), page.version));
            draft.was = [page.title.clone(), page.body.clone()];
            (self.theirs, self.refused) = (None, None);
        } else {
            self.end_writing();
        }
        self.open = Some(page);
    }

    fn end_writing(&mut self) {
        self.written = None;

        self.dropped = self.channel.clone();
        self.waiting = None;
        self.fill = Some(Default::default());
        (self.draft, self.theirs, self.refused, self.confirm) = Default::default();
    }
}

/// Both fields of a task empty.
const EMPTY: Option<[Option<String>; 2]> = Some([const { Some(String::new()) }; 2]);

fn written_day(task: &ChannelTask) -> String {
    task.due_at.map_or_else(String::new, day)
}

/// A day as it is written into a field, and its end in the time of this computer.
fn day(at: i64) -> String {
    let when = when(at);
    when.split(' ').next().unwrap_or_default().into()
}

fn end_of(day: &str) -> Option<i64> {
    super::later::time(&format!("{} 23:59", day.trim()))
}

/// The names between `[[ and `]]`, each once.
pub fn links(text: &str) -> Vec<&str> {
    let mut found: Vec<&str> = vec![];
    for rest in text.split("[[").skip(1) {
        let name = rest.split_once("]]").map_or("", |(name, _)| name.trim());
        if !name.is_empty() && !name.contains(['\n', '[', ']']) && !found.contains(&name) {
            found.push(name);
        }
    }
    found
}

impl AppState {
    pub fn open_pages(&mut self, now: i64) -> Vec<Command> {
        self.social.pages.stale = true;
        self.social.pages.asked_at = 0;
        let mut due = self.pages_due(now);
        // For whom a task is.
        if self.social.members.all().is_empty() {
            due.extend(self.load_members());
        }
        due
    }

    pub(super) fn pages_due(&mut self, now: i64) -> Vec<Command> {
        let on_screen = self.channel_on_screen().map(str::to_string);
        let open = self.is_panel_open(Panel::Pages);
        let pages = &mut self.social.pages;
        let writing = pages.channel.clone().filter(|_| pages.draft.is_some());
        let (Some(channel), true) = (writing.or(on_screen), open) else {
            (pages.stale, pages.outdated) = (true, true);
            return vec![];
        };
        if pages.channel.as_ref() != Some(&channel) {
            *pages = Pages {
                channel: Some(channel),
                stale: true,
                tasks: pages.tasks,
                look_up: true,
                dropped: pages.dropped.take(),
                ..Pages::of_another_account()
            };
        }
        let soon = (0..AGAIN_MS).contains(&(now - pages.asked_at));
        if !pages.stale || pages.list.loading || soon {
            return vec![];
        }
        pages.asked_at = now;
        if let Some(words) = pages.waiting.take() {
            pages.saving = Some(words.clone());
            return self.ask_pages(Some(words));
        }
        let again = pages
            .open
            .as_ref()
            .filter(|_| pages.outdated && pages.draft.is_none());
        let again = again.map(|page| PageAsk::Open(page.id.clone()));
        self.ask_pages(again)
    }

    /// Nothing stays of a channel that is gone or closed to one, but the own words that are being written.
    pub(super) fn pages_of_no_channel(&mut self) {
        let pages = &self.social.pages;
        let Some(channel) = &pages.channel else {
            return;
        };
        // Between two connections the lists are not there yet.
        let known = self.channels.values().any(|all| !all.is_empty());
        let there = (self.channels.values().flatten()).any(|one| &one.id == channel);
        if known && !there {
            self.social.pages.closed();
        }
    }

    fn ask_pages(&mut self, ask: Option<PageAsk>) -> Vec<Command> {
        let generation = self.social.next();
        let pages = &mut self.social.pages;
        let Some(channel_id) = pages.channel.clone() else {
            return vec![];
        };
        if !pages.list.ask(generation, ask.is_some()) {
            return vec![];
        }
        pages.stale = false;
        s(Cmd::Pages {
            generation,
            channel_id,
            ask,
        })
    }

    pub(crate) fn pages_changed(&mut self, channel_id: &str, id: &str) {
        let pages = &mut self.social.pages;
        if pages.channel.as_deref() == Some(channel_id) {
            pages.stale = true;
            pages.outdated |= pages.open.as_ref().is_some_and(|page| page.id == id);
        }
    }

    pub fn show_page(&mut self, id: &str) -> Vec<Command> {
        self.social.pages.versions = None;
        self.ask_pages(Some(PageAsk::Open(id.into())))
    }

    pub fn close_page(&mut self) {
        let pages = &mut self.social.pages;
        (pages.open, pages.versions, pages.confirm) = Default::default();
    }

    /// What was before, or no longer.
    pub fn show_page_versions(&mut self) -> Vec<Command> {
        let pages = &mut self.social.pages;
        if pages.versions.take().is_some() {
            return vec![];
        }
        let ask = pages
            .open
            .as_ref()
            .map(|page| PageAsk::Versions(page.id.clone()));
        ask.map_or_else(Vec::new, |ask| self.ask_pages(Some(ask)))
    }

    pub fn bring_page_back(&mut self, version: u32) -> Vec<Command> {
        let open = self.social.pages.open.as_ref();
        let ask = open.map(|page| PageAsk::Bring {
            id: page.id.clone(),
            version,
        });
        ask.map_or_else(Vec::new, |ask| self.ask_pages(Some(ask)))
    }

    /// A new page, perhaps with a title already.
    pub fn new_page(&mut self, title: &str) {
        self.social.pages.write(None, [title.into(), String::new()]);
        // It begins with a title, which is not something written and lost.
    }

    /// The fields were changed. What waits to be sent goes as it is now.
    pub fn page_written(&mut self, [title, text]: [&str; 2]) {
        let pages = &mut self.social.pages;
        if pages.draft.is_none() {
            return;
        }
        pages.written = Some([title.into(), text.into()]);
        if let Some(PageAsk::Save {
            title: name,
            text: words,
            ..
        }) = &mut pages.waiting
            && !title.trim().is_empty()
        {
            (*name, *words) = (title.trim().into(), text.into());
        }
    }

    pub fn change_page(&mut self) {
        let pages = &mut self.social.pages;
        if let Some(page) = pages.open.clone() {
            pages.write(Some((page.id, page.version)), [page.title, page.body]);
        }
    }

    /// Stop writing. What was written is asked about first.
    pub fn leave_page(&mut self, now: [&str; 2]) {
        let pages = &mut self.social.pages;
        let changed = (pages.draft.as_ref()).is_some_and(|draft| draft.was != now);
        if changed && pages.confirm != Some(Removal::Draft) {
            pages.confirm = Some(Removal::Draft);
        } else {
            pages.end_writing();
        }
    }

    pub fn save_page(&mut self, [title, text]: [&str; 2]) -> Vec<Command> {
        let pages = &mut self.social.pages;
        let Some(draft) = pages.draft.as_ref().filter(|_| !pages.list.changing) else {
            return vec![];
        };
        if title.trim().is_empty() {
            pages.refused = Some(i18n::t(Msg::PageNeedsTitle).into());
            return vec![];
        }
        // What is there now was shown: it is changed knowingly.
        let seen = pages
            .theirs
            .as_ref()
            .map(|page| (page.id.clone(), page.version));
        let ask = PageAsk::Save {
            from: seen.or(draft.from.clone()),
            title: title.trim().into(),
            text: text.into(),
        };
        (pages.refused, pages.confirm) = (None, None);
        pages.saving = Some(ask.clone());
        self.ask_pages(Some(ask))
    }

    /// The other one's text stays, one's own is dropped.
    pub fn take_their_page(&mut self) {
        let pages = &mut self.social.pages;
        if let Some(theirs) = pages.theirs.take() {
            pages.end_writing();
            pages.open = Some(theirs);
        }
    }

    pub fn add_task(&mut self, title: &str) -> Vec<Command> {
        match title.trim() {
            "" => vec![],
            title => self.ask_pages(Some(PageAsk::AddTask(title.into()))),
        }
    }

    /// Title and day of a task, to be changed.
    pub fn edit_task(&mut self, id: Option<&str>) {
        let pages = &mut self.social.pages;
        let notes = pages.list.items.as_ref();
        let task = notes.and_then(|notes| notes.tasks.iter().find(|task| Some(&task.id[..]) == id));
        pages.fill_task = Some(match task {
            Some(task) => [task.title.clone(), written_day(task)].map(Some),
            None => [const { Some(String::new()) }; 2],
        });
        pages.task = task.map(|task| TaskEdit {
            id: task.id.clone(),
            version: task.version,
        });
        pages.refused = None;
    }

    pub fn save_task(&mut self, [title, due]: [&str; 2], now: i64) -> Vec<Command> {
        let pages = &mut self.social.pages;
        let Some(task) = pages.task.clone().filter(|_| !pages.list.changing) else {
            return vec![];
        };
        // A day that was not touched keeps its hour.
        let notes = pages.list.items.as_ref();
        let now_is = notes.and_then(|notes| notes.tasks.iter().find(|one| one.id == task.id));
        let due_at = match now_is {
            Some(one) if written_day(one) == due.trim() => one.due_at,
            _ => end_of(due),
        };
        let wrong = match due_at {
            _ if title.trim().is_empty() => Some(i18n::t(Msg::TaskTitle).to_string()),
            None if !due.trim().is_empty() => {
                Some(i18n::tf(Msg::LaterTimeFormat, &[("example", &day(now))]))
            }
            _ => None,
        };
        pages.refused = wrong;
        if pages.refused.is_some() {
            return vec![];
        }
        let ask = PageAsk::ChangeTask {
            id: task.id,
            version: task.version,
            part: TaskPart::Written {
                title: title.trim().into(),
                due_at,
            },
        };
        self.ask_pages(Some(ask))
    }

    /// What was being written here when Bridge was closed.
    pub fn resume_page(&mut self, kept: KeptPage) {
        let pages = &mut self.social.pages;
        if pages.draft.is_none() {
            let (title, text) = kept.was.split_once('\n').unwrap_or_default();
            let from = kept.id.map(|id| (id, kept.version));
            pages.write(from, [title.into(), text.into()]);
            pages.fill = Some([kept.title, kept.body]);
            pages.tasks = false;
        }
    }

    /// The page to keep on this computer, and its channel. Nothing while it is as it was.
    pub fn page_to_keep(&self, [title, text]: [&str; 2]) -> Option<(&str, KeptPage)> {
        let pages = &self.social.pages;
        let draft = (pages.draft.as_ref()).filter(|draft| draft.was != [title, text])?;
        let channel = pages.channel.as_deref()?;
        let (id, version) = draft.from.clone().unzip();
        let page = KeptPage {
            id,
            title: title.into(),
            body: text.into(),
            version: version.unwrap_or(0),
            was: draft.was.join("\n"),
            server_id: (self.channels.iter())
                .find(|(_, all)| all.iter().any(|c| c.id == channel))
                .map(|(server, _)| server.clone())?,
        };
        Some((channel, page))
    }

    pub fn change_task(&mut self, id: &str, part: TaskPart) -> Vec<Command> {
        let notes = self.social.pages.list.items.as_ref();
        let task = notes.and_then(|notes| notes.tasks.iter().find(|task| task.id == id));
        let ask = task.map(|task| PageAsk::ChangeTask {
            id: task.id.clone(),
            version: task.version,
            part,
        });
        ask.map_or_else(Vec::new, |ask| self.ask_pages(Some(ask)))
    }

    /// Whether this account may remove what `author` wrote here.
    pub fn may_remove_note(&self, author: Option<&str>) -> bool {
        let may = (self.social.pages.list.items.as_ref()).map(|notes| notes.may);
        let me = self.me.as_ref().map(|me| me.id.as_str());
        may.is_some_and(|may| may.moderate || may.write && me.is_some() && author == me)
    }

    pub fn ask_removal(&mut self, what: Option<Removal>) {
        self.social.pages.confirm = what;
    }

    pub fn remove_note(&mut self) -> Vec<Command> {
        let ask = match &self.social.pages.confirm {
            Some(Removal::Page(id)) => PageAsk::Delete(id.clone()),
            Some(Removal::Task(id)) => PageAsk::DeleteTask(id.clone()),
            Some(Removal::Draft) => {
                self.social.pages.end_writing();
                return vec![];
            }
            None => return vec![],
        };
        let commands = self.ask_pages(Some(ask));
        // The question stays while something else is on its way.
        if !commands.is_empty() {
            self.social.pages.confirm = None;
        }
        commands
    }

    pub(super) fn apply_pages(
        &mut self,
        generation: u64,
        ask: Option<PageAsk>,
        done: Result<PageDone, PageRefused>,
        result: Result<ChannelNotes, PageRefused>,
    ) {
        let pages = &mut self.social.pages;
        let closed = matches!(&result, Err(why) if why.why == PageWhy::Closed);
        if !pages
            .list
            .answer(generation, result.map_err(|why| why.words))
        {
            return;
        }
        pages.saving = None;
        // Only a page waits for the connection; of the rest nobody should believe it.
        let waits = matches!(ask, None | Some(PageAsk::Save { .. } | PageAsk::Open(_)));
        let done = done.map_err(|mut why| {
            if why.why == PageWhy::Unreached && !waits {
                why.words = i18n::t(Msg::PagesFailed).into();
            }
            why
        });
        if closed {
            // Nothing is left of what may no longer be seen. One's own words stay.
            pages.closed();
        }
        match (ask, done) {
            (Some(ask @ PageAsk::Save { .. }), Err(why)) if pages.draft.is_some() => {
                let PageAsk::Save { title, text, .. } = &ask else {
                    return;
                };
                match why.now {
                    // The answer to an earlier try was lost, not the words.
                    Some(now) if now.title == *title && now.body == *text => {
                        pages.saved(now, title, text);
                        return;
                    }
                    now => pages.theirs = now,
                }
                pages.refused = Some(why.words);
                if why.why == PageWhy::Unreached {
                    pages.waiting = Some(ask);
                    pages.stale = true;
                }
            }
            (Some(PageAsk::ChangeTask { id, .. }), Err(why))
                if pages.task.as_ref().is_some_and(|task| task.id == id) =>
            {
                // It is seen now how it is: the next change is made from that.
                let notes = pages.list.items.as_ref();
                let now = notes.and_then(|notes| notes.tasks.iter().find(|task| task.id == id));
                pages.task = now.map(|task| TaskEdit {
                    id,
                    version: task.version,
                });
                pages.refused = Some(why.words);
            }
            (Some(PageAsk::ChangeTask { id, part, .. }), Ok(_)) => {
                let task = pages.task.as_ref().filter(|task| task.id == id);
                match (task, part) {
                    (Some(_), TaskPart::Written { .. }) => {
                        pages.task = None;
                        pages.fill_task = EMPTY;
                    }
                    // Chosen beside the form, which stays open.
                    (Some(_), part) => {
                        let notes = pages.list.items.as_ref();
                        let now =
                            notes.and_then(|notes| notes.tasks.iter().find(|task| task.id == id));
                        // Saving the form must not take the chosen day back.
                        let due = matches!(part, TaskPart::Due(_));
                        pages.fill_task = now
                            .filter(|_| due)
                            .map(|task| [None, Some(written_day(task))]);
                        pages.task = now.map(|task| TaskEdit {
                            id,
                            version: task.version,
                        });
                    }
                    _ => {}
                }
            }
            (ask, Err(why)) => {
                if matches!(ask, Some(PageAsk::Open(_))) {
                    pages.open = None;
                }
                self.inbox.notice = Some(why.words);
            }
            (Some(PageAsk::Save { title, text, .. }), Ok(PageDone::Page(page))) => {
                pages.saved(page, &title, &text);
            }
            (_, Ok(PageDone::Page(page))) => (pages.open, pages.outdated) = (Some(page), false),
            (_, Ok(PageDone::Versions(all))) => pages.versions = Some(all),
            (_, Ok(PageDone::Words { title, text })) => {
                if let Some(page) = pages.open.clone() {
                    pages.write(Some((page.id, page.version)), [page.title, page.body]);
                    pages.fill = Some([title, text]);
                }
            }
            (Some(PageAsk::Delete(_)), Ok(_)) => (pages.open, pages.versions) = (None, None),
            (Some(PageAsk::AddTask(_)), Ok(_)) => pages.clear_task = true,
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::Event;
    use crate::state::ConnState;

    const NOW: i64 = 1_800_000_000_000;

    fn page(version: u32, body: &str) -> ChannelPage {
        serde_json::from_value(
            json!({"id": "p", "title": "Rules", "body": body, "version": version,
            "updatedAt": 1, "createdBy": "u1"}),
        )
        .unwrap()
    }

    fn notes() -> ChannelNotes {
        ChannelNotes {
            pages: vec![
                serde_json::from_value(
                    json!({"id": "p", "title": "Rules", "version": 2, "updatedAt": 1}),
                )
                .unwrap(),
            ],
            tasks: vec![
                serde_json::from_value(json!({"id": "t", "title": "sweep", "done": false,
                "assigneeId": null, "dueAt": null, "version": 4, "createdBy": "u2"}))
                .unwrap(),
            ],
            may: serde_json::from_value(json!({"write": true, "moderate": false})).unwrap(),
        }
    }

    fn asked(commands: &[Command]) -> Option<(u64, String, Option<PageAsk>)> {
        commands.iter().find_map(|c| match c {
            Command::Social(Cmd::Pages {
                generation,
                channel_id,
                ask,
            }) => Some((*generation, channel_id.clone(), ask.clone())),
            _ => None,
        })
    }

    /// The answer to what was just asked.
    fn answer(
        s: &mut AppState,
        commands: &[Command],
        done: Result<PageDone, PageRefused>,
    ) -> PageAsk {
        let (generation, _, ask) = asked(commands).expect("asked");
        s.apply_social(Event::Pages {
            generation,
            ask: ask.clone(),
            done,
            result: Ok(notes()),
        });
        ask.unwrap_or(PageAsk::Open("nothing".into()))
    }

    fn open() -> AppState {
        let mut s = AppState::default();
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u1"})).unwrap());
        s.conn = Some(ConnState::Online);
        s.servers = vec![serde_json::from_value(json!({"_id": "s1", "name": "s"})).unwrap()];
        let channel = |id: &str| serde_json::from_value(json!({"_id": id, "name": id})).unwrap();
        s.channels
            .insert("s1".into(), vec![channel("c1"), channel("c2")]);
        s.selected_server = Some("s1".into());
        s.selected_channel = Some("c1".into());
        s.toggle_panel(Panel::Pages);
        let due = s.open_pages(NOW);
        answer(&mut s, &due, Ok(PageDone::Nothing));
        let due = s.show_page("p");
        answer(&mut s, &due, Ok(PageDone::Page(page(2, "old"))));
        s
    }

    #[test]
    fn nobody_writes_over_what_they_have_not_seen() {
        let mut s = open();
        s.change_page();
        assert_eq!(s.social.pages.fill, Some(["Rules".into(), "old".into()]));
        let due = s.save_page(["Rules", "mine"]);
        assert!(s.save_page(["Rules", "mine"]).is_empty(), "one at a time");
        let faster = PageRefused {
            words: "x".into(),
            now: Some(page(3, "theirs")),
            why: PageWhy::Other,
        };
        let PageAsk::Save { from, .. } = answer(&mut s, &due, Err(faster)) else {
            panic!()
        };
        assert_eq!(from, Some(("p".into(), 2)));
        assert!(s.social.pages.draft.is_some() && s.social.pages.theirs.is_some());
        let due = s.save_page(["Rules", "mine"]);
        let PageAsk::Save { from, text, .. } =
            answer(&mut s, &due, Ok(PageDone::Page(page(4, "mine"))))
        else {
            panic!()
        };
        assert_eq!((from, text.as_str()), (Some(("p".into(), 3)), "mine"));
        let pages = &s.social.pages;
        assert!(pages.draft.is_none() && pages.theirs.is_none());
        assert_eq!(pages.open.as_ref().unwrap().version, 4);
    }

    #[test]
    fn what_is_written_stays_with_its_channel_and_is_not_dropped_without_a_question() {
        let mut s = open();
        s.new_page("Plan");
        s.selected_channel = Some("c2".into());
        let due = s.pages_due(NOW + AGAIN_MS);
        assert!(asked(&due).is_none_or(|(_, channel, _)| channel == "c1"));
        assert_eq!(s.social.pages.channel.as_deref(), Some("c1"));
        s.leave_page(["Plan", "words"]);
        assert_eq!(s.social.pages.confirm, Some(Removal::Draft));
        assert!(s.social.pages.draft.is_some());
        assert!(s.remove_note().is_empty() && s.social.pages.draft.is_none());
        let (_, channel, _) = asked(&s.pages_due(NOW + 2 * AGAIN_MS)).unwrap();
        assert_eq!(channel, "c2");

        let mut s = open();
        s.new_page("Plan");
        s.leave_page(["Plan", ""]);
        assert!(s.social.pages.draft.is_none(), "nothing was written");
        s.new_page("");
        assert!(s.save_page([" ", "x"]).is_empty());
        assert!(s.social.pages.refused.is_some());
    }

    #[test]
    fn a_change_of_somebody_else_is_read_once_and_never_over_a_draft() {
        let mut s = open();
        let now = NOW + AGAIN_MS;
        s.pages_changed("c2", "p");
        assert!(asked(&s.pages_due(now)).is_none(), "another channel");
        s.pages_changed("c1", "p");
        let due = s.pages_due(now);
        assert_eq!(asked(&due).unwrap().2, Some(PageAsk::Open("p".into())));
        answer(&mut s, &due, Ok(PageDone::Page(page(3, "news"))));
        assert_eq!(s.social.pages.open.as_ref().unwrap().body, "news");
        s.change_page();
        s.pages_changed("c1", "p");
        let (_, _, ask) = asked(&s.pages_due(now + AGAIN_MS)).unwrap();
        assert_eq!(ask, None, "only the list");
        assert!(s.social.pages.draft.is_some());
    }

    #[test]
    fn tasks_name_their_version_and_a_page_that_is_gone_closes() {
        let mut s = open();
        assert!(s.add_task("  ").is_empty() && s.change_task("?", TaskPart::Done(true)).is_empty());
        let due = s.change_task("t", TaskPart::Assignee(Some("u1".into())));
        let refused = PageRefused {
            words: "changed".into(),
            now: None,
            why: PageWhy::Other,
        };
        let PageAsk::ChangeTask { version, .. } = answer(&mut s, &due, Err(refused)) else {
            panic!()
        };
        assert_eq!(version, 4);
        assert_eq!(s.inbox.notice.as_deref(), Some("changed"));
        assert!(!s.may_remove_note(Some("u2")) && s.may_remove_note(Some("u1")));

        let due = s.add_task(" mop ");
        s.social.pages.clear_task = false;
        assert_eq!(
            answer(&mut s, &due, Ok(PageDone::Nothing)),
            PageAsk::AddTask("mop".into())
        );
        assert!(s.social.pages.clear_task);
        let due = s.show_page("p");
        let gone = PageRefused {
            words: "gone".into(),
            now: None,
            why: PageWhy::Other,
        };
        answer(&mut s, &due, Err(gone));
        assert!(s.social.pages.open.is_none());
    }

    #[test]
    fn an_earlier_version_is_changed_from_what_is_there_now() {
        let mut s = open();
        let due = s.show_page_versions();
        let all = vec![PageVersion {
            version: 1,
            title: "Old".into(),
            saved_at: 1,
        }];
        answer(&mut s, &due, Ok(PageDone::Versions(all)));
        let due = s.bring_page_back(1);
        let words = PageDone::Words {
            title: "Old".into(),
            text: "as it was".into(),
        };
        answer(&mut s, &due, Ok(words));
        assert_eq!(
            s.social.pages.fill,
            Some(["Old".into(), "as it was".into()])
        );
        let (_, _, ask) = asked(&s.save_page(["Old", "as it was"])).unwrap();
        assert!(matches!(
            ask,
            Some(PageAsk::Save {
                from: Some((_, 2)),
                ..
            })
        ));
    }

    fn unreached() -> PageRefused {
        PageRefused {
            words: "offline".into(),
            now: None,
            why: PageWhy::Unreached,
        }
    }

    #[test]
    fn without_a_connection_the_words_wait_as_they_are_at_last() {
        let mut s = open();
        s.change_page();
        let due = s.save_page(["Rules", "on a train"]);
        answer(&mut s, &due, Err(unreached()));
        assert!(s.social.pages.changing(), "not to be sent twice");
        assert_eq!(s.social.pages.refused.as_deref(), Some("offline"));
        s.page_written(["Rules", "on a train, later"]);
        s.social.interrupted();
        let due = s.pages_due(NOW + AGAIN_MS);
        let (_, _, ask) = asked(&due).unwrap();
        let Some(PageAsk::Save { text, from, .. }) = ask else {
            panic!("{ask:?}")
        };
        assert_eq!(text, "on a train, later");
        assert_eq!(from, Some(("p".into(), 2)));
        // The first try had arrived; only its answer was lost.
        let there = PageRefused {
            words: "x".into(),
            now: Some(page(3, "on a train, later")),
            why: PageWhy::Other,
        };
        answer(&mut s, &due, Err(there));
        assert!(s.social.pages.draft.is_none() && s.social.pages.theirs.is_none());
        assert_eq!(s.social.pages.dropped.as_deref(), Some("c1"));
    }

    #[test]
    fn a_save_that_was_on_its_way_when_the_connection_broke_is_sent_again() {
        let mut s = open();
        s.new_page("Plan");
        assert!(!s.save_page(["Plan", "x"]).is_empty());
        s.social.interrupted();
        let (_, _, ask) = asked(&s.pages_due(NOW + AGAIN_MS)).unwrap();
        assert!(matches!(ask, Some(PageAsk::Save { from: None, .. })));
    }

    #[test]
    fn what_is_typed_while_a_page_is_saved_goes_on_from_there() {
        let mut s = open();
        s.change_page();
        let due = s.save_page(["Rules", "one"]);
        s.page_written(["Rules", "one, two"]);
        answer(&mut s, &due, Ok(PageDone::Page(page(3, "one"))));
        assert!(s.social.pages.draft.is_some());
        let (_, _, ask) = asked(&s.save_page(["Rules", "one, two"])).unwrap();
        assert!(matches!(
            ask,
            Some(PageAsk::Save {
                from: Some((_, 3)),
                ..
            })
        ));
    }

    #[test]
    fn of_a_channel_that_is_closed_to_one_nothing_stays_but_the_own_words() {
        let mut s = open();
        s.new_page("Mine");
        s.pages_changed("c1", "p");
        let due = s.pages_due(NOW + AGAIN_MS);
        let (generation, _, ask) = asked(&due).unwrap();
        s.apply_social(Event::Pages {
            generation,
            ask,
            done: Ok(PageDone::Nothing),
            result: Err(PageRefused {
                words: "closed".into(),
                now: None,
                why: PageWhy::Closed,
            }),
        });
        let pages = &s.social.pages;
        assert!(pages.list.items.is_none() && pages.open.is_none() && pages.draft.is_some());
        assert!(!s.may_remove_note(Some("u1")));
    }

    #[test]
    fn a_page_that_was_being_written_comes_back_with_the_version_it_was_made_from() {
        let mut s = open();
        s.change_page();
        assert_eq!(s.page_to_keep(["Rules", "old"]), None, "as it was");
        let (channel, kept) = s.page_to_keep(["Rules", "half"]).unwrap();
        assert_eq!(
            (channel, kept.version, &kept.server_id[..]),
            ("c1", 2, "s1")
        );
        let drafts = crate::drafts::Drafts::in_memory("u1").unwrap();
        drafts.keep_page("c1", &kept, 1.0).unwrap();
        drafts.keep_page("c2", &kept, 1.0).unwrap();
        drafts.drop_pages_outside("another", &[]).unwrap();
        drafts.drop_pages_outside("s1", &["c1"]).unwrap();
        assert_eq!(drafts.page("c2").unwrap(), None);
        let back = drafts.page("c1").unwrap().unwrap();
        assert_eq!(back, kept);

        let mut s = open();
        assert!(s.social.pages.look_up, "looked for when the channel opens");
        s.resume_page(back);
        assert_eq!(s.social.pages.fill, Some(["Rules".into(), "half".into()]));
        s.leave_page(["Rules", "half"]);
        assert_eq!(
            s.social.pages.confirm,
            Some(Removal::Draft),
            "not as it was"
        );
        let (_, _, ask) = asked(&s.save_page(["Rules", "half"])).unwrap();
        assert!(matches!(
            ask,
            Some(PageAsk::Save {
                from: Some((_, 2)),
                ..
            })
        ));
    }

    #[test]
    fn title_and_day_of_a_task_are_changed_from_what_was_seen() {
        let mut s = open();
        s.edit_task(Some("t"));
        let due = s.change_task("t", TaskPart::Done(true));
        answer(&mut s, &due, Err(unreached()));
        let said = s.social.pages.refused.clone();
        assert_eq!(said.as_deref(), Some(i18n::t(Msg::PagesFailed)));
        s.edit_task(Some("t"));
        assert_eq!(
            s.social.pages.fill_task,
            Some(["sweep", ""].map(|x| Some(x.into())))
        );
        let due = s.change_task("t", TaskPart::Due(Some(NOW)));
        s.social.pages.fill_task = None;
        answer(&mut s, &due, Ok(PageDone::Nothing));
        assert!(matches!(s.social.pages.fill_task, Some([None, Some(_)])));
        assert!(s.save_task([" ", ""], NOW).is_empty());
        assert!(s.save_task(["sweep", "soon"], NOW).is_empty());
        assert!(
            s.social
                .pages
                .refused
                .as_ref()
                .unwrap()
                .contains("2027-01-15")
        );
        let due = s.save_task([" sweep it ", "2027-02-03"], NOW);
        assert!(s.save_task(["x", ""], NOW).is_empty(), "one at a time");
        let refused = PageRefused {
            words: "changed".into(),
            now: None,
            why: PageWhy::Other,
        };
        let PageAsk::ChangeTask { version, part, .. } = answer(&mut s, &due, Err(refused)) else {
            panic!()
        };
        let end = super::super::later::time("2027-02-03 23:59");
        let written = TaskPart::Written {
            title: "sweep it".into(),
            due_at: end,
        };
        assert_eq!((version, part), (4, written));
        assert!(
            s.social.pages.task.is_some(),
            "the words stay, to be corrected"
        );
        let due = s.save_task(["sweep it", ""], NOW);
        answer(&mut s, &due, Ok(PageDone::Nothing));
        assert!(s.social.pages.task.is_none());
    }

    #[test]
    fn links_are_the_names_in_double_brackets() {
        let text = "see [[Plan]] and [[ Plan ]], [[a\nb]], [[]], [[open, [[Two words]]";
        assert_eq!(links(text), ["Plan", "Two words"]);
    }
}
