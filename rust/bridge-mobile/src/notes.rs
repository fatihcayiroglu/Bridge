//! The pages and tasks of a channel on the phone (A7): the pages are read here and written in `page_edit.rs`,
//! together with whoever types in them; the tasks are added and ticked off. A task changed by somebody else in the
//! meantime is not changed over them: the list is read again and the phone shows it as it is now.

use bridge_net::{ChannelNotes, TASK_TITLE_MAX, TaskPart};

use crate::Trouble;
use crate::bridge::Bridge;

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PageHeadRow {
    pub id: String,
    pub title: String,
    pub updated: f64,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct TaskRow {
    pub id: String,
    pub title: String,
    pub done: bool,
    /// When it is due, in milliseconds.
    pub due: Option<f64>,
    /// It is this account's to do.
    pub mine: bool,
    /// The version the server gave; a change names it.
    pub version: u32,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct NotesView {
    pub pages: Vec<PageHeadRow>,
    /// Not yet done first, then the done ones.
    pub tasks: Vec<TaskRow>,
    /// Tasks can be added and ticked off here.
    pub may_write: bool,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PageView {
    pub title: String,
    pub text: String,
    pub updated: f64,
}

fn view(notes: ChannelNotes, me: &str) -> NotesView {
    let mut tasks: Vec<TaskRow> = notes
        .tasks
        .into_iter()
        .map(|t| TaskRow {
            mine: t.assignee_id.as_deref() == Some(me),
            id: t.id,
            title: t.title,
            done: t.done,
            due: t.due_at.map(|ms| ms as f64),
            version: t.version,
        })
        .collect();
    tasks.sort_by_key(|t| t.done);
    NotesView {
        pages: notes
            .pages
            .into_iter()
            .map(|p| PageHeadRow {
                id: p.id,
                title: p.title,
                updated: p.updated_at as f64,
            })
            .collect(),
        tasks,
        may_write: notes.may.write,
    }
}

/// A title as the server takes it: trimmed, not empty, not too long.
fn task_title(title: &str) -> Result<&str, Trouble> {
    let title = title.trim();
    if title.is_empty() {
        return Err(Trouble::Refused {
            code: "TASK_TITLE_NEEDED".into(),
        });
    }
    if title.chars().count() > TASK_TITLE_MAX {
        return Err(Trouble::TooLong);
    }
    Ok(title)
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    pub async fn notes(&self, channel_id: String) -> Result<NotesView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let notes = inner.heard(inner.api.channel_notes(&session, &channel_id).await)?;
        Ok(view(notes, &inner.me()))
    }

    pub async fn page_of(&self, channel_id: String, id: String) -> Result<PageView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let page = inner.heard(inner.api.page(&session, &channel_id, &id).await)?;
        Ok(PageView {
            title: page.title,
            text: page.body,
            updated: page.updated_at as f64,
        })
    }

    pub async fn add_task(&self, channel_id: String, title: String) -> Result<NotesView, Trouble> {
        let title = task_title(&title)?;
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.task_add(&session, &channel_id, title).await)?;
        self.notes(channel_id).await
    }

    /// Ticks a task off, or not. Where somebody else changed it meanwhile, nothing is changed over them and the list
    /// is as it is now.
    pub async fn tick_task(
        &self,
        channel_id: String,
        task: TaskRow,
        done: bool,
    ) -> Result<NotesView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let answer = inner
            .api
            .task_change(
                &session,
                &channel_id,
                &task.id,
                task.version,
                &TaskPart::Done(done),
            )
            .await;
        match answer {
            Err(bridge_net::ApiError::Http { status: 409, .. }) => {}
            other => inner.heard(other)?,
        }
        self.notes(channel_id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_net::{ChannelTask, MayWrite, PageHead};

    fn task(id: &str, done: bool, who: Option<&str>) -> ChannelTask {
        ChannelTask {
            id: id.into(),
            title: format!("{id} işi"),
            done,
            assignee_id: who.map(str::to_string),
            due_at: Some(1_000),
            version: 3,
            created_by: None,
        }
    }

    #[test]
    fn tasks_to_do_come_before_the_done_ones_and_one_s_own_are_known() {
        let notes = ChannelNotes {
            pages: vec![PageHead {
                id: "p1".into(),
                title: "Kurallar".into(),
                version: 1,
                updated_at: 5,
            }],
            tasks: vec![
                task("a", true, None),
                task("b", false, Some("me")),
                task("c", false, Some("you")),
            ],
            may: MayWrite {
                write: true,
                moderate: false,
            },
        };
        let shown = view(notes, "me");
        assert_eq!(
            shown
                .tasks
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>(),
            ["b", "c", "a"]
        );
        assert!(shown.tasks[0].mine && !shown.tasks[1].mine);
        assert_eq!(
            (shown.tasks[0].due, shown.tasks[0].version),
            (Some(1_000.0), 3)
        );
        assert_eq!(shown.pages[0].title, "Kurallar");
        assert!(shown.may_write);
    }

    #[test]
    fn a_task_title_is_trimmed_and_neither_empty_nor_too_long() {
        assert_eq!(task_title("  süt al  "), Ok("süt al"));
        assert!(matches!(task_title("   "), Err(Trouble::Refused { .. })));
        assert_eq!(
            task_title(&"ğ".repeat(TASK_TITLE_MAX + 1)),
            Err(Trouble::TooLong)
        );
    }
}
