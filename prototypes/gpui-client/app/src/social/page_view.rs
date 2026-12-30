//! The panel of a channel's pages and tasks.

use gpui::{AnyElement, Context, Focusable, FontWeight, IntoElement, div, prelude::*, px};

use bridge_net::{ChannelPage, ChannelTask, TaskPart};

use super::pages::{Removal, links};
use super::view::{GREY, RED, line, panel, row, state_of};
use crate::a11y;
use crate::i18n::{self, Msg, t};
use crate::press::Press;
use crate::theme;
use crate::ui::{ClientView, date_of, now_ms};

const DAY_MS: i64 = 86_400_000;
/// People offered for a task; who is there comes first.
const PEOPLE: usize = 40;

fn version(number: u32, at: i64) -> String {
    let words = [("version", &number.to_string()[..]), ("date", &date_of(at))];
    i18n::tf(Msg::PageVersion, &words)
}

/// Lines that begin with `#` are headings.
fn paragraphs(text: &str) -> Vec<gpui::Div> {
    // The ways to other pages stand below as buttons; here only their names.
    let mut text = text.to_string();
    for name in links(&text.clone()) {
        text = text.replace(&format!("[[{name}]]"), name);
    }
    let lines = text.lines().map(|line| {
        let heading = line.trim_start_matches('#');
        let depth = line.len() - heading.len();
        if (1..=3).contains(&depth) && heading.starts_with(' ') {
            div()
                .pt_2()
                .font_weight(FontWeight::SEMIBOLD)
                .child(heading.trim().to_string())
        } else {
            // An empty line keeps its height.
            div().min_h(px(8.)).child(line.to_string())
        }
    });
    lines.collect()
}

/// What is to be done with a page stays below it while it scrolls.
fn footed(view: gpui::Stateful<gpui::Div>, foot: Vec<AnyElement>) -> AnyElement {
    div()
        .size_full()
        .flex()
        .flex_col()
        .child(view.h_auto().flex_1().min_h_0())
        .child(
            div()
                .flex()
                .flex_none()
                .flex_col()
                .gap_1p5()
                .px_3()
                .py_2()
                .border_t_1()
                .border_color(theme::rgb(theme::LINE))
                .children(foot),
        )
        .into_any_element()
}

impl ClientView {
    fn page_texts(&self, cx: &Context<Self>) -> [String; 2] {
        (self.page_fields.each_ref()).map(|field| field.read(cx).text().to_string())
    }

    pub(crate) fn submit_page(&mut self, cx: &mut Context<Self>) {
        let [title, text] = self.page_texts(cx);
        self.act(|s| s.save_page([&title, &text]), cx);
        cx.notify();
    }

    pub(crate) fn leave_page(&mut self, cx: &mut Context<Self>) {
        let [title, text] = self.page_texts(cx);
        self.state.leave_page([&title, &text]);
        self.fill_now(cx);
    }

    /// What is being written stays on this computer until it is saved or thrown away.
    pub(crate) fn keep_page(&mut self, cx: &mut Context<Self>) {
        let [title, text] = self.page_texts(cx);
        self.state.page_written([&title, &text]);
        let kept = match (self.state.page_to_keep([&title, &text]), &self.drafts) {
            (Some((channel, page)), Some(drafts)) => drafts.keep_page(channel, &page, now_ms()),
            (None, Some(drafts)) => match (
                &self.state.social.pages.draft,
                &self.state.social.pages.channel,
            ) {
                // As it was again.
                (Some(_), Some(channel)) => drafts.drop_page(channel),
                _ => return,
            },
            _ => return,
        };
        if kept.is_err() {
            self.not_kept();
        }
    }

    pub(super) fn resume_page(&mut self, cx: &mut Context<Self>) {
        let channel = self.state.social.pages.channel.clone();
        let (Some(channel), Some(drafts)) = (channel, &self.drafts) else {
            return;
        };
        if let Ok(Some(page)) = drafts.page(&channel) {
            self.state.resume_page(page);
            self.fill_now(cx);
        }
    }

    /// Of channels that are gone, or no longer to be seen, nothing stays here.
    pub(crate) fn forget_pages(&self) {
        let Some(drafts) = &self.drafts else {
            return;
        };
        for (server, channels) in &self.state.channels {
            let live: Vec<&str> = channels.iter().map(|c| &c.id[..]).collect();
            let _ = drafts.drop_pages_outside(server, &live);
        }
    }

    pub(crate) fn save_task(&mut self, cx: &mut Context<Self>) {
        let [title, due] =
            (self.task_fields.each_ref()).map(|field| field.read(cx).text().to_string());
        self.act(|s| s.save_task([&title, &due], now_ms() as i64), cx);
        cx.notify();
    }

    pub(crate) fn submit_task(&mut self, cx: &mut Context<Self>) {
        let title = self.task_field.read(cx).text().to_string();
        self.act(|s| s.add_task(&title), cx);
        cx.notify();
    }

    pub(crate) fn pages_panel(&self, cx: &Context<Self>) -> AnyElement {
        let pages = &self.state.social.pages;
        let view = panel("pages-panel");
        if pages.draft.is_none() && self.state.channel_on_screen().is_none() {
            let only = line(t(Msg::OnlyInTextChannels), GREY);
            return view.child(only).into_any_element();
        }
        if pages.draft.is_some() {
            let (parts, foot) = self.page_writing(cx);
            let view = view.children(parts).child(self.page_caret_seen(cx));
            return footed(view, foot);
        }
        let tab = |key: &str, label, tasks: bool| {
            self.chip(
                key.into(),
                t(label),
                pages.tasks == tasks,
                cx,
                move |v, cx| {
                    v.state.social.pages.tasks = tasks;
                    v.state.ask_removal(None);
                    cx.notify();
                },
            )
        };
        let view = view.child(
            row()
                .child(tab("notes-pages", Msg::Pages, false))
                .child(tab("notes-tasks", Msg::Tasks, true)),
        );
        let notes = pages.list.items.as_ref();
        if pages.tasks {
            let tasks = notes.map_or(&[][..], |notes| &notes.tasks);
            let form = crate::forms::task(i18n::locale(), &self.state);
            view.children(form.map(|form| self.form_card(&form, None, cx)))
                .children(state_of(
                    &pages.list,
                    tasks.is_empty(),
                    Msg::PagesFailed,
                    Msg::NoTasks,
                ))
                .children(tasks.iter().map(|task| self.task_card(task, cx)))
                .into_any_element()
        } else if let Some(page) = &pages.open {
            let (card, foot) = self.page_card(page, cx);
            footed(view.child(card), foot)
        } else {
            let heads = notes.map_or(&[][..], |notes| &notes.pages);
            let writes = notes.is_some_and(|notes| notes.may.write);
            view.children(writes.then(|| {
                let new = self.small("page-new".into(), Msg::PageNew, "", cx, |v, cx| {
                    v.state.new_page("");
                    v.fill_now(cx);
                });
                row().child(new)
            }))
            .children(state_of(
                &pages.list,
                heads.is_empty(),
                Msg::PagesFailed,
                Msg::NoPages,
            ))
            .children(heads.iter().map(|head| {
                let id = head.id.clone();
                let about = date_of(head.updated_at);
                let look = crate::kit::card()
                    .child(
                        div()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(head.title.clone()),
                    )
                    .child(line(about.clone(), GREY));
                let press = Press::new(format!("page-{id}"), format!("{}, {about}", head.title));
                self.press(look, press, cx, move |v, _, cx| {
                    v.act(|s| s.show_page(&id), cx)
                })
            }))
            .into_any_element()
        }
    }

    /// The question before something is gone for good.
    fn removal(&self, name: &str, cx: &Context<Self>) -> gpui::Div {
        let draft = self.state.social.pages.confirm == Some(Removal::Draft);
        let (question, yes) = match draft {
            true => (Msg::PageDiscard, Msg::PageDiscardYes),
            false => (Msg::DeleteForGood, Msg::Delete),
        };
        row()
            .child(line(t(question), RED))
            .child(self.small("note-remove".into(), yes, name, cx, |v, cx| {
                v.act(|s| s.remove_note(), cx);
                v.fill_now(cx);
            }))
            .child(self.small(
                "note-keep".into(),
                Msg::ModerationCancel,
                name,
                cx,
                |v, cx| {
                    v.state.ask_removal(None);
                    cx.notify();
                },
            ))
    }

    /// The panel goes with the caret of a long page, but not while somebody only looks around.
    fn page_caret_seen(&self, cx: &Context<Self>) -> impl IntoElement + use<> {
        let (field, scroll) = (self.page_fields[1].clone(), a11y::scroller("pages-panel"));
        let (seen, me) = (self.page_caret.clone(), cx.entity_id());
        let look = move |window: &mut gpui::Window, cx: &mut gpui::App| {
            let field = field.read(cx);
            let at = field.cursor();
            // Also when the keyboard comes back to where it was.
            if !field.focus_handle(cx).is_focused(window) {
                seen.set(usize::MAX);
                return;
            }
            if seen.replace(at) == at {
                return;
            }
            let Some(layout) = field.layout() else {
                return;
            };
            let Some(caret) = layout.position_for_offset(at) else {
                return;
            };
            let by = a11y::way_to(caret.y, layout.line_height, scroll.bounds());
            if a11y::scroll_by(&scroll, by) {
                cx.defer(move |cx| cx.notify(me));
            }
        };
        gpui::canvas(|_, _, _| {}, move |_, _, window, cx| look(window, cx)).size_0()
    }

    /// And what stays below it, however long the page is.
    fn page_writing(&self, cx: &Context<Self>) -> (Vec<AnyElement>, Vec<AnyElement>) {
        let pages = &self.state.social.pages;
        let (mut parts, mut foot) = (vec![], vec![]);
        if let Some(theirs) = &pages.theirs {
            let words = crate::kit::card()
                .child(crate::kit::strong(format!(
                    "{}: {}",
                    t(Msg::PageTheirs),
                    theirs.title
                )))
                .children(paragraphs(&theirs.body));
            let take = self.small(
                "page-take".into(),
                Msg::PageTake,
                &theirs.title,
                cx,
                |v, cx| {
                    v.state.take_their_page();
                    v.fill_now(cx);
                },
            );
            parts.push(words.child(row().child(take)).into_any_element());
        }
        if let Some(mut form) = crate::forms::page(i18n::locale(), &self.state) {
            let (why, buttons) = (form.error.take(), std::mem::take(&mut form.buttons));
            foot.extend(why.map(|why| line(format!("✗ {why}"), RED).into_any_element()));
            if pages.confirm == Some(Removal::Draft) {
                foot.push(self.removal("", cx).into_any_element());
            }
            foot.push(
                div()
                    .text_size(crate::kit::text(crate::kit::NOTE))
                    .child(self.form_buttons(&form, &buttons, cx))
                    .into_any_element(),
            );
            parts.push(self.form_card(&form, None, cx));
        }
        (parts, foot)
    }

    fn page_card(&self, page: &ChannelPage, cx: &Context<Self>) -> (AnyElement, Vec<AnyElement>) {
        let pages = &self.state.social.pages;
        let writes = pages
            .list
            .items
            .as_ref()
            .is_some_and(|notes| notes.may.write);
        let button = |key: &str, label, run: fn(&mut Self, &mut Context<Self>)| {
            self.small(format!("page-{key}"), label, &page.title, cx, run)
        };
        let mut actions = row();
        if page.version > 1 {
            actions = actions.child(button("versions", Msg::PageVersions, |v, cx| {
                v.act(|s| s.show_page_versions(), cx)
            }));
        }
        if writes {
            actions = actions.child(button("edit", Msg::Edit, |v, cx| {
                v.state.change_page();
                v.fill_now(cx);
            }));
        }
        let removing = pages.confirm == Some(Removal::Page(page.id.clone()));
        if self.state.may_remove_note(page.created_by.as_deref()) && !removing {
            actions = actions.child(button("delete", Msg::Delete, |v, cx| {
                let id = v
                    .state
                    .social
                    .pages
                    .open
                    .as_ref()
                    .map(|page| page.id.clone());
                v.state.ask_removal(id.map(Removal::Page));
                cx.notify();
            }));
        }
        let ways = links(&page.body).into_iter().filter_map(|title| {
            let there = pages.page_called(title).map(|head| head.id.clone());
            // Only who may write can begin a page that is not there.
            if there.is_none() && !writes {
                return None;
            }
            let label = match there {
                Some(_) => title.to_string(),
                None => format!("+ {title}"),
            };
            let title = title.to_string();
            Some(self.chip(
                format!("page-to-{title}"),
                &label,
                false,
                cx,
                move |v, cx| match &there {
                    Some(id) => v.act(|s| s.show_page(id), cx),
                    None => {
                        v.state.new_page(&title);
                        v.fill_now(cx);
                    }
                },
            ))
        });
        let ways: Vec<AnyElement> = ways.collect();
        let earlier = pages.versions.iter().flatten().map(|one| {
            let (number, words) = (one.version, version(one.version, one.saved_at));
            let about = format!("{} · {words}", one.title);
            let key = format!("page-version-{number}");
            let bring = writes.then(|| {
                self.small(key, Msg::PageBringBack, &about, cx, move |v, cx| {
                    v.act(|s| s.bring_page_back(number), cx)
                })
            });
            row().child(line(about.clone(), GREY)).children(bring)
        });
        let card = crate::kit::card()
            .child(row().child(button("back", Msg::TwoFactorBack, |v, cx| {
                v.state.close_page();
                cx.notify();
            })))
            .child(
                div()
                    .min_w_0()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_size(crate::kit::text(crate::kit::BODY))
                    .child(page.title.clone()),
            )
            .child(line(version(page.version, page.updated_at), GREY))
            .children(paragraphs(&page.body))
            .children((!ways.is_empty()).then(|| row().children(ways)))
            .children(earlier)
            .into_any_element();
        let ask = removing.then(|| self.removal(&page.title, cx).into_any_element());
        let foot = ask.into_iter().chain([actions.into_any_element()]);
        (card, foot.collect())
    }

    fn person_of_task(&self, id: &str) -> String {
        let member = self.state.social.members.all().iter().find(|m| m.id == id);
        let name = member.map(|m| m.name.clone());
        let name = name.or_else(|| self.state.inbox.names.get(id).cloned());
        name.unwrap_or_else(|| t(Msg::SomebodyGone).into())
    }

    fn task_card(&self, task: &ChannelTask, cx: &Context<Self>) -> AnyElement {
        let pages = &self.state.social.pages;
        let writes = pages
            .list
            .items
            .as_ref()
            .is_some_and(|notes| notes.may.write);
        let late = !task.done && task.due_at.is_some_and(|at| at < now_ms() as i64);
        let mut about: Vec<String> = vec![];
        about.extend(task.assignee_id.as_ref().map(|id| self.person_of_task(id)));
        about.extend(
            task.due_at
                .map(|at| format!("{}: {}", t(Msg::DueDate), date_of(at))),
        );
        let about = about.join(" · ");
        let sign = if task.done { "☑" } else { "☐" };
        let look = div()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .when(task.done, |d| d.line_through().text_color(theme::rgb(GREY)))
                    .child(format!("{sign} {}", task.title)),
            )
            .children(
                (!about.is_empty()).then(|| line(about.clone(), if late { RED } else { GREY })),
            );
        let title = if writes {
            let (id, done) = (task.id.clone(), !task.done);
            let said = format!("{}, {about}", task.title);
            let said = said.trim_end_matches(", ");
            let press = Press::new(format!("task-{id}"), said).on(task.done);
            self.press(look, press, cx, move |v, _, cx| {
                v.act(|s| s.change_task(&id, TaskPart::Done(done)), cx)
            })
            .into_any_element()
        } else {
            look.into_any_element()
        };
        let chosen = (pages.task.as_ref()).is_some_and(|edit| edit.id == task.id);
        let mut actions = row();
        if writes {
            let id = task.id.clone();
            let key = format!("task-more-{id}");
            let more = self.small(key, Msg::Edit, &task.title, cx, move |v, cx| {
                let open = v.state.social.pages.task.as_ref();
                let other = open.is_none_or(|edit| edit.id != id);
                v.state.edit_task(other.then_some(&id[..]));
                v.fill_now(cx);
            });
            actions = actions.child(more);
        }
        let removing = pages.confirm == Some(Removal::Task(task.id.clone()));
        if self.state.may_remove_note(task.created_by.as_deref()) && !removing {
            let id = task.id.clone();
            let key = format!("task-delete-{id}");
            let delete = self.small(key, Msg::Delete, &task.title, cx, move |v, cx| {
                v.state.ask_removal(Some(Removal::Task(id.clone())));
                cx.notify();
            });
            actions = actions.child(delete);
        }
        crate::kit::card()
            .child(title)
            .child(actions)
            .children(removing.then(|| self.removal(&task.title, cx)))
            .children((chosen && writes).then(|| self.task_choices(task, cx)))
            .into_any_element()
    }

    /// For whom it is, and until when.
    fn task_choices(&self, task: &ChannelTask, cx: &Context<Self>) -> gpui::Div {
        let choice = |key: String, label: &str, about, on, part: TaskPart| {
            let id = task.id.clone();
            self.chip_about(key, label, t(about), on, cx, move |v, cx| {
                let part = part.clone();
                v.act(|s| s.change_task(&id, part), cx)
            })
        };
        let nobody = (None, t(Msg::DmNobody).to_string());
        let people = self.state.social.members.found("").into_iter().take(PEOPLE);
        let people = people.map(|m| (Some(m.id.clone()), m.name.clone()));
        let people = [nobody].into_iter().chain(people).map(|(who, name)| {
            let key = format!("task-who-{}", who.as_deref().unwrap_or(""));
            let on = task.assignee_id == who;
            choice(key, &name, Msg::TaskWho, on, TaskPart::Assignee(who))
        });
        let days = [
            (0, Msg::PollNoEnd),
            (1, Msg::OneDay),
            (3, Msg::ThreeDays),
            (7, Msg::SevenDays),
        ];
        let days = days.map(|(days, label)| {
            let at = (days > 0).then(|| now_ms() as i64 + days * DAY_MS);
            let on = days == 0 && task.due_at.is_none();
            choice(
                format!("task-due-{days}"),
                t(label),
                Msg::DueDate,
                on,
                TaskPart::Due(at),
            )
        });
        let form = crate::forms::task_edit(i18n::locale(), &self.state);
        div()
            .flex()
            .flex_col()
            .gap_1()
            .children(form.map(|form| self.form_card(&form, None, cx)))
            .child(line(t(Msg::TaskWho), GREY))
            .child(row().children(people))
            .child(line(t(Msg::DueDate), GREY))
            .child(row().children(days))
    }
}
