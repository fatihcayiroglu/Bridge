//! What this window adds to the shared world (`bridge_play`, whose own tests cover walking, the
//! server's answers, the room and the games).

use super::*;
use bridge_game_core::avatar::{Appearance, Emote};

fn person(id: &str, at: Vec2, sequence: u64) -> AvatarState {
    AvatarState {
        user_id: id.into(),
        name: id.to_uppercase(),
        look: Appearance::default(),
        emote: Emote::None,
        at,
        sequence,
    }
}

fn at(x: f64, z: f64) -> Vec2 {
    Vec2::new(x, z)
}

fn world_with(others: &[&str], start: Vec2) -> WorldUi {
    let mut avatars = vec![person("me", start, 0)];
    avatars.extend(others.iter().map(|id| person(id, at(0.0, 0.0), 0)));
    WorldUi::new("c1".into(), "me".into(), 1, false, avatars, Room::default()).unwrap()
}

#[test]
fn whose_buttons_are_shown_goes_with_who_left_and_only_then() {
    let mut ui = world_with(&["bob", "cem"], at(4.0, 0.0));
    let left = |revision, who: &str| WorldEvent::Left {
        revision,
        user_id: who.into(),
        reason: "left".into(),
    };
    ui.selected = Some("bob".into());
    ui.apply(left(5, "cem"));
    assert_eq!(ui.selected.as_deref(), Some("bob"), "somebody else left");
    ui.apply(left(1, "bob"));
    assert_eq!(ui.selected.as_deref(), Some("bob"), "an old departure");
    ui.apply(left(6, "bob"));
    assert_eq!((ui.count(), &ui.selected), (1, &None));
}

#[test]
fn voices_come_from_where_people_stand() {
    // The numbers of `gainForDistance` in proximity-audio.ts.
    for (far, gain) in [
        (0.0, 1.0),
        (2.0, 1.0),
        (4.0, 0.5),
        (10.0, 0.2),
        (39.9, 0.0501),
        (40.0, 0.0),
    ] {
        let place = heard_from(at(0.0, 0.0), at(0.0, -far));
        assert!(
            (f64::from(place.gain) - gain).abs() < 1e-3,
            "{far}: {place:?}"
        );
        assert_eq!(place.pan, 0.0, "straight ahead");
    }
    let pan = |x, z| heard_from(at(1.0, 0.0), at(x, z)).pan;
    assert!((pan(11.0, 0.0) - 0.8).abs() < 1e-6 && (pan(-9.0, 0.0) + 0.8).abs() < 1e-6);
    assert!(pan(1.2, 0.0).abs() < 0.1, "nobody jumps from ear to ear");
    let ui = world_with(&["bob"], at(4.0, 0.0));
    let voices = ui.voices();
    assert_eq!(
        voices.keys().collect::<Vec<_>>(),
        ["bob"],
        "nobody hears themselves"
    );
    // Bob stands where the world began, four metres to the left: heard at half, from the left.
    let bob = voices["bob"];
    assert!(
        (bob.gain - 0.5).abs() < 1e-6 && (bob.pan + 0.8).abs() < 1e-6,
        "{bob:?}"
    );
}

#[test]
fn the_games_write_in_the_language_of_this_window() {
    use crate::i18n::{self, Locale, Msg};
    for l in Locale::ALL {
        let theirs = bridge_play::Locale::from_tag(l.code());
        assert_eq!(theirs as usize, l as usize, "{l:?}");
        // The shared lines are this window's catalogue, word for word.
        let line = bridge_play::hud_line(theirs, "Spectating", &|n: &str| n.to_string());
        assert_eq!(line, i18n::text(l, Msg::HudSpectating), "{l:?}");
    }
}
