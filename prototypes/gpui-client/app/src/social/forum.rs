//! Forum channels: a list of posts instead of messages. An opened post is a thread and uses the
//! thread pane. The list is read again when the server says that it changed.

use bridge_net::{
    ForumPosts, ForumQuery, ForumSort, NewPost, POST_TAG_LEN, POST_TAGS_MAX, PostFlag, Thread,
};

use super::{Cmd, Listing, s};
use crate::i18n::Msg;
use crate::messaging::{self, ComposerTarget, ThreadPane};
use crate::state::{AppState, Command};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ForumChange {
    Create(NewPost),
    Flag {
        thread_id: String,
        flag: PostFlag,
        on: bool,
    },
    Edit {
        thread_id: String,
        title: String,
        tags: Vec<String>,
    },
    Delete(String),
}

#[derive(Debug, Default)]
pub struct Forum {
    channel: Option<String>,
    pub posts: Listing<ForumPosts>,
    pub query: ForumQuery,
    /// The tags of the list before one was chosen.
    pub tags: Vec<String>,
    /// What is shown may be out of date: read it again as soon as no answer is waited for.
    stale: bool,
    /// The form for a new post is open.
    pub writing: bool,
    /// The form is about this post, which is there already.
    pub editing: Option<String>,
    /// What is written in the form is on its way.
    saving: bool,
    /// Whether to delete this post is asked.
    pub asking: Option<String>,
    /// Title, nothing, and tags of the post being changed.
    pub(crate) fill: Option<[String; 3]>,
    /// Why the post was not created.
    pub refused: Option<String>,
    /// The fields belong to another forum, or were used.
    pub(crate) clear_fields: bool,
}

impl Forum {
    pub(super) fn interrupted(&mut self) {
        self.posts.changing = false;
        self.saving = false;
        self.posts.loading = false;
        self.stale = true;
    }

    /// An answer or a change is waited for.
    pub fn changing(&self) -> bool {
        self.posts.changing
    }
}

/// `a, b, a` → `a`, `b`; at most as many and as long as the server keeps.
fn tags(text: &str) -> Vec<String> {
    let mut tags: Vec<String> = vec![];
    for tag in text.split(',') {
        let tag: String = tag.trim().chars().take(POST_TAG_LEN).collect();
        if !tag.is_empty() && !tags.contains(&tag) && tags.len() < POST_TAGS_MAX {
            tags.push(tag);
        }
    }
    tags
}

impl AppState {
    /// The open channel, when it is a forum.
    pub fn forum_channel(&self) -> Option<&str> {
        let open = self.channel_on_screen()?;
        self.channel(open).filter(|c| c.is_forum()).map(|_| open)
    }

    pub(super) fn forum_due(&mut self) -> Vec<Command> {
        let mut commands = self.leave_post();
        commands.extend(self.posts_due());
        commands
    }

    /// The composer writes to the open post: it must not do so from another place.
    fn leave_post(&mut self) -> Vec<Command> {
        let Some(pane) = &self.inbox.thread else {
            return vec![];
        };
        let away = self.inbox.selected.is_some()
            || self.selected_channel.as_deref() != Some(pane.channel_id.as_str());
        let forum = self.channel(&pane.channel_id).is_some_and(|c| c.is_forum());
        if away && forum {
            return self.close_thread();
        }
        vec![]
    }

    fn posts_due(&mut self) -> Vec<Command> {
        let Some(channel) = self.forum_channel().map(str::to_string) else {
            // Nobody tells of changes in a channel that is not open.
            self.social.forum.stale = true;
            return vec![];
        };
        let forum = &mut self.social.forum;
        if forum.channel.as_ref() != Some(&channel) {
            *forum = Forum {
                channel: Some(channel),
                stale: true,
                clear_fields: true,
                ..Forum::default()
            };
        }
        if !forum.stale || forum.posts.loading {
            return vec![];
        }
        self.read_forum(None)
    }

    fn read_forum(&mut self, change: Option<ForumChange>) -> Vec<Command> {
        let generation = self.social.next();
        let forum = &mut self.social.forum;
        let Some(channel_id) = forum.channel.clone() else {
            return vec![];
        };
        if !forum.posts.ask(generation, change.is_some()) {
            return vec![];
        }
        forum.stale = false;
        s(Cmd::Forum {
            generation,
            channel_id,
            query: forum.query.clone(),
            change,
        })
    }

    fn requery(&mut self, change: impl FnOnce(&mut ForumQuery)) -> Vec<Command> {
        let forum = &mut self.social.forum;
        let before = forum.query.clone();
        change(&mut forum.query);
        if forum.query == before {
            return vec![];
        }
        // While a change is on its way this waits for its answer.
        forum.stale = true;
        self.read_forum(None)
    }

    pub fn sort_forum(&mut self, sort: ForumSort) -> Vec<Command> {
        self.requery(|q| q.sort = sort)
    }

    /// Only posts with this tag; an empty one shows all.
    pub fn filter_forum(&mut self, tag: &str) -> Vec<Command> {
        self.requery(|q| q.tag = tag.into())
    }

    pub fn search_forum(&mut self, text: &str) -> Vec<Command> {
        self.requery(|q| q.search = text.trim().into())
    }

    pub fn write_post(&mut self, writing: bool) {
        let forum = &mut self.social.forum;
        forum.writing = writing;
        forum.clear_fields |= forum.editing.take().is_some();
        (forum.refused, forum.asking, forum.fill) = (None, None, None);
    }

    fn post(&self, thread_id: &str) -> Option<&Thread> {
        let posts = self.social.forum.posts.items.as_ref()?;
        posts.posts.iter().find(|post| post.id == thread_id)
    }

    pub fn may_edit_post(&self, post: &Thread) -> bool {
        let own = post.created_by.is_some() && post.created_by.as_deref() == self.me_id();
        own || self.manages_posts()
    }

    fn manages_posts(&self) -> bool {
        let posts = self.social.forum.posts.items.as_ref();
        posts.is_some_and(|posts| posts.can_manage)
    }

    pub fn edit_post(&mut self, thread_id: &str) {
        let post = self.post(thread_id).filter(|post| self.may_edit_post(post));
        let Some(texts) = post.map(|p| [p.name.clone(), String::new(), p.tags.join(", ")]) else {
            return;
        };
        self.write_post(true);
        let forum = &mut self.social.forum;
        (forum.editing, forum.fill) = (Some(thread_id.into()), Some(texts));
    }

    /// The first press only asks.
    pub fn delete_post(&mut self, thread_id: &str) -> Vec<Command> {
        if !self.manages_posts() || self.social.forum.changing() {
            return vec![];
        }
        let asking = &mut self.social.forum.asking;
        if asking.as_deref() != Some(thread_id) {
            *asking = Some(thread_id.into());
            return vec![];
        }
        *asking = None;
        self.read_forum(Some(ForumChange::Delete(thread_id.into())))
    }

    pub fn create_post(&mut self, title: &str, text: &str, tag_text: &str) -> Vec<Command> {
        let title = title.trim();
        if self.forum_channel().is_none() || self.social.forum.changing() {
            return vec![];
        }
        if title.is_empty() {
            self.social.forum.refused = Some(crate::i18n::t(Msg::ForumTitleNeeded).into());
            return vec![];
        }
        let forum = &mut self.social.forum;
        (forum.refused, forum.saving) = (None, true);
        if let Some(thread_id) = forum.editing.clone() {
            return self.read_forum(Some(ForumChange::Edit {
                thread_id,
                title: title.into(),
                tags: tags(tag_text),
            }));
        }
        self.read_forum(Some(ForumChange::Create(NewPost {
            title: title.into(),
            text: text.trim().into(),
            tags: tags(tag_text),
        })))
    }

    pub fn flag_post(&mut self, thread_id: &str, flag: PostFlag, on: bool) -> Vec<Command> {
        self.read_forum(Some(ForumChange::Flag {
            thread_id: thread_id.into(),
            flag,
            on,
        }))
    }

    /// Open a post in the thread pane. The composer writes there: a forum has no messages.
    pub fn open_post(&mut self, thread_id: &str) -> Vec<Command> {
        let Some(channel_id) = self.forum_channel().map(str::to_string) else {
            return vec![];
        };
        let mut commands = self.close_thread();
        self.inbox.thread = Some(ThreadPane {
            root_id: thread_id.into(),
            channel_id,
            ..ThreadPane::default()
        });
        self.inbox.target = ComposerTarget::Thread;
        commands.push(Command::Messaging(messaging::Cmd::OpenPost {
            thread_id: thread_id.into(),
        }));
        commands
    }

    /// Posts were created, changed or deleted by somebody.
    pub(crate) fn forum_changed(&mut self, deleted: Option<&str>) -> Vec<Command> {
        self.social.forum.stale = true;
        let open = self.inbox.thread.as_ref();
        if deleted.is_some() && open.is_some_and(|p| Some(p.root_id.as_str()) == deleted) {
            self.say(Msg::ForumPostDeleted);
            return self.close_thread();
        }
        vec![]
    }

    /// A reply arrived in the open post.
    pub(crate) fn count_reply(&mut self, thread_id: &str) {
        let posts = self.social.forum.posts.items.as_mut();
        let mut posts = posts.into_iter().flat_map(|l| &mut l.posts);
        if let Some(post) = posts.find(|p| p.id == thread_id) {
            post.message_count += 1;
        }
    }

    pub(super) fn apply_forum(
        &mut self,
        generation: u64,
        created: Option<Thread>,
        refused: Option<String>,
        result: Result<ForumPosts, String>,
    ) -> Vec<Command> {
        let forum = &mut self.social.forum;
        if !forum.posts.answer(generation, result) {
            return vec![];
        }
        if let (Some(list), "") = (&forum.posts.items, forum.query.tag.as_str()) {
            let mut tags: Vec<_> = list.posts.iter().flat_map(|p| p.tags.clone()).collect();
            tags.sort();
            tags.dedup();
            forum.tags = tags;
        }
        let saved = std::mem::take(&mut forum.saving);
        if let Some(why) = refused {
            if saved && forum.writing {
                forum.refused = Some(why);
            } else {
                self.say(Msg::ActionFailed);
            }
            return vec![];
        }
        let Some(created) = created else {
            if saved {
                self.write_post(false);
            }
            return vec![];
        };
        forum.writing = false;
        forum.clear_fields = true;
        self.open_post(&created.id)
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::social::Event;
    use crate::state::{ConnState, NetEvent};

    fn post(id: &str, tags: &[&str]) -> Thread {
        let post = json!({"_id": id, "channelId": "f1", "serverId": "s1", "name": id,
            "tags": tags, "parentMessageId": null, "messageCount": 1});
        serde_json::from_value(post).unwrap()
    }

    fn list(ids: &[&str]) -> ForumPosts {
        ForumPosts {
            posts: ids.iter().map(|id| post(id, &["b", "a"])).collect(),
            can_manage: true,
        }
    }

    /// The forum `f1` is open next to the text channel `c1`, and its posts are asked for.
    fn open() -> (AppState, u64) {
        let mut s = AppState::default();
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u1"})).unwrap());
        s.conn = Some(ConnState::Online);
        s.servers = vec![serde_json::from_value(json!({"_id": "s1", "name": "s"})).unwrap()];
        let channel = |id: &str, kind: &str| {
            serde_json::from_value(json!({"_id": id, "name": id, "type": kind})).unwrap()
        };
        let channels = vec![
            channel("c1", "text"),
            channel("f1", "forum"),
            channel("f2", "forum"),
        ];
        s.channels.insert("s1".into(), channels);
        s.selected_server = Some("s1".into());
        s.selected_channel = Some("f1".into());
        let due = s.social_due();
        let (generation, channel, _, change) = asked(&due).expect("the posts are asked for");
        assert_eq!((channel.as_str(), change), ("f1", None));
        (s, generation)
    }

    type Asked = (u64, String, ForumQuery, Option<ForumChange>);
    fn asked(commands: &[Command]) -> Option<Asked> {
        commands.iter().find_map(|c| match c {
            Command::Social(Cmd::Forum {
                generation,
                channel_id,
                query,
                change,
            }) => Some((
                *generation,
                channel_id.clone(),
                query.clone(),
                change.clone(),
            )),
            _ => None,
        })
    }

    fn answer(s: &mut AppState, generation: u64, ids: &[&str]) -> Vec<Command> {
        s.apply_social(Event::Forum {
            generation,
            created: None,
            refused: None,
            result: Ok(list(ids)),
        })
    }

    fn shown(s: &AppState) -> Vec<&str> {
        let list = s.social.forum.posts.items.as_ref();
        list.map_or(vec![], |l| l.posts.iter().map(|p| p.id.as_str()).collect())
    }

    #[test]
    fn many_changes_while_reading_are_one_more_reading() {
        let (mut s, first) = open();
        assert!(asked(&s.social_due()).is_none(), "asked already");
        for _ in 0..3 {
            s.forum_changed(None);
            assert!(asked(&s.social_due()).is_none(), "an answer is waited for");
        }
        answer(&mut s, first, &["t1"]);
        assert_eq!(shown(&s), ["t1"]);
        assert_eq!(s.social.forum.tags, ["a", "b"]);
        let (second, ..) = asked(&s.social_due()).expect("once more");
        answer(&mut s, second, &["t2", "t1"]);
        assert_eq!(shown(&s), ["t2", "t1"]);
        assert!(asked(&s.social_due()).is_none());
    }

    #[test]
    fn a_failed_reading_is_not_repeated_until_something_changes() {
        let (mut s, first) = open();
        s.apply_social(Event::Forum {
            generation: first,
            created: None,
            refused: None,
            result: Err("503".into()),
        });
        assert_eq!(s.social.forum.posts.error.as_deref(), Some("503"));
        assert!(asked(&s.social_due()).is_none());
        s.social.interrupted();
        assert!(asked(&s.social_due()).is_some(), "after a new connection");
    }

    #[test]
    fn a_forum_is_read_again_when_it_is_opened_again() {
        let (mut s, first) = open();
        answer(&mut s, first, &["t1"]);
        s.social.forum.writing = true;
        s.selected_channel = Some("c1".into());
        assert!(asked(&s.social_due()).is_none());
        s.selected_channel = Some("f1".into());
        assert!(asked(&s.social_due()).is_some());
        assert_eq!(shown(&s), ["t1"], "the last list stays meanwhile");
        s.selected_channel = Some("f2".into());
        let (_, channel, ..) = asked(&s.social_due()).unwrap();
        assert_eq!(channel, "f2");
        assert!(shown(&s).is_empty() && !s.social.forum.writing);
    }

    #[test]
    fn the_answer_to_an_older_question_is_dropped() {
        let (mut s, first) = open();
        let (second, _, query, _) = asked(&s.filter_forum("a")).unwrap();
        assert_eq!(query.tag, "a");
        assert!(s.filter_forum("a").is_empty(), "nothing new");
        answer(&mut s, second, &["t2"]);
        answer(&mut s, first, &["t1", "t2"]);
        assert_eq!(shown(&s), ["t2"]);
        assert!(s.social.forum.tags.is_empty(), "not from a filtered list");
    }

    #[test]
    fn a_post_is_changed_by_its_author_and_deleted_by_who_manages() {
        let (mut s, first) = open();
        let mut mine = list(&["t1", "t2"]);
        mine.can_manage = false;
        mine.posts[0].created_by = Some("u1".into());
        let answer = |s: &mut AppState, generation, refused, result| {
            s.apply_social(Event::Forum {
                generation,
                created: None,
                refused,
                result: Ok(result),
            })
        };
        answer(&mut s, first, None, mine.clone());
        s.edit_post("t2");
        assert!(!s.social.forum.writing, "somebody else's");
        s.edit_post("t1");
        let filled = s.social.forum.fill.take().unwrap();
        assert_eq!(filled, ["t1", "", "b, a"]);
        let (generation, _, _, change) = asked(&s.create_post("Yeni", "", "c")).unwrap();
        let title = "Yeni".to_string();
        let edit = ForumChange::Edit {
            thread_id: "t1".into(),
            title,
            tags: vec!["c".into()],
        };
        assert_eq!(change, Some(edit));
        answer(&mut s, generation, Some("olmaz".into()), mine.clone());
        assert_eq!(s.social.forum.refused.as_deref(), Some("olmaz"));
        let (generation, ..) = asked(&s.create_post("Yeni", "", "c")).unwrap();
        answer(&mut s, generation, None, mine);
        let forum = &s.social.forum;
        assert!(!forum.writing && forum.editing.is_none() && forum.clear_fields);

        assert!(s.delete_post("t1").is_empty() && s.social.forum.asking.is_none());
        let (generation, ..) = asked(&s.sort_forum(ForumSort::New)).unwrap();
        answer(&mut s, generation, None, list(&["t1", "t2"]));
        assert!(s.delete_post("t2").is_empty(), "asked first");
        assert!(s.delete_post("t1").is_empty(), "about another one");
        let (.., change) = asked(&s.delete_post("t1")).unwrap();
        assert_eq!(change, Some(ForumChange::Delete("t1".into())));
    }

    #[test]
    fn a_new_post_is_created_once_and_opens() {
        let (mut s, first) = open();
        answer(&mut s, first, &[]);
        s.write_post(true);
        assert!(s.create_post("  ", "x", "").is_empty());
        assert!(s.social.forum.refused.is_some(), "a title is needed");
        let commands = s.create_post(" Merhaba ", " ilk ", "a, b,a,, c,d,e,f");
        let (change, _, _, made) = asked(&commands).unwrap();
        let Some(ForumChange::Create(new)) = made else {
            panic!("{made:?}")
        };
        assert_eq!((new.title.as_str(), new.text.as_str()), ("Merhaba", "ilk"));
        assert_eq!(new.tags, ["a", "b", "c", "d", "e"]);
        assert!(s.create_post("again", "", "").is_empty(), "on its way");
        assert!(
            s.sort_forum(ForumSort::Top).is_empty(),
            "nor may a reading overtake it"
        );

        let opened = s.apply_social(Event::Forum {
            generation: change,
            created: Some(post("t9", &[])),
            refused: None,
            result: Ok(list(&["t9"])),
        });
        let open = Command::Messaging(messaging::Cmd::OpenPost {
            thread_id: "t9".into(),
        });
        assert_eq!(opened, [open]);
        assert!(!s.social.forum.writing && s.social.forum.clear_fields);
        let (_, _, query, _) = asked(&s.social_due()).expect("now the new order");
        assert_eq!(query.sort, ForumSort::Top);
    }

    #[test]
    fn a_refused_post_stays_in_the_form() {
        let (mut s, first) = open();
        answer(&mut s, first, &[]);
        s.social.forum.clear_fields = false;
        s.write_post(true);
        let (generation, ..) = asked(&s.create_post("t", "", "")).unwrap();
        s.apply_social(Event::Forum {
            generation,
            created: None,
            refused: Some("429".into()),
            result: Ok(list(&[])),
        });
        let forum = &s.social.forum;
        assert_eq!(forum.refused.as_deref(), Some("429"));
        assert!(forum.writing && !forum.clear_fields);
    }

    #[test]
    fn a_forum_takes_text_only_for_an_open_post() {
        let (mut s, first) = open();
        answer(&mut s, first, &["t1"]);
        assert!(s.submit("merhaba", 1.0).is_empty());
        assert!(s.attach_file("a.png", vec![1], 1.0).is_empty());
        assert!(s.logs.is_empty() && s.inbox.notice.is_some());

        s.open_post("t1");
        assert!(
            s.submit("too early", 1.0).is_empty(),
            "the post is not open yet"
        );
        let other = messaging::Event::ThreadOpened(post("t2", &[]));
        let left = s.apply(NetEvent::Messaging(other));
        assert_eq!(left.len(), 1, "another post that was asked for before");
        s.apply(NetEvent::Messaging(messaging::Event::ThreadOpened(post(
            "t1",
            &[],
        ))));
        let sent = s.submit("merhaba", 1.0);
        assert!(matches!(&sent[..],
            [Command::Messaging(messaging::Cmd::ThreadReply { thread_id, .. })] if thread_id == "t1"));
    }

    #[test]
    fn an_open_post_closes_when_its_forum_is_left() {
        let (mut s, first) = open();
        answer(&mut s, first, &["t1"]);
        s.open_post("t1");
        s.social_due();
        assert!(s.inbox.thread.is_some());
        s.select_channel("c1");
        s.social_due();
        assert!(s.inbox.thread.is_none());
        assert_eq!(s.inbox.target, ComposerTarget::Main);
        let sent = s.submit("merhaba", 1.0);
        assert!(matches!(&sent[..], [Command::Send { channel_id, .. }] if channel_id == "c1"));
    }

    #[test]
    fn a_deleted_post_closes() {
        let (mut s, first) = open();
        answer(&mut s, first, &["t1"]);
        s.open_post("t1");
        s.forum_changed(Some("t2"));
        assert!(s.inbox.thread.is_some());
        s.forum_changed(Some("t1"));
        assert!(s.inbox.thread.is_none());
        assert_eq!(s.inbox.target, ComposerTarget::Main);
    }
}
