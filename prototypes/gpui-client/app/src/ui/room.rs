//! What happens in a voice room: its card, cameras and screens, and what is played or drawn
//! together.

use super::*;
use crate::draw_ui::ActivityButton;
use crate::icons::icon;

/// The side of a square of the chess board.
const SQUARE: f32 = 40.;

/// What the card of the room shows besides the room itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Part {
    Sound,
    Activities,
}

/// Unicode glyph for a server piece id (`"wK"`, `"bP"`, …). Unknown ids stay visible as `·`.
fn chess_glyph(piece: &str) -> &'static str {
    match piece {
        "wK" => "♔",
        "wQ" => "♕",
        "wR" => "♖",
        "wB" => "♗",
        "wN" => "♘",
        "wP" => "♙",
        "bK" => "♚",
        "bQ" => "♛",
        "bR" => "♜",
        "bB" => "♝",
        "bN" => "♞",
        "bP" => "♟",
        _ => "·",
    }
}

/// The video in a link or in an identifier.
fn video_of(words: &str) -> &str {
    let words = words.trim();
    let after = ["v=", "youtu.be/", "/shorts/", "/embed/", "/live/"]
        .iter()
        .find_map(|mark| words.split_once(mark).map(|(_, rest)| rest));
    let id = after.unwrap_or(words);
    id.split(['&', '?', '#', '/']).next().unwrap_or_default()
}

fn clock(ms: u64) -> String {
    let s = ms / 1000;
    match s / 3600 {
        0 => format!("{:02}:{:02}", s / 60, s % 60),
        h => format!("{h}:{:02}:{:02}", s % 3600 / 60, s % 60),
    }
}

/// Words shared with the web client, which draws its picture into them.
fn plain(words: &'static str) -> &'static str {
    words.trim_start_matches(|c: char| !c.is_alphanumeric())
}

/// One line of a list of choices.
fn choice(sign: Icon, words: &str, on: bool) -> gpui::Div {
    let color = if on { theme::GOOD } else { theme::MUTED };
    div()
        .flex()
        .items_center()
        .gap_2()
        .min_h(px(30.))
        .px_2()
        .rounded(kit::corner(kit::SMALL))
        .when(on, |d| d.bg(theme::rgb(theme::BUTTON)))
        .hover(|d| d.bg(theme::rgb(theme::BUTTON)))
        .text_size(kit::text(kit::LABEL))
        .child(icon(sign, 16., theme::rgb(color)))
        .child(div().flex_1().min_w_0().child(words.to_string()))
}

fn quiet(words: impl Into<SharedString>) -> gpui::Div {
    div()
        .text_size(kit::text(kit::LABEL))
        .text_color(theme::rgb(theme::MUTED))
        .child(words.into())
}

impl ClientView {
    /// The voice channel one is in, and what can be done there.
    /// `sound`: with the microphone and the headphones, where they are not below it anyway.
    pub(super) fn voice_card(&self, sound: bool, cx: &mut Context<Self>) -> Option<gpui::Div> {
        let voice = self.state.voice.as_ref()?;
        let l = i18n::locale();
        let failed = match &voice.phase {
            crate::state::VoicePhase::Failed(why) => Some(why.clone()),
            _ => None,
        };
        let phase = match &failed {
            Some(_) => i18n::t(Msg::VoiceNotJoined).to_string(),
            None => a11y::voice_phase(l, &self.state, voice),
        };
        let retry = failed.is_some().then(|| {
            let name = i18n::t(Msg::Retry);
            let id = voice.channel_id.clone();
            let look = kit::button(name, kit::Look::Primary);
            self.press(
                look,
                Press::new("voice-retry", name),
                cx,
                move |v, _, cx| v.act(|s| s.join_voice(&id), cx),
            )
        });
        let channel = self.state.channel(&voice.channel_id);
        let name = channel.map_or_else(|| voice.channel_id.clone(), |c| c.name.clone());
        let color = match &voice.phase {
            crate::state::VoicePhase::Connected => theme::GOOD,
            crate::state::VoicePhase::Joining => theme::WARN,
            crate::state::VoicePhase::Failed(_) => theme::BAD,
        };
        let leave = self.signed_button(
            Press::new("voice-leave", i18n::t(Msg::Leave)).node(a11y::VOICE_LEAVE.0),
            Icon::PhoneOff,
            theme::BAD,
            false,
            cx,
            |v, _, cx| v.act(|s| s.leave_voice(), cx),
        );
        let head = div()
            .flex()
            .items_center()
            .gap_2()
            .child(icon(Icon::Speaker, 18., theme::rgb(color)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        quiet(phase)
                            .text_color(theme::rgb(color))
                            .font_weight(FontWeight::SEMIBOLD),
                    )
                    .child(quiet(name).truncate()),
            )
            .children(sound.then(|| self.sound_buttons(cx)).into_iter().flatten())
            .child(leave);
        // What goes on already can be joined at once; beginning something is one step further.
        let status = [
            self.state.chess_activity_status(l),
            self.state.draw_activity_status(l),
            self.state.watch_activity_status(l),
        ];
        let status = status.into_iter().flatten().map(quiet);
        let chess = ChessControl::Join
            .visible(&self.state)
            .then(|| self.chess_button(ChessControl::Join, cx));
        let joins = [ActivityButton::DrawJoin, ActivityButton::WatchJoin]
            .into_iter()
            .filter(|button| button.visible(&self.state))
            .map(|button| {
                let look = kit::button(i18n::t(button.label()), kit::Look::Primary);
                self.activity_press(look, button, cx)
            });
        let mut offers: Vec<_> = chess.into_iter().chain(joins).collect();
        offers.extend(self.world_door(cx));
        let buttons = self.room_buttons(cx);
        let part = self.room_part(cx);
        Some(
            div()
                .relative()
                .flex_none()
                .mx_2()
                .mb_2()
                .p_2()
                .flex()
                .flex_col()
                .gap_1p5()
                .rounded(kit::corner(kit::ROUND))
                .bg(theme::rgb(theme::RAISED))
                .child(head)
                .children(failed.map(|why| quiet(why).text_size(kit::text(kit::CAPTION))))
                .children(retry)
                .children(status)
                .when(!offers.is_empty(), |d| {
                    d.child(div().flex().flex_col().gap_1().children(offers))
                })
                .when(!buttons.is_empty(), |d| {
                    d.child(div().flex().flex_wrap().gap_1().children(buttons))
                })
                .children(self.share_strip(cx))
                .children(part)
                .child(a11y::track(a11y::VOICE_STATUS.0, &self.bounds)),
        )
    }

    /// What the palette offers about the room.
    pub(super) fn room_items(&self) -> Vec<menu::Item> {
        let mut items = vec![];
        if self.state.voice.is_some() {
            let leave = i18n::t(Msg::LeaveVoice);
            items.push(menu::Item::new(
                "do-voice-leave",
                Icon::PhoneOff,
                leave,
                |v, _, cx| v.act(|s| s.leave_voice(), cx),
            ));
        }
        if self.sounds() && self.may_show() {
            let name = i18n::t(Msg::CameraAndScreen);
            items.push(menu::Item::new(
                "do-share",
                Icon::Screen,
                name,
                |v, w, cx| v.open_share(w, cx),
            ));
        }
        let chess = plain(i18n::t(Msg::ChessStart));
        let run = |v: &mut Self, window: &mut Window, cx: &mut Context<Self>| {
            if v.may_begin(ChessControl::Start.visible(&v.state), cx) {
                v.activate_chess_control(ChessControl::Start, window, cx);
            }
        };
        items.push(menu::Item::new("do-chess", Icon::Gamepad, chess, run));
        for (button, sign) in [
            (ActivityButton::DrawStart, Icon::Edit),
            (ActivityButton::DrawJoin, Icon::Edit),
            (ActivityButton::WatchStart, Icon::Play),
            (ActivityButton::WatchJoin, Icon::Play),
        ] {
            let begins = matches!(
                button,
                ActivityButton::DrawStart | ActivityButton::WatchStart
            );
            if begins || button.visible(&self.state) {
                let key = format!("do-activity-{}", button as usize);
                let name = i18n::t(button.label());
                let run = move |v: &mut Self, _: &mut Window, cx: &mut Context<Self>| {
                    if v.may_begin(button.visible(&v.state), cx) {
                        v.act(|s| button.activate(s), cx);
                    }
                };
                items.push(menu::Item::new(key, sign, name, run));
            }
        }
        if self.state.world.is_none() && self.state.world_offered() {
            let name = i18n::t(Msg::WorldEnter);
            items.push(menu::Item::new("do-world", Icon::Cube, name, |v, _, cx| {
                v.act(|s| s.enter_world(), cx);
                v.sync_world(cx);
            }));
        }
        items
    }

    /// Activities need a voice room with nothing going on. Otherwise it is said why not.
    fn may_begin(&mut self, offered: bool, cx: &mut Context<Self>) -> bool {
        if !offered {
            let why = match self.state.in_voice_room() {
                true => Msg::OneActivity,
                false => Msg::JoinVoiceFirst,
            };
            self.state.inbox.notice = Some(i18n::t(why).into());
            cx.notify();
        }
        offered
    }

    /// The same for a call, which has a bar of its own.
    pub(super) fn call_media(&self, cx: &mut Context<Self>) -> Option<gpui::Div> {
        self.state.call.as_ref()?;
        let buttons = self.room_buttons(cx);
        let row = div().flex().flex_wrap().gap_1().children(buttons);
        let media = div().flex_none().px_4().py_1().child(row);
        Some(media.children(self.room_part(cx)))
    }

    /// Whether this person has a room or a call where sound goes through.
    fn sounds(&self) -> bool {
        let connected = |v: &crate::state::VoiceUi| v.phase == crate::state::VoicePhase::Connected;
        let talking = |call: &crate::calls::Call| call.phase != crate::calls::Phase::Incoming;
        self.state.voice.as_ref().is_some_and(connected)
            || self.state.call.as_ref().is_some_and(talking)
    }

    pub(super) fn may_show(&self) -> bool {
        bridge_voice::video::VIDEO_CODEC_BUILT
            && (self.state.call.is_none() || self.state.call_has_pictures())
            && self.state.speaks_on_stage() != Some(false)
    }

    fn room_buttons(&self, cx: &Context<Self>) -> Vec<gpui::AnyElement> {
        if !self.sounds() {
            return vec![];
        }
        let part = |key: &'static str, msg, sign, part| {
            let on = self.room_part == Some(part);
            let press = Press::new(key, i18n::t(msg)).on(on);
            self.icon_button(press, sign, on, cx, move |v, _, cx| v.show_part(part, cx))
                .into_any_element()
        };
        let mut buttons = vec![];
        for (kind, id, label, sign) in [
            (
                VideoKind::Camera,
                "stop-camera",
                Msg::CameraStop,
                Icon::VideoOff,
            ),
            (
                VideoKind::Screen,
                "stop-screen",
                Msg::ShareStop,
                Icon::Close,
            ),
        ] {
            // What is known about has a line of its own, with all that can be done with it.
            let status = &self.state.capture_status;
            if status.active(kind) && status.running(kind).is_none() {
                let press = Press::new(id, i18n::t(label));
                let stop =
                    self.signed_button(press, sign, theme::BAD, true, cx, move |v, _, cx| {
                        v.act(|s| s.stop_capture(kind), cx)
                    });
                buttons.push(stop.into_any_element());
            }
        }
        if self.may_show() {
            let on = self.shell.overlay == Some(menu::Overlay::Share);
            let press = Press::new("room-pictures", i18n::t(Msg::CameraAndScreen)).on(on);
            let open =
                self.icon_button(press, Icon::Screen, on, cx, |v, w, cx| v.open_share(w, cx));
            buttons.push(open.into_any_element());
        }
        if self.state.in_voice_room() {
            let name = Msg::Activities;
            buttons.push(part(
                "room-activities",
                name,
                Icon::Gamepad,
                Part::Activities,
            ));
        }
        let name = Msg::MediaDevices;
        buttons.push(part("media-pickers", name, Icon::Settings, Part::Sound));
        buttons
    }

    pub(super) fn show_part(&mut self, part: Part, cx: &mut Context<Self>) {
        self.room_part = (self.room_part != Some(part)).then_some(part);
        let read = match self.room_part {
            Some(Part::Sound) => vec![Command::ListAudioDevices],
            _ => vec![],
        };
        self.dispatch(read, cx);
        cx.notify();
    }

    fn room_part(&self, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let error = self.state.capture_error.clone();
        let error = error.map(|e| quiet(e).text_color(theme::rgb(theme::BAD)));
        let part = self.room_part.filter(|_| self.sounds());
        let body = match part {
            Some(Part::Sound) => Some(self.sound_part(cx)),
            Some(Part::Activities) if self.state.in_voice_room() => Some(self.activities_part(cx)),
            _ => None,
        };
        if body.is_none() && error.is_none() {
            return None;
        }
        let body = body.map(|body| {
            div()
                .id("room-part")
                .max_h(px(260.))
                .overflow_y_scroll()
                .border_t(kit::line())
                .border_color(theme::rgb(theme::LINE))
                .pt_1()
                .child(body.flex().flex_col().gap_0p5())
        });
        Some(div().children(error).children(body).into_any_element())
    }

    fn sound_part(&self, cx: &Context<Self>) -> gpui::Div {
        let (devices, prefs) = (&self.state.audio_devices, &self.state.voice_prefs);
        let talk = format!("{} (F8)", i18n::t(Msg::PushToTalk));
        let press = Press::new("voice-ptt", talk.clone())
            .on(prefs.push_to_talk)
            .node(a11y::VOICE_PTT.0);
        let sign = if prefs.push_to_talk {
            Icon::Check
        } else {
            Icon::Keyboard
        };
        let look = choice(sign, &talk, prefs.push_to_talk);
        let talk = self.press(look, press, cx, |v, _, cx| {
            v.act(|s| s.toggle_push_to_talk(), cx)
        });
        // The microphone's echo canceller and noise suppressor: at once, also in a call.
        let filter =
            |id: &'static str, label: Msg, on: bool, toggle: fn(&mut AppState) -> Vec<Command>| {
                let words = i18n::t(label);
                let press = Press::new(id, words).on(on);
                let sign = if on { Icon::Check } else { Icon::Mic };
                self.press(choice(sign, words, on), press, cx, move |v, _, cx| {
                    v.act(toggle, cx)
                })
            };
        let echo = filter(
            "voice-echo",
            Msg::VoiceEchoCancellation,
            !prefs.echo_off,
            AppState::toggle_echo_cancellation,
        );
        let noise = filter(
            "voice-noise",
            Msg::VoiceNoiseSuppression,
            !prefs.noise_off,
            AppState::toggle_noise_suppression,
        );
        let gain = filter(
            "voice-gain",
            Msg::VoiceAutoGain,
            !prefs.gain_off,
            AppState::toggle_gain_control,
        );
        let filters_about = quiet(i18n::t(Msg::VoiceFiltersAbout))
            .px_2()
            .text_size(kit::text(kit::CAPTION));
        // What the microphone hears and what the speaker plays, each beside its sign (D14-03-02).
        let meter = |sign, percent: u8| {
            let level = f32::from(percent.min(100)) / 100.;
            let bar = div()
                .flex_1()
                .h(px(4.))
                .rounded(px(2.))
                .bg(theme::rgb(theme::FIELD))
                .child(
                    div()
                        .h_full()
                        .rounded(px(2.))
                        .w(gpui::relative(level))
                        .bg(theme::rgb(theme::LIVE)),
                );
            div()
                .mx_2()
                .flex()
                .items_center()
                .gap_1p5()
                .child(icon(sign, 13., theme::rgb(theme::MUTED)))
                .child(bar)
        };
        // A test of the chosen microphone and speaker, beside a call or without one: what is said is played back.
        let trial = self.state.notes.trial;
        let (sign, words) = match trial {
            None => (Icon::Mic, Msg::DeviceTestMic),
            Some(_) => (Icon::Pause, Msg::DeviceStopTest),
        };
        let test = self.press(
            choice(sign, i18n::t(words), trial.is_some()),
            Press::new("voice-device-test", i18n::t(words)).on(trial.is_some()),
            cx,
            |v, _, cx| v.act(AppState::try_devices, cx),
        );
        let trial_line = match trial {
            Some(crate::notes::Trial::Listening { level, .. }) => Some(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(quiet(i18n::t(Msg::DeviceTestSpeak)).px_2())
                    .child(meter(Icon::Mic, (level * 100.).round() as u8)),
            ),
            Some(crate::notes::Trial::Hearing) => Some(
                div()
                    .flex()
                    .flex_col()
                    .child(quiet(i18n::t(Msg::DeviceTestHearing)).px_2()),
            ),
            None => self.state.notes.trial_problem.as_ref().map(|why| {
                div().child(
                    quiet(format!("{}: {why}", i18n::t(Msg::DeviceTestMic)))
                        .px_2()
                        .text_color(theme::rgb(theme::BAD)),
                )
            }),
        };
        let trial_line = trial_line.map(|line| line.text_size(kit::text(kit::CAPTION)));
        let levels = self.state.audio_levels;
        let meter = div()
            .flex()
            .flex_col()
            .gap_1()
            .child(meter(Icon::Mic, levels.mic))
            .child(meter(Icon::Speaker, levels.speaker));
        let list = |label, input: bool| {
            let (listed, chosen) = match input {
                true => (&devices.inputs, &prefs.input_device),
                false => (&devices.outputs, &prefs.output_device),
            };
            let usual = (None, i18n::t(Msg::DefaultDevice).to_string());
            let others = listed.iter().map(|d| (Some(d.id.clone()), d.name.clone()));
            let lines = std::iter::once(usual).chain(others).enumerate();
            let lines = lines.map(|(index, (target, name))| {
                let on = target == *chosen;
                let sign = match (on, input) {
                    (true, _) => Icon::Check,
                    (_, true) => Icon::Mic,
                    _ => Icon::Speaker,
                };
                let press = Press::new(format!("audio-{input}-{index}"), name.clone()).on(on);
                self.press(choice(sign, &name, on), press, cx, move |v, _, cx| {
                    v.act(|s| s.choose_audio_device(input, target.clone()), cx)
                })
            });
            let title = i18n::tf(Msg::FromNextJoin, &[("kind", i18n::t(label))]);
            div()
                .child(kit::overline(title).pt_1p5().px_2())
                .children(lines)
        };
        let voice = self.state.voice.as_ref();
        let detail = voice.and_then(|v| a11y::voice_detail(i18n::locale(), &self.state, v));
        let again = self.press(
            choice(Icon::Retry, i18n::t(Msg::ReloadDevices), false),
            Press::new("reload-media-devices", i18n::t(Msg::ReloadDevices)),
            cx,
            |v, _, cx| v.dispatch(vec![Command::ListAudioDevices], cx),
        );
        div()
            .child(talk)
            .child(echo)
            .child(noise)
            .child(gain)
            .child(filters_about)
            .child(meter)
            .child(test)
            .children(trial_line)
            .child(list(Msg::InputDevice, true))
            .child(list(Msg::OutputDevice, false))
            .child(again)
            .children(detail.map(|words| {
                quiet(words)
                    .px_2()
                    .pt_1()
                    .text_size(kit::text(kit::CAPTION))
            }))
    }

    fn activities_part(&self, cx: &Context<Self>) -> gpui::Div {
        let chess = ChessControl::Start.visible(&self.state).then(|| {
            let name = plain(i18n::t(ChessControl::Start.label()));
            let press = Press::new("activity-chess", name);
            let look = choice(Icon::Gamepad, name, false);
            self.press(look, press, cx, |v, window, cx| {
                v.activate_chess_control(ChessControl::Start, window, cx)
            })
            .into_any_element()
        });
        let others = [
            (ActivityButton::DrawStart, Icon::Edit),
            (ActivityButton::WatchStart, Icon::Play),
        ];
        let others = others.into_iter().filter(|(b, _)| b.visible(&self.state));
        let others = others.map(|(button, sign)| {
            let look = choice(sign, i18n::t(button.label()), false);
            self.activity_press(look, button, cx)
        });
        let lines: Vec<_> = chess.into_iter().chain(others).collect();
        let none = lines
            .is_empty()
            .then(|| quiet(i18n::t(Msg::OneActivity)).px_2());
        div().children(lines).children(none)
    }

    fn activity_press(
        &self,
        look: gpui::Div,
        button: ActivityButton,
        cx: &Context<Self>,
    ) -> gpui::AnyElement {
        let key = format!("activity-control-{}", button as usize);
        let press = Press::new(key, i18n::t(button.label()));
        self.press(look, press, cx, move |v, _, cx| {
            v.act(|s| button.activate(s), cx);
            cx.notify();
        })
        .into_any_element()
    }

    /// What is watched together. No film is shown here (owner restriction): the player stays in
    /// the browser, this is the clock everybody shares.
    pub(super) fn watch_panel(&self, cx: &Context<Self>) -> Option<gpui::AnyElement> {
        let watch = self.state.watch.as_ref()?;
        let host = watch.is_host(self.state.me_id().unwrap_or_default());
        let (now, video) = (now_ms() as u64, watch.video_id.as_deref());
        let words = match video {
            Some(id) => format!("{id} · {}", clock(watch.position_at(now))),
            None => i18n::t(Msg::WatchNoVideo).to_string(),
        };
        let here = watch.participants.len();
        let mut about = format!("{}: {here}", i18n::t(Msg::DrawParticipants));
        if host {
            about = format!("{about} · {}", i18n::t(Msg::WatchHostBadge));
        }
        let sign = if watch.playing {
            Icon::Play
        } else {
            Icon::Pause
        };
        let status = div()
            .relative()
            .flex()
            .items_center()
            .gap_2()
            .child(icon(sign, 16., theme::rgb(theme::SIGN)))
            .child(words)
            .child(quiet(about))
            .child(a11y::track(a11y::WATCH_PANEL_STATUS.0, &self.bounds));
        let button = |key: &'static str, msg, look, run: fn(&mut AppState) -> Vec<Command>| {
            let name = i18n::t(msg);
            self.press(
                kit::button(name, look),
                Press::new(key, name),
                cx,
                move |v, _, cx| {
                    v.act(run, cx);
                    cx.notify();
                },
            )
        };
        let (soft, first) = (kit::Look::Soft, kit::Look::Primary);
        let mut row = div().flex().flex_wrap().gap_1();
        if host && video.is_some() {
            row = row.child(button(
                "watch-seek-back-btn",
                Msg::WatchSeekBack,
                soft,
                |s| s.watch_seek(watched(s).saturating_sub(10_000)),
            ));
            row = row.child(if watch.playing {
                button("watch-pause-btn", Msg::WatchPause, first, |s| {
                    s.watch_pause(watched(s))
                })
            } else {
                button("watch-play-btn", Msg::WatchPlay, first, |s| {
                    s.watch_play(watched(s))
                })
            });
            row = row.child(button(
                "watch-seek-forward-btn",
                Msg::WatchSeekForward,
                soft,
                |s| {
                    let most = crate::state::WATCH_MAX_POSITION_MS;
                    s.watch_seek((watched(s) + 10_000).min(most))
                },
            ));
        }
        let row = row.child(button("watch-sync-btn", Msg::SyncNow, soft, |s| {
            s.watch_sync_request()
        }));
        let leave = button("watch-leave-btn", Msg::Leave, soft, |s| s.leave_watch());
        let title = i18n::t(Msg::WatchTogetherActivity);
        let leave = Some(leave.into_any_element());
        // Everyone may queue a video; the host may also load it at once (D10-21-09).
        let film = {
            let add = i18n::t(Msg::WatchQueueAdd);
            let look = kit::button(add, if host { soft } else { first }).min_h(px(34.));
            let add = self.press(
                look,
                Press::new("watch-queue-add-btn", add),
                cx,
                |v, _, cx| v.submit_watch_queue(cx),
            );
            let load = host.then(|| {
                let load = i18n::t(Msg::WatchLoad);
                let look = kit::button(load, soft).min_h(px(34.));
                self.press(look, Press::new("watch-load-btn", load), cx, |v, _, cx| {
                    v.submit_watch(cx)
                })
            });
            let field = self.apart(forms::Field::WatchVideo).flex_1();
            let row = div()
                .flex()
                .items_center()
                .gap_2()
                .child(field)
                .children(load)
                .child(add);
            div().child(quiet(i18n::t(Msg::WatchLink))).child(row)
        };
        let queue = self.watch_queue(watch, host, cx);
        let control = self.watch_control(watch, host, cx);
        let notice = watch.notice.clone();
        let panel = kit::scene("watch-panel", Icon::Play, title, leave)
            .child(status)
            .child(row)
            .child(film)
            .child(queue)
            .children(control)
            .children(notice.map(|n| quiet(n).text_color(theme::rgb(theme::WARN))));
        Some(panel.into_any_element())
    }

    /// What plays next: each item with who added it; the host moves or removes any, others their own.
    fn watch_queue(
        &self,
        watch: &crate::state::WatchUi,
        host: bool,
        cx: &Context<Self>,
    ) -> gpui::Div {
        let me = self.state.me_id().unwrap_or_default().to_string();
        let mut list = div()
            .flex()
            .flex_col()
            .gap_1()
            .child(kit::strong(i18n::t(Msg::WatchQueue)));
        if watch.queue.is_empty() {
            return list.child(quiet(i18n::t(Msg::WatchQueueEmpty)));
        }
        if host {
            let next = i18n::t(Msg::WatchQueueNext);
            let look = kit::button(next, kit::Look::Primary);
            list = list.child(div().flex().child(self.press(
                look,
                Press::new("watch-next-btn", next),
                cx,
                |v, _, cx| {
                    v.act(|s| s.watch_next(), cx);
                    cx.notify();
                },
            )));
        }
        for (at, item) in watch.queue.iter().enumerate() {
            let by = i18n::textf(
                i18n::locale(),
                Msg::WatchQueuedBy,
                &[("name", &item.added_by_name)],
            );
            let mut line = div()
                .flex()
                .items_center()
                .gap_2()
                .child(format!("{}. {}", at + 1, item.video_id))
                .child(quiet(by));
            if host && at > 0 {
                let id = item.id.clone();
                let up = i18n::t(Msg::WatchQueueUp);
                line = line.child(self.press(
                    kit::button(up, kit::Look::Soft),
                    Press::new(
                        format!("watch-queue-up-{}", item.id),
                        format!("{up}: {}", item.video_id),
                    ),
                    cx,
                    move |v, _, cx| {
                        let id = id.clone();
                        v.act(move |s| s.watch_queue_up(&id), cx);
                        cx.notify();
                    },
                ));
            }
            if host || item.added_by == me {
                let id = item.id.clone();
                let remove = i18n::t(Msg::WatchQueueRemove);
                line = line.child(self.press(
                    kit::button(remove, kit::Look::Soft),
                    Press::new(
                        format!("watch-queue-remove-{}", item.id),
                        format!("{remove}: {}", item.video_id),
                    ),
                    cx,
                    move |v, _, cx| {
                        let id = id.clone();
                        v.act(move |s| s.watch_queue_remove(&id), cx);
                        cx.notify();
                    },
                ));
            }
            list = list.child(line);
        }
        list
    }

    /// Who controls playback; the host may hand control to someone else watching (D10-21-12).
    fn watch_control(
        &self,
        watch: &crate::state::WatchUi,
        host: bool,
        cx: &Context<Self>,
    ) -> Option<gpui::Div> {
        let me = self.state.me_id().unwrap_or_default().to_string();
        if !host {
            let who = watch.host_user_id.as_deref()?;
            let name = watch.name_of(who);
            return Some(div().child(quiet(i18n::textf(
                i18n::locale(),
                Msg::WatchControlOf,
                &[("name", &name)],
            ))));
        }
        let others: Vec<String> = watch
            .participants
            .iter()
            .filter(|id| **id != me)
            .cloned()
            .collect();
        if others.is_empty() {
            return None;
        }
        let mut row = div().flex().flex_wrap().gap_1();
        for user in others {
            let name = watch.name_of(&user);
            let label = i18n::textf(i18n::locale(), Msg::WatchGiveControl, &[("name", &name)]);
            row = row.child(self.press(
                kit::button(label.clone(), kit::Look::Soft),
                Press::new(format!("watch-handover-{user}"), label),
                cx,
                move |v, _, cx| {
                    let user = user.clone();
                    v.act(move |s| s.watch_handover(&user), cx);
                    cx.notify();
                },
            ));
        }
        Some(
            div()
                .flex()
                .flex_col()
                .gap_1()
                .child(kit::strong(i18n::t(Msg::WatchHandover)))
                .child(row),
        )
    }

    /// Adds what was typed to the queue (anyone watching).
    pub(crate) fn submit_watch_queue(&mut self, cx: &mut Context<Self>) {
        let words = self.watch_video.read(cx).text().to_string();
        let commands = self.state.watch_queue_add(video_of(&words));
        self.after_watch_field(commands, cx);
    }

    /// Enter in the field: the host loads the video, anyone else queues it.
    pub(crate) fn submit_watch(&mut self, cx: &mut Context<Self>) {
        let me = self.state.me_id().unwrap_or_default().to_string();
        if self.state.watch.as_ref().is_some_and(|w| !w.is_host(&me)) {
            return self.submit_watch_queue(cx);
        }
        let words = self.watch_video.read(cx).text().to_string();
        let commands = self.state.watch_load(video_of(&words));
        self.after_watch_field(commands, cx);
    }

    fn after_watch_field(&mut self, commands: Vec<Command>, cx: &mut Context<Self>) {
        let refused = commands.is_empty();
        if let Some(watch) = &mut self.state.watch {
            watch.notice = refused.then(|| i18n::t(Msg::WatchBadLink).to_string());
        }
        if !refused {
            self.watch_video.update(cx, |f, cx| f.set_text("", cx));
        }
        self.dispatch(commands, cx);
        cx.notify();
    }

    pub(super) fn chess_button(
        &self,
        control: ChessControl,
        cx: &Context<Self>,
    ) -> gpui::AnyElement {
        let focus = &self.chess_control_focus[control as usize];
        let look = match control {
            ChessControl::Resign => kit::Look::Danger,
            ChessControl::Join | ChessControl::AcceptDraw => kit::Look::Primary,
            _ => kit::Look::Soft,
        };
        kit::button(i18n::t(control.label()), look)
            .id(("chess-control", control as usize))
            .relative()
            .track_focus(focus)
            .border_1()
            .border_color(gpui::transparent_black())
            .focus(|style| style.border_color(theme::rgb(theme::STRONG)))
            .child(a11y::track(a11y::chess_control_id(control).0, &self.bounds))
            .on_click(cx.listener(move |v, _, window, cx| {
                window.focus(&v.chess_control_focus[control as usize]);
                v.activate_chess_control(control, window, cx);
            }))
            .on_key_down(
                cx.listener(move |v, event: &gpui::KeyDownEvent, window, cx| {
                    if !event.is_held
                        && !event.keystroke.modifiers.modified()
                        && matches!(event.keystroke.key.as_str(), "enter" | "space")
                    {
                        cx.stop_propagation();
                        v.activate_chess_control(control, window, cx);
                    }
                }),
            )
            .into_any_element()
    }

    /// All input routes use the same reducer, and only the server applies a move.
    pub(super) fn chess_panel(
        &self,
        window: &Window,
        cx: &Context<Self>,
    ) -> Option<gpui::AnyElement> {
        let locale = i18n::locale();
        let chess = self.state.chess.as_ref();
        let notice = chess
            .and_then(|chess| chess.notice.as_deref())
            .or(self.state.chess_notice.as_deref());
        if chess.is_none() && notice.is_none() {
            return None;
        }
        let title = i18n::text(locale, Msg::ChessActivity);
        let mut panel = kit::scene("chess-panel", Icon::Gamepad, title, None);
        let mut status = div()
            .relative()
            .text_size(kit::text(kit::LABEL))
            .text_color(theme::rgb(theme::TEXT));
        if let Some(chess) = chess {
            status = status.child(chess_ui::status(locale, chess));
        }
        if let Some(reason) = notice {
            status = status.child(
                div()
                    .text_color(theme::rgb(theme::WARN))
                    .child(chess_ui::notice(locale, reason)),
            );
        }
        panel = panel.child(status.child(a11y::track(a11y::CHESS_STATUS.0, &self.bounds)));
        let Some((chess, game)) =
            chess.and_then(|chess| chess.game.as_ref().map(|game| (chess, game)))
        else {
            return Some(panel.into_any_element());
        };

        let board_focused = self.chess_board_focus.is_focused(window);
        let mut rows = div()
            .id("chess-board")
            .relative()
            .track_focus(&self.chess_board_focus)
            .flex_none()
            .w(px(SQUARE * 8.))
            .rounded(kit::corner(kit::SMALL))
            .overflow_hidden()
            .flex()
            .flex_col()
            .child(a11y::track(a11y::CHESS_BOARD.0, &self.bounds))
            .on_key_down(cx.listener(|view, event: &gpui::KeyDownEvent, window, cx| {
                if event.keystroke.modifiers.modified() {
                    return;
                }
                let key = event.keystroke.key.as_str();
                if let Some(index) = chess_ui::adjacent_square(view.chess_cursor, key) {
                    cx.stop_propagation();
                    view.chess_cursor = index;
                    cx.notify();
                } else if !event.is_held && matches!(key, "enter" | "space") {
                    cx.stop_propagation();
                    view.activate_chess_square(view.chess_cursor, window, cx);
                }
            }));
        for row in 0..8 {
            let mut line = div().flex();
            for col in 0..8 {
                let index = row * 8 + col;
                let glyph = game.board[index].as_deref().map(chess_glyph).unwrap_or(" ");
                let light = (row + col) % 2 == 0;
                let picked = chess.selected == Some((row, col));
                let focused = board_focused && self.chess_cursor == index;
                let background = gpui::rgb(if picked {
                    0xa4bcff
                } else if light {
                    0xebe8e1
                } else {
                    0x8f9bad
                });
                line = line.child(
                    div()
                        .id(("chess-square", index))
                        .relative()
                        .w(px(SQUARE))
                        .h(px(SQUARE))
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(px(SQUARE * 0.72))
                        .text_color(gpui::rgb(0x1f2023))
                        .bg(background)
                        .border_2()
                        .border_color(if focused {
                            gpui::rgb(0x1b3686)
                        } else {
                            background
                        })
                        .child(glyph)
                        .child(a11y::track(a11y::chess_square_id(index).0, &self.bounds))
                        .on_click(cx.listener(move |v, _, window, cx| {
                            v.activate_chess_square(index, window, cx);
                        })),
                );
            }
            rows = rows.child(line);
        }
        panel = panel.child(rows);
        if chess.pending_promotion.is_some() {
            panel = panel.child(i18n::text(locale, Msg::ChessPromotionChoose));
        }
        let mut controls = div()
            .flex()
            .flex_wrap()
            .gap_2()
            .text_size(kit::text(kit::LABEL));
        for control in ChessControl::ALL
            .into_iter()
            .skip(2)
            .filter(|control| control.visible(&self.state))
        {
            controls = controls.child(self.chess_button(control, cx));
        }
        Some(panel.child(controls).into_any_element())
    }

    /// Activity Draw Together panel (`draw:*` wire; the persistent channel
    /// canvas below stays a separate feature). All input routes through the
    /// same reducer methods the tests exercise; the server stays authority.
    pub(super) fn draw_activity_panel(
        &self,
        window: &Window,
        cx: &Context<Self>,
    ) -> Option<gpui::AnyElement> {
        let locale = i18n::locale();
        let panel = self.state.draw_activity.as_ref()?;
        let tx = |msg: Msg| i18n::text(locale, msg).to_string();
        let mut strokes = panel.strokes.clone();
        if let Some(local) = panel.local_stroke.as_ref() {
            strokes.push(local.clone());
        }
        let cursors: Vec<(f32, f32, u32)> = panel
            .cursors
            .values()
            .map(|(nx, ny)| {
                let color = panel
                    .participants
                    .first()
                    .and_then(|p| u32::from_str_radix(p.color.trim_start_matches('#'), 16).ok())
                    .unwrap_or(0x2d9cdb);
                (
                    (nx.clamp(0.0, 1.0) as f32) * 640.0,
                    (ny.clamp(0.0, 1.0) as f32) * 480.0,
                    color,
                )
            })
            .collect();
        let keyboard_cursor = panel.keyboard_cursor;
        let cursor_focused = self.draw_activity_focus.is_focused(window);
        let origin_cell = std::sync::Arc::new(std::sync::Mutex::new(None::<(f32, f32)>));
        let origin_for_prepaint = origin_cell.clone();
        let origin_for_mouse = origin_cell.clone();
        let origin_for_move = origin_cell.clone();
        let blended = |hex: &str, opacity: f64, eraser: bool| -> u32 {
            if eraser {
                return 0xffffff;
            }
            let v = u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0xffffff);
            let a = opacity.clamp(0.0, 1.0);
            let blend = |c: u32| ((c as f64) * a + 255.0 * (1.0 - a)).round() as u32;
            (blend((v >> 16) & 0xff) << 16) | (blend((v >> 8) & 0xff) << 8) | blend(v & 0xff)
        };
        let canvas_el = canvas(
            move |bounds, _window, _cx| {
                if let Ok(mut cell) = origin_for_prepaint.lock() {
                    *cell = Some((f32::from(bounds.origin.x), f32::from(bounds.origin.y)));
                }
                bounds
            },
            move |_bounds, _prepaint, window, _cx| {
                for stroke in &strokes {
                    if stroke.points.is_empty() {
                        continue;
                    }
                    let pt = |p: &crate::draw_ui::StrokePoint| {
                        gpui::point(px(p.x as f32), px(p.y as f32))
                    };
                    let color = gpui::rgb(blended(
                        &stroke.color,
                        stroke.opacity,
                        stroke.tool == "eraser",
                    ));
                    let mut builder = if stroke.tool == "fill" {
                        gpui::PathBuilder::fill()
                    } else {
                        gpui::PathBuilder::stroke(px(stroke.size.max(1) as f32))
                    };
                    match stroke.tool.as_str() {
                        "line" => {
                            if let (Some(first), Some(last)) =
                                (stroke.points.first(), stroke.points.last())
                            {
                                builder.move_to(pt(first));
                                builder.line_to(pt(last));
                            }
                        }
                        "rect" => {
                            if stroke.points.len() >= 2 {
                                let first = &stroke.points[0];
                                let last = &stroke.points[stroke.points.len() - 1];
                                builder.move_to(pt(first));
                                builder.line_to(gpui::point(px(last.x as f32), px(first.y as f32)));
                                builder.line_to(pt(last));
                                builder.line_to(gpui::point(px(first.x as f32), px(last.y as f32)));
                                builder.close();
                            }
                        }
                        "circle" => {
                            if stroke.points.len() >= 2 {
                                let first = &stroke.points[0];
                                let last = &stroke.points[stroke.points.len() - 1];
                                let ccx = (first.x + last.x) as f32 / 2.0;
                                let ccy = (first.y + last.y) as f32 / 2.0;
                                let rx = ((last.x - first.x).abs() as f32) / 2.0;
                                let ry = ((last.y - first.y).abs() as f32) / 2.0;
                                for i in 0..=32 {
                                    let angle = (i as f32 / 32.0) * std::f32::consts::TAU;
                                    let p = gpui::point(
                                        px(ccx + rx * angle.cos()),
                                        px(ccy + ry * angle.sin()),
                                    );
                                    if i == 0 {
                                        builder.move_to(p);
                                    } else {
                                        builder.line_to(p);
                                    }
                                }
                                builder.close();
                            }
                        }
                        "text" => {
                            if let Some(first) = stroke.points.first() {
                                builder.move_to(pt(first));
                                builder.line_to(gpui::point(
                                    px(first.x as f32 + 0.5),
                                    px(first.y as f32),
                                ));
                            }
                        }
                        _ => {
                            if stroke.tool == "fill" {
                                if let Some(first) = stroke.points.first() {
                                    builder.move_to(pt(first));
                                }
                                for p in stroke.points.iter().skip(1) {
                                    builder.line_to(pt(p));
                                }
                                builder.close();
                            } else {
                                if let Some(first) = stroke.points.first() {
                                    builder.move_to(pt(first));
                                }
                                for p in stroke.points.iter().skip(1) {
                                    builder.line_to(pt(p));
                                }
                                if stroke.points.len() == 1 {
                                    let p0 = stroke.points[0];
                                    builder.line_to(gpui::point(
                                        px(p0.x as f32 + 0.5),
                                        px(p0.y as f32),
                                    ));
                                }
                            }
                        }
                    }
                    if let Ok(path) = builder.build() {
                        window.paint_path(path, color);
                    }
                }
                for (x, y, color) in &cursors {
                    let mut builder = gpui::PathBuilder::stroke(px(6.));
                    builder.move_to(gpui::point(px(*x), px(*y)));
                    builder.line_to(gpui::point(px(*x + 0.5), px(*y)));
                    if let Ok(path) = builder.build() {
                        window.paint_path(path, gpui::rgb(*color));
                    }
                }
                if cursor_focused && let Some((kx, ky)) = keyboard_cursor {
                    let mut builder = gpui::PathBuilder::stroke(px(1.5));
                    builder.move_to(gpui::point(px(kx as f32 - 6.0), px(ky as f32 - 6.0)));
                    builder.line_to(gpui::point(px(kx as f32 + 6.0), px(ky as f32 - 6.0)));
                    builder.line_to(gpui::point(px(kx as f32 + 6.0), px(ky as f32 + 6.0)));
                    builder.line_to(gpui::point(px(kx as f32 - 6.0), px(ky as f32 + 6.0)));
                    builder.close();
                    if let Ok(path) = builder.build() {
                        window.paint_path(path, gpui::rgb(0xf0b232));
                    }
                }
            },
        )
        .w(px(640.))
        .h(px(480.));

        let tools: [(&str, Msg); 7] = [
            ("pen", Msg::DrawToolPen),
            ("eraser", Msg::DrawToolEraser),
            ("line", Msg::DrawToolLine),
            ("rect", Msg::DrawToolRect),
            ("circle", Msg::DrawToolCircle),
            ("fill", Msg::DrawToolFill),
            ("text", Msg::DrawToolText),
        ];
        let active_tool = panel.active_tool.clone();
        let active_color = panel.active_color.clone();
        let active_size = panel.active_size;
        let swatches = [
            "#1a1a2e", "#ff0000", "#00aa00", "#0000ff", "#f0b232", "#ff00ff", "#00cccc", "#ffffff",
        ];
        let me = self
            .state
            .me
            .as_ref()
            .map(|u| u.id.clone())
            .unwrap_or_default();
        let is_host = panel.is_host(&me);
        let mut toolbar = div()
            .flex()
            .flex_wrap()
            .gap_1()
            .text_size(kit::text(kit::LABEL));
        for (i, (tool, msg)) in tools.iter().enumerate() {
            let tool_name = tool.to_string();
            let label = tx(*msg);
            let active = *tool == active_tool.as_str();
            toolbar = toolbar.child({
                let name = label;
                self.press(
                    kit::chip(name.clone(), active),
                    Press::new(format!("draw-activity-tool-{}", i), name.clone()).on(active),
                    cx,
                    move |v, _, cx| {
                        v.act(
                            |s| {
                                let (color, size) = s
                                    .draw_activity
                                    .as_ref()
                                    .map(|p| (p.active_color.clone(), p.active_size))
                                    .unwrap_or_else(|| ("#1a1a2e".into(), 4));
                                s.draw_set_tool(&tool_name, &color, size)
                            },
                            cx,
                        );
                        cx.notify();
                    },
                )
            });
        }
        let mut swatch_row = div()
            .flex()
            .gap_1()
            .items_center()
            .child(tx(Msg::DrawColor));
        for (i, hex) in swatches.iter().enumerate() {
            let hex_owned = hex.to_string();
            let tool_now = active_tool.clone();
            let size_now = active_size;
            let value = u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0xffffff);
            swatch_row = swatch_row.child({
                self.press(
                    div()
                        .size(px(24.))
                        .rounded(px(12.))
                        .border_2()
                        .border_color(if *hex == active_color.as_str() {
                            theme::rgb(theme::WARN)
                        } else {
                            theme::rgb(theme::EDGE)
                        })
                        .bg(gpui::rgb(value)),
                    Press::new(
                        format!("draw-activity-color-{}", i),
                        format!("{} {hex}", tx(Msg::DrawColor)),
                    ),
                    cx,
                    move |v, _, cx| {
                        let tool = tool_now.clone();
                        v.act(|s| s.draw_set_tool(&tool, &hex_owned, size_now), cx);
                        cx.notify();
                    },
                )
            });
        }
        let sizes: [u8; 8] = [1, 2, 4, 6, 10, 16, 24, 40];
        let size_index = sizes.iter().position(|s| *s >= active_size).unwrap_or(2);
        let smaller = sizes[size_index.saturating_sub(1)];
        let larger = sizes[(size_index + 1).min(sizes.len() - 1)];
        let tool_for_size_down = active_tool.clone();
        let color_for_size_down = active_color.clone();
        let tool_for_size_up = active_tool.clone();
        let color_for_size_up = active_color.clone();
        let opacity_pct = (panel.active_opacity * 100.0).round() as u32;
        let opacity_steps = [1.0f64, 0.75, 0.5, 0.25];
        let opacity_index = opacity_steps
            .iter()
            .position(|o| (*o - panel.active_opacity).abs() < 0.01)
            .unwrap_or(0);
        let next_opacity = opacity_steps[(opacity_index + 1) % opacity_steps.len()];

        let participants_line = panel
            .participants
            .iter()
            .map(|p| {
                if panel.host_user_id.as_deref() == Some(p.user_id.as_str()) {
                    format!("{} ({})", p.display_name, tx(Msg::WatchHostBadge))
                } else {
                    p.display_name.clone()
                }
            })
            .collect::<Vec<_>>()
            .join(" · ");

        let mut canvas_wrap = div()
            .relative()
            .track_focus(&self.draw_activity_focus)
            .w(px(640.))
            .h(px(480.))
            .bg(gpui::rgb(0xffffff))
            .border_1()
            .border_color(theme::rgb(theme::EDGE))
            .child(canvas_el)
            .child(a11y::track(a11y::DRAW_ACTIVITY_BOARD.0, &self.bounds));
        for stroke in &panel.strokes {
            if stroke.tool != "text" {
                continue;
            }
            if let (Some(first), Some(text)) = (stroke.points.first(), stroke.text.as_ref()) {
                canvas_wrap = canvas_wrap.child(
                    div()
                        .absolute()
                        .left(px(first.x.max(0) as f32))
                        .top(px(first.y.max(0) as f32))
                        .text_color(gpui::rgb(
                            u32::from_str_radix(stroke.color.trim_start_matches('#'), 16)
                                .unwrap_or(0x1a1a2e),
                        ))
                        .child(text.clone()),
                );
            }
        }
        let canvas_wrap = canvas_wrap
            .on_key_down(
                cx.listener(|view, event: &gpui::KeyDownEvent, _window, cx| {
                    let modifiers = event.keystroke.modifiers;
                    let key = event.keystroke.key.as_str();
                    if modifiers.secondary() && key == "z" && !event.is_held {
                        view.act(|s| s.draw_undo(), cx);
                        cx.notify();
                        return;
                    }
                    let panel = view.state.draw_activity.as_ref();
                    // What the keyboard makes of the keys, capitals and accents included.
                    let writes = panel.is_some_and(|p| p.active_tool == "text");
                    let typed = event.keystroke.key_char.clone();
                    let typed = typed.filter(|t| writes && !t.chars().any(char::is_control));
                    if let Some(text) = typed {
                        cx.stop_propagation();
                        view.state.draw_type_text(&text);
                        cx.notify();
                        return;
                    }
                    if modifiers.modified() {
                        return;
                    }
                    let step = 8;
                    let cur = panel.and_then(|p| p.keyboard_cursor).unwrap_or((320, 240));
                    match key {
                        "up" | "down" | "left" | "right" => {
                            let (nx, ny) = match key {
                                "up" => (cur.0, cur.1 - step),
                                "down" => (cur.0, cur.1 + step),
                                "left" => (cur.0 - step, cur.1),
                                _ => (cur.0 + step, cur.1),
                            };
                            cx.stop_propagation();
                            let (x, y) = (nx.clamp(0, 640), ny.clamp(0, 480));
                            if let Some(p) = view.state.draw_activity.as_mut() {
                                p.keyboard_cursor = Some((x, y));
                            }
                            // The pen is down after Enter, until the next one.
                            let point = crate::draw_ui::StrokePoint { x, y };
                            view.act(|s| s.draw_append_points(vec![point]), cx);
                            cx.notify();
                        }
                        "enter" | "space" if !event.is_held => {
                            cx.stop_propagation();
                            let (x, y) = (cur.0, cur.1);
                            view.act(
                                |s| {
                                    let is_text = s
                                        .draw_activity
                                        .as_ref()
                                        .is_some_and(|p| p.active_tool == "text");
                                    if is_text {
                                        s.draw_commit_text(x, y)
                                    } else {
                                        let panel = s.draw_activity.as_ref();
                                        let down = panel.is_some_and(|p| p.local_stroke.is_some());
                                        let fills = panel.is_some_and(|p| p.active_tool == "fill");
                                        let mut cmds = match down {
                                            true => vec![],
                                            false => s.draw_begin_stroke(x, y),
                                        };
                                        if down || fills {
                                            cmds.extend(s.draw_end_stroke());
                                        }
                                        cmds
                                    }
                                },
                                cx,
                            );
                            cx.notify();
                        }
                        "backspace" => {
                            view.state.draw_backspace_text();
                            cx.notify();
                        }
                        other if !event.is_held && other.chars().count() == 1 => {
                            let ch = other.chars().next().unwrap();
                            if let Some(tool) = match ch {
                                '1' | 'p' => Some("pen"),
                                '2' | 'e' => Some("eraser"),
                                '3' | 'l' => Some("line"),
                                '4' | 'r' => Some("rect"),
                                '5' | 'c' => Some("circle"),
                                '6' | 'f' => Some("fill"),
                                '7' | 't' => Some("text"),
                                _ => None,
                            } {
                                view.act(
                                    |s| {
                                        let (color, size) = s
                                            .draw_activity
                                            .as_ref()
                                            .map(|p| (p.active_color.clone(), p.active_size))
                                            .unwrap_or_else(|| ("#1a1a2e".into(), 4));
                                        s.draw_set_tool(tool, &color, size)
                                    },
                                    cx,
                                );
                                cx.notify();
                            }
                        }
                        _ => {}
                    }
                }),
            )
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |view, event: &gpui::MouseDownEvent, _window, cx| {
                    let (ox, oy) = origin_for_mouse
                        .lock()
                        .ok()
                        .and_then(|c| *c)
                        .unwrap_or((0.0, 0.0));
                    let x = ((f32::from(event.position.x) - ox).round() as i32).clamp(0, 640);
                    let y = ((f32::from(event.position.y) - oy).round() as i32).clamp(0, 480);
                    view.act(
                        |s| {
                            let is_text = s
                                .draw_activity
                                .as_ref()
                                .is_some_and(|p| p.active_tool == "text");
                            if is_text {
                                s.draw_commit_text(x, y)
                            } else {
                                s.draw_begin_stroke(x, y)
                            }
                        },
                        cx,
                    );
                    cx.notify();
                }),
            )
            .on_mouse_move(
                cx.listener(move |view, event: &gpui::MouseMoveEvent, _window, cx| {
                    let (ox, oy) = origin_for_move
                        .lock()
                        .ok()
                        .and_then(|c| *c)
                        .unwrap_or((0.0, 0.0));
                    let x = ((f32::from(event.position.x) - ox).round() as i32).clamp(0, 640);
                    let y = ((f32::from(event.position.y) - oy).round() as i32).clamp(0, 480);
                    let now = now_ms();
                    let send_cursor = now - view.last_draw_cursor_ms >= 50.0;
                    if send_cursor {
                        view.last_draw_cursor_ms = now;
                    }
                    view.act(
                        |s| {
                            let point = crate::draw_ui::StrokePoint { x, y };
                            let mut cmds = s.draw_append_points(vec![point]);
                            if send_cursor {
                                cmds.extend(s.draw_cursor(x as f64 / 640.0, y as f64 / 480.0));
                            }
                            cmds
                        },
                        cx,
                    );
                    cx.notify();
                }),
            )
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|view, _event: &gpui::MouseUpEvent, _window, cx| {
                    view.act(|s| s.draw_end_stroke(), cx);
                    cx.notify();
                }),
            );

        let leave = self.press(
            kit::button(tx(Msg::Leave), kit::Look::Soft),
            Press::new("draw-activity-leave", tx(Msg::Leave)),
            cx,
            move |v, _, cx| v.act(|s| s.leave_draw_activity(), cx),
        );
        let title = tx(Msg::DrawTogetherActivity);
        let leave = Some(leave.into_any_element());
        let mut panel_el = kit::scene("draw-activity-panel", Icon::Edit, title, leave)
            .child(
                div()
                    .relative()
                    .text_size(kit::text(kit::LABEL))
                    .text_color(theme::rgb(theme::MUTED))
                    .child(format!(
                        "{}: {}",
                        tx(Msg::DrawParticipants),
                        participants_line
                    ))
                    .child(a11y::track(a11y::DRAW_ACTIVITY_STATUS.0, &self.bounds)),
            )
            .child(toolbar)
            .child(
                swatch_row
                    .child({
                        let name = "−";
                        self.press(
                            kit::button(name, kit::Look::Soft),
                            Press::new(
                                "draw-activity-size-down",
                                format!("{} −", tx(Msg::DrawSizeLabel)),
                            ),
                            cx,
                            move |v, _, cx| {
                                let tool = tool_for_size_down.clone();
                                let color = color_for_size_down.clone();
                                v.act(|s| s.draw_set_tool(&tool, &color, smaller), cx);
                                cx.notify();
                            },
                        )
                    })
                    .child(div().text_size(kit::text(kit::LABEL)).child(format!(
                        "{} {}",
                        tx(Msg::DrawSizeLabel),
                        active_size
                    )))
                    .child({
                        let name = "+";
                        self.press(
                            kit::button(name, kit::Look::Soft),
                            Press::new(
                                "draw-activity-size-up",
                                format!("{} +", tx(Msg::DrawSizeLabel)),
                            ),
                            cx,
                            move |v, _, cx| {
                                let tool = tool_for_size_up.clone();
                                let color = color_for_size_up.clone();
                                v.act(|s| s.draw_set_tool(&tool, &color, larger), cx);
                                cx.notify();
                            },
                        )
                    })
                    .child({
                        let name =
                            format!("{} {}", tx(Msg::DrawOpacity), i18n::percent(opacity_pct, 0));
                        self.press(
                            kit::button(name.clone(), kit::Look::Soft),
                            Press::new("draw-activity-opacity", name.clone()),
                            cx,
                            move |v, _, cx| {
                                v.act(|s| s.draw_set_opacity(next_opacity), cx);
                                cx.notify();
                            },
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_1()
                    .text_size(kit::text(kit::LABEL))
                    .child({
                        let name = tx(Msg::DrawUndo);
                        self.press(
                            kit::button(name.clone(), kit::Look::Soft),
                            Press::new("draw-activity-undo", name.clone()),
                            cx,
                            move |v, _, cx| {
                                v.act(|s| s.draw_undo(), cx);
                                cx.notify();
                            },
                        )
                    })
                    .when(is_host, |row| {
                        row.child({
                            let name = tx(Msg::DrawClear);
                            self.press(
                                kit::button(name.clone(), kit::Look::Soft),
                                Press::new("draw-activity-clear", name.clone()),
                                cx,
                                move |v, _, cx| {
                                    v.act(|s| s.draw_clear(), cx);
                                    cx.notify();
                                },
                            )
                        })
                    }),
            )
            .child(canvas_wrap);
        if panel.active_tool == "text" {
            panel_el = panel_el.child(
                div()
                    .text_size(kit::text(kit::LABEL))
                    .child(panel.text_draft.clone()),
            );
        }
        if let Some(notice) = panel.notice.as_ref() {
            panel_el = panel_el.child(
                div()
                    .text_size(kit::text(kit::LABEL))
                    .text_color(theme::rgb(theme::WARN))
                    .child(notice.clone()),
            );
        }
        Some(panel_el.into_any_element())
    }

    pub(super) fn draw_panel(
        &self,
        _window: &Window,
        cx: &Context<Self>,
    ) -> Option<gpui::AnyElement> {
        let draw = self.state.draw.as_ref()?;
        if !draw.joined {
            return None;
        }
        let strokes = draw.strokes.clone();
        let origin_cell = std::sync::Arc::new(std::sync::Mutex::new(None::<(f32, f32)>));
        let origin_for_prepaint = origin_cell.clone();
        let origin_for_mouse = origin_cell.clone();
        let origin_for_mouse_move = origin_cell.clone();
        let canvas_el = canvas(
            move |bounds, _window, _cx| {
                if let Ok(mut cell) = origin_for_prepaint.lock() {
                    *cell = Some((f32::from(bounds.origin.x), f32::from(bounds.origin.y)));
                }
                bounds
            },
            move |_bounds, _prepaint, window, _cx| {
                for stroke in &strokes {
                    if stroke.points.is_empty() {
                        continue;
                    }
                    let color = if stroke.tool == crate::draw_ui::Tool::Eraser {
                        gpui::rgb(0x1f2023) // background color acts as eraser
                    } else {
                        gpui::rgb(if stroke.color.starts_with('#') {
                            u32::from_str_radix(stroke.color.trim_start_matches('#'), 16)
                                .unwrap_or(0xffffff)
                        } else {
                            0xffffff
                        })
                    };
                    // Use PathBuilder for proper stroke rendering.
                    let mut builder = gpui::PathBuilder::stroke(px(stroke.width.max(1) as f32));
                    match stroke.tool {
                        crate::draw_ui::Tool::Line => {
                            if let (Some(first), Some(last)) =
                                (stroke.points.first(), stroke.points.last())
                            {
                                builder
                                    .move_to(gpui::point(px(first.x as f32), px(first.y as f32)));
                                builder.line_to(gpui::point(px(last.x as f32), px(last.y as f32)));
                            }
                        }
                        crate::draw_ui::Tool::Rect => {
                            if stroke.points.len() >= 2 {
                                let first = &stroke.points[0];
                                let last = &stroke.points[stroke.points.len() - 1];
                                builder
                                    .move_to(gpui::point(px(first.x as f32), px(first.y as f32)));
                                builder.line_to(gpui::point(px(last.x as f32), px(first.y as f32)));
                                builder.line_to(gpui::point(px(last.x as f32), px(last.y as f32)));
                                builder.line_to(gpui::point(px(first.x as f32), px(last.y as f32)));
                                builder.close();
                            }
                        }
                        crate::draw_ui::Tool::Circle => {
                            if stroke.points.len() >= 2 {
                                let first = &stroke.points[0];
                                let last = &stroke.points[stroke.points.len() - 1];
                                let cx = (first.x + last.x) as f32 / 2.0;
                                let cy = (first.y + last.y) as f32 / 2.0;
                                let rx = ((last.x - first.x).abs() as f32) / 2.0;
                                let ry = ((last.y - first.y).abs() as f32) / 2.0;
                                // Approximate circle with 32 line segments.
                                let steps = 32;
                                for i in 0..=steps {
                                    let angle = (i as f32 / steps as f32) * std::f32::consts::TAU;
                                    let px_ = cx + rx * angle.cos();
                                    let py_ = cy + ry * angle.sin();
                                    if i == 0 {
                                        builder.move_to(gpui::point(gpui::px(px_), gpui::px(py_)));
                                    } else {
                                        builder.line_to(gpui::point(gpui::px(px_), gpui::px(py_)));
                                    }
                                }
                                builder.close();
                            }
                        }
                        _ => {
                            if let Some(first) = stroke.points.first() {
                                builder
                                    .move_to(gpui::point(px(first.x as f32), px(first.y as f32)));
                            }
                            for p in stroke.points.iter().skip(1) {
                                builder.line_to(gpui::point(px(p.x as f32), px(p.y as f32)));
                            }
                        }
                    }
                    if let Ok(path) = builder.build() {
                        window.paint_path(path, color);
                    }
                }
            },
        )
        .w(px(640.))
        .h(px(480.))
        // The colour the eraser paints with, in every theme.
        .bg(gpui::rgb(0x1f2023))
        .border_1()
        .border_color(theme::rgb(theme::LINE));
        let active = draw.active_tool;
        let panel = kit::scene("draw-panel", Icon::Edit, i18n::t(Msg::DrawTogetherActivity), None)
            .child(div().flex().gap_2().children([i18n::t(Msg::DrawToolPen), i18n::t(Msg::DrawToolEraser)].iter().enumerate().map(|(i, label)| {
                let tool = if i == 1 { crate::draw_ui::Tool::Eraser } else { crate::draw_ui::Tool::Pen };
                { let name = *label; self.press(kit::chip(name, active == tool), Press::new(format!("tool-{}", i), name).on(active == tool), cx, move |view, _, cx| {
                        view.act(|s| {
                            if let Some(draw) = s.draw.as_mut() {
                                draw.active_tool = tool;
                            }
                            vec![]
                        }, cx);
                        cx.notify();
                    }) }
            })))
            .child(div().relative().track_focus(&self.draw_canvas_focus).child(canvas_el)
                .on_key_down(cx.listener(|view, event: &gpui::KeyDownEvent, _window, cx| {
                    if event.keystroke.modifiers.modified() { return; }
                    let key = event.keystroke.key.as_str();
                    // Arrow-key navigation for accessibility.
                    let step = 8;
                    let cur = view.state.draw.as_ref().map(|d| d.cursor.unwrap_or((320, 240))).unwrap_or((320, 240));
                    let (nx, ny) = match key {
                        "up" => (cur.0, cur.1 - step),
                        "down" => (cur.0, cur.1 + step),
                        "left" => (cur.0 - step, cur.1),
                        "right" => (cur.0 + step, cur.1),
                        "space" | "enter" => {
                            let Some(me) = view.state.me.as_ref().map(|u| u.id.clone()) else { return; };
                            let me2 = me.clone();
                            let (cx_, cy_) = (cur.0, cur.1);
                            view.act(move |s| {
                                let (finished, channel_id) = match s.draw.as_mut() {
                                    Some(draw) => {
                                        draw.begin_stroke_as(&me2, cx_, cy_);
                                        let st = draw.end_stroke();
                                        let cid = draw.channel_id.clone();
                                        (st, cid)
                                    }
                                    None => (None, None),
                                };
                                match (finished, channel_id) {
                                    (Some(st), Some(cid)) => {
                                        let tool_str = match st.tool {
                                            crate::draw_ui::Tool::Pen => "pen",
                                            crate::draw_ui::Tool::Eraser => "eraser",
                                            crate::draw_ui::Tool::Line => "line",
                                            crate::draw_ui::Tool::Rect => "rect",
                                            crate::draw_ui::Tool::Circle => "circle",
                                        };
                                        let payload = serde_json::json!({
                                            "id": st.id,
                                            "tool": tool_str,
                                            "color": st.color,
                                            "width": st.width,
                                            "points": st.points.iter().map(|p| serde_json::json!({"x": p.x, "y": p.y})).collect::<Vec<_>>(),
                                            "userId": st.user_id,
                                            "ts": st.ts,
                                        });
                                        vec![crate::state::Command::CanvasDraw { channel_id: cid, stroke: payload }]
                                    }
                                    _ => vec![],
                                }
                            }, cx);
                            (cur.0, cur.1)
                        }
                        _ => return,
                    };
                    // Clamp cursor to canvas bounds.
                    let nx = nx.clamp(0, 640);
                    let ny = ny.clamp(0, 480);
                    if let Some(draw) = view.state.draw.as_mut() {
                        draw.cursor = Some((nx, ny));
                    }
                    cx.notify();
                }))
                .on_mouse_down(MouseButton::Left, cx.listener(move |view, event: &gpui::MouseDownEvent, _window, cx| {
                    let (ox, oy) = origin_for_mouse.lock().ok().and_then(|c| *c).unwrap_or((0.0, 0.0));
                    let x = (f32::from(event.position.x) - ox) as i32;
                    let y = (f32::from(event.position.y) - oy) as i32;
                    let Some(me) = view.state.me.as_ref().map(|u| u.id.clone()) else { return; };
                    view.act(|s| {
                        if let Some(draw) = s.draw.as_mut() {
                            draw.begin_stroke_as(&me, x, y);
                        }
                        vec![]
                    }, cx);
                    cx.notify();
                }))
                .on_mouse_move(cx.listener(move |view, event: &gpui::MouseMoveEvent, _window, cx| {
                    let (ox, oy) = origin_for_mouse_move.lock().ok().and_then(|c| *c).unwrap_or((0.0, 0.0));
                    let x = (f32::from(event.position.x) - ox) as i32;
                    let y = (f32::from(event.position.y) - oy) as i32;
                    view.act(|s| {
                        if let Some(draw) = s.draw.as_mut() {
                            draw.append_point(x, y);
                        }
                        vec![]
                    }, cx);
                    cx.notify();
                }))
                .on_mouse_up(MouseButton::Left, cx.listener(|view, _event: &gpui::MouseUpEvent, _window, cx| {
                    view.act(|s| {
                        let finished = s.draw.as_mut().and_then(|d| d.end_stroke());
                        let channel_id = s.draw.as_ref().and_then(|d| d.channel_id.clone());
                        match (finished, channel_id) {
                            (Some(st), Some(cid)) => {
                                let tool_str = match st.tool {
                                    crate::draw_ui::Tool::Pen => "pen",
                                    crate::draw_ui::Tool::Eraser => "eraser",
                                    crate::draw_ui::Tool::Line => "line",
                                    crate::draw_ui::Tool::Rect => "rect",
                                    crate::draw_ui::Tool::Circle => "circle",
                                };
                                let payload = serde_json::json!({
                                    "id": st.id,
                                    "tool": tool_str,
                                    "color": st.color,
                                    "width": st.width,
                                    "points": st.points.iter().map(|p| serde_json::json!({"x": p.x, "y": p.y})).collect::<Vec<_>>(),
                                    "userId": st.user_id,
                                    "ts": st.ts,
                                });
                                vec![crate::state::Command::CanvasDraw { channel_id: cid, stroke: payload }]
                            }
                            _ => vec![],
                        }
                    }, cx);
                    cx.notify();
                })))
            .child(div().text_size(kit::text(kit::LABEL)).text_color(theme::rgb(theme::TEXT)).child(i18n::tf(Msg::DrawStrokes, &[("n", &draw.strokes.len().to_string())])))
            .child(div().flex().gap_2().child(
                { let name = i18n::t(Msg::DrawUndo); self.press(kit::button(name, kit::Look::Soft), Press::new("draw-undo", name), cx, move |view, _, cx| {
                        view.act(|s| {
                            let me = s.me.as_ref().map(|u| u.id.clone()).unwrap_or_default();
                            let (stroke_id, channel_id) = match s.draw.as_mut() {
                                Some(d) => (d.undo_last(&me), d.channel_id.clone()),
                                None => (None, None),
                            };
                            match (stroke_id, channel_id) {
                                (Some(id), Some(cid)) => vec![crate::state::Command::CanvasStrokeDelete { channel_id: cid, stroke_id: id }],
                                _ => vec![],
                            }
                        }, cx);
                        cx.notify();
                    }) }
            ).child(
                { let name = i18n::t(Msg::DrawClear); self.press(kit::button(name, kit::Look::Soft), Press::new("draw-clear", name), cx, move |view, _, cx| {
                        view.act(|s| {
                            if let Some(draw) = s.draw.as_mut() {
                                draw.clear();
                            }
                            let channel_id = s.draw.as_ref().and_then(|d| d.channel_id.clone());
                            match channel_id {
                                Some(cid) => vec![crate::state::Command::CanvasClear { channel_id: cid }],
                                None => vec![],
                            }
                        }, cx);
                        cx.notify();
                    }) }
            ));
        Some(panel.into_any_element())
    }
}

/// How far the video is, in milliseconds.
fn watched(state: &AppState) -> u64 {
    let watch = state.watch.as_ref();
    watch.map_or(0, |w| w.position_at(now_ms() as u64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_video_is_found_in_its_links() {
        for words in [
            "dQw4w9WgXcQ",
            " https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s ",
            "https://youtu.be/dQw4w9WgXcQ?si=x",
            "https://www.youtube.com/shorts/dQw4w9WgXcQ/",
        ] {
            assert_eq!(video_of(words), "dQw4w9WgXcQ", "{words}");
        }
        assert_eq!(video_of("https://example.org/"), "https:");
        assert_eq!(video_of(""), "");
    }

    #[test]
    fn the_time_of_a_film_has_hours_when_it_needs_them() {
        assert_eq!(clock(65_000), "01:05");
        assert_eq!(clock(3_661_000), "1:01:01");
    }
}
