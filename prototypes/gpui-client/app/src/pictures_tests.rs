use super::*;

fn png(wide: u32, tall: u32) -> Vec<u8> {
    let mut file = Cursor::new(vec![]);
    let red = image::Rgba([200, 10, 20, 255]);
    let picture = DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(wide, tall, red));
    picture
        .write_to(&mut file, image::ImageFormat::Png)
        .unwrap();
    file.into_inner()
}

fn picture(wide: u32, tall: u32) -> Arc<RenderImage> {
    let picture = image::RgbaImage::new(wide, tall);
    Arc::new(RenderImage::new([image::Frame::new(picture)]))
}

#[test]
fn a_picture_is_no_larger_than_it_is_shown() {
    let large = decode(ImageFormat::Png, &png(4000, 3000)).unwrap();
    let size = large.size(0);
    assert_eq!((size.width.0, size.height.0), (640, 480));
    // Blue first.
    assert_eq!(large.as_bytes(0).unwrap()[..4], [20, 10, 200, 255]);
    let small = decode(ImageFormat::Png, &png(30, 20)).unwrap().size(0);
    assert_eq!((small.width.0, small.height.0), (30, 20));
}

#[test]
fn what_would_take_too_much_is_not_decoded() {
    // A small file that says it is 16,000 by 16,000: one gigabyte.
    let mut bomb = png(1, 1);
    bomb[16..24].copy_from_slice(&[0, 0, 0x3e, 0x80, 0, 0, 0x3e, 0x80]);
    assert!(decode(ImageFormat::Png, &bomb).is_none());
    assert!(decode(ImageFormat::Png, &png(17_000, 1)).is_none());
    assert!(decode(ImageFormat::Jpeg, b"not a picture").is_none());
}

#[test]
fn what_was_not_seen_for_the_longest_time_goes_first() {
    let mut pictures = Pictures {
        budget: 2 * 40_000 + 15,
        ..Default::default()
    };
    for url in ["a", "b", "c"] {
        pictures.put(url.into(), picture(100, 100), 5);
        pictures.drawing += 1;
    }
    pictures.drawing += 1;
    assert!(pictures.get("a").is_some());
    pictures.drawing += 1;
    let gone = pictures.shrink();
    // The picture of "b"; its file is small and stays.
    assert_eq!((gone.images.len(), gone.files.len()), (1, 0));
    assert_eq!(pictures.size("b"), Some((100., 100.)), "its place stays");
    assert!(pictures.bytes() <= pictures.budget);
    assert!(pictures.wanted.borrow().is_empty());
    assert!(pictures.get("b").is_none());
    assert!(
        pictures.wanted.borrow().contains("b"),
        "it is fetched again"
    );
    assert!(pictures.get("never seen").is_none());

    // With no room at all: everything but what is on the screen.
    pictures.budget = 0;
    pictures.drawing += 2;
    assert!(pictures.get("c").is_some());
    let gone = pictures.shrink();
    assert_eq!((gone.images.len(), gone.files.len()), (1, 2));
    assert!(pictures.get("c").is_some());
}

#[test]
fn the_budget_follows_the_computer() {
    let gib = 1 << 30;
    assert_eq!(budget(4 * gib, false), 64 * MIB);
    assert_eq!(budget(2 * gib, false), 48 * MIB);
    assert_eq!(budget(64 * gib, false), 192 * MIB);
    assert_eq!(budget(64 * gib, true), 16 * MIB);
}

#[gpui::test]
fn a_face_that_had_to_go_is_fetched_when_it_is_seen(cx: &mut gpui::TestAppContext) {
    use crate::{
        messaging::{Cmd, Event},
        state::{Command, NetEvent},
    };
    let url = "/uploads/ben.png";
    let (ui_link, mut peer) = crate::backend::link();
    let commands = ui_link.commands.clone();
    let (view, cx) = cx.add_window_view(move |window, cx| ClientView::new(commands, window, cx));
    let mut fetches = || {
        let commands = std::iter::from_fn(|| peer.commands.try_recv().ok());
        let mine = commands.filter(
            |c| matches!(c, Command::Messaging(Cmd::FetchAttachment { url: of }) if of == url),
        );
        mine.count()
    };
    let feed = |cx: &mut gpui::VisualTestContext, event| {
        view.update(cx, |v, cx| v.on_net_event(event, cx));
        cx.run_until_parked();
    };
    let file = || {
        NetEvent::Messaging(Event::Attachment {
            url: url.into(),
            mime: "image/png".into(),
            bytes: Arc::new(png(1000, 1000)),
        })
    };
    let me = serde_json::json!({"_id": "u1", "username": "ben", "avatarUrl": url});
    feed(
        cx,
        NetEvent::LoggedIn {
            user: serde_json::from_value(me).unwrap(),
        },
    );
    assert_eq!(fetches(), 1);
    feed(cx, file());
    view.read_with(cx, |v, _| {
        assert_eq!(v.images.size(url), Some((480., 480.)));
        assert!(v.images.kept[url].image.is_some());
    });

    // It is on the screen: no budget is small enough to take it away.
    view.update(cx, |v, cx| {
        v.images.budget = 0;
        v.fit_pictures(cx);
        assert!(v.images.kept[url].image.is_some());
        // As if it had been out of sight for long.
        v.images.kept[url].seen.set(0);
        v.fit_pictures(cx);
        assert!(v.images.kept[url].image.is_none());
        assert!(!v.state.has_picture(url));
        cx.notify();
    });
    cx.run_until_parked();
    assert_eq!(fetches(), 1, "once, and not with every drawing");
    feed(cx, file());
    view.read_with(cx, |v, _| assert!(v.images.kept[url].image.is_some()));

    // Signing out leaves nothing of it.
    feed(cx, NetEvent::SignedOut { error: None });
    view.read_with(cx, |v, _| assert!(!v.images.knows(url)));
}

#[gpui::test]
fn a_file_that_is_no_picture_is_tried_once(cx: &mut gpui::TestAppContext) {
    use crate::messaging::Event;
    let (ui_link, _peer) = crate::backend::link();
    let commands = ui_link.commands.clone();
    let (view, cx) = cx.add_window_view(move |window, cx| ClientView::new(commands, window, cx));
    let broken = crate::state::NetEvent::Messaging(Event::Attachment {
        url: "x".into(),
        mime: "image/png".into(),
        bytes: Arc::new(b"nothing".to_vec()),
    });
    view.update(cx, |v, cx| v.on_net_event(broken, cx));
    cx.run_until_parked();
    view.read_with(cx, |v, _| {
        let state = v.state.inbox.attachments.get("x");
        assert!(matches!(state, Some(AttachmentState::Failed(_))));
        assert!(v.images.decoding.is_empty() && !v.images.knows("x"));
        assert_eq!(v.images.busy, 0);
    });
}

#[gpui::test]
fn many_pictures_are_decoded_a_few_at_a_time(cx: &mut gpui::TestAppContext) {
    use crate::messaging::Event;
    let (ui_link, _peer) = crate::backend::link();
    let commands = ui_link.commands.clone();
    let (view, cx) = cx.add_window_view(move |window, cx| ClientView::new(commands, window, cx));
    view.update(cx, |v, cx| {
        for n in 0..9 {
            let file = Event::Attachment {
                url: n.to_string(),
                mime: "image/png".into(),
                bytes: Arc::new(png(20, 20)),
            };
            v.on_net_event(crate::state::NetEvent::Messaging(file), cx);
        }
        assert_eq!((v.images.busy, v.images.waiting.len()), (AT_ONCE, 7));
    });
    cx.run_until_parked();
    view.read_with(cx, |v, _| {
        assert!((0..9).all(|n| v.images.knows(&n.to_string())));
        assert_eq!((v.images.busy, v.images.waiting.len()), (0, 0));
    });
}

#[gpui::test]
fn a_drawing_cannot_ask_for_any_size(cx: &mut gpui::TestAppContext) {
    use crate::messaging::Event;
    let (ui_link, _peer) = crate::backend::link();
    let commands = ui_link.commands.clone();
    let (view, cx) = cx.add_window_view(move |window, cx| ClientView::new(commands, window, cx));
    for (url, edge) in [("small", 40), ("huge", 60_000)] {
        let drawing = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="{edge}" height="{edge}"><rect width="9" height="9" fill="#f00"/></svg>"##
        );
        let file = crate::state::NetEvent::Messaging(Event::Attachment {
            url: url.into(),
            mime: "image/svg+xml".into(),
            bytes: Arc::new(drawing.into_bytes()),
        });
        view.update(cx, |v, cx| v.on_net_event(file, cx));
        cx.run_until_parked();
    }
    view.read_with(cx, |v, _| {
        assert!(v.images.knows("small"));
        assert!(!v.images.knows("huge"));
        let huge = v.state.inbox.attachments.get("huge");
        assert!(matches!(huge, Some(AttachmentState::Failed(_))));
    });
}
