//! Notes, pages and tasks in every theme and language, in narrow windows and with as much as fits in
//! them. The language belongs to the whole process, so this is a program of its own with one test.

use bridge_gpui_client::{
    a11y,
    backend::{BackendPeer, link},
    i18n::{self, Locale, Msg},
    social::{Cmd as SocialCmd, Event as SocialEvent, PageAsk, PageDone},
    spawn_event_pump,
    state::{Command, ConnState, NetEvent, Panel},
    theme::Theme,
    ui::{self, ClientView},
};
use bridge_net::{Channel, ChannelNotes, ChannelPage, PAGE_TEXT_MAX, Server, User};
use gpui::{
    Entity, Focusable, TestAppContext, VisualTestContext,
    accessibility::accesskit::{Action, ActionRequest, Node, NodeId, Role, TreeId},
    px, size,
};
use serde_json::json;

#[path = "support/access.rs"]
mod access_test;
use access_test::{channels_reply, servers_reply};

struct Harness<'a> {
    view: Entity<ClientView>,
    peer: BackendPeer,
    cx: &'a mut VisualTestContext,
}

impl Harness<'_> {
    fn feed(&mut self, ev: NetEvent) {
        self.peer.events.send(ev).unwrap();
        self.cx.run_until_parked();
    }

    fn drain(&mut self) -> Vec<Command> {
        std::iter::from_fn(|| self.peer.commands.try_recv().ok()).collect()
    }

    fn nodes(&mut self) -> (Vec<(NodeId, Node)>, NodeId) {
        let view = self.view.clone();
        let tree = (self.cx).update(|w, cx| a11y::build_tree(view.read(cx), w, cx));
        (tree.nodes, tree.focus)
    }

    fn find(&mut self, role: Role, label: &str) -> Option<(NodeId, Node)> {
        let (nodes, _) = self.nodes();
        let is = |n: &Node| n.role() == role && n.label() == Some(label);
        nodes.into_iter().find(|(_, n)| is(n))
    }

    fn ask(&mut self, id: NodeId, action: Action) {
        let request = ActionRequest {
            action,
            target_tree: TreeId::ROOT,
            target_node: id,
            data: None,
        };
        let view = self.view.clone();
        (self.cx).update(|w, cx| view.update(cx, |v, cx| v.handle_a11y(request, w, cx)));
        self.cx.run_until_parked();
    }

    fn press(&mut self, label: &str) {
        let found = self.find(Role::Button, label);
        let (id, _) = found.unwrap_or_else(|| panic!("no button {label:?}"));
        self.ask(id, Action::Click);
    }

    /// Answers what the panel asked for.
    fn answer(&mut self, done: PageDone, notes: &ChannelNotes) -> Option<PageAsk> {
        let sent = self.drain();
        let mut asked = sent.into_iter().filter_map(|c| match c {
            Command::Social(SocialCmd::Pages {
                generation, ask, ..
            }) => Some((generation, ask)),
            _ => None,
        });
        let (generation, ask) = asked.next().expect("something is asked for");
        self.feed(NetEvent::Social(SocialEvent::Pages {
            generation,
            ask: ask.clone(),
            done: Ok(done),
            result: Ok(notes.clone()),
        }));
        ask
    }

    fn resize(&mut self, w: f32, h: f32) {
        self.cx.simulate_resize(size(px(w), px(h)));
        self.cx.run_until_parked();
    }

    /// Whether the whole button can be seen, and with it pressed.
    fn seen(&mut self, label: &str) -> bool {
        let Some((_, node)) = self.find(Role::Button, label) else {
            return false;
        };
        let (b, (w, h)) = (node.bounds().unwrap(), self.window());
        b.y0 >= 0. && b.y1 <= h && b.x0 >= 0. && b.x1 <= w && b.y1 > b.y0
    }

    fn window(&mut self) -> (f64, f64) {
        self.cx.update(|w, _| {
            let (size, scale) = (w.viewport_size(), f64::from(w.scale_factor()));
            let long = |p: gpui::Pixels| f64::from(f32::from(p)) * scale;
            (long(size.width), long(size.height))
        })
    }

    fn text(&mut self, at: usize) -> String {
        (self.view).read_with(self.cx, |v, cx| v.page_fields[at].read(cx).text().into())
    }

    /// Nothing that can be pressed or filled in leaves the window at its sides.
    fn within(&mut self, about: &str) {
        let (w, _) = self.window();
        for (_, node) in self.nodes().0 {
            let used = matches!(node.role(), Role::Button | Role::TextInput);
            if let (true, Some(b)) = (used, node.bounds()) {
                let label = node.label().unwrap_or_default();
                assert!(
                    b.x0 >= -0.5 && b.x1 <= w + 0.5,
                    "{about}: {label:?} is at {b:?} in {w}"
                );
            }
        }
    }
}

fn start(cx: &mut TestAppContext) -> Harness<'_> {
    cx.update(ui::bind_keys);
    let (ui_link, peer) = link();
    let commands = ui_link.commands.clone();
    let (view, cx) = cx.add_window_view(move |window, cx| ClientView::new(commands, window, cx));
    let weak = view.downgrade();
    cx.update(|_, cx| spawn_event_pump(weak, ui_link.events, cx));
    let mut h = Harness { view, peer, cx };
    let me = json!({"_id": "u1", "username": "ben", "displayName": "Ben"});
    let user: User = serde_json::from_value(me).unwrap();
    h.feed(NetEvent::LoggedIn { user });
    h.feed(NetEvent::Connection(ConnState::Online));
    let asked = h.drain();
    let server = json!({"_id": "s1", "name": "Sunucu"});
    let server: Server = serde_json::from_value(server).unwrap();
    h.feed(servers_reply(&asked, vec![server]));
    let asked = h.drain();
    let channel = json!({"_id": "c1", "serverId": "s1", "name": "genel", "type": "text"});
    let channel: Channel = serde_json::from_value(channel).unwrap();
    h.feed(channels_reply(&asked, "s1", vec![channel]));
    h.drain();
    (h.view).update(h.cx, |v, cx| v.toggle_panel(Panel::Pages, cx));
    h.cx.run_until_parked();
    h
}

#[gpui::test]
fn everywhere(cx: &mut TestAppContext) {
    i18n::set_locale(Locale::Tr);
    let mut h = start(cx);
    let title = "W".repeat(120);
    let words = "Çok uzun bir sayfa, satır satır. ".repeat(40) + "\n\n";
    let mut body = words.repeat(PAGE_TEXT_MAX / words.chars().count());
    body.push_str("[[Nerede]]");
    let page: ChannelPage = serde_json::from_value(json!({"id": "p", "title": title,
        "body": body, "version": 3, "updatedAt": 0, "createdBy": "u1"}))
    .unwrap();
    let tasks: Vec<_> = (0..150)
        .map(|i| {
            json!({"id": format!("t{i}"), "title": format!("{i} {}", "uzun ".repeat(55)),
                "done": i % 2 == 0, "assigneeId": null, "dueAt": 1, "version": 1, "createdBy": "u1"})
        })
        .collect();
    let notes = ChannelNotes {
        pages: serde_json::from_value(
            json!([{"id": "p", "title": title, "version": 3, "updatedAt": 0}]),
        )
        .unwrap(),
        tasks: serde_json::from_value(json!(tasks)).unwrap(),
        may: serde_json::from_value(json!({"write": true, "moderate": true})).unwrap(),
    };
    h.answer(PageDone::Nothing, &notes);
    h.resize(560., 600.);

    // Reading a page of 50,000 letters.
    let (nodes, _) = h.nodes();
    let row = nodes.iter().find(|(_, n)| {
        n.role() == Role::Button && n.label().is_some_and(|l| l.starts_with(&title))
    });
    let row = row.expect("the page").0;
    h.ask(row, Action::Click);
    h.answer(PageDone::Page(page), &notes);
    let (edit, delete) = (format!("Düzenle: {title}"), format!("Sil: {title}"));
    assert!(h.seen(&edit) && h.seen(&delete), "without going to the end");
    h.press(&delete);
    assert!(
        h.seen(&delete) && h.seen(&format!("İptal: {title}")),
        "the question too"
    );
    h.press(&format!("İptal: {title}"));

    // Writing it.
    h.press(&edit);
    assert!(h.seen("Kaydet") && h.seen("İptal"));
    let (field, _) = h.find(Role::TextInput, "Metin").unwrap();
    h.ask(field, Action::Focus);
    h.cx.simulate_keystrokes("secondary-end");
    let start = std::time::Instant::now();
    for letter in ["S", "o", "n"] {
        h.cx.simulate_input(letter);
    }
    eprintln!("a letter in a long page: {:?}", start.elapsed() / 3);
    assert!(h.seen("Kaydet") && h.seen("İptal"), "at the end as well");
    let written = h.text(1);
    assert!(written.ends_with("[[Nerede]]Son"));
    let cursor =
        |h: &mut Harness| (h.view).read_with(h.cx, |v, cx| v.page_fields[1].read(cx).cursor());
    let at = cursor(&mut h);

    // Every language in every theme, narrow and wide: the words, the caret and the keyboard stay.
    for language in Locale::ALL {
        i18n::set_locale(language);
        for (theme, name, _) in Theme::ALL {
            for width in [420., 560., 1280.] {
                let about = format!("{} {name} {width}", language.code());
                h.view.update(h.cx, |v, cx| {
                    v.state.try_look("", |look| look.dress(Some(theme)));
                    cx.notify();
                });
                h.resize(width, 600.);
                assert_eq!(h.text(1), written, "{about}");
                assert_eq!(h.text(0), title, "{about}");
                assert_eq!(cursor(&mut h), at, "{about}");
                let on = h.view.update_in(h.cx, |v, w, cx| {
                    v.page_fields[1].focus_handle(cx).is_focused(w)
                });
                assert!(on, "{about}: the keyboard");
                let save = i18n::t(Msg::Save);
                assert!(h.seen(save), "{about}: {save}");
                h.within(&about);
            }
        }
    }

    // With the keyboard alone to the button, and the page is on its way.
    i18n::set_locale(Locale::Tr);
    h.resize(560., 600.);
    h.cx.simulate_keystrokes("tab");
    let (nodes, focus) = h.nodes();
    let on = nodes.iter().find(|(id, _)| *id == focus).unwrap();
    assert_eq!(on.1.label(), Some("Kaydet"));
    h.cx.simulate_keystrokes("enter");
    h.cx.simulate_event(gpui::KeyUpEvent {
        keystroke: gpui::Keystroke::parse("enter").unwrap(),
    });
    h.cx.run_until_parked();
    let saved: ChannelPage = serde_json::from_value(json!({"id": "p", "title": title,
        "body": written, "version": 4, "updatedAt": 0, "createdBy": "u1"}))
    .unwrap();
    let ask = h.answer(PageDone::Page(saved), &notes);
    assert!(matches!(ask, Some(PageAsk::Save { text, .. }) if text == written));
    assert!(h.seen(&edit));

    // The last of many tasks: the panel goes with the keyboard.
    h.press("Görevler");
    let last = format!("Sil: 149 {}", "uzun ".repeat(55));
    assert!(!h.seen(&last));
    let (id, _) = h.find(Role::Button, &last).expect("the last task");
    h.ask(id, Action::Focus);
    h.cx.run_until_parked();
    assert!(h.seen(&last), "it came onto the screen");

    // Another name for a task and a new one, both half typed, in every language and theme.
    h.press(&format!("Düzenle: 149 {}", "uzun ".repeat(55)));
    (h.view).update(h.cx, |v, cx| {
        v.task_field.update(cx, |f, cx| f.set_text("yarım", cx));
        v.task_fields[0].update(cx, |f, cx| f.set_text("başka", cx));
    });
    h.cx.run_until_parked();
    for language in Locale::ALL {
        i18n::set_locale(language);
        for (theme, name, _) in Theme::ALL {
            for width in [420., 1280.] {
                let about = format!("tasks {} {name} {width}", language.code());
                h.view.update(h.cx, |v, cx| {
                    v.state.try_look("", |look| look.dress(Some(theme)));
                    cx.notify();
                });
                h.resize(width, 600.);
                h.within(&about);
                let typed = (h.view).read_with(h.cx, |v, cx| {
                    let (new, name) = (v.task_field.read(cx), v.task_fields[0].read(cx));
                    [new.text().to_string(), name.text().to_string()]
                });
                assert_eq!(typed, ["yarım", "başka"], "{about}");
            }
        }
    }
    i18n::set_locale(Locale::Tr);
}
