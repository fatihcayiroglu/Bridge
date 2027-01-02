//! Backend: executes [`Command`]s against the real server on a dedicated tokio runtime and
//! reports [`NetEvent`]s. The GPUI side only sees two channels, so headless tests can drive the
//! UI with a scripted fake instead (see tests/).

use std::{
    collections::VecDeque,
    io,
    sync::{Arc, Mutex},
    time::Duration,
};

use bridge_net::{
    Api, ApiError, FormFile, LoginOutcome, PictureOf, Realtime, RealtimeEvent, Runtime, Sound,
    SoundQuery,
};
use chrono;
use tokio::{
    sync::{
        mpsc::{self, UnboundedReceiver, UnboundedSender},
        oneshot, watch,
    },
    task::{JoinHandle, JoinSet},
};

use bridge_voice::devices::{self, VoiceControls};

use crate::alerts::Attention;
use crate::i18n::{self, Msg, Said};
use crate::{
    calls,
    control::{
        net::SfuNet,
        worker::{self as control_worker, ThisMachine, run_control},
    },
    media,
    messaging::{self, Cmd as MsgCmd, Event as MsgEvent},
    moderation::{self, Cmd as ModerationCmd},
    notes, notifications, sealed,
    search::{self, Cmd as SearchCmd},
    social, stage,
    state::{
        AccessChange, AudioDevices, CanvasEvent, ChessEvent, ChessPromotion, ChessState, Command,
        ConnState, DeviceChoice, Features, NetEvent, Secret, VoicePrefs,
    },
    video::VideoTiles,
    voice::{
        self, CaptureCommand, JoinVoice, MediaSocket, NativeVoice, ProducerEvent, VoiceControl,
        is_room_event, run_voice,
    },
    world::WorldEvent,
};

/// Enumerate OS audio devices (blocking; run off the async workers). Names only, no audio.
fn audio_devices() -> AudioDevices {
    let map = |list: Vec<devices::DeviceInfo>| {
        list.into_iter()
            .map(|d| DeviceChoice {
                id: d.id,
                name: d.name,
                is_default: d.is_default,
            })
            .collect()
    };
    let mut out = AudioDevices {
        host: devices::host_name(),
        ..AudioDevices::default()
    };
    match (devices::input_devices(), devices::output_devices()) {
        (Ok(i), Ok(o)) => {
            out.inputs = map(i);
            out.outputs = map(o);
        }
        (Err(e), _) | (_, Err(e)) => out.error = Some(e.to_string()),
    }
    out
}

fn list_devices(ev: UnboundedSender<NetEvent>) {
    tokio::task::spawn_blocking(move || {
        let _ = ev.send(NetEvent::AudioDevices(audio_devices()));
    });
}

/// The server id of the voice room the backend is currently admitted to, if it is `channel_id`.
/// Chess mutations use the same gate as activity discovery: online, not revoked, same channel.
fn admitted_voice(voice: &watch::Sender<VoiceControl>, channel_id: &str) -> Option<String> {
    let voice = voice.borrow();
    voice
        .requested
        .as_ref()
        .filter(|request| voice.online && !voice.revoked && request.channel_id == channel_id)
        .map(|request| request.server_id.clone())
}

/// Translate one `chess:*` payload into a reducer event. Chess events carry no channel id; the
/// caller attributes them to the admitted voice channel (the room the server broadcast to).
fn chess_event(event: &str, payload: &serde_json::Value) -> Option<ChessEvent> {
    let color = || {
        payload
            .get("color")
            .and_then(serde_json::Value::as_str)
            .filter(|color| *color == "w" || *color == "b")
            .map(str::to_string)
    };
    let state = || payload.get("state").and_then(ChessState::from_json);
    match event {
        "chess:joined" => state().map(|state| ChessEvent::Joined {
            color: color(),
            state,
        }),
        "chess:state" => state().map(|state| ChessEvent::State {
            color: color(),
            state,
        }),
        "chess:started" => state().map(|state| ChessEvent::Started { state }),
        "chess:move_applied" => state().map(|state| ChessEvent::MoveApplied { state }),
        "chess:invalid" => payload
            .get("reason")
            .and_then(serde_json::Value::as_str)
            .map(|reason| ChessEvent::Invalid {
                reason: reason.to_string(),
            }),
        "chess:game_over" => Some(ChessEvent::GameOver {
            result: payload
                .get("result")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("draw")
                .to_string(),
            reason: payload
                .get("reason")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("Oyun bitti.")
                .to_string(),
            state: state()?,
        }),
        "chess:draw_offered" => payload
            .get("by")
            .and_then(serde_json::Value::as_str)
            .map(|by| ChessEvent::DrawOffered { by: by.to_string() }),
        _ => None,
    }
}

/// Translate one `canvas:*` payload into a reducer event. Canvas events carry a
/// channelId; the caller validates that it matches the joined canvas.
fn canvas_event(event: &str, payload: &serde_json::Value) -> Option<CanvasEvent> {
    let channel_id = payload
        .get("channelId")
        .and_then(serde_json::Value::as_str)?;
    let _ = channel_id;
    match event {
        "canvas:state-sync" => {
            let strokes = payload
                .get("strokes")
                .and_then(serde_json::Value::as_array)
                .cloned()
                .unwrap_or_default();
            let cleared_at = payload.get("clearedAt").and_then(serde_json::Value::as_u64);
            Some(CanvasEvent::StateSync {
                strokes,
                cleared_at,
            })
        }
        "canvas:draw" => {
            let stroke = payload.get("stroke").cloned()?;
            Some(CanvasEvent::Draw { stroke })
        }
        "canvas:stroke-delete" => {
            let stroke_id = payload
                .get("strokeId")
                .and_then(serde_json::Value::as_str)?
                .to_string();
            Some(CanvasEvent::StrokeDelete { stroke_id })
        }
        "canvas:clear" => {
            let cleared_at = payload.get("clearedAt").and_then(serde_json::Value::as_u64);
            Some(CanvasEvent::Clear { cleared_at })
        }
        _ => None,
    }
}

fn draw_points(value: &serde_json::Value) -> Option<Vec<crate::draw_ui::StrokePoint>> {
    let arr = value.as_array()?;
    let points: Vec<crate::draw_ui::StrokePoint> = arr
        .iter()
        .filter_map(|p| {
            let o = p.as_object()?;
            let x = o.get("x").and_then(|v| v.as_f64())?;
            let y = o.get("y").and_then(|v| v.as_f64())?;
            if !x.is_finite() || !y.is_finite() || x.abs() > 1_000_000.0 || y.abs() > 1_000_000.0 {
                return None;
            }
            Some(crate::draw_ui::StrokePoint {
                x: x.round() as i32,
                y: y.round() as i32,
            })
        })
        .collect();
    (!points.is_empty()).then_some(points)
}

fn json_str<'a>(payload: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(serde_json::Value::as_str)
}

fn json_u64(payload: &serde_json::Value, key: &str) -> Option<u64> {
    payload.get(key).and_then(serde_json::Value::as_u64)
}

/// Translate one `draw:*` activity payload. Stroke packets carry no session
/// id (the voice-attempt stamp is the scope); `draw:state` carries both ids.
fn draw_activity_event(
    event: &str,
    payload: &serde_json::Value,
) -> Option<crate::state::DrawActivityEvent> {
    use crate::state::DrawActivityEvent as E;
    Some(match event {
        "draw:state" => E::State {
            session_id: json_str(payload, "sessionId")?.to_string(),
            strokes: payload
                .get("strokes")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default(),
            participants: payload
                .get("participants")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default(),
        },
        "draw:stroke" => E::Stroke {
            stroke: payload.clone(),
            point_offset: payload
                .get("pointOffset")
                .and_then(|v| v.as_u64())
                .and_then(|n| usize::try_from(n).ok()),
        },
        "draw:stroke-end" => E::StrokeEnd {
            stroke_id: json_str(payload, "strokeId")?.to_string(),
            points: payload.get("points").and_then(draw_points),
        },
        "draw:undo" => E::Undo {
            stroke_id: json_str(payload, "strokeId")?.to_string(),
            by_user_id: json_str(payload, "byUserId")?.to_string(),
        },
        "draw:clear" => E::Clear,
        "draw:ended" => E::Ended,
        "draw:host-changed" => E::HostChanged {
            new_host_user_id: json_str(payload, "newHostUserId").map(str::to_string),
        },
        "draw:participant-joined" => E::ParticipantJoined {
            user_id: json_str(payload, "userId")?.to_string(),
            display_name: json_str(payload, "displayName")
                .unwrap_or_default()
                .to_string(),
            color: json_str(payload, "color").unwrap_or("#2d9cdb").to_string(),
        },
        "draw:participant-left" => E::ParticipantLeft {
            user_id: json_str(payload, "userId")?.to_string(),
            display_name: json_str(payload, "displayName")
                .unwrap_or_default()
                .to_string(),
            still_present: payload
                .get("stillPresent")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
        },
        "draw:cursor" => E::Cursor {
            user_id: json_str(payload, "userId")?.to_string(),
            x: payload.get("x").and_then(|v| v.as_f64())?,
            y: payload.get("y").and_then(|v| v.as_f64())?,
        },
        "draw:tool" => E::Tool {
            user_id: json_str(payload, "userId")?.to_string(),
            tool: json_str(payload, "tool").unwrap_or("pen").to_string(),
            color: json_str(payload, "color").unwrap_or("#ffffff").to_string(),
            size: payload
                .get("size")
                .and_then(|v| v.as_u64())
                .unwrap_or(2)
                .min(100) as u8,
        },
        "draw:error" => E::Error {
            message: json_str(payload, "message")
                .unwrap_or("Draw error.")
                .to_string(),
        },
        _ => return None,
    })
}

/// The `queue` of a `wt:*` payload; items that are not whole are left out.
fn watch_queue(payload: &serde_json::Value) -> Option<Vec<crate::state::WatchQueued>> {
    let items = payload.get("queue")?.as_array()?;
    Some(
        items
            .iter()
            .filter_map(|q| {
                Some(crate::state::WatchQueued {
                    id: json_str(q, "id")?.to_string(),
                    video_id: json_str(q, "videoId")?.to_string(),
                    added_by: json_str(q, "addedBy")?.to_string(),
                    added_by_name: json_str(q, "addedByName").unwrap_or_default().to_string(),
                })
            })
            .collect(),
    )
}

/// Translate one `wt:*` Watch Together payload.
fn watch_event(event: &str, payload: &serde_json::Value) -> Option<crate::state::WatchEvent> {
    use crate::state::WatchEvent as E;
    Some(match event {
        "wt:state" => E::State {
            session_id: json_str(payload, "sessionId")?.to_string(),
            video_id: json_str(payload, "videoId").map(str::to_string),
            playing: payload
                .get("playing")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            position_ms: json_u64(payload, "positionMs")?,
            updated_at: json_u64(payload, "updatedAt").unwrap_or(0),
            revision: json_u64(payload, "revision").unwrap_or(0),
            participants: payload
                .get("participants")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|p| {
                            p.as_str().map(str::to_string).or_else(|| {
                                p.get("userId").and_then(|v| v.as_str()).map(str::to_string)
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
            names: payload
                .get("participants")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|p| {
                            let id = p.get("userId")?.as_str()?;
                            let name = p.get("displayName")?.as_str()?;
                            Some((id.to_string(), name.to_string()))
                        })
                        .collect()
                })
                .unwrap_or_default(),
            host_user_id: json_str(payload, "hostUserId").map(str::to_string),
            queue: watch_queue(payload).unwrap_or_default(),
        },
        "wt:load" => E::Load {
            video_id: json_str(payload, "videoId")?.to_string(),
            revision: json_u64(payload, "revision")?,
            queue: watch_queue(payload),
        },
        "wt:queue" => E::Queue {
            queue: watch_queue(payload)?,
            revision: json_u64(payload, "revision")?,
        },
        "wt:play" => E::Play {
            position_ms: json_u64(payload, "positionMs")?,
            updated_at: json_u64(payload, "updatedAt").unwrap_or(0),
            revision: json_u64(payload, "revision")?,
        },
        "wt:pause" => E::Pause {
            position_ms: json_u64(payload, "positionMs")?,
            updated_at: json_u64(payload, "updatedAt").unwrap_or(0),
            revision: json_u64(payload, "revision")?,
        },
        "wt:seek" => E::Seek {
            position_ms: json_u64(payload, "positionMs")?,
            updated_at: json_u64(payload, "updatedAt").unwrap_or(0),
            revision: json_u64(payload, "revision")?,
        },
        "wt:participant-joined" => E::ParticipantJoined {
            user_id: json_str(payload, "userId")?.to_string(),
            display_name: json_str(payload, "displayName").map(str::to_string),
        },
        "wt:participant-left" => E::ParticipantLeft {
            user_id: json_str(payload, "userId")?.to_string(),
        },
        "wt:host-changed" => E::HostChanged {
            new_host_user_id: json_str(payload, "newHostUserId").map(str::to_string),
        },
        "wt:ended" => E::Ended,
        "wt:error" => E::Error {
            message: json_str(payload, "message")
                .unwrap_or("Watch error.")
                .to_string(),
        },
        _ => return None,
    })
}

fn chess_move_payload(
    channel_id: String,
    session_id: String,
    from: String,
    to: String,
    promote_to: Option<ChessPromotion>,
) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "channelId": channel_id,
        "sessionId": session_id,
        "from": from,
        "to": to,
    });
    if let Some(promotion) = promote_to {
        payload["promoteTo"] = serde_json::json!(promotion.wire());
    }
    payload
}

/// Legacy packets omit both fields. A scoped packet must name both the room and session.
fn chess_session_scope(payload: &serde_json::Value, channel_id: &str) -> Option<Option<String>> {
    match (payload.get("channelId"), payload.get("sessionId")) {
        (None, None) => Some(None),
        (Some(channel), Some(session)) if channel.as_str() == Some(channel_id) => session
            .as_str()
            .filter(|id| !id.is_empty())
            .map(|id| Some(id.to_owned())),
        _ => None,
    }
}

/// UI-side handle: send commands, receive events.
pub struct BackendLink {
    pub commands: UnboundedSender<Command>,
    pub events: UnboundedReceiver<NetEvent>,
}

/// Test/fake side of a link.
pub struct BackendPeer {
    pub commands: UnboundedReceiver<Command>,
    pub events: UnboundedSender<NetEvent>,
}

pub fn link() -> (BackendLink, BackendPeer) {
    let (ctx, crx) = mpsc::unbounded_channel();
    let (etx, erx) = mpsc::unbounded_channel();
    (
        BackendLink {
            commands: ctx,
            events: erx,
        },
        BackendPeer {
            commands: crx,
            events: etx,
        },
    )
}

pub struct Credentials {
    pub base_url: String,
    pub username: String,
    pub password: String,
}

const T: Duration = Duration::from_secs(15);

/// How often the first connection after signing in is tried again: about eight minutes.
const CONNECT_ATTEMPTS: u32 = 20;

/// The wait before connection attempt `attempt` (from 1): one second, doubling up to half a minute.
fn connect_pause(attempt: u32) -> Duration {
    Duration::from_secs(1 << (attempt.max(1) - 1).min(5)).min(Duration::from_secs(30))
}
const SEND_RETRIES: u32 = 3;
const VOICE_EVENT_CAPACITY: usize = 128;
const SHUTDOWN_LIMIT: Duration = Duration::from_secs(60);
const SOCKET_CLOSE_LIMIT: Duration = Duration::from_secs(5);

/// A privacy-sensitive key release cannot wait for the command queue or a REST response.
#[derive(Clone)]
pub struct TalkControl {
    controls: Arc<VoiceControls>,
    state: Arc<Mutex<TalkState>>,
}

#[derive(Default)]
struct TalkState {
    admitted_attempt: Option<u64>,
    immediate_preferences: bool,
}

impl TalkControl {
    fn new() -> Self {
        Self {
            controls: VoiceControls::new(),
            state: Arc::new(Mutex::new(TalkState::default())),
        }
    }

    pub(crate) fn set_admission(&self, attempt: Option<u64>) {
        let state = self.state.lock();
        self.controls.set_talk_key(false);
        if let Ok(mut state) = state {
            state.admitted_attempt = attempt;
        }
    }

    fn admitted_call(&self) -> Option<u64> {
        let admitted = self.state.lock().ok()?.admitted_attempt;
        admitted.filter(|attempt| attempt & calls::CALL_ATTEMPT != 0)
    }

    pub(crate) fn set_key(&self, attempt: Option<u64>, down: bool) {
        if let Ok(state) = self.state.lock() {
            if !down || (attempt.is_some() && state.admitted_attempt == attempt) {
                self.controls.set_talk_key(down);
            }
        } else {
            self.controls.set_talk_key(false);
        }
    }

    /// Where the people of the world are heard from.
    pub(crate) fn hear_from(&self, places: &crate::world::Voices) {
        let places = places.iter().map(|(user, place)| (user.clone(), *place));
        self.controls.set_places(places.collect());
    }

    pub(crate) fn apply_preferences(&self, prefs: &VoicePrefs, immediate: bool) {
        let Ok(mut state) = self.state.lock() else {
            self.controls.set_talk_key(false);
            self.controls.set_muted(true);
            return;
        };
        // The GUI applies outgoing audio preferences before queuing the device selection.
        // An older queued preference must never undo that immediate privacy change.
        if state.immediate_preferences && !immediate {
            return;
        }
        state.immediate_preferences |= immediate;
        if self.controls.push_to_talk() != prefs.push_to_talk {
            self.controls.set_talk_key(false);
        }
        self.controls.set_muted(prefs.muted);
        self.controls.set_deafened(prefs.deafened);
        self.controls.set_push_to_talk(prefs.push_to_talk);
        self.controls
            .set_filters(bridge_voice::processing::Filters {
                echo: !prefs.echo_off,
                noise: !prefs.noise_off,
                gain: !prefs.gain_off,
            });
        let volumes = prefs.volumes.iter();
        let volumes = volumes.map(|(user, percent)| (user.clone(), f32::from(*percent) / 100.));
        self.controls.set_volumes(volumes.collect());
    }
}

pub struct NetworkRuntime {
    talk_control: TalkControl,
    runtime: Runtime,
    task: JoinHandle<io::Result<()>>,
    stop: oneshot::Sender<()>,
}

impl NetworkRuntime {
    pub fn talk_control(&self) -> TalkControl {
        self.talk_control.clone()
    }

    /// Wait for the backend to release its media peer and close the socket
    /// before the shell drops Tokio's runtime.
    pub fn shutdown(self) -> io::Result<()> {
        let Self {
            talk_control,
            runtime,
            mut task,
            stop,
        } = self;
        talk_control.set_admission(None);
        let _ = stop.send(());
        let result = runtime
            .handle()
            .block_on(async { tokio::time::timeout(SHUTDOWN_LIMIT, &mut task).await });
        match result {
            Ok(result) => result.map_err(io::Error::other)?,
            Err(_) => {
                task.abort();
                Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    format!("network shutdown exceeded {SHUTDOWN_LIMIT:?}"),
                ))
            }
        }
    }
}

/// Start the real backend. The returned runtime must be kept alive by the caller.
pub fn start_network(
    creds: Credentials,
    video_tiles: VideoTiles,
) -> std::io::Result<(BackendLink, NetworkRuntime)> {
    start_network_with(creds, video_tiles, None)
}

/// The same, with encrypted conversations kept in `sealed_home`. Without a place there are none.
pub fn start_network_with(
    creds: Credentials,
    video_tiles: VideoTiles,
    sealed_home: Option<sealed::courier::Home>,
) -> std::io::Result<(BackendLink, NetworkRuntime)> {
    let runtime = Runtime::new()?;
    let (ui, peer) = link();
    let (stop, shutdown) = oneshot::channel();
    let talk_control = TalkControl::new();
    let task = runtime.spawn(run(
        creds,
        peer,
        shutdown,
        video_tiles,
        talk_control.clone(),
        sealed_home,
    ));
    Ok((
        ui,
        NetworkRuntime {
            talk_control,
            runtime,
            task,
            stop,
        },
    ))
}

/// What somebody wants on the sign-in form.
enum Next {
    Credentials(String, Secret),
    Code(Secret),
    Cancel,
    Pair,
    Reach,
}
// The next command that matters for sign-in; everything else is kept for later.
async fn wanted(
    peer: &mut BackendPeer,
    shutdown: &mut oneshot::Receiver<()>,
    replay: &mut VecDeque<Command>,
) -> Option<Next> {
    loop {
        let cmd = tokio::select! {
            biased;
            _ = &mut *shutdown => return None,
            cmd = peer.commands.recv() => cmd?,
        };
        match cmd {
            Command::Shutdown => return None,
            Command::SignIn { username, password } => {
                return Some(Next::Credentials(username, password));
            }
            Command::TwoFactorCode { code } => return Some(Next::Code(code)),
            Command::PairDevice => return Some(Next::Pair),
            Command::CancelSignIn => return Some(Next::Cancel),
            Command::LookForServer => return Some(Next::Reach),
            other => replay.push_back(other),
        }
    }
}

/// How a try to be let in by another device ended.
enum Paired {
    In(Box<bridge_net::Session>),
    /// Back to the form.
    Back,
    Shutdown,
}

/// How often the server is asked whether the other device has answered.
const PAIRING_LOOK: Duration = Duration::from_secs(2);
/// So long without an answer is said.
const PAIRING_SLOW: Duration = Duration::from_secs(6);

/// Show a code and wait until a device that is signed in answers it, again and again for as long
/// as somebody wants a new one.
async fn pair(
    api: &Api,
    peer: &mut BackendPeer,
    shutdown: &mut oneshot::Receiver<()>,
    replay: &mut VecDeque<Command>,
    send: &impl Fn(NetEvent),
) -> Paired {
    use crate::state::Pairing as Shown;
    let mut offer: Option<bridge_net::PairingOffer> = None;
    loop {
        let begun = tokio::select! {
            biased;
            said = wanted(peer, shutdown, replay) => Err(said),
            begun = api.begin_pairing(offer.as_ref()) => Ok(begun),
        };
        let said = match begun {
            Err(said) => said,
            Ok(Err(why)) => {
                let error = Some(sign_in_error(&why));
                send(NetEvent::Pairing(Shown {
                    error,
                    ..Shown::default()
                }));
                wanted(peer, shutdown, replay).await
            }
            Ok(Ok(new)) => {
                let new = &*offer.insert(new);
                let tried = tokio::select! {
                    biased;
                    said = wanted(peer, shutdown, replay) => Err(said),
                    tried = let_in(api, new, send) => Ok(tried),
                };
                match tried {
                    Ok(Ok(session)) => return Paired::In(session),
                    Ok(Err(why)) => {
                        let error = Some(why.into());
                        send(NetEvent::Pairing(Shown {
                            error,
                            ..Shown::default()
                        }));
                        wanted(peer, shutdown, replay).await
                    }
                    Err(said) => said,
                }
            }
        };
        if matches!(said, Some(Next::Pair)) {
            continue;
        }
        // The form is there again, or the window closed: nobody can be let in with this code.
        if let Some(offer) = &offer {
            let _ = tokio::time::timeout(PAIRING_LOOK, api.cancel_pairing(offer)).await;
        }
        return if said.is_none() {
            Paired::Shutdown
        } else {
            Paired::Back
        };
    }
}

fn not_paired(why: bridge_net::PairingRefusal) -> crate::i18n::Msg {
    use crate::i18n::Msg;
    match why {
        bridge_net::PairingRefusal::Unknown => Msg::PairUnknown,
        bridge_net::PairingRefusal::Taken => Msg::PairTaken,
        bridge_net::PairingRefusal::SignInAgain => Msg::PairSignInAgain,
    }
}

/// Show `offer` and ask until it is answered or over. Says in the end why nobody was let in.
async fn let_in(
    api: &Api,
    offer: &bridge_net::PairingOffer,
    send: &impl Fn(NetEvent),
) -> Result<Box<bridge_net::Session>, crate::i18n::Msg> {
    use crate::i18n::Msg;
    use bridge_net::Pairing;
    let now = std::time::SystemTime::now;
    let shown = (bridge_net::shown_pair_code(&offer.code), offer.rows.clone());
    let mut until = now() + Duration::from_secs(offer.seconds);
    let show = |until, lost, read| {
        send(NetEvent::Pairing(crate::state::Pairing {
            shown: Some(shown.clone()),
            until: Some(until),
            lost,
            read,
            error: None,
        }));
    };
    show(until, false, false);
    let mut opened = false;
    loop {
        tokio::time::sleep(PAIRING_LOOK).await;
        // Not cut off when it takes long: the answer may be the session, which is given only once.
        let mut asked = std::pin::pin!(api.collect_pairing(offer));
        let answer = match tokio::time::timeout(PAIRING_SLOW, &mut asked).await {
            Ok(answer) => answer,
            Err(_) => {
                show(until, true, opened);
                asked.await
            }
        };
        match answer {
            Ok(Pairing::Allowed(session)) => return Ok(session),
            Ok(Pairing::Refused) => return Err(Msg::PairRefused),
            Ok(Pairing::Over) => return Err(Msg::PairOver),
            Ok(Pairing::Waiting { left, read }) => {
                opened = read;
                until = until.min(now() + Duration::from_secs(left));
                show(until, false, opened);
            }
            // The network or the server is away for a moment.
            Err(_) if now() < until + PAIRING_LOOK => show(until, true, opened),
            Err(_) => return Err(Msg::PairOver),
        }
    }
}

/// Sign in before anything else. Startup credentials (flags or environment) are tried first;
/// without them, or after any failure, the UI is asked ([`NetEvent::SignInNeeded`]) and the
/// form's [`Command::SignIn`] is awaited. An account with two-factor authentication gets
/// [`NetEvent::TwoFactorNeeded`]; a rejected code keeps the challenge
/// ([`NetEvent::TwoFactorRejected`]), an expired one or [`Command::CancelSignIn`] goes back to
/// the password. Other commands that arrive meanwhile are kept in `replay`, in order. `None`
/// means shut down.
async fn authenticate(
    api: &Api,
    creds: Credentials,
    peer: &mut BackendPeer,
    shutdown: &mut oneshot::Receiver<()>,
    replay: &mut VecDeque<Command>,
    send: &impl Fn(NetEvent),
) -> Option<bridge_net::Session> {
    let mut startup = (!creds.username.is_empty() && !creds.password.is_empty())
        .then(|| (creds.username, Secret::new(creds.password)));
    loop {
        let (username, password) = match startup.take() {
            Some(c) => c,
            None => {
                send(NetEvent::SignInNeeded);
                // Asked until it has answered once, ever more seldom; then a form that nobody
                // fills in costs nothing.
                let (mut wait, mut there) = (Duration::ZERO, false);
                loop {
                    let looks = async {
                        tokio::time::sleep(wait).await;
                        api.round_trip().await.is_ok()
                    };
                    tokio::select! {
                        biased;
                        said = wanted(peer, shutdown, replay) => match said? {
                            Next::Credentials(u, p) => break (u, p),
                            Next::Reach => (wait, there) = (Duration::ZERO, false),
                            Next::Pair => match pair(api, peer, shutdown, replay, send).await {
                                Paired::In(session) => return Some(*session),
                                Paired::Shutdown => return None,
                                Paired::Back => {
                                    send(NetEvent::SignInNeeded);
                                    (wait, there) = (Duration::ZERO, false);
                                }
                            },
                            // No challenge is pending: ignore.
                            Next::Code(_) | Next::Cancel => {}
                        },
                        found = looks, if !there => {
                            there = found;
                            send(NetEvent::ServerThere(there));
                            wait = (wait * 2).clamp(FIRST_LOOK, LAST_LOOK);
                        }
                    }
                }
            }
        };
        send(NetEvent::Connection(ConnState::Connecting));
        let login = tokio::select! {
            biased;
            _ = &mut *shutdown => return None,
            login = patiently(|| api.login(&username, password.expose())) => login,
        };
        drop(password);
        let temp_token = match login {
            Ok(LoginOutcome::Authenticated(session)) => return Some(session),
            Ok(LoginOutcome::TwoFactorRequired { temp_token }) => temp_token,
            Err(e) => {
                if let Some(wait) = sign_in_wait(&e, false, &username) {
                    send(NetEvent::SignInHeld(wait));
                }
                send(NetEvent::LoginFailed(sign_in_error(&e)));
                continue;
            }
        };
        send(NetEvent::TwoFactorNeeded);
        loop {
            let code = match wanted(peer, shutdown, replay).await? {
                Next::Code(code) => code,
                Next::Cancel => break,
                // The form is not showing in the code step: ignore.
                Next::Credentials(..) | Next::Reach | Next::Pair => continue,
            };
            let checked = tokio::select! {
                biased;
                _ = &mut *shutdown => return None,
                checked = api.two_factor_check(&temp_token, code.expose()) => checked,
            };
            match checked {
                Ok(session) => return Some(session),
                Err(ApiError::TwoFactorCodeRejected(_)) => {
                    send(NetEvent::TwoFactorRejected(Msg::CodeRefused.into()));
                }
                // The password was right and still counts: only the next code has to wait.
                Err(e @ ApiError::Http { status: 429, .. }) => {
                    if let Some(wait) = sign_in_wait(&e, true, &username) {
                        send(NetEvent::SignInHeld(wait));
                    }
                    send(NetEvent::TwoFactorRejected(sign_in_error(&e)));
                }
                Err(e) => {
                    // Expired challenge, transport failure, ...: start over with the password.
                    send(NetEvent::LoginFailed(sign_in_error(&e)));
                    break;
                }
            }
        }
        // Back to the form (LoginFailed already showed it, or the user cancelled).
        startup = None;
        if peer.events.is_closed() {
            return None;
        }
    }
}

/// How long the sign-in form waits before it asks a server that did not answer again.
const FIRST_LOOK: Duration = Duration::from_secs(2);
const LAST_LOOK: Duration = Duration::from_secs(30);

/// How a session ended.
enum Over {
    /// The window closed.
    Shutdown,
    /// This person signed out, or the server ended the session, which is said on the form.
    SignedOut(Option<Said>),
}

/// What stays the same whoever signs in.
#[derive(Clone)]
struct Machine {
    video_tiles: VideoTiles,
    talk_control: TalkControl,
    device_choice: Arc<std::sync::Mutex<voice::DeviceChoice>>,
    sealed_home: Option<sealed::courier::Home>,
}

/// One session after another: each has its own connection, cookies and events, so nothing of one
/// account reaches the next.
async fn run(
    mut creds: Credentials,
    mut peer: BackendPeer,
    mut shutdown: oneshot::Receiver<()>,
    video_tiles: VideoTiles,
    talk_control: TalkControl,
    sealed_home: Option<sealed::courier::Home>,
) -> io::Result<()> {
    let ui = peer.events.clone();
    let machine = Machine {
        video_tiles,
        talk_control,
        device_choice: Arc::default(),
        sealed_home,
    };
    let mut first = true;
    loop {
        let (events, mut said) = mpsc::unbounded_channel();
        let (done, mut over) = oneshot::channel::<()>();
        let relay = tokio::spawn({
            let ui = ui.clone();
            async move {
                loop {
                    let event = tokio::select! {
                        biased;
                        event = said.recv() => event,
                        // What a task left behind says later is about the last account.
                        _ = &mut over => return,
                    };
                    let Some(event) = event else { return };
                    if ui.send(event).is_err() {
                        return;
                    }
                }
            }
        });
        let base_url = creds.base_url.clone();
        let ended = session(
            creds,
            std::mem::take(&mut first),
            events,
            &mut peer,
            &mut shutdown,
            machine.clone(),
        )
        .await;
        let _ = done.send(());
        let _ = relay.await;
        let Over::SignedOut(error) = ended? else {
            return Ok(());
        };
        if ui.send(NetEvent::SignedOut { error }).is_err() {
            return Ok(());
        }
        creds = Credentials {
            base_url,
            username: String::new(),
            password: String::new(),
        };
    }
}

async fn session(
    creds: Credentials,
    first: bool,
    ev: mpsc::UnboundedSender<NetEvent>,
    peer: &mut BackendPeer,
    shutdown: &mut oneshot::Receiver<()>,
    machine: Machine,
) -> io::Result<Over> {
    let Machine {
        video_tiles,
        talk_control,
        device_choice,
        sealed_home,
    } = machine;
    let send = |e: NetEvent| {
        let _ = ev.send(e);
    };
    // `authenticate` reports Connecting right before each sign-in attempt.
    let api = match Api::new(&creds.base_url) {
        Ok(a) => a,
        Err(e) => {
            send(NetEvent::LoginFailed(sign_in_error(&e)));
            return Ok(Over::Shutdown);
        }
    };
    let mut replay = VecDeque::new();
    let Some(session) = authenticate(&api, creds, peer, shutdown, &mut replay, &send).await else {
        return Ok(Over::Shutdown);
    };
    if !first {
        // Asked for by the last account, while the form was there.
        replay.retain(|command| matches!(command, Command::VoicePrefs(_)));
    }
    let token = session.token.clone();
    let my_id = session.user.id.clone();
    let me = my_id.clone();
    send(NetEvent::LoggedIn { user: session.user });
    let mut attempt = 0;
    let (rt, mut rt_events) = loop {
        let connected = tokio::select! {
            biased;
            _ = &mut *shutdown => return Ok(Over::Shutdown),
            connected = Realtime::connect_session(&api, &token, T) => connected,
        };
        match connected {
            Ok(connected) => break connected,
            Err(e) if attempt == CONNECT_ATTEMPTS || matches!(e, ApiError::SessionEnded) => {
                send(NetEvent::Connection(ConnState::Offline));
                return Ok(Over::SignedOut(Some(sign_in_error(&e))));
            }
            Err(_) => attempt += 1,
        }
        // Signed in, but the socket was refused (a restart, too many connections from one address):
        // once it is up it reconnects by itself, so the first time must not be the only one.
        send(NetEvent::Connection(ConnState::Reconnecting));
        tokio::select! {
            biased;
            _ = &mut *shutdown => return Ok(Over::Shutdown),
            _ = tokio::time::sleep(connect_pause(attempt)) => {}
        }
    };
    send(NetEvent::Connection(ConnState::Online));
    let rt = Arc::new(rt);
    let vault = sealed::files::Vault::default();
    // Conversations are listed once online (and the selected one refetched after reconnects).
    {
        let (api, rt, token, ev) = (api.clone(), rt.clone(), token.clone(), ev.clone());
        let vault = vault.clone();
        tokio::spawn(async move {
            messaging_exec(&api, &rt, &token, MsgCmd::LoadInbox, &ev, &vault).await
        });
    }
    let (voice_control, voice_state) = watch::channel(VoiceControl {
        generation: rt.generation(),
        online: true,
        ..VoiceControl::default()
    });
    let (voice_events, producer_signals) = mpsc::channel(VOICE_EVENT_CAPACITY);
    // Local privacy controls must remain available when the network event queue is full.
    let (capture_events, capture_commands) = mpsc::unbounded_channel();
    let controls = talk_control.controls.clone();
    let (voice_room, control_room) = watch::channel(None);
    let (control_commands, control_requests) = mpsc::unbounded_channel();
    let (control_events, control_signals) = mpsc::unbounded_channel();
    let (session_ended, mut ended) = mpsc::unbounded_channel::<()>();
    let media = MediaSocket::new(rt.clone());
    let control_worker = tokio::spawn(run_control(
        Arc::new(SfuNet(media.clone())),
        ThisMachine,
        my_id,
        control_worker::Inputs {
            room: control_room,
            events: control_signals,
            commands: control_requests,
        },
        ev.clone(),
    ));
    let call_tiles = video_tiles.clone();
    let measured = voice::Measured::default();
    let driver = NativeVoice {
        measured: measured.clone(),
        media,
        keep: {
            let (api, token, ended) = (api.clone(), token.clone(), session_ended.clone());
            Box::new(move |rt| {
                let kept = keep_signed_in(api.clone(), rt, token.clone(), ended.clone());
                tokio::spawn(kept)
            })
        },
        producers: voice_events.clone(),
        control: control_events.clone(),
        controls: controls.clone(),
        talk_control: talk_control.clone(),
        devices: device_choice.clone(),
        video_tiles,
        room: voice_room,
    };
    let voice_worker = tokio::spawn(run_voice(
        driver,
        voice_state,
        producer_signals,
        capture_commands,
        ev.clone(),
    ));
    let (call_inputs, call_events) = mpsc::unbounded_channel();
    let call_worker = tokio::spawn(calls::worker::run_calls(
        calls::worker::Net {
            api: api.clone(),
            rt: rt.clone(),
            token: token.clone(),
            controls: controls.clone(),
            talk: talk_control.clone(),
            devices: device_choice.clone(),
            tiles: call_tiles,
            me: me.clone(),
        },
        call_events,
        ev.clone(),
    ));
    let (stage_commands, stage_requests) = mpsc::unbounded_channel();
    let stage_worker = tokio::spawn(stage::run(rt.clone(), stage_requests, ev.clone()));
    let (sealed_inputs, sealed_requests) = mpsc::unbounded_channel();
    let sealed_worker = tokio::spawn(sealed::courier::run(
        sealed_home,
        api.clone(),
        token.clone(),
        me.clone(),
        sealed_requests,
        ev.clone(),
        vault.clone(),
    ));
    let (note_commands, note_requests) = mpsc::unbounded_channel();
    let note_worker = notes::worker::Worker {
        api: api.clone(),
        token: token.clone(),
        devices: device_choice.clone(),
        ev: ev.clone(),
        vault: vault.clone(),
    };
    let note_worker = tokio::spawn(note_worker.run(note_requests));
    list_devices(ev.clone());

    // Realtime events → NetEvents. SFU events go to the voice session (what
    // consumes a new producer), never to the messaging reducer.
    let fwd = ev.clone();
    let pump_voice = voice_control.clone();
    let pump_talk = talk_control.clone();
    let pump_calls = call_inputs.clone();
    let pump_sealed = sealed_inputs.clone();
    let pump_vault = vault.clone();
    let (pump_api, pump_rt, pump_token) = (api.clone(), rt.clone(), token.clone());
    let pump_ended = session_ended.clone();
    let pump = tokio::spawn(async move {
        while let Some(e) = rt_events.recv().await {
            let out = match e {
                RealtimeEvent::MessageNew(m) => NetEvent::Message(*m),
                RealtimeEvent::Authenticated { generation } if generation > 1 => {
                    pump_voice.send_modify(|voice| {
                        pump_talk.set_admission(None);
                        voice.generation = generation;
                        voice.online = true;
                        let _ = fwd.send(NetEvent::Connection(ConnState::Online));
                    });
                    let _ = pump_calls.send(calls::Input::Online);
                    let _ = pump_sealed.send(sealed::Input::Online);
                    // Conversations may have changed while offline (the open one is reloaded by the reducer).
                    let (api, rt, token, ev) = (
                        pump_api.clone(),
                        pump_rt.clone(),
                        pump_token.clone(),
                        fwd.clone(),
                    );
                    let vault = pump_vault.clone();
                    tokio::spawn(async move {
                        messaging_exec(&api, &rt, &token, MsgCmd::LoadInbox, &ev, &vault).await
                    });
                    continue;
                }
                RealtimeEvent::Authenticated { .. } => continue,
                RealtimeEvent::SessionEnded => {
                    let _ = pump_ended.send(());
                    continue;
                }
                RealtimeEvent::Disconnected { .. } => {
                    let _ = pump_calls.send(calls::Input::Offline);
                    pump_voice.send_modify(|voice| {
                        pump_talk.set_admission(None);
                        voice.online = false;
                    });
                    NetEvent::Connection(ConnState::Reconnecting)
                }
                RealtimeEvent::Other { event, payload } => {
                    if event == "me:changed" {
                        let changed = NetEvent::Social(social::Event::OwnChanged(payload));
                        if fwd.send(changed).is_err() {
                            break;
                        }
                        continue;
                    }
                    if event == "account:notice" {
                        let text = |key| payload.get(key).and_then(|v| v.as_str());
                        let notice = NetEvent::Social(social::Event::AccountNotice {
                            kind: text("kind").unwrap_or_default().into(),
                            client: text("client").map(str::to_string),
                        });
                        if fwd.send(notice).is_err() {
                            break;
                        }
                        continue;
                    }
                    if let Some(change) = AccessChange::from_realtime(&event, &payload) {
                        if fwd.send(NetEvent::AccessChanged(change)).is_err() {
                            break;
                        }
                        continue;
                    }
                    if let Some(change) = social::MemberChange::from_realtime(&event, &payload) {
                        let change = NetEvent::Social(social::Event::MemberChanged(change));
                        if fwd.send(change).is_err() {
                            break;
                        }
                        continue;
                    }
                    if let Some(meant) = Attention::from_realtime(&event, &payload) {
                        if fwd.send(NetEvent::Attention(meant)).is_err() {
                            break;
                        }
                        continue;
                    }
                    if let Some(news) = stage::from_realtime(&event, &payload) {
                        if fwd.send(NetEvent::Stage(news)).is_err() {
                            break;
                        }
                        continue;
                    }
                    if let Some(live) = bridge_net::messaging::classify(&event, &payload) {
                        if fwd.send(NetEvent::Messaging(MsgEvent::Live(live))).is_err() {
                            break;
                        }
                        continue;
                    }
                    if let Some(chess) = chess_event(&event, &payload) {
                        let voice = pump_voice.borrow();
                        if let Some(request) = voice
                            .requested
                            .as_ref()
                            .filter(|_| voice.online && !voice.revoked)
                            && let Some(session_id) =
                                chess_session_scope(&payload, &request.channel_id)
                        {
                            let _ = fwd.send(NetEvent::Chess {
                                attempt: request.attempt,
                                channel_id: request.channel_id.clone(),
                                session_id,
                                event: chess,
                            });
                        }
                        continue;
                    }
                    if let Some(draw) = draw_activity_event(&event, &payload) {
                        let voice = pump_voice.borrow();
                        // Scope: current admitted voice attempt; a payload naming
                        // another channel is dropped, never re-stamped.
                        let channel_ok = payload
                            .get("channelId")
                            .and_then(serde_json::Value::as_str)
                            .is_none_or(|id| {
                                voice.requested.as_ref().is_some_and(|r| r.channel_id == id)
                            });
                        if channel_ok
                            && let Some(request) = voice
                                .requested
                                .as_ref()
                                .filter(|_| voice.online && !voice.revoked)
                        {
                            let _ = fwd.send(NetEvent::DrawActivity {
                                attempt: request.attempt,
                                channel_id: request.channel_id.clone(),
                                session_id: payload
                                    .get("sessionId")
                                    .and_then(serde_json::Value::as_str)
                                    .filter(|id| !id.is_empty())
                                    .map(str::to_string),
                                event: draw,
                            });
                        }
                        continue;
                    }
                    if let Some(watch) = watch_event(&event, &payload) {
                        let voice = pump_voice.borrow();
                        let channel_ok = payload
                            .get("channelId")
                            .and_then(serde_json::Value::as_str)
                            .is_none_or(|id| {
                                voice.requested.as_ref().is_some_and(|r| r.channel_id == id)
                            });
                        if channel_ok
                            && let Some(request) = voice
                                .requested
                                .as_ref()
                                .filter(|_| voice.online && !voice.revoked)
                        {
                            let _ = fwd.send(NetEvent::Watch {
                                attempt: request.attempt,
                                channel_id: request.channel_id.clone(),
                                session_id: payload
                                    .get("sessionId")
                                    .and_then(serde_json::Value::as_str)
                                    .filter(|id| !id.is_empty())
                                    .map(str::to_string),
                                event: watch,
                            });
                        }
                        continue;
                    }
                    if let Some(canvas) = canvas_event(&event, &payload) {
                        if let Some(channel_id) =
                            payload.get("channelId").and_then(serde_json::Value::as_str)
                        {
                            let _ = fwd.send(NetEvent::Canvas {
                                channel_id: channel_id.to_string(),
                                event: canvas,
                            });
                        }
                        continue;
                    }
                    if event == "activity:error" {
                        // The server's refusal names no channel; it answers our last start/join.
                        let voice = pump_voice.borrow();
                        if let Some(request) = voice
                            .requested
                            .as_ref()
                            .filter(|_| voice.online && !voice.revoked)
                        {
                            let message = payload
                                .get("message")
                                .and_then(serde_json::Value::as_str)
                                .unwrap_or("Aktivite reddedildi.")
                                .to_string();
                            if let Some(session_id) =
                                chess_session_scope(&payload, &request.channel_id)
                            {
                                let _ = fwd.send(NetEvent::Chess {
                                    attempt: request.attempt,
                                    channel_id: request.channel_id.clone(),
                                    session_id,
                                    event: ChessEvent::ActivityError { message },
                                });
                            }
                        }
                    } else if matches!(
                        event.as_str(),
                        "activity:started" | "activity:ended" | "activity:participants_updated"
                    ) {
                        let voice = pump_voice.borrow();
                        let channel = payload.get("channelId").and_then(serde_json::Value::as_str);
                        if let Some(request) = voice.requested.as_ref().filter(|request| {
                            voice.online
                                && !voice.revoked
                                && channel == Some(request.channel_id.as_str())
                        }) {
                            let activity = match event.as_str() {
                                "activity:started" => payload
                                    .get("activityId")
                                    .and_then(serde_json::Value::as_str)
                                    .zip(
                                        payload
                                            .get("sessionId")
                                            .and_then(serde_json::Value::as_str),
                                    )
                                    .zip(
                                        payload
                                            .get("hostUserId")
                                            .and_then(serde_json::Value::as_str),
                                    )
                                    .filter(|((_, session_id), _)| !session_id.is_empty())
                                    .map(|((activity_id, session_id), host_user_id)| {
                                        ChessEvent::ActivityStarted {
                                            activity_id: activity_id.to_string(),
                                            session_id: session_id.to_string(),
                                            host_user_id: host_user_id.to_string(),
                                        }
                                    }),
                                "activity:ended" => payload
                                    .get("sessionId")
                                    .and_then(serde_json::Value::as_str)
                                    .filter(|session_id| !session_id.is_empty())
                                    .map(|session_id| ChessEvent::ActivityEnded {
                                        session_id: session_id.into(),
                                    }),
                                _ => None,
                            };
                            if let Some(activity) = activity {
                                let _ = fwd.send(NetEvent::Chess {
                                    attempt: request.attempt,
                                    channel_id: request.channel_id.clone(),
                                    session_id: None,
                                    event: activity,
                                });
                            }
                            let _ = fwd.send(NetEvent::VoiceActivityChanged {
                                attempt: request.attempt,
                                channel_id: request.channel_id.clone(),
                            });
                        }
                    } else if event == "voice:evicted" {
                        pump_voice.send_if_modified(|voice| {
                            let channel =
                                payload.get("channelId").and_then(serde_json::Value::as_str);
                            if !voice.revoked
                                && voice.requested.as_ref().is_some_and(|request| {
                                    Some(request.channel_id.as_str()) == channel
                                })
                            {
                                pump_talk.set_admission(None);
                                voice.revoked = true;
                                return true;
                            }
                            false
                        });
                    } else if event == "voice:server-muted" {
                        let channel_id = json_str(&payload, "channelId").map(str::to_string);
                        let user_id = json_str(&payload, "userId").map(str::to_string);
                        if let (Some(channel_id), Some(user_id)) = (channel_id, user_id) {
                            let muted = payload["muted"].as_bool().unwrap_or(true);
                            let _ = fwd.send(NetEvent::VoiceServerMuted {
                                channel_id,
                                user_id,
                                muted,
                            });
                        }
                    } else if event == "e2ee:log" {
                        if let Some(id) = json_str(&payload, "conversationId") {
                            let conversation = id.to_string();
                            let _ = pump_sealed.send(sealed::Input::Log { conversation });
                        }
                    } else if event == "account:look" {
                        let revision = payload["revision"].as_u64().unwrap_or_default();
                        let moved = social::Event::LookMoved(revision);
                        let _ = fwd.send(NetEvent::Social(moved));
                    } else if event == "appeal:decided" {
                        let _ = fwd.send(NetEvent::Social(social::Event::AppealDecided));
                    } else if event == "scheduled:failed" {
                        let channel_id = payload["channelId"].as_str().unwrap_or_default();
                        let _ = fwd.send(NetEvent::Social(social::Event::LaterFailed {
                            channel_id: channel_id.into(),
                        }));
                    } else if event == "features:experimental" {
                        let _ = fwd.send(NetEvent::Features(Features::from_json(&payload)));
                    } else if event.starts_with("dm:call:") || event.starts_with("gdm:call:") {
                        let _ = pump_calls.send(calls::Input::Socket { event, payload });
                    } else if event == "tournaments:changed" {
                        if let Some(server_id) = json_str(&payload, "serverId") {
                            let server_id = server_id.to_string();
                            let news = social::Event::CupsChanged { server_id };
                            let _ = fwd.send(NetEvent::Social(news));
                        }
                    } else if event.starts_with("games:") {
                        if let Some(event) = social::SeekEvent::from_json(&event, &payload) {
                            let _ = fwd.send(NetEvent::Seek(event));
                        }
                    } else if event.starts_with("world:") {
                        if let Some((channel_id, event)) = WorldEvent::from_json(&event, &payload) {
                            let _ = fwd.send(NetEvent::World { channel_id, event });
                        }
                    } else if event.starts_with("controlpass:") {
                        let _ = control_events.send((event, payload));
                    } else if is_room_event(&event) {
                        let voice = pump_voice.borrow();
                        if let Some(request) = voice
                            .requested
                            .as_ref()
                            .filter(|_| voice.online && !voice.revoked)
                        {
                            let _ = voice_events.try_send(ProducerEvent {
                                attempt: request.attempt,
                                generation: voice.generation,
                                name: event,
                                payload,
                            });
                        }
                    }
                    continue;
                }
            };
            if fwd.send(out).is_err() {
                break;
            }
        }
        pump_voice.send_modify(|voice| {
            pump_talk.set_admission(None);
            voice.online = false;
        });
    });

    let keeper = tokio::spawn(keep_signed_in(
        api.clone(),
        rt.clone(),
        token.clone(),
        session_ended.clone(),
    ));
    let mut over = Over::Shutdown;
    let mut sends = JoinSet::new();
    let (wanted, looks_for) = watch::channel(None);
    let seeker = tokio::spawn(keep_seeking(rt.clone(), looks_for));
    loop {
        // Commands the UI sent before sign-in finished run first, in order.
        let cmd = match replay.pop_front() {
            Some(cmd) => cmd,
            None => tokio::select! {
                biased;
                _ = &mut *shutdown => break,
                _ = ended.recv() => {
                    over = Over::SignedOut(Some(Msg::SessionEnded.into()));
                    break;
                }
                _ = sends.join_next(), if !sends.is_empty() => continue,
                cmd = peer.commands.recv() => match cmd {
                    Some(cmd) => cmd,
                    None => break,
                },
            },
        };
        let (api, rt, token, ev) = (api.clone(), rt.clone(), token.clone(), ev.clone());
        match cmd {
            Command::Shutdown => break,
            Command::SignOut => {
                over = Over::SignedOut(None);
                break;
            }
            // Already signed in: a late form or code submit has nothing to do.
            Command::SignIn { .. }
            | Command::TwoFactorCode { .. }
            | Command::CancelSignIn
            | Command::PairDevice
            | Command::LookForServer => {}
            Command::JoinVoice {
                attempt,
                server_id,
                channel_id,
                bitrate,
                listen,
            } => {
                voice_control.send_modify(|voice| {
                    talk_control.set_admission(None);
                    voice.requested = Some(JoinVoice {
                        attempt,
                        server_id,
                        channel_id,
                        bitrate,
                        listen,
                    });
                    voice.revoked = false;
                });
            }
            Command::LeaveVoice => {
                voice_control.send_modify(|voice| {
                    talk_control.set_admission(None);
                    voice.requested = None;
                    voice.revoked = false;
                });
            }
            Command::LoadVoiceActivity {
                attempt,
                query,
                channel_id,
            } => {
                let authority = voice_control.subscribe();
                let (generation, server_id) = {
                    let voice = authority.borrow();
                    let Some(request) = voice.requested.as_ref().filter(|request| {
                        voice.online
                            && !voice.revoked
                            && request.attempt == attempt
                            && request.channel_id == channel_id
                    }) else {
                        continue;
                    };
                    (voice.generation, request.server_id.clone())
                };
                sends.spawn(async move {
                    let result = rt
                        .list_voice_activity(&channel_id, MUTATION_T)
                        .await
                        .and_then(|session| {
                            if session
                                .as_ref()
                                .is_some_and(|session| session.server_id != server_id)
                            {
                                return Err(ApiError::Decode(
                                    "activity:list_result targets another server".into(),
                                ));
                            }
                            Ok(session)
                        })
                        .map_err(|error| error.to_string());
                    let voice = authority.borrow();
                    if voice.generation == generation
                        && voice.online
                        && !voice.revoked
                        && voice.requested.as_ref().is_some_and(|request| {
                            request.attempt == attempt && request.channel_id == channel_id
                        })
                    {
                        let _ = ev.send(NetEvent::VoiceActivity {
                            attempt,
                            query,
                            channel_id,
                            result,
                        });
                    }
                });
            }
            // Chess mutations are gated on the same admitted voice room as `activity:list`.
            Command::ChessStart { channel_id } => {
                let Some(server_id) = admitted_voice(&voice_control, &channel_id) else {
                    continue;
                };
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "activity:start",
                            serde_json::json!({
                                "activityId": "chess",
                                "channelId": channel_id,
                                "serverId": server_id,
                            }),
                        )
                        .await;
                });
            }
            Command::ChessJoin {
                channel_id,
                session_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                sends.spawn(async move {
                    // The browser bridge sends the same pair: become an activity participant,
                    // then ask the arbiter for a seat (or spectator state).
                    let _ = rt
                        .emit(
                            "activity:join",
                            serde_json::json!({
                                "channelId": channel_id,
                                "sessionId": session_id,
                            }),
                        )
                        .await;
                    let _ = rt
                        .emit(
                            "chess:join",
                            serde_json::json!({ "channelId": channel_id, "sessionId": session_id }),
                        )
                        .await;
                });
            }
            Command::ChessMove {
                channel_id,
                session_id,
                from,
                to,
                promote_to,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                sends.spawn(async move {
                    let payload = chess_move_payload(channel_id, session_id, from, to, promote_to);
                    let _ = rt.emit("chess:move", payload).await;
                });
            }
            Command::ChessResign {
                channel_id,
                session_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "chess:resign",
                            serde_json::json!({ "channelId": channel_id, "sessionId": session_id }),
                        )
                        .await;
                });
            }
            Command::ChessDrawOffer {
                channel_id,
                session_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "chess:draw_offer",
                            serde_json::json!({ "channelId": channel_id, "sessionId": session_id }),
                        )
                        .await;
                });
            }
            Command::ChessDrawAccept {
                channel_id,
                session_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "chess:draw_accept",
                            serde_json::json!({ "channelId": channel_id, "sessionId": session_id }),
                        )
                        .await;
                });
            }
            // Activity mutations share the admitted-voice gate with Chess.
            // They are emitted INLINE (awaited), not spawned: stroke start /
            // point windows / stroke-end and watch load/play/pause/seek are
            // order-sensitive, and concurrent spawn tasks can overtake each
            // other (observed live: stroke-end finalizing before its start).
            Command::ActivityStart {
                activity_id,
                channel_id,
            } => {
                let Some(server_id) = admitted_voice(&voice_control, &channel_id) else {
                    continue;
                };
                let _ = rt
                    .emit(
                        "activity:start",
                        serde_json::json!({
                            "activityId": activity_id,
                            "channelId": channel_id,
                            "serverId": server_id,
                        }),
                    )
                    .await;
            }
            Command::ActivityJoin {
                channel_id,
                session_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "activity:join",
                        serde_json::json!({
                            "channelId": channel_id,
                            "sessionId": session_id,
                        }),
                    )
                    .await;
            }
            Command::DrawJoin {
                channel_id,
                session_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "draw:join",
                        serde_json::json!({ "channelId": channel_id, "sessionId": session_id }),
                    )
                    .await;
            }
            Command::DrawLeave { channel_id } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit("draw:leave", serde_json::json!({ "channelId": channel_id }))
                    .await;
            }
            Command::DrawStrokeStart {
                channel_id,
                stroke_id,
                tool,
                color,
                size,
                opacity,
                points,
                text,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let mut payload = serde_json::json!({
                    "channelId": channel_id, "strokeId": stroke_id, "tool": tool,
                    "color": color, "size": size, "opacity": opacity,
                    "points": points.iter().map(|p| serde_json::json!({ "x": p.x, "y": p.y })).collect::<Vec<_>>(),
                });
                if let Some(text) = text {
                    payload["text"] = serde_json::json!(text);
                }
                let _ = rt.emit("draw:stroke", payload).await;
            }
            Command::DrawStrokePoints {
                channel_id,
                stroke_id,
                point_offset,
                points,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt.emit("draw:stroke", serde_json::json!({
                    "channelId": channel_id, "strokeId": stroke_id, "pointOffset": point_offset,
                    "points": points.iter().map(|p| serde_json::json!({ "x": p.x, "y": p.y })).collect::<Vec<_>>(),
                })).await;
            }
            Command::DrawStrokeEnd {
                channel_id,
                stroke_id,
                points,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt.emit("draw:stroke-end", serde_json::json!({
                    "channelId": channel_id, "strokeId": stroke_id,
                    "points": points.iter().map(|p| serde_json::json!({ "x": p.x, "y": p.y })).collect::<Vec<_>>(),
                })).await;
            }
            Command::DrawUndo { channel_id } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit("draw:undo", serde_json::json!({ "channelId": channel_id }))
                    .await;
            }
            Command::DrawClear { channel_id } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit("draw:clear", serde_json::json!({ "channelId": channel_id }))
                    .await;
            }
            Command::DrawTool {
                channel_id,
                tool,
                color,
                size,
                opacity,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt.emit("draw:tool", serde_json::json!({
                    "channelId": channel_id, "tool": tool, "color": color, "size": size, "opacity": opacity,
                })).await;
            }
            Command::DrawCursor { channel_id, x, y } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "draw:cursor",
                            serde_json::json!({ "channelId": channel_id, "x": x, "y": y }),
                        )
                        .await;
                });
            }
            Command::WatchJoin {
                channel_id,
                session_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "wt:join",
                        serde_json::json!({ "channelId": channel_id, "sessionId": session_id }),
                    )
                    .await;
            }
            Command::WatchLeave { channel_id } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit("wt:leave", serde_json::json!({ "channelId": channel_id }))
                    .await;
            }
            Command::WatchLoad {
                channel_id,
                video_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "wt:load",
                        serde_json::json!({ "channelId": channel_id, "videoId": video_id }),
                    )
                    .await;
            }
            Command::WatchPlay {
                channel_id,
                position_ms,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "wt:play",
                        serde_json::json!({ "channelId": channel_id, "positionMs": position_ms }),
                    )
                    .await;
            }
            Command::WatchPause {
                channel_id,
                position_ms,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "wt:pause",
                        serde_json::json!({ "channelId": channel_id, "positionMs": position_ms }),
                    )
                    .await;
            }
            Command::WatchSeek {
                channel_id,
                position_ms,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "wt:seek",
                        serde_json::json!({ "channelId": channel_id, "positionMs": position_ms }),
                    )
                    .await;
            }
            Command::WatchQueueAdd {
                channel_id,
                video_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "wt:queue-add",
                        serde_json::json!({ "channelId": channel_id, "videoId": video_id }),
                    )
                    .await;
            }
            Command::WatchQueueRemove {
                channel_id,
                item_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "wt:queue-remove",
                        serde_json::json!({ "channelId": channel_id, "itemId": item_id }),
                    )
                    .await;
            }
            Command::WatchQueueMove {
                channel_id,
                item_id,
                to_index,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "wt:queue-move",
                        serde_json::json!({ "channelId": channel_id, "itemId": item_id, "toIndex": to_index }),
                    )
                    .await;
            }
            Command::WatchNext { channel_id } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit("wt:next", serde_json::json!({ "channelId": channel_id }))
                    .await;
            }
            Command::WatchHandover {
                channel_id,
                to_user_id,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let _ = rt
                    .emit(
                        "wt:handover",
                        serde_json::json!({ "channelId": channel_id, "toUserId": to_user_id }),
                    )
                    .await;
            }
            Command::WatchSyncRequest { channel_id } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "wt:sync-request",
                            serde_json::json!({ "channelId": channel_id }),
                        )
                        .await;
                });
            }
            Command::CanvasJoin { channel_id } => {
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "canvas:join",
                            serde_json::json!({ "channelId": channel_id }),
                        )
                        .await;
                });
            }
            Command::CanvasLeave { channel_id } => {
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "canvas:leave",
                            serde_json::json!({ "channelId": channel_id }),
                        )
                        .await;
                });
            }
            Command::CanvasDraw { channel_id, stroke } => {
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "canvas:draw",
                            serde_json::json!({ "channelId": channel_id, "stroke": stroke }),
                        )
                        .await;
                });
            }
            Command::CanvasStrokeDelete {
                channel_id,
                stroke_id,
            } => {
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "canvas:stroke-delete",
                            serde_json::json!({ "channelId": channel_id, "strokeId": stroke_id }),
                        )
                        .await;
                });
            }
            Command::CanvasClear { channel_id } => {
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "canvas:clear",
                            serde_json::json!({ "channelId": channel_id }),
                        )
                        .await;
                });
            }
            Command::CanvasStateRequest { channel_id } => {
                sends.spawn(async move {
                    let _ = rt
                        .emit(
                            "canvas:state-request",
                            serde_json::json!({ "channelId": channel_id }),
                        )
                        .await;
                });
            }
            Command::VoicePrefs(prefs) => {
                talk_control.apply_preferences(&prefs, false);
                *device_choice.lock().unwrap() = voice::DeviceChoice {
                    input: prefs.input_device,
                    output: prefs.output_device,
                };
            }
            Command::TalkKey(down) => {
                let voice = voice_control.borrow();
                let attempt = voice.requested.as_ref().map(|request| request.attempt);
                talk_control.set_key(attempt.or(talk_control.admitted_call()), down);
            }
            // Messaging requests run concurrently, like sends: none may block navigation.
            Command::Messaging(cmd) => {
                let vault = vault.clone();
                sends.spawn(
                    async move { messaging_exec(&api, &rt, &token, cmd, &ev, &vault).await },
                );
            }
            Command::Search(cmd) => {
                sends.spawn(async move { search_exec(&api, &rt, &token, cmd, &ev).await });
            }
            Command::Notifications(cmd) => {
                sends.spawn(async move { notifications_exec(&api, &token, cmd, &ev).await });
            }
            Command::Moderation(cmd) => {
                sends.spawn(async move { moderation_exec(&api, &token, cmd, &ev).await });
            }
            Command::Call(cmd) => {
                let _ = call_inputs.send(calls::Input::Cmd(cmd));
            }
            Command::Note(cmd) => {
                let _ = note_commands.send(cmd);
            }
            Command::Reach => {
                let (told, measured) = (ev.clone(), measured.clone());
                sends.spawn(async move {
                    if let Some(look) = voice::measure(&measured).await {
                        let _ = told.send(NetEvent::Media(look));
                    }
                });
                sends.spawn(async move {
                    if let Ok(took) = api.round_trip().await {
                        let _ = ev.send(NetEvent::Reached(took));
                    }
                });
            }
            Command::Stage(cmd) => {
                let _ = stage_commands.send(cmd);
            }
            Command::Sealed(cmd) => {
                let _ = sealed_inputs.send(sealed::Input::Cmd(cmd));
            }
            Command::Social(cmd) => {
                sends.spawn(async move { social_exec(&api, &rt, &token, cmd, &ev).await });
            }
            Command::Seek(of) => {
                wanted.send_replace(of);
            }
            Command::Invite { of, user_id } => {
                let who = serde_json::json!({
                    "serverId": of.server_id, "game": of.game, "userId": user_id,
                });
                let _ = rt.emit("games:invite", who).await;
            }
            // In order: a step sent before another must arrive before it.
            Command::World {
                channel_id,
                command,
            } => {
                if admitted_voice(&voice_control, &channel_id).is_none() {
                    continue;
                }
                let (event, payload) = command.wire(&channel_id);
                let _ = rt.emit(event, payload).await;
            }
            Command::Control(command) => {
                let _ = control_commands.send(command);
            }
            Command::ListAudioDevices => list_devices(ev.clone()),
            Command::ListCaptureTargets => {
                tokio::task::spawn_blocking(move || {
                    let _ = ev.send(NetEvent::CaptureTargets(media::discover()));
                });
            }
            Command::Capture { attempt, action } => {
                let voice = voice_control.borrow();
                if voice.online
                    && !voice.revoked
                    && voice
                        .requested
                        .as_ref()
                        .is_some_and(|request| request.attempt == attempt)
                    && capture_events
                        .send(CaptureCommand {
                            attempt,
                            generation: voice.generation,
                            action,
                        })
                        .is_err()
                {
                    let _ = ev.send(NetEvent::CaptureError {
                        attempt,
                        error: crate::i18n::t(crate::i18n::Msg::MediaBusy).into(),
                    });
                }
            }
            // Sends run concurrently so a slow ack never blocks navigation.
            Command::Send {
                server_id,
                channel_id,
                content,
                ack_id,
                reply_to,
            } => {
                let mut connection = voice_control.subscribe();
                let generation = connection.borrow().generation;
                sends.spawn(async move {
                    tokio::select! {
                        biased;
                        _ = connection.wait_for(|state| !state.online || state.generation != generation) => {},
                        _ = async {
                            let mut last = String::new();
                            for attempt in 0..SEND_RETRIES {
                                match rt.answer_message(&server_id, &channel_id, &content, reply_to.as_deref(), Some(ack_id.clone()), T).await {
                                    Ok(a) if a.channel_id == channel_id && !a.message_id.is_empty() => {
                                        let _ = ev.send(NetEvent::SendAcked { ack_id, message_id: a.message_id });
                                        return;
                                    }
                                    Ok(_) => {
                                        last = "invalid channel acknowledgement".into();
                                    }
                                    Err(e @ ApiError::Refused { .. }) => {
                                        let _ = ev.send(NetEvent::SendFailed { ack_id, error: err_text(&e) });
                                        return;
                                    }
                                    Err(e) => {
                                        last = err_text(&e);
                                        tokio::time::sleep(Duration::from_millis(500 * (attempt as u64 + 1))).await;
                                    }
                                }
                            }
                            let _ = ev.send(NetEvent::ChannelSendDeferred { ack_id, error: last });
                        } => {},
                    }
                });
            }
            other => {
                let out = tokio::select! {
                    biased;
                    _ = &mut *shutdown => break,
                    out = exec(&api, &rt, &token, other) => out,
                };
                if let Some(out) = out
                    && ev.send(out).is_err()
                {
                    break;
                }
            }
        }
    }
    voice_control.send_modify(|voice| {
        talk_control.set_admission(None);
        voice.shutdown = true;
    });
    // Ends control on this computer first; it also closes the input connections.
    drop(control_commands);
    let control_cleanup = control_worker.await.map_err(io::Error::other);
    sends.shutdown().await;
    drop(stage_commands);
    let stage_cleanup = stage_worker.await.map_err(io::Error::other);
    drop(note_commands);
    let note_cleanup = note_worker.await.map_err(io::Error::other);
    let _ = call_inputs.send(calls::Input::Shutdown);
    let call_cleanup = call_worker.await.map_err(io::Error::other);
    let voice_cleanup = voice_worker.await.map_err(io::Error::other);
    pump.abort();
    let _ = pump.await;
    // What is on its way may still arrive; what is not is kept on this computer.
    drop(sealed_inputs);
    let mut sealed_worker = sealed_worker;
    if tokio::time::timeout(SOCKET_CLOSE_LIMIT, &mut sealed_worker)
        .await
        .is_err()
    {
        sealed_worker.abort();
        let _ = sealed_worker.await;
    }
    // Each holds the connection until it has really ended.
    for task in [seeker, keeper] {
        task.abort();
        let _ = task.await;
    }
    if matches!(over, Over::SignedOut(_)) {
        // Whoever still holds the connection, nothing more goes over it.
        let _ = tokio::time::timeout(SOCKET_CLOSE_LIMIT, rt.disconnect()).await;
        // Offline, the server forgets the session by itself when its cookie ends.
        let _ = tokio::time::timeout(SOCKET_CLOSE_LIMIT, api.sign_out(&token)).await;
    }
    let signaling_cleanup = match Arc::try_unwrap(rt) {
        Ok(rt) => tokio::time::timeout(SOCKET_CLOSE_LIMIT, rt.close())
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "signaling disconnect timed out")),
        Err(rt) => Err(io::Error::other(format!(
            "signaling cleanup has {} remaining owners",
            Arc::strong_count(&rt)
        ))),
    };
    send(NetEvent::Connection(ConnState::Offline));
    let cleaned = control_cleanup
        .and(note_cleanup)
        .and(stage_cleanup)
        .and(call_cleanup)
        .and(voice_cleanup)
        .and(signaling_cleanup);
    if let (Over::SignedOut(_), Err(e)) = (&over, &cleaned) {
        // The next person can sign in all the same.
        eprintln!("the last session did not end cleanly: {e}");
        return Ok(over);
    }
    cleaned.map(|()| over)
}

/// Ask for the next token before the one in use ends, and carry the open connection over to it: a
/// call would be cut off otherwise.
async fn keep_signed_in(
    api: Api,
    rt: Arc<Realtime>,
    session: String,
    ended: mpsc::UnboundedSender<()>,
) {
    let mut known = session.clone();
    while let Some(left) = api.good_for(&session) {
        // A server whose tokens end at once is not asked without a pause.
        tokio::time::sleep(left.max(Duration::from_secs(5))).await;
        match api.fresh(&session).await {
            Ok(token) if token != known => {
                // Refused or lost: the connection ends with its token, and comes back with this one.
                let _ = rt.renew(&token, T).await;
                known = token;
            }
            Ok(_) => {}
            Err(ApiError::SessionEnded) => {
                let _ = ended.send(());
                return;
            }
            Err(_) => tokio::time::sleep(Duration::from_secs(10)).await,
        }
    }
}

async fn exec(api: &Api, rt: &Realtime, token: &str, cmd: Command) -> Option<NetEvent> {
    let r: Result<Option<NetEvent>, ApiError> = async {
        Ok(Some(match cmd {
            Command::LoadServers { query } => {
                let result = api.servers(token).await.map_err(|error| err_text(&error));
                NetEvent::Servers { query, result }
            }
            Command::UseInvite { generation, code } => {
                let result = api
                    .use_invite(token, &code)
                    .await
                    .map_err(|error| err_text(&error))
                    .and_then(|server| {
                        server
                            .get("_id")
                            .or_else(|| server.get("id"))
                            .and_then(serde_json::Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(str::to_owned)
                            .ok_or_else(|| "invite: response has no server id".into())
                    });
                NetEvent::InviteResult { generation, result }
            }
            Command::LoadDeepLinkServers { generation } => {
                let result = api.servers(token).await.map_err(|error| err_text(&error));
                NetEvent::DeepLinkServers { generation, result }
            }
            Command::LoadDeepLinkChannels {
                generation,
                server_id,
            } => {
                let result = api
                    .channel_list(token, &server_id)
                    .await
                    .map_err(|error| err_text(&error));
                NetEvent::DeepLinkChannels {
                    generation,
                    server_id,
                    result,
                }
            }
            Command::LoadChannels { query, server_id } => {
                let result = api
                    .channel_list(token, &server_id)
                    .await
                    .map_err(|error| err_text(&error));
                NetEvent::Channels {
                    query,
                    server_id,
                    result,
                }
            }
            Command::LoadHistory { channel_id, cursor } => {
                let older = cursor.is_some();
                let page = api
                    .messages(token, &channel_id, crate::state::PAGE, cursor.as_deref())
                    .await?;
                NetEvent::History {
                    channel_id,
                    page,
                    older,
                }
            }
            Command::JoinChannel { channel_id } => {
                rt.join_channel(&channel_id).await?;
                return Ok(None);
            }
            Command::LeaveChannel { channel_id } => {
                rt.leave_channel(&channel_id).await?;
                return Ok(None);
            }
            Command::Send { .. }
            | Command::Messaging(_)
            | Command::Search(_)
            | Command::Notifications(_)
            | Command::Moderation(_)
            | Command::Social(_)
            | Command::Call(_)
            | Command::Note(_)
            | Command::Reach
            | Command::Stage(_)
            | Command::Sealed(_)
            | Command::Shutdown
            | Command::SignOut
            | Command::SignIn { .. }
            | Command::TwoFactorCode { .. }
            | Command::PairDevice
            | Command::CancelSignIn
            | Command::LookForServer
            | Command::JoinVoice { .. }
            | Command::LeaveVoice
            | Command::LoadVoiceActivity { .. }
            | Command::VoicePrefs(_)
            | Command::TalkKey(_)
            | Command::ListAudioDevices
            | Command::ListCaptureTargets
            | Command::Capture { .. }
            | Command::Control(_)
            | Command::World { .. }
            | Command::Seek(_)
            | Command::Invite { .. }
            | Command::ChessStart { .. }
            | Command::ChessJoin { .. }
            | Command::ChessMove { .. }
            | Command::ChessResign { .. }
            | Command::ChessDrawOffer { .. }
            | Command::ChessDrawAccept { .. }
            | Command::CanvasJoin { .. }
            | Command::CanvasLeave { .. }
            | Command::CanvasDraw { .. }
            | Command::CanvasStrokeDelete { .. }
            | Command::CanvasClear { .. }
            | Command::CanvasStateRequest { .. }
            | Command::ActivityStart { .. }
            | Command::ActivityJoin { .. }
            | Command::DrawJoin { .. }
            | Command::DrawLeave { .. }
            | Command::DrawStrokeStart { .. }
            | Command::DrawStrokePoints { .. }
            | Command::DrawStrokeEnd { .. }
            | Command::DrawUndo { .. }
            | Command::DrawClear { .. }
            | Command::DrawTool { .. }
            | Command::DrawCursor { .. }
            | Command::WatchJoin { .. }
            | Command::WatchLeave { .. }
            | Command::WatchLoad { .. }
            | Command::WatchPlay { .. }
            | Command::WatchPause { .. }
            | Command::WatchSeek { .. }
            | Command::WatchSyncRequest { .. }
            | Command::WatchQueueAdd { .. }
            | Command::WatchQueueRemove { .. }
            | Command::WatchQueueMove { .. }
            | Command::WatchNext { .. }
            | Command::WatchHandover { .. } => {
                unreachable!("handled by the caller")
            }
        }))
    }
    .await;
    r.unwrap_or_else(|e| Some(NetEvent::Error(err_text(&e))))
}

const MUTATION_T: Duration = Duration::from_secs(10);

pub(crate) fn err_text(e: &ApiError) -> String {
    match e {
        ApiError::Refused { payload, .. } => payload
            .get("message")
            .or_else(|| payload.get("error"))
            .or_else(|| payload.get("code"))
            .or_else(|| payload.get("reason"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| e.to_string()),
        ApiError::SessionEnded => crate::i18n::t(crate::i18n::Msg::SessionEnded).into(),
        ApiError::Http { status: 429, body } => {
            let seconds = retry_after(body).unwrap_or(60);
            crate::i18n::tf(
                crate::i18n::Msg::TooManyAttempts,
                &[("seconds", &seconds.to_string())],
            )
        }
        ApiError::Http { status, body } => {
            // The server's own sentence; never its raw answer.
            let answer = serde_json::from_str::<serde_json::Value>(body).unwrap_or_default();
            // What is wrong with a new password is said in the person's own language.
            match answer.get("code").and_then(serde_json::Value::as_str) {
                Some("PASSWORD_COMMON") => return i18n::t(Msg::PasswordCommon).into(),
                Some("PASSWORD_IS_NAME") => return i18n::t(Msg::PasswordIsName).into(),
                Some("PASSWORD_LEAKED") => return i18n::t(Msg::PasswordLeaked).into(),
                _ => {}
            }
            let words = ["message", "error"].map(|key| answer.get(key)?.as_str());
            match words.into_iter().flatten().find(|w| !w.is_empty()) {
                Some(words) => words.chars().take(300).collect(),
                None => format!("http {status}"),
            }
        }
        other => other.to_string(),
    }
}

/// Why signing in did not work, for the form.
/// The seconds a refusal says to wait.
fn retry_after(body: &str) -> Option<u64> {
    let body: serde_json::Value = serde_json::from_str(body).ok()?;
    // The second is how an address that is shut out altogether is told.
    let said = ["retryAfter", "remainingSeconds"].map(|key| body.get(key)?.as_u64());
    said.into_iter().flatten().next()
}

/// What `e` says about when to try again, for the form.
fn sign_in_wait(e: &ApiError, code: bool, name: &str) -> Option<crate::state::SignInWait> {
    let ApiError::Http { status, body } = e else {
        return None;
    };
    if !matches!(status, 403 | 429) {
        return None;
    }
    const DAY: u64 = 24 * 60 * 60;
    let seconds = retry_after(body).filter(|s| *s > 0)?.min(DAY);
    let only = !code && body.contains("LOGIN_SLOWED");
    Some(crate::state::SignInWait {
        seconds,
        code,
        name: only.then(|| name.trim().to_lowercase()),
        since: std::time::SystemTime::now(),
    })
}

/// Many people behind one address may sign in at the same moment, and the server lets some of
/// them wait for a second. Nobody has to press again for that.
async fn patiently<T, F>(ask: impl Fn() -> F) -> bridge_net::Result<T>
where
    F: Future<Output = bridge_net::Result<T>>,
{
    const TRIES: u32 = 4;
    for tried in 1..TRIES {
        let answer = ask().await;
        let short = match &answer {
            Err(ApiError::Http { status: 429, body }) => retry_after(body).filter(|s| *s <= 2),
            _ => None,
        };
        let Some(seconds) = short else {
            return answer;
        };
        tokio::time::sleep(Duration::from_secs(seconds.max(1)) * tried).await;
    }
    ask().await
}

fn sign_in_error(e: &ApiError) -> Said {
    match e {
        ApiError::Transport(_) | ApiError::Timeout(_) => Msg::ServerUnreachable.into(),
        ApiError::SessionEnded => Msg::SessionEnded.into(),
        // Never the words of the server: they are not in this person's language.
        ApiError::Http { status, body } => match status {
            401 => Msg::WrongCredentials.into(),
            403 if body.contains("EMAIL_NOT_VERIFIED") => Msg::AccountUnverified.into(),
            429 | 403 if *status == 429 || retry_after(body).is_some() => {
                match retry_after(body).unwrap_or(60) {
                    long @ 91.. => Said::Counted(Msg::TooManyMinutes, "count", long.div_ceil(60)),
                    short => Said::Counted(Msg::TooManyAttempts, "seconds", short),
                }
            }
            500.. => Msg::ServerUnreachable.into(),
            _ => Msg::SignInFailed.into(),
        },
        other => Said::Words(err_text(other)),
    }
}

/// Whether something new came of it.
async fn change_event(
    api: &Api,
    token: &str,
    change: &social::EventChange,
) -> bridge_net::Result<bool> {
    use social::EventChange;
    match change {
        EventChange::Create {
            server_id,
            channel_id,
            draft,
        } => {
            let channel = channel_id.as_deref();
            api.event_create(token, server_id, channel, draft).await?;
        }
        EventChange::Edit { of, draft } => {
            let (server, event) = (&of.server_id, &of.event_id);
            api.event_edit(token, server, event, draft).await?;
        }
        EventChange::Delete(of) => {
            let (server, event) = (&of.server_id, &of.event_id);
            api.event_delete(token, server, event).await?;
        }
        EventChange::Answer(of, coming) => {
            let (server, event) = (&of.server_id, &of.event_id);
            api.event_answer(token, server, event, *coming).await?;
        }
        EventChange::Date { of, at, cancelled } => {
            let (server, event) = (&of.server_id, &of.event_id);
            api.event_date(token, server, event, at, *cancelled).await?;
        }
        EventChange::Invite { of, username } => {
            let (server, event) = (&of.server_id, &of.event_id);
            return api.event_invite(token, server, event, username).await;
        }
        EventChange::Invitation { of, accept } => {
            let (server, event) = (&of.server_id, &of.event_id);
            api.event_invitation_answer(token, server, event, *accept)
                .await?;
        }
    }
    Ok(true)
}

/// Where downloaded attachments go: the user's Downloads folder (falls back to the home folder).
pub(crate) fn downloads_dir() -> std::path::PathBuf {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let d = home.join("Downloads");
    if d.is_dir() { d } else { home }
}

/// A file name that cannot leave the target folder, and a free path for it.
pub(crate) fn save_path(dir: &std::path::Path, file_name: &str) -> std::path::PathBuf {
    let clean: String = file_name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let clean = clean.trim_matches(|c| c == '.' || c == ' ');
    let clean = if clean.is_empty() { "ek" } else { clean };
    let (stem, ext) = match clean.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (clean.to_string(), String::new()),
    };
    let mut p = dir.join(clean);
    let mut n = 1;
    while p.exists() {
        p = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    p
}

/// Execute one messaging command against the real server and report its outcome.
async fn messaging_exec(
    api: &Api,
    rt: &Realtime,
    token: &str,
    cmd: MsgCmd,
    ev: &UnboundedSender<NetEvent>,
    vault: &sealed::files::Vault,
) {
    let send = |e: MsgEvent| {
        let _ = ev.send(NetEvent::Messaging(e));
    };
    let fail = |what: &str, e: &ApiError| {
        let _ = ev.send(NetEvent::Messaging(MsgEvent::MutationFailed {
            what: what.into(),
            error: err_text(e),
        }));
    };
    match cmd {
        MsgCmd::LoadInbox => match tokio::try_join!(api.dm_list(token), api.gdm_list(token)) {
            Ok((dms, groups)) => send(MsgEvent::Inbox { dms, groups }),
            Err(e) => fail(crate::i18n::t(crate::i18n::Msg::OpConversations), &e),
        },
        MsgCmd::OpenDm { user_id } => match api.dm_open(token, &user_id).await {
            Ok(c) => send(MsgEvent::DmOpened(c)),
            Err(e) => fail(crate::i18n::t(crate::i18n::Msg::OpDm), &e),
        },
        MsgCmd::CreateGroup { name, member_ids } => {
            match api.gdm_create(token, &name, "", &member_ids).await {
                Ok(g) => {
                    let _ = rt.gdm_join(&g.id).await;
                    send(MsgEvent::GroupCreated(g));
                }
                Err(e) => fail(crate::i18n::t(crate::i18n::Msg::OpGroup), &e),
            }
        }
        MsgCmd::JoinConv(key) => {
            let r = match &key {
                messaging::ConvKey::Dm(id) => rt.dm_join(id).await,
                messaging::ConvKey::Group(id) => rt.gdm_join(id).await,
            };
            if let Err(e) = r {
                fail(crate::i18n::t(crate::i18n::Msg::OpChatRoom), &e);
            }
        }
        MsgCmd::LoadConv { key, before } => {
            let older = before.is_some();
            let r = match &key {
                messaging::ConvKey::Dm(id) => {
                    api.dm_messages(token, id, messaging::CONV_PAGE, before.as_ref())
                        .await
                }
                messaging::ConvKey::Group(id) => {
                    api.gdm_messages(token, id, messaging::CONV_PAGE, before.as_ref())
                        .await
                }
            };
            match r {
                Ok(messages) => send(MsgEvent::History {
                    key,
                    messages,
                    older,
                }),
                Err(e) => fail(crate::i18n::t(crate::i18n::Msg::OpHistory), &e),
            }
        }
        MsgCmd::MarkConvRead(key) => {
            let r = match &key {
                messaging::ConvKey::Dm(id) => rt.dm_read(id).await,
                messaging::ConvKey::Group(id) => rt.gdm_read(id).await,
            };
            if let Err(e) = r {
                fail(crate::i18n::t(crate::i18n::Msg::OpReadReceipt), &e);
            }
        }
        MsgCmd::SendConv {
            key,
            to_user_id,
            content,
            nonce,
        } => {
            let mut last = None;
            for attempt in 0..SEND_RETRIES {
                let r = match (&key, &to_user_id) {
                    (messaging::ConvKey::Dm(_), Some(to)) => {
                        rt.dm_send(to, &content, &nonce, T).await
                    }
                    (messaging::ConvKey::Group(gid), _) => {
                        rt.gdm_send(gid, &content, &nonce, T).await
                    }
                    (messaging::ConvKey::Dm(_), None) => Err(ApiError::Refused {
                        event: "dm:send".into(),
                        payload: serde_json::json!({ "message": crate::i18n::t(crate::i18n::Msg::RecipientUnknown) }),
                    }),
                };
                match r {
                    Ok(message) => {
                        return send(MsgEvent::ConvSent {
                            key,
                            nonce,
                            message,
                        });
                    }
                    // Refusals are final; transport failures retry with the same nonce (idempotent).
                    Err(e @ ApiError::Refused { .. }) => {
                        return send(MsgEvent::ConvSendFailed {
                            key,
                            nonce,
                            error: err_text(&e),
                        });
                    }
                    Err(e) => {
                        last = Some(err_text(&e));
                        tokio::time::sleep(Duration::from_millis(500 * (attempt as u64 + 1))).await;
                    }
                }
            }
            send(MsgEvent::ConvSendFailed {
                key,
                nonce,
                error: last.unwrap_or_default(),
            });
        }
        MsgCmd::React {
            target,
            emoji,
            active,
            nonce,
        } => {
            let r = match &target {
                messaging::ReactTarget::Channel {
                    channel_id,
                    message_id,
                } => rt
                    .react(channel_id, message_id, &emoji, active, &nonce, MUTATION_T)
                    .await
                    .map(|_| ()),
                messaging::ReactTarget::Dm { dm_id, message_id } => rt
                    .dm_react(dm_id, message_id, &emoji, MUTATION_T)
                    .await
                    .map(|_| ()),
            };
            if let Err(e) = r {
                fail(crate::i18n::t(crate::i18n::Msg::OpReaction), &e);
            }
        }
        MsgCmd::Edit {
            channel_id,
            message_id,
            content,
            base_version,
            nonce,
        } => {
            if let Err(e) = rt
                .edit_message(
                    &channel_id,
                    &message_id,
                    &content,
                    Some(base_version),
                    &nonce,
                    MUTATION_T,
                )
                .await
            {
                fail(crate::i18n::t(crate::i18n::Msg::OpEdit), &e);
            }
        }
        MsgCmd::Delete {
            channel_id,
            message_id,
            nonce,
        } => {
            if let Err(e) = rt
                .delete_message(&channel_id, &message_id, &nonce, MUTATION_T)
                .await
            {
                fail(crate::i18n::t(crate::i18n::Msg::OpDelete), &e);
            }
        }
        cmd @ (MsgCmd::OpenThread { .. } | MsgCmd::OpenPost { .. }) => {
            let (opened, root_id) = match cmd {
                MsgCmd::OpenThread { parent_message_id } => (
                    api.thread_open(token, &parent_message_id).await,
                    parent_message_id,
                ),
                MsgCmd::OpenPost { thread_id } => (api.thread(token, &thread_id).await, thread_id),
                _ => return,
            };
            let failed = |e| {
                send(MsgEvent::ThreadOpenFailed {
                    root_id: root_id.clone(),
                    error: err_text(&e),
                })
            };
            let thread = match opened {
                Ok(t) => t,
                Err(e) => return failed(e),
            };
            if let Err(e) = rt.thread_join(&thread.id, T).await {
                return failed(e);
            }
            let thread_id = thread.id.clone();
            send(MsgEvent::ThreadOpened(thread));
            match api
                .thread_messages(token, &thread_id, messaging::CONV_PAGE, None)
                .await
            {
                Ok(messages) => send(MsgEvent::ThreadHistory {
                    thread_id,
                    messages,
                    older: false,
                }),
                Err(e) => fail(crate::i18n::t(crate::i18n::Msg::OpThread), &e),
            }
        }
        MsgCmd::LoadThread { thread_id, before } => {
            let older = before.is_some();
            match api
                .thread_messages(token, &thread_id, messaging::CONV_PAGE, before.as_ref())
                .await
            {
                Ok(messages) => send(MsgEvent::ThreadHistory {
                    thread_id,
                    messages,
                    older,
                }),
                Err(e) => fail(crate::i18n::t(crate::i18n::Msg::OpThread), &e),
            }
        }
        MsgCmd::LeaveThread { thread_id } => {
            let _ = rt.thread_leave(&thread_id).await;
        }
        MsgCmd::ThreadReply {
            thread_id,
            content,
            nonce,
        } => match api.thread_reply(token, &thread_id, &content, &nonce).await {
            Ok(message) => send(MsgEvent::ThreadReplied {
                thread_id,
                nonce,
                message,
            }),
            Err(e) => send(MsgEvent::ThreadReplyFailed {
                thread_id,
                nonce,
                error: err_text(&e),
            }),
        },
        MsgCmd::UploadAndSend {
            server_id,
            channel_id,
            file_name,
            mime,
            source,
            caption,
            ack_id,
            upload_id,
            resume,
            expected_sha256,
        } => {
            let up = match match source {
                // Path uploads stream from disk in bounded chunks; the session id +
                // resume flag continue an interrupted chunked upload on retry, and the
                // recorded SHA-256 identity is verified before any chunk is sent.
                crate::messaging::UploadSource::Path(path) => {
                    api.upload_file_with_id(
                        token,
                        &file_name,
                        &mime,
                        &path,
                        &upload_id,
                        resume,
                        expected_sha256.as_deref(),
                    )
                    .await
                }
                crate::messaging::UploadSource::Bytes(bytes) => {
                    api.upload(token, &file_name, &mime, bytes).await
                }
            } {
                Ok(up) => up,
                Err(e) => {
                    let _ = ev.send(NetEvent::SendFailed {
                        ack_id,
                        error: crate::i18n::tf(
                            crate::i18n::Msg::UploadFailed,
                            &[("error", &err_text(&e))],
                        ),
                    });
                    return;
                }
            };
            let mut last = String::new();
            for attempt in 0..SEND_RETRIES {
                match rt
                    .send_file_message(
                        &server_id,
                        &channel_id,
                        &caption,
                        &up,
                        Some(ack_id.clone()),
                        T,
                    )
                    .await
                {
                    Ok(a) => {
                        let _ = ev.send(NetEvent::SendAcked {
                            ack_id,
                            message_id: a.message_id,
                        });
                        return;
                    }
                    Err(e @ ApiError::Refused { .. }) => {
                        let _ = ev.send(NetEvent::SendFailed {
                            ack_id,
                            error: err_text(&e),
                        });
                        return;
                    }
                    Err(e) => {
                        last = err_text(&e);
                        tokio::time::sleep(Duration::from_millis(500 * (attempt as u64 + 1))).await;
                    }
                }
            }
            let _ = ev.send(NetEvent::SendFailed {
                ack_id,
                error: last,
            });
        }
        MsgCmd::FetchAttachment { url } => match vault.fetch(api, token, &url).await {
            Ok((mime, bytes)) => send(MsgEvent::Attachment {
                url,
                mime,
                bytes: Arc::new(bytes),
            }),
            Err(error) => send(MsgEvent::AttachmentFailed { url, error }),
        },
        MsgCmd::Report {
            message_id,
            thread_id,
            reason,
            detail,
        } => {
            let thread = thread_id.as_deref();
            let sent = api.report_message(token, &message_id, thread, reason.code(), &detail);
            send(match sent.await {
                Ok(created) => MsgEvent::Reported {
                    message_id,
                    created,
                },
                Err(e) => MsgEvent::ReportFailed {
                    message_id,
                    refused: matches!(
                        e,
                        ApiError::Http {
                            status: 400 | 404,
                            ..
                        }
                    ),
                },
            });
        }
        MsgCmd::SaveAttachment { url, file_name } => match vault.fetch(api, token, &url).await {
            Ok((_, bytes)) => {
                let path = save_path(&downloads_dir(), &file_name);
                match tokio::task::spawn_blocking({
                    let path = path.clone();
                    move || std::fs::write(&path, bytes)
                })
                .await
                {
                    Ok(Ok(())) => send(MsgEvent::Saved {
                        path: path.display().to_string(),
                    }),
                    Ok(Err(e)) => fail(
                        crate::i18n::t(crate::i18n::Msg::OpDownload),
                        &ApiError::Transport(e.to_string()),
                    ),
                    Err(e) => fail(
                        crate::i18n::t(crate::i18n::Msg::OpDownload),
                        &ApiError::Transport(e.to_string()),
                    ),
                }
            }
            Err(error) => send(MsgEvent::MutationFailed {
                what: crate::i18n::t(crate::i18n::Msg::OpDownload).into(),
                error,
            }),
        },
        MsgCmd::MarkChannelRead {
            channel_id,
            message_id,
        } => {
            // Best effort, like the web client: a failed read cursor never disturbs the view.
            let _ = api.mark_channel_read(token, &channel_id, &message_id).await;
        }
    }
}

/// `GET /api/v1/search`: membership and channel-visibility allowlists are pushed into
/// the query server-side; the response shapes (messages + channels + members) are
/// decoded into [`search::Hit`]s and reported back.
async fn search_exec(
    api: &bridge_net::Api,
    _rt: &bridge_net::Realtime,
    token: &str,
    cmd: SearchCmd,
    ev: &tokio::sync::mpsc::UnboundedSender<crate::state::NetEvent>,
) {
    let SearchCmd::Search {
        generation,
        server_id,
        channel_id,
        query,
        limit,
        offset,
    } = cmd;
    let scope = bridge_net::SearchQuery {
        server_id: Some(&server_id),
        channel_id: channel_id.as_deref(),
        limit: Some(limit),
        offset: Some(offset),
    };
    match api.search(token, &query, &scope).await {
        Ok(results) => {
            let _ = ev.send(crate::state::NetEvent::Search(search::Event::Search {
                generation,
                results,
            }));
        }
        Err(e) => {
            let _ = ev.send(crate::state::NetEvent::Search(
                search::Event::SearchFailed {
                    generation,
                    error: err_text(&e),
                },
            ));
        }
    }
}

/// Kinds of files, by the end of their names, that the server takes for stickers.
const STICKER_KINDS: [(&str, &str); 3] = [
    ("png", "image/png"),
    ("webp", "image/webp"),
    ("gif", "image/gif"),
];
const PICTURE_KINDS: [(&str, &str); 5] = [
    ("png", "image/png"),
    ("webp", "image/webp"),
    ("gif", "image/gif"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
];
const SOUND_KINDS: [(&str, &str); 6] = [
    ("mp3", "audio/mpeg"),
    ("ogg", "audio/ogg"),
    ("wav", "audio/wav"),
    ("webm", "audio/webm"),
    ("aac", "audio/aac"),
    ("flac", "audio/flac"),
];

/// A chosen file: its name, its kind and what is in it.
type Chosen = (String, &'static str, Vec<u8>);

/// Read a chosen file, unless its kind or size cannot be right.
async fn chosen(
    path: &std::path::Path,
    kinds: &'static [(&'static str, &'static str)],
    most: u64,
) -> bridge_net::Result<Chosen> {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let refuse = |why: String| ApiError::Refused {
        event: "file".into(),
        payload: serde_json::json!({ "message": why }),
    };
    let ending = path.extension().unwrap_or_default().to_string_lossy();
    let mut kinds = kinds.iter();
    let kind = kinds.find(|(end, _)| ending.eq_ignore_ascii_case(end));
    let Some((_, mime)) = kind else {
        return Err(refuse(i18n::tf(Msg::AssetWrongKind, &[("name", &name)])));
    };
    let size = tokio::fs::metadata(path).await;
    let size = size.map_err(|e| refuse(e.to_string()))?.len();
    if size > most {
        let most = (most / 1024).to_string();
        let words = [("name", &*name), ("n", &most)];
        return Err(refuse(i18n::tf(Msg::AssetTooBig, &words)));
    }
    let bytes = tokio::fs::read(path).await;
    let bytes = bytes.map_err(|e| refuse(e.to_string()))?;
    Ok((name.into_owned(), mime, bytes))
}

async fn set_picture(
    api: &Api,
    token: &str,
    of: &PictureOf,
    file: Option<&std::path::Path>,
) -> bridge_net::Result<()> {
    let picture = match file {
        Some(path) => Some(chosen(path, &PICTURE_KINDS, bridge_net::PICTURE_BYTES).await?),
        None => None,
    };
    let picture = picture.as_ref();
    let picture = picture.map(|(name, mime, bytes)| (name.as_str(), *mime, bytes.as_slice()));
    api.set_picture(token, of, picture).await.map(drop)
}

async fn change_stickers(
    api: &Api,
    token: &str,
    server: &str,
    change: &social::StickerChange,
) -> bridge_net::Result<()> {
    use social::StickerChange;
    match change {
        StickerChange::Create { name, files } => {
            let mut read = vec![];
            for path in files {
                read.push(chosen(path, &STICKER_KINDS, bridge_net::STICKER_BYTES).await?);
            }
            let files = read.iter().map(|(name, mime, bytes)| FormFile {
                field: "sticker",
                name,
                mime,
                bytes,
            });
            let files: Vec<_> = files.collect();
            api.new_sticker_pack(token, server, name, &files).await
        }
        StickerChange::Rename {
            pack,
            sticker,
            name,
        } => api.rename_sticker(token, server, pack, sticker, name).await,
        StickerChange::Delete(pack) => api.delete_sticker_pack(token, server, pack).await,
    }
}

/// What the change says only once, if it says something.
async fn change_bots(
    api: &Api,
    token: &str,
    scope: &social::BotScope,
    change: &social::BotChange,
) -> bridge_net::Result<Option<Secret>> {
    use social::BotChange;
    let server = &scope.server;
    let channel = || scope.channel.as_deref().unwrap_or_default();
    let said = match change {
        BotChange::Create { name, about } => api.new_bot(token, server, name, about).await?,
        BotChange::NewToken(id) => api.new_bot_token(token, server, id).await?,
        BotChange::CreateHook(name) => api.new_webhook(token, channel(), name).await?,
        silent => {
            match silent {
                BotChange::Publish { id, on } => api.publish_bot(token, server, id, *on).await,
                BotChange::Delete(id) => api.delete_bot(token, server, id).await,
                BotChange::Install { id, scopes } => {
                    api.install_bot(token, server, id, scopes).await
                }
                BotChange::Uninstall(id) => api.uninstall_bot(token, server, id).await,
                BotChange::DeleteHook(id) => api.delete_webhook(token, channel(), id).await,
                BotChange::Feed { id, draft } => {
                    api.write_feed(token, server, id.as_deref(), draft).await
                }
                BotChange::TryFeed(id) => api.try_feed(token, server, id).await,
                BotChange::DeleteFeed(id) => api.delete_feed(token, server, id).await,
                BotChange::Gate { gate, permission } => {
                    let which = (&*gate.bot_id, &*gate.kind, &*gate.name);
                    api.set_command_gate(token, server, which, permission.as_deref())
                        .await
                }
                _ => Ok(()),
            }?;
            return Ok(None);
        }
    };
    Ok(Some(Secret::new(said)))
}

/// Checked first, written down afterwards: what cannot be used here is not installed.
async fn change_packages(
    api: &Api,
    token: &str,
    change: &social::PackageChange,
) -> Result<social::PackageDone, social::PackageRefusal> {
    use social::{PackageChange, PackageDone, PackageRefusal};
    let said = |e: ApiError| {
        social::package_refusal(&e).unwrap_or_else(|| PackageRefusal::Words(err_text(&e)))
    };
    let content = async |id: &str, version: &str, key: &str| {
        let content = api.package_content(token, id, version, key).await;
        content
            .map_err(said)?
            .ok_or(PackageRefusal::from(Msg::MktErrSignature))
    };
    let look_of = |id: &str, content: &serde_json::Value| {
        let look = content["content"]["look"].to_string();
        let look = crate::appearance::Look::read(look.as_bytes());
        let (look, _) = look.map_err(|why| PackageRefusal::Words(why.words().into()))?;
        Ok::<_, PackageRefusal>(PackageDone::Worn {
            id: id.into(),
            look: Box::new(look),
        })
    };
    match change {
        PackageChange::Install {
            consent,
            kind,
            name,
            key,
        } => {
            let content = content(&consent.id, &consent.version, key).await?;
            let done = match kind.as_str() {
                "theme" => look_of(&consent.id, &content)?,
                _ => PackageDone::Installed(name.clone()),
            };
            api.install_package(token, consent).await.map_err(said)?;
            Ok(done)
        }
        PackageChange::Wear(one) => {
            let detail = api.package(token, &one.package_id).await.map_err(said)?;
            let content = content(&one.package_id, &one.version, &detail.public_key).await?;
            look_of(&one.package_id, &content)
        }
        PackageChange::Remove(one) => {
            let gone = api.remove_package(token, &one.id).await;
            gone.map_err(said)?;
            Ok(PackageDone::Removed(one.clone()))
        }
        PackageChange::Create { id, version, name } => {
            let made = api.use_template(token, id, version, name).await;
            made.map_err(said)?;
            Ok(PackageDone::Created)
        }
        PackageChange::Report {
            id,
            version,
            reason,
            detail,
        } => {
            let sent = api.report_package(token, id, version, reason, detail).await;
            sent.map_err(said)?;
            Ok(PackageDone::Reported)
        }
    }
}

async fn package_shelf(
    api: &Api,
    token: &str,
    query: &bridge_net::PackageQuery,
    server: Option<&str>,
) -> bridge_net::Result<social::Shelf> {
    let page = async {
        match query.kind.is_empty() {
            true => Ok(bridge_net::PackagePage::default()),
            false => api.packages(token, query).await,
        }
    };
    let community = async {
        match server {
            Some(server) => api.installed_packages(token, Some(server)).await,
            None => Ok(vec![]),
        }
    };
    let own = api.installed_packages(token, None);
    let (kinds, page, mut installs, plugins) =
        tokio::try_join!(api.package_kinds(token), page, own, community)?;
    installs.extend(plugins);
    Ok(social::Shelf {
        kinds,
        page,
        installs,
    })
}

async fn bot_page(
    api: &Api,
    token: &str,
    scope: &social::BotScope,
) -> bridge_net::Result<social::BotPage> {
    let server = &scope.server;
    let mut page = social::BotPage::default();
    if scope.commands {
        page.commands = api.bot_commands(token, server).await?;
    }
    if scope.manage {
        (
            page.own,
            page.listed,
            page.installed,
            page.feeds,
            page.gates,
        ) = tokio::try_join!(
            api.server_bots(token, server),
            api.listed_bots(token, ""),
            api.installed_bots(token, server),
            api.feeds(token, server),
            api.command_gates(token, server),
        )?;
    }
    if let Some(channel) = &scope.channel {
        page.hooks = api.webhooks(token, channel).await?;
    }
    Ok(page)
}

async fn change_sounds(
    api: &Api,
    token: &str,
    server: &str,
    change: &social::SoundChange,
) -> bridge_net::Result<()> {
    use social::SoundChange;
    match change {
        SoundChange::Create(path) => {
            let (name, mime, bytes) = chosen(path, &SOUND_KINDS, bridge_net::SOUND_BYTES).await?;
            let file = FormFile {
                field: "sound",
                name: &name,
                mime,
                bytes: &bytes,
            };
            api.new_sound(token, server, file).await
        }
        SoundChange::Rename { id, name } => api.rename_sound(token, server, id, name).await,
        SoundChange::Delete(id) => api.delete_sound(token, server, id).await,
        SoundChange::Favorite { id, on } => api.favorite_sound(token, server, id, *on).await,
    }
}

/// Every page of them, up to a number nobody scrolls through.
async fn all_sounds(
    api: &Api,
    token: &str,
    server: &str,
    query: &SoundQuery,
) -> bridge_net::Result<Vec<Sound>> {
    const PAGES: usize = 5;
    let mut page = api.sounds(token, server, query, None).await?;
    let mut all = page.items;
    for _ in 1..PAGES {
        let Some(next) = page.next else { break };
        page = api.sounds(token, server, query, Some(&next)).await?;
        all.append(&mut page.items);
    }
    Ok(all)
}

/// `GET /api/v1/inbox` and `GET /api/v1/notification-prefs`: re-authorized attention
/// items and per-server preferences; every route re-authorizes server-side.
async fn read_appeals(
    api: &Api,
    token: &str,
    server_id: Option<&str>,
) -> bridge_net::Result<social::AppealPage> {
    let here = async {
        match server_id {
            Some(id) => api.open_appeals(token, id).await,
            None => Ok(None),
        }
    };
    let (mine, here, owners) = tokio::try_join!(
        api.decisions_about_me(token),
        here,
        api.appeals_against_owners(token)
    )?;
    let here = here.unwrap_or_default();
    let mut open = here.appeals;
    let owners = owners.unwrap_or_default().appeals;
    // An operator who may moderate the open server too sees each only once.
    let more = owners
        .into_iter()
        .filter(|a| open.iter().all(|b| b.id != a.id));
    let more: Vec<_> = more.collect();
    open.extend(more);
    Ok(social::AppealPage {
        mine,
        open,
        for_others: here.for_others,
    })
}

async fn change_security(
    api: &Api,
    token: &str,
    change: social::SecurityChange,
) -> bridge_net::Result<social::SecurityDone> {
    use crate::i18n::Msg;
    use social::{SecurityChange as Change, SecurityDone as Done};
    let codes = |codes: Vec<String>| Done::Codes(codes.into_iter().map(Secret::new).collect());
    Ok(match change {
        Change::Password { old, new } => {
            let changed = api.change_password(token, old.expose(), new.expose());
            changed.await.map(|()| Done::Password)?
        }
        Change::TwoFactorOn(proof) => Done::Enrolment(api.begin_two_factor(token, &proof).await?),
        Change::TwoFactorConfirm(code) => {
            codes(api.confirm_two_factor(token, code.expose()).await?)
        }
        Change::TwoFactorOff(proof) => {
            api.end_two_factor(token, &proof).await?;
            Done::Nothing
        }
        Change::BackupCodes(proof) => codes(api.new_backup_codes(token, &proof).await?),
        Change::Email { address, proof } => {
            api.set_email(token, &proof, &address).await?;
            Done::Email
        }
        Change::ResendEmail => {
            api.resend_email(token).await?;
            Done::Email
        }
        Change::PasskeyName { id, name } => {
            api.rename_passkey(token, &id, &name).await?;
            Done::Nothing
        }
        Change::PasskeyDelete { id, proof } => {
            let gone = api.delete_passkey(token, &proof, &id).await?;
            Done::Said(if gone {
                Msg::PasskeyRemoved
            } else {
                Msg::PasskeyLast
            })
        }
        Change::SessionEnd(id) => {
            api.end_session(token, &id).await?;
            Done::Said(Msg::SessionEndedUnsure)
        }
        Change::OtherSessionsEnd => {
            api.end_other_sessions(token).await?;
            Done::Said(Msg::SessionsEndedOthers)
        }
        Change::SessionTrust { id, name, proof } => {
            api.trust_session(token, &proof, &id, name.as_deref())
                .await?;
            Done::Said(Msg::DeviceTrusted)
        }
        Change::SessionUntrust(id) => {
            api.untrust_session(token, &id).await?;
            Done::Said(Msg::DeviceUntrusted)
        }
        Change::UntrustedEnd => {
            api.end_untrusted_sessions(token).await?;
            Done::Said(Msg::SessionsEndedUntrusted)
        }
        Change::Everywhere => {
            api.sign_out_everywhere(token).await?;
            Done::Over
        }
        Change::PairLook(code) => match api.look_at_pairing(token, &code).await? {
            Ok(device) => Done::PairAsks { code, device },
            Err(why) => Done::Refused(not_paired(why)),
        },
        Change::PairAllow {
            code,
            request,
            proof,
        } => match api.allow_pairing(token, &proof, &code, &request).await? {
            Ok(device) => Done::PairAllowed(device.client),
            Err(why) => Done::Refused(not_paired(why)),
        },
        Change::PairRefuse(code) => match api.refuse_pairing(token, &code).await? {
            Ok(()) => Done::Said(Msg::PairRefusedHere),
            Err(why) => Done::Refused(not_paired(why)),
        },
        Change::DeleteAccount(proof) => {
            api.delete_account(token, &proof).await?;
            Done::Over
        }
    })
}

/// Says again and again what is looked for: the server forgets whoever falls silent.
async fn keep_seeking(
    rt: Arc<Realtime>,
    mut wanted: watch::Receiver<Option<crate::state::SeekOf>>,
) {
    const AGAIN: Duration = Duration::from_secs(15);
    let mut looking = false;
    loop {
        let now = wanted.borrow_and_update().clone();
        let changed = wanted.changed();
        if let Some(of) = &now {
            let what = serde_json::json!({ "serverId": of.server_id, "game": of.game });
            // Without a connection it is said after the next one.
            let _ = rt.emit("games:seek", what).await;
        } else if looking {
            let _ = rt.emit("games:seek-stop", serde_json::json!({})).await;
        }
        looking = now.is_some();
        let gone = if looking {
            matches!(tokio::time::timeout(AGAIN, changed).await, Ok(Err(_)))
        } else {
            changed.await.is_err()
        };
        if gone {
            return;
        }
    }
}

async fn social_exec(
    api: &Api,
    rt: &Realtime,
    token: &str,
    cmd: social::Cmd,
    ev: &mpsc::UnboundedSender<NetEvent>,
) {
    use social::{Cmd, Event, FriendChange, SavedChange};
    let event = match cmd {
        Cmd::Friends { generation, change } => {
            let made = match &change {
                None => Ok(()),
                Some(FriendChange::Request { username }) => {
                    api.friend_request(token, username).await
                }
                Some(FriendChange::Answer { request_id, accept }) => {
                    api.friend_answer(token, request_id, *accept).await
                }
                Some(FriendChange::Remove { user_id }) => api.friend_remove(token, user_id).await,
                Some(FriendChange::Block { user_id }) => api.block_user(token, user_id).await,
                Some(FriendChange::Unblock { user_id }) => api.unblock_user(token, user_id).await,
            };
            let lists = tokio::try_join!(
                api.friends(token),
                api.friend_requests(token),
                api.blocked_users(token)
            );
            Event::Friends {
                generation,
                done: change.filter(|_| made.is_ok()),
                refused: made.err().map(|e| err_text(&e)),
                lists: lists
                    .map(|(friends, requests, blocked)| social::FriendLists {
                        friends,
                        requests,
                        blocked,
                    })
                    .map_err(|e| err_text(&e)),
            }
        }
        Cmd::Members {
            generation,
            server_id,
            cursor,
        } => {
            let page = api.members(token, &server_id, cursor.as_deref()).await;
            Event::Members {
                generation,
                first: cursor.is_none(),
                result: (page.map(|page| (page.members, page.next))).map_err(|e| err_text(&e)),
            }
        }
        Cmd::Pins {
            generation,
            channel_id,
        } => {
            let pins = api.pinned_messages(token, &channel_id).await;
            Event::Pins {
                generation,
                result: pins.map_err(|e| err_text(&e)),
            }
        }
        Cmd::SetPin {
            server_id,
            channel_id,
            message_id,
            pinned,
        } => {
            let pin = rt.pin_message(&server_id, &channel_id, &message_id, pinned, MUTATION_T);
            match pin.await {
                // The change itself arrives like everybody else's.
                Ok(()) => return,
                Err(_) => Event::PinRefused,
            }
        }
        Cmd::Saved { generation, change } => {
            let made = match &change {
                None => Ok(()),
                Some(SavedChange::Remove { id }) => api.saved_remove(token, id).await,
                Some(SavedChange::Remind { id, at }) => api.saved_remind(token, id, *at).await,
            };
            let saved = api.saved_messages(token).await;
            Event::Saved {
                generation,
                refused: made.is_err(),
                result: saved.map_err(|e| err_text(&e)),
            }
        }
        Cmd::Save {
            kind,
            destination_id,
            message_id,
        } => {
            let saved = api
                .save_message(token, kind, &destination_id, &message_id)
                .await;
            Event::Kept(saved.map_err(|e| err_text(&e)))
        }
        Cmd::Forum {
            generation,
            channel_id,
            query,
            change,
        } => {
            use social::ForumChange;
            let made = match &change {
                None => Ok(None),
                Some(ForumChange::Create(post)) => {
                    api.forum_post(token, &channel_id, post).await.map(Some)
                }
                Some(ForumChange::Edit {
                    thread_id,
                    title,
                    tags,
                }) => {
                    let edited = api.edit_post(token, thread_id, title, tags).await;
                    edited.map(|()| None)
                }
                Some(ForumChange::Delete(thread_id)) => {
                    let deleted = api.delete_post(token, thread_id).await;
                    deleted.map(|()| None)
                }
                Some(ForumChange::Flag {
                    thread_id,
                    flag,
                    on,
                }) => {
                    let set = api.forum_flag(token, thread_id, *flag, *on).await;
                    set.map(|()| None)
                }
            };
            let posts = api.forum_posts(token, &channel_id, &query).await;
            let (created, refused) = match made {
                Ok(created) => (created, None),
                Err(e) => (None, Some(err_text(&e))),
            };
            Event::Forum {
                generation,
                created,
                refused,
                result: posts.map_err(|e| err_text(&e)),
            }
        }
        Cmd::Cups {
            generation,
            server_id: of,
            change,
        } => {
            use social::CupChange;
            let made = match &change {
                None => Ok(()),
                Some(CupChange::Create { name, game, places }) => {
                    let created = api.tournament_create(token, &of, name, game, *places);
                    created.await.map(drop)
                }
                Some(CupChange::Start(id)) => api.tournament_start(token, &of, id).await,
                Some(CupChange::Remove(id)) => api.tournament_remove(token, &of, id).await,
                Some(CupChange::Join(id)) => api.tournament_join(token, &of, id).await,
                Some(CupChange::Leave { id, user_id }) => {
                    api.tournament_leave(token, &of, id, user_id).await
                }
            };
            let words = |e: ApiError| match social::cup_refused(&e) {
                Some(msg) => i18n::t(msg).to_string(),
                None => err_text(&e),
            };
            Event::Cups {
                generation,
                change,
                refused: made.err().map(words),
                result: (api.tournaments(token, &of).await).map_err(|e| err_text(&e)),
            }
        }
        Cmd::Courses {
            generation,
            server_id,
            game,
        } => Event::Courses {
            generation,
            result: match game {
                "parkour-party" => api.parkour_courses(token, &server_id).await,
                "mini-kart-racing" => api.kart_courses(token, &server_id).await,
                "last-one-standing" => api.floor_courses(token, &server_id).await,
                "hide-and-seek" => api.maze_courses(token, &server_id).await,
                "mini-football" => api.pitch_courses(token, &server_id).await,
                "dodgeball-arena" => api.court_courses(token, &server_id).await,
                _ => api.game_courses(token, &server_id).await,
            }
            .map_err(|e| err_text(&e)),
        },
        Cmd::Games {
            generation,
            server_id,
        } => {
            let results = api.game_results(token, &server_id).await;
            Event::Games {
                generation,
                result: results.map_err(|e| err_text(&e)),
            }
        }
        Cmd::Pages {
            generation,
            channel_id,
            ask,
        } => {
            use social::{PageAsk, PageDone};
            let channel = &channel_id;
            let nothing = |()| PageDone::Nothing;
            let done = match &ask {
                None => Ok(PageDone::Nothing),
                Some(PageAsk::Open(id)) => api.page(token, channel, id).await.map(PageDone::Page),
                Some(PageAsk::Versions(id)) => {
                    let all = api.page_versions(token, channel, id).await;
                    all.map(PageDone::Versions)
                }
                Some(PageAsk::Bring { id, version }) => {
                    let words = api.page_version(token, channel, id, *version).await;
                    words.map(|(title, text)| PageDone::Words { title, text })
                }
                Some(PageAsk::Save { from, title, text }) => {
                    let from = from.as_ref().map(|(id, version)| (&id[..], *version));
                    let saved = api.page_save(token, channel, from, title, text).await;
                    saved.map(PageDone::Page)
                }
                Some(PageAsk::Delete(id)) => api.page_delete(token, channel, id).await.map(nothing),
                Some(PageAsk::AddTask(title)) => {
                    api.task_add(token, channel, title).await.map(nothing)
                }
                Some(PageAsk::ChangeTask { id, version, part }) => {
                    let changed = api.task_change(token, channel, id, *version, part).await;
                    changed.map(nothing)
                }
                Some(PageAsk::DeleteTask(id)) => {
                    api.task_delete(token, channel, id).await.map(nothing)
                }
            };
            Event::Pages {
                generation,
                ask,
                done: done.map_err(|e| social::page_refused(&e, err_text(&e))),
                result: (api.channel_notes(token, channel).await)
                    .map_err(|e| social::page_refused(&e, err_text(&e))),
            }
        }
        Cmd::Polls {
            generation,
            channel_id,
            change,
        } => {
            use social::PollChange;
            let made = match &change {
                None => Ok(()),
                Some(PollChange::Create(poll)) => {
                    let created = api.poll_create(token, &channel_id, poll).await;
                    created.map(drop)
                }
                Some(PollChange::Vote { poll_id, options }) => {
                    api.poll_vote(token, poll_id, options).await
                }
                Some(PollChange::Unvote { poll_id }) => api.poll_unvote(token, poll_id).await,
                Some(PollChange::Close { poll_id }) => api.poll_close(token, poll_id).await,
                Some(PollChange::Delete { poll_id }) => api.poll_delete(token, poll_id).await,
            };
            Event::Polls {
                generation,
                change,
                refused: made.err().map(|e| err_text(&e)),
                result: (api.polls(token, &channel_id).await).map_err(|e| err_text(&e)),
            }
        }
        Cmd::Later { generation, change } => {
            use social::LaterChange;
            let made = match &change {
                None => Ok(()),
                Some(LaterChange::Add {
                    server_id,
                    channel_id,
                    text,
                    at,
                }) => {
                    let at = chrono::DateTime::from_timestamp_millis(*at).unwrap_or_default();
                    let at = at.to_rfc3339();
                    api.schedule(token, server_id, channel_id, text, &at).await
                }
                Some(LaterChange::Cancel { id }) => api.schedule_cancel(token, id).await,
            };
            Event::Later {
                generation,
                change,
                refused: made.err().map(|e| err_text(&e)),
                result: api.scheduled(token).await.map_err(|e| err_text(&e)),
            }
        }
        Cmd::Appeals {
            generation,
            server_id,
            change,
        } => {
            use social::AppealChange;
            let made = match &change {
                None => Ok(()),
                Some(AppealChange::Send { decision_id, text }) => {
                    api.appeal(token, decision_id, text).await
                }
                Some(AppealChange::Withdraw(id)) => api.appeal_withdraw(token, id).await,
                Some(AppealChange::Decide {
                    server_id,
                    id,
                    verdict,
                    answer,
                }) => {
                    api.appeal_decide(token, server_id, id, *verdict, answer)
                        .await
                }
            };
            let words = |e| match social::appeal_refusal(&e) {
                Some(known) => crate::i18n::t(known).to_string(),
                None => err_text(&e),
            };
            let refused = made.err().map(words);
            let result = read_appeals(api, token, server_id.as_deref()).await;
            Event::Appeals {
                generation,
                change,
                refused,
                result: result.map_err(|e| err_text(&e)),
            }
        }
        Cmd::Events {
            generation,
            server_id,
            scope,
            people_of,
            change,
        } => {
            let made = match &change {
                None => Ok(false),
                Some(change) => change_event(api, token, change).await,
            };
            let page = async {
                let events = api.events(token, &server_id, scope).await?;
                let listed = |of: &social::EventRef| events.iter().any(|e| e.id == of.event_id);
                let people = match people_of.filter(|of| listed(of)) {
                    Some(of) => {
                        let people = api.event_people(token, &of.server_id, &of.event_id);
                        Some((of.event_id.clone(), people.await?))
                    }
                    None => None,
                };
                Ok(social::EventPage { events, people })
            };
            Event::Events {
                generation,
                change,
                made: made.map_err(|e| err_text(&e)),
                result: page.await.map_err(|e: ApiError| err_text(&e)),
            }
        }
        Cmd::EventFile { of, title } => {
            let file = api.event_calendar(token, &of.server_id, &of.event_id);
            Event::EventFile(match file.await {
                Ok(bytes) => {
                    let path = save_path(&downloads_dir(), &format!("{title}.ics"));
                    let written = tokio::fs::write(&path, bytes).await;
                    written
                        .map(|()| path.display().to_string())
                        .map_err(|e| err_text(&ApiError::Transport(e.to_string())))
                }
                Err(e) => Err(err_text(&e)),
            })
        }
        Cmd::Server { generation, change } => {
            use social::ServerChange;
            let made = match &change {
                ServerChange::Create { name } => {
                    api.create_server(token, name).await.map(|server| server.id)
                }
                ServerChange::Channel {
                    server_id,
                    name,
                    kind,
                } => {
                    let created = api.create_channel_of_kind(token, server_id, name, kind.code());
                    created.await.map(|channel| channel.name)
                }
                ServerChange::Invite { server_id } => {
                    let code = api.create_invite(token, server_id).await;
                    code.map(|code| format!("{}/invite/{code}", api.base()))
                }
                ServerChange::Rename {
                    server_id,
                    name,
                    icon,
                } => {
                    let renamed = api.rename_server(token, server_id, name, icon).await;
                    renamed.map(|server| server.name)
                }
                ServerChange::Picture { server_id, file } => {
                    let of = PictureOf::Server(server_id.clone());
                    let set = set_picture(api, token, &of, file.as_deref()).await;
                    set.map(|()| String::new())
                }
                ServerChange::Delete { server_id } => {
                    let deleted = api.delete_server(token, server_id).await;
                    deleted.map(|()| String::new())
                }
                ServerChange::Edit {
                    server_id,
                    channel_id,
                    name,
                    topic,
                } => {
                    let edited = api.edit_channel(token, server_id, channel_id, name, topic);
                    edited.await.map(|channel| channel.name)
                }
                ServerChange::Set {
                    server_id,
                    channel_id,
                    setting,
                } => {
                    let set = api.set_channel(token, server_id, channel_id, setting);
                    set.await.map(|channel| channel.name)
                }
                ServerChange::Arrange { server_id, places } => {
                    let arranged = api.arrange_channels(token, server_id, places).await;
                    arranged.map(|()| String::new())
                }
                ServerChange::Category { server_id, change } => {
                    use social::CategoryChange;
                    let done = match change {
                        CategoryChange::Create(name) => {
                            api.create_category(token, server_id, name).await
                        }
                        CategoryChange::Rename { id, name } => {
                            api.rename_category(token, server_id, id, name).await
                        }
                        CategoryChange::Delete(id) => {
                            api.delete_category(token, server_id, id).await
                        }
                        CategoryChange::Order(ids) => {
                            api.arrange_categories(token, server_id, ids).await
                        }
                    };
                    done.map(|()| String::new())
                }
                ServerChange::DeleteChannel {
                    server_id,
                    channel_id,
                } => {
                    let deleted = api.delete_channel(token, server_id, channel_id).await;
                    deleted.map(|()| String::new())
                }
                ServerChange::Leave { server_id } => {
                    let left = api.leave_server(token, server_id).await;
                    left.map(|()| String::new())
                }
            };
            match made {
                Err(ApiError::StepUpRequired { action, scope }) => Event::ServerPassword {
                    generation,
                    change,
                    action,
                    scope,
                },
                made => Event::Server {
                    generation,
                    change,
                    result: made.map_err(|e| err_text(&e)),
                },
            }
        }
        Cmd::Rules {
            generation,
            server_id,
            channel_id,
            change,
        } => {
            let made = match &change {
                Some(rule) => {
                    let set = api.set_channel_rule(token, &server_id, &channel_id, rule);
                    set.await
                }
                None => Ok(()),
            };
            let result = api.channel_rules(token, &server_id, &channel_id).await;
            Event::Rules {
                generation,
                refused: made.err().map(|e| err_text(&e)),
                result: result.map_err(|e| err_text(&e)),
            }
        }
        Cmd::ReactionRoles {
            generation,
            server_id,
            change,
        } => {
            use social::ReactionRoleChange;
            let made = match &change {
                None => Ok(()),
                Some(ReactionRoleChange::Create(rule)) => {
                    api.reaction_role_create(token, &server_id, rule).await
                }
                Some(ReactionRoleChange::Exclusive { id, exclusive }) => {
                    let set = api.reaction_role_exclusive(token, &server_id, id, *exclusive);
                    set.await
                }
                Some(ReactionRoleChange::Delete(id)) => {
                    api.reaction_role_delete(token, &server_id, id).await
                }
            };
            let words = |e| match social::reaction_role_refusal(&e) {
                Some(msg) => i18n::t(msg).to_string(),
                None => err_text(&e),
            };
            let result = api.reaction_roles(token, &server_id).await;
            Event::ReactionRoles {
                generation,
                change,
                refused: made.err().map(words),
                result: result.map_err(|e| err_text(&e)),
            }
        }
        Cmd::Group { generation, change } => {
            use social::GroupChange;
            let made = match &change {
                GroupChange::Create {
                    name,
                    icon,
                    members,
                } => {
                    let made = api.gdm_create(token, name, icon, members).await;
                    if let Ok(group) = &made {
                        let _ = rt.gdm_join(&group.id).await;
                    }
                    made.map(Some)
                }
                GroupChange::Leave { group_id, user_id } => {
                    let left = api.gdm_remove(token, group_id, user_id).await;
                    left.map(|()| None)
                }
                GroupChange::Delete { group_id } => {
                    api.gdm_delete(token, group_id).await.map(|()| None)
                }
                GroupChange::Rename { group_id, .. }
                | GroupChange::Add { group_id, .. }
                | GroupChange::Remove { group_id, .. } => {
                    let done = match &change {
                        GroupChange::Rename { name, icon, .. } => {
                            api.gdm_rename(token, group_id, name, icon).await
                        }
                        GroupChange::Add { user_id, .. } => {
                            api.gdm_add(token, group_id, user_id).await
                        }
                        GroupChange::Remove { user_id, .. } => {
                            api.gdm_remove(token, group_id, user_id).await
                        }
                        _ => Ok(()),
                    };
                    match done {
                        Ok(()) => api.gdm_get(token, group_id).await.map(Some),
                        Err(error) => Err(error),
                    }
                }
            };
            Event::Group {
                generation,
                change,
                result: made.map_err(|e| err_text(&e)),
            }
        }
        Cmd::Packages {
            generation,
            query,
            server,
            change,
        } => {
            let made = match &change {
                None => Ok(social::PackageDone::Read),
                Some(change) => change_packages(api, token, change).await,
            };
            let shelf = package_shelf(api, token, &query, server.as_deref()).await;
            Event::Packages {
                generation,
                change,
                made,
                offset: query.offset,
                result: shelf.map_err(|e| err_text(&e)),
            }
        }
        Cmd::PackageDetail { generation, id } => {
            let detail = async {
                let one = api.package(token, &id).await?;
                // Looked into before anybody is asked to agree. Without the file it is not installed.
                let (version, key) = (&one.package.version, &one.public_key);
                let file = api.package_content(token, &id, version, key).await.ok();
                Ok::<_, ApiError>(social::Examined::new(one, file))
            };
            let detail = detail.await;
            Event::PackageDetail {
                generation,
                result: detail.map_err(|e| err_text(&e)),
            }
        }
        // Not knowing it changes nothing; it is asked again with the next connection.
        Cmd::PackageWatch => {
            let installs = api.installed_packages(token, None).await;
            Event::PackageWatch(installs.unwrap_or_default())
        }
        Cmd::Bots {
            generation,
            scope,
            change,
        } => {
            let made = match &change {
                None => Ok(None),
                Some(change) => change_bots(api, token, &scope, change).await,
            };
            let page = bot_page(api, token, &scope).await;
            Event::Bots {
                generation,
                made: made.map_err(|e| err_text(&e)),
                result: page.map_err(|e| err_text(&e)),
            }
        }
        Cmd::Stickers {
            generation,
            server_id,
            change,
        } => {
            let made = match &change {
                None => Ok(()),
                Some(change) => change_stickers(api, token, &server_id, change).await,
            };
            let packs = api.sticker_packs(token, &server_id).await;
            Event::Stickers {
                generation,
                refused: made.err().map(|e| err_text(&e)),
                result: packs.map_err(|e| err_text(&e)),
            }
        }
        Cmd::SendSticker {
            server_id,
            channel_id,
            pack,
            sticker,
        } => {
            let sent = rt.send_sticker(&server_id, &channel_id, &pack, &sticker, MUTATION_T);
            match sent.await {
                // The message itself arrives like everybody else's.
                Ok(_) => return,
                Err(e) => Event::Failed(err_text(&e)),
            }
        }
        Cmd::Sounds {
            generation,
            server_id,
            query,
            change,
        } => {
            let made = match &change {
                None => Ok(()),
                Some(change) => change_sounds(api, token, &server_id, change).await,
            };
            let sounds = all_sounds(api, token, &server_id, &query).await;
            Event::Sounds {
                generation,
                refused: made.err().map(|e| err_text(&e)),
                result: sounds.map_err(|e| err_text(&e)),
            }
        }
        Cmd::PlaySound {
            channel_id,
            sound_id,
        } => {
            let played = serde_json::json!({ "channelId": channel_id, "soundId": sound_id });
            match rt.emit("soundboard:play", played).await {
                Ok(()) => return,
                Err(e) => Event::Failed(err_text(&e)),
            }
        }
        Cmd::Profile { generation, change } => {
            use social::ProfileChange;
            let made = match &change {
                None => Ok(()),
                Some(ProfileChange::Save {
                    name,
                    bio,
                    pronouns,
                }) => {
                    let fields = serde_json::json!({
                        "displayName": name, "bio": bio, "pronouns": pronouns,
                    });
                    api.edit_me(token, fields).await.map(drop)
                }
                Some(ProfileChange::Picture(file)) => {
                    set_picture(api, token, &PictureOf::Me, file.as_deref()).await
                }
                Some(ProfileChange::DmFrom(who)) => {
                    let fields = serde_json::json!({ "dmPrivacy": who });
                    api.edit_me(token, fields).await.map(drop)
                }
                Some(ProfileChange::Hidden(hidden)) => {
                    let visibility = if *hidden { "hidden" } else { "visible" };
                    let fields = serde_json::json!({ "presenceVisibility": visibility });
                    api.edit_me(token, fields).await.map(drop)
                }
                Some(ProfileChange::Presence {
                    status,
                    text,
                    emoji,
                }) => {
                    let presence = serde_json::json!({
                        "status": status, "statusText": text, "statusEmoji": emoji,
                    });
                    let answer = rt.ask("status:update", presence, Duration::from_secs(10));
                    answer.await.and_then(|answer| {
                        let code = answer["code"].as_str().unwrap_or("STATUS_UPDATE_FAILED");
                        (answer["ok"] == true)
                            .then_some(())
                            .ok_or_else(|| ApiError::Socket(code.into()))
                    })
                }
            };
            let refused = made.err();
            let (refused, me) = match api.me(token).await {
                Ok(me) => (refused, Some(me)),
                Err(error) => (Some(refused.unwrap_or(error)), None),
            };
            Event::Profile {
                generation,
                change,
                refused: refused.map(|e| err_text(&e)),
                me,
            }
        }
        Cmd::Look { generation, ask } => {
            use social::shared_look::{LookAnswer, LookAsk};
            let answer = match ask {
                LookAsk::Read => {
                    let kept = api.saved_look(token).await;
                    kept.map(|(revision, look)| LookAnswer::Read { revision, look })
                }
                LookAsk::Keep { revision, look } => match serde_json::from_str(&look) {
                    Ok(look) => match api.keep_look(token, revision, look).await {
                        Ok(revision) => Ok(LookAnswer::Kept(revision)),
                        Err(ApiError::Http { status: 409, .. }) => Ok(LookAnswer::Behind),
                        Err(error) => Err(error),
                    },
                    Err(error) => Err(ApiError::Decode(error.to_string())),
                },
                LookAsk::Remove => {
                    let gone = api.remove_look(token).await;
                    gone.map(|()| LookAnswer::Removed)
                }
            };
            Event::Look {
                generation,
                answer: answer.map_err(|e| err_text(&e)),
            }
        }
        Cmd::OlderActivity { generation, before } => Event::OlderActivity {
            generation,
            result: api
                .older_activity(token, before)
                .await
                .map_err(|e| err_text(&e)),
        },
        Cmd::Security { generation, change } => {
            let made = match change {
                None => Ok(social::SecurityDone::Nothing),
                Some(change) => change_security(api, token, change).await,
            };
            if matches!(made, Ok(social::SecurityDone::Over)) {
                let result = Err(String::new());
                let _ = ev.send(NetEvent::Social(Event::Security {
                    generation,
                    made: Ok(social::SecurityDone::Over),
                    me: None,
                    result,
                }));
                return;
            }
            let page = tokio::try_join!(
                api.me(token),
                api.two_factor(token),
                api.passkeys(token),
                api.account_sessions(token)
            );
            let (me, result) = match page {
                Ok((me, two_factor, passkeys, sessions)) => (
                    Some(me),
                    Ok(social::SecurityPage {
                        two_factor,
                        passkeys,
                        sessions,
                    }),
                ),
                Err(e) => (None, Err(err_text(&e))),
            };
            Event::Security {
                generation,
                made: made.map_err(|e| err_text(&e)),
                me,
                result,
            }
        }
        Cmd::Permissions { server_id } => {
            let bits = api.my_permissions(token, &server_id).await.ok();
            Event::Permissions { server_id, bits }
        }
    };
    let _ = ev.send(NetEvent::Social(event));
}

async fn notifications_exec(
    api: &bridge_net::Api,
    token: &str,
    cmd: notifications::Cmd,
    ev: &tokio::sync::mpsc::UnboundedSender<crate::state::NetEvent>,
) {
    match cmd {
        notifications::Cmd::LoadInbox { filter, generation } => {
            read_inbox(api, token, Ok(()), &filter, generation, ev).await;
        }
        notifications::Cmd::MarkRead {
            id,
            filter,
            generation,
        } => {
            let done = api.inbox_mark_read(token, &id).await.map(drop);
            read_inbox(api, token, done, &filter, generation, ev).await;
        }
        notifications::Cmd::MarkReadAll { filter, generation } => {
            let done = api.inbox_read_all(token).await.map(drop);
            read_inbox(api, token, done, &filter, generation, ev).await;
        }
        notifications::Cmd::LoadPrefs {
            server_id,
            generation,
        } => match api.notification_prefs(token, &server_id).await {
            Ok(prefs) => {
                let _ = ev.send(crate::state::NetEvent::Notifications(
                    notifications::Event::Prefs { generation, prefs },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Notifications(
                    notifications::Event::PrefsFailed {
                        generation,
                        error: err_text(&e),
                    },
                ));
            }
        },
        notifications::Cmd::PutChannelPref {
            server_id,
            channel_id,
            level,
            mute_until,
            generation,
        } => {
            let done = api
                .put_channel_pref(token, &channel_id, &level, mute_until)
                .await;
            prefs_written(api, token, &server_id, generation, done.map(drop), ev).await;
        }
        notifications::Cmd::PutServerPref {
            server_id,
            level,
            mute_until,
            generation,
        } => {
            let done = api
                .put_server_pref(token, &server_id, &level, mute_until)
                .await;
            prefs_written(api, token, &server_id, generation, done.map(drop), ev).await;
        }
        notifications::Cmd::PutWatchWords {
            server_id,
            keywords,
            generation,
        } => {
            let done = api.put_watch_words(token, &server_id, &keywords).await;
            prefs_written(api, token, &server_id, generation, done.map(drop), ev).await;
        }
        notifications::Cmd::DeletePref {
            server_id,
            channel_id,
            generation,
        } => {
            let done = api.delete_pref(token, &channel_id).await;
            prefs_written(api, token, &server_id, generation, done.map(drop), ev).await;
        }
    }
}

/// The inbox as the server has it after `done`, or what went wrong.
async fn read_inbox(
    api: &Api,
    token: &str,
    done: Result<(), ApiError>,
    filter: &str,
    generation: u64,
    ev: &mpsc::UnboundedSender<NetEvent>,
) {
    let inbox = match done {
        Ok(()) => api.inbox(token, Some(filter)).await,
        Err(e) => Err(e),
    };
    let _ = ev.send(NetEvent::Notifications(match inbox {
        Ok(response) => notifications::Event::Inbox {
            generation,
            response,
        },
        Err(e) => notifications::Event::InboxFailed {
            generation,
            error: err_text(&e),
        },
    }));
}

/// After a write the server's preferences are read again: they, or the error, are what is shown.
async fn prefs_written(
    api: &Api,
    token: &str,
    server_id: &str,
    generation: u64,
    written: Result<(), ApiError>,
    ev: &mpsc::UnboundedSender<NetEvent>,
) {
    let prefs = match written {
        Ok(()) => api.notification_prefs(token, server_id).await,
        Err(e) => Err(e),
    };
    let _ = ev.send(NetEvent::Notifications(match prefs {
        Ok(prefs) => notifications::Event::Prefs { generation, prefs },
        Err(e) => notifications::Event::PrefsFailed {
            generation,
            error: err_text(&e),
        },
    }));
}

/// Map a `403 STEP_UP_REQUIRED` API error to the corresponding moderation event.
/// Returns `None` for every other error so callers can fall back to their failure event.
fn moderation_step_up_event(e: &ApiError, generation: u64) -> Option<moderation::Event> {
    match e {
        ApiError::StepUpRequired { action, scope } => Some(moderation::Event::StepUpRequired {
            action: action.clone(),
            scope: scope.clone(),
            generation,
        }),
        _ => None,
    }
}

/// Reduce a server id to a filename-safe token for generated export filenames.
fn export_filename_token(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        let safe = ch.is_ascii_alphanumeric() || ch == '-' || ch == '_';
        out.push(if safe { ch } else { '_' });
        if out.len() >= 32 {
            break;
        }
    }
    let out = out.trim_matches(|c| c == '_' || c == '-').to_string();
    if out.is_empty() {
        "server".to_string()
    } else {
        out
    }
}

/// `GET /servers/:serverId/reports`, `PUT .../reports/:reportId`,
/// `GET /servers/:serverId/audit-log`, `POST .../members/:userId/timeout|kick`,
/// `GET|POST|DELETE /servers/:serverId/bans`. Permission-checked server-side.
async fn moderation_exec(
    api: &bridge_net::Api,
    token: &str,
    cmd: ModerationCmd,
    ev: &tokio::sync::mpsc::UnboundedSender<crate::state::NetEvent>,
) {
    match cmd {
        ModerationCmd::LoadReports {
            server_id,
            generation,
        } => match api.moderation_reports(token, &server_id).await {
            Ok(reports) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::Reports {
                        generation,
                        reports: Box::new(reports),
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::ReportsFailed {
                        generation,
                        error: err_text(&e),
                    },
                ));
            }
        },
        ModerationCmd::ResolveReport {
            server_id,
            report_id,
            resolution,
            generation,
        } => {
            match api
                .moderation_resolve_report(token, &server_id, &report_id, &resolution)
                .await
            {
                Ok(resolution_resp) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::ReportResolved {
                            resolution: Box::new(resolution_resp),
                            generation,
                        },
                    ));
                }
                Err(e) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::ReportResolveFailed {
                            error: err_text(&e),
                            generation,
                        },
                    ));
                }
            }
        }
        ModerationCmd::LoadAuditLog {
            server_id,
            limit,
            offset,
            generation,
        } => {
            match api
                .moderation_audit_log(token, &server_id, limit, offset)
                .await
            {
                Ok(log) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::AuditLog { generation, log },
                    ));
                }
                Err(e) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::AuditLogFailed {
                            generation,
                            error: err_text(&e),
                        },
                    ));
                }
            }
        }
        ModerationCmd::VerifyAuditLog {
            server_id,
            generation,
        } => {
            let event = match api.moderation_audit_log_verify(token, &server_id).await {
                Ok(report) => moderation::Event::AuditLogVerified { generation, report },
                Err(e) => moderation::Event::AuditLogFailed {
                    generation,
                    error: err_text(&e),
                },
            };
            let _ = ev.send(crate::state::NetEvent::Moderation(event));
        }
        ModerationCmd::TimeoutMember {
            server_id,
            user_id,
            duration_ms,
            generation,
        } => {
            match api
                .moderation_timeout(token, &server_id, &user_id, duration_ms)
                .await
            {
                Ok(_) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::MemberActioned {
                            action: "timeout".into(),
                            user_id,
                            generation,
                        },
                    ));
                }
                Err(e) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::MemberActionFailed {
                            action: "timeout".into(),
                            error: err_text(&e),
                            generation,
                        },
                    ));
                }
            }
        }
        ModerationCmd::KickMember {
            server_id,
            user_id,
            reason,
            generation,
        } => match api
            .moderation_kick(token, &server_id, &user_id, &reason)
            .await
        {
            Ok(_) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::MemberActioned {
                        action: "kick".into(),
                        user_id,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::MemberActionFailed {
                        action: "kick".into(),
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::VoiceMute {
            server_id,
            channel_id,
            user_id,
            muted,
            generation,
        } => {
            let action = if muted { "voice_mute" } else { "voice_unmute" };
            let done = api
                .moderation_voice_mute(token, &server_id, &channel_id, &user_id, muted)
                .await;
            let _ = ev.send(crate::state::NetEvent::Moderation(match done {
                Ok(_) => moderation::Event::MemberActioned {
                    action: action.into(),
                    user_id,
                    generation,
                },
                Err(e) => moderation::Event::MemberActionFailed {
                    action: action.into(),
                    error: err_text(&e),
                    generation,
                },
            }));
        }
        ModerationCmd::VoiceRemove {
            server_id,
            channel_id,
            user_id,
            generation,
        } => {
            let done = api
                .moderation_voice_remove(token, &server_id, &channel_id, &user_id)
                .await;
            let _ = ev.send(crate::state::NetEvent::Moderation(match done {
                Ok(_) => moderation::Event::MemberActioned {
                    action: "voice_remove".into(),
                    user_id,
                    generation,
                },
                Err(e) => moderation::Event::MemberActionFailed {
                    action: "voice_remove".into(),
                    error: err_text(&e),
                    generation,
                },
            }));
        }
        ModerationCmd::LoadBans {
            server_id,
            generation,
        } => match api.moderation_bans(token, &server_id).await {
            Ok(bans) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::Bans {
                        server_id,
                        bans,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::BansFailed {
                        server_id,
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::BanMember {
            server_id,
            user_id,
            reason,
            generation,
        } => {
            match api
                .moderation_ban(token, &server_id, &user_id, &reason)
                .await
            {
                Ok(_) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::MemberActioned {
                            action: "ban".into(),
                            user_id,
                            generation,
                        },
                    ));
                }
                Err(e) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::MemberActionFailed {
                            action: "ban".into(),
                            error: err_text(&e),
                            generation,
                        },
                    ));
                }
            }
        }
        ModerationCmd::UnbanMember {
            server_id,
            user_id,
            generation,
        } => match api.moderation_unban(token, &server_id, &user_id).await {
            Ok(_) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::MemberActioned {
                        action: "unban".into(),
                        user_id,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::MemberActionFailed {
                        action: "unban".into(),
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::LoadRoles {
            server_id,
            generation,
        } => match api.list_roles(token, &server_id).await {
            Ok(roles) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::Roles {
                        server_id,
                        roles,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::RolesFailed {
                        server_id,
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::LoadAutoMod {
            server_id,
            generation,
        } => match api.automod_list_rules(token, &server_id).await {
            Ok(rules) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::AutoMod {
                        server_id,
                        rules,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::AutoModFailed {
                        server_id,
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::LoadCommunity { generation } => match api.discover(token).await {
            Ok(servers) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::Community {
                        servers,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::CommunityFailed {
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::LoadPortability { generation } => {
            match api.portability_export(token).await {
                Ok(export) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::Portability { export, generation },
                    ));
                }
                Err(e) => {
                    let event = moderation_step_up_event(&e, generation).unwrap_or_else(|| {
                        moderation::Event::PortabilityFailed {
                            error: err_text(&e),
                            generation,
                        }
                    });
                    let _ = ev.send(crate::state::NetEvent::Moderation(event));
                }
            }
        }
        ModerationCmd::DownloadPortability { generation } => {
            match api.portability_download(token).await {
                Ok(data) => {
                    let filename = format!(
                        "bridge-personal-export-{}.json",
                        chrono::Utc::now().format("%Y-%m-%d")
                    );
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::PortabilityDownloaded {
                            data,
                            filename,
                            generation,
                        },
                    ));
                }
                Err(e) => {
                    let event = moderation_step_up_event(&e, generation).unwrap_or_else(|| {
                        moderation::Event::PortabilityDownloadFailed {
                            error: err_text(&e),
                            generation,
                        }
                    });
                    let _ = ev.send(crate::state::NetEvent::Moderation(event));
                }
            }
        }
        ModerationCmd::DownloadServerPortability {
            server_id,
            generation,
        } => match api.server_portability_download(token, &server_id).await {
            Ok(data) => {
                let filename = format!(
                    "bridge-server-export-{}-{}.json",
                    export_filename_token(&server_id),
                    chrono::Utc::now().format("%Y-%m-%d")
                );
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::ServerPortabilityDownloaded {
                        server_id,
                        data,
                        filename,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let event = moderation_step_up_event(&e, generation).unwrap_or_else(|| {
                    moderation::Event::ServerPortabilityDownloadFailed {
                        server_id,
                        error: err_text(&e),
                        generation,
                    }
                });
                let _ = ev.send(crate::state::NetEvent::Moderation(event));
            }
        },
        ModerationCmd::DownloadServerPortabilityAttested {
            server_id,
            generation,
        } => {
            match api
                .server_portability_attested_download(token, &server_id)
                .await
            {
                Ok(data) => {
                    let filename = format!(
                        "bridge-server-attested-export-{}-{}.json",
                        export_filename_token(&server_id),
                        chrono::Utc::now().format("%Y-%m-%d")
                    );
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::ServerPortabilityDownloaded {
                            server_id,
                            data,
                            filename,
                            generation,
                        },
                    ));
                }
                Err(e) => {
                    let event = moderation_step_up_event(&e, generation).unwrap_or_else(|| {
                        moderation::Event::ServerPortabilityDownloadFailed {
                            server_id,
                            error: err_text(&e),
                            generation,
                        }
                    });
                    let _ = ev.send(crate::state::NetEvent::Moderation(event));
                }
            }
        }
        ModerationCmd::SubmitStepUp {
            code,
            password,
            scope,
            generation,
        } => match if code {
            api.step_up_code(token, &password, &scope).await
        } else {
            api.step_up_password(token, &password, &scope).await
        } {
            Ok(_) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::StepUpGranted { scope, generation },
                ));
            }
            Err(ApiError::Http { body, .. }) if body.contains("STEP_UP_SECOND_FACTOR_REQUIRED") => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::StepUpNeedsCode { generation },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::StepUpFailed {
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::CreateRole {
            server_id,
            name,
            color,
            permissions,
            generation,
        } => match api
            .create_role(token, &server_id, &name, &color, permissions)
            .await
        {
            Ok(role) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::RoleCreated { role, generation },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::RoleActionFailed {
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::UpdateRole {
            server_id,
            role_id,
            name,
            color,
            permissions,
            generation,
        } => match api
            .update_role(
                token,
                &server_id,
                &role_id,
                name.as_deref(),
                color.as_deref(),
                permissions,
            )
            .await
        {
            Ok(role) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::RoleUpdated { role, generation },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::RoleActionFailed {
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::DeleteRole {
            server_id,
            role_id,
            generation,
        } => match api.delete_role(token, &server_id, &role_id).await {
            Ok(_) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::RoleDeleted {
                        role_id,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::RoleActionFailed {
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::AssignRole {
            server_id,
            user_id,
            role_id,
            generation,
        } => match api.assign_role(token, &server_id, &user_id, &role_id).await {
            Ok(_) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::MemberActioned {
                        action: "assign_role".into(),
                        user_id,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::MemberActionFailed {
                        action: "assign_role".into(),
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::RemoveRole {
            server_id,
            user_id,
            role_id,
            generation,
        } => match api.remove_role(token, &server_id, &user_id, &role_id).await {
            Ok(_) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::MemberActioned {
                        action: "remove_role".into(),
                        user_id,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::MemberActionFailed {
                        action: "remove_role".into(),
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::CreateAutoModRule {
            server_id,
            rule_type,
            config,
            enabled,
            generation,
        } => match api
            .automod_create_rule(token, &server_id, &rule_type, config, enabled)
            .await
        {
            Ok(rule) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::AutoModRuleCreated { rule, generation },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::AutoModActionFailed {
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::UpdateAutoModRule {
            server_id,
            rule_id,
            config,
            enabled,
            generation,
        } => match api
            .automod_update_rule(token, &server_id, &rule_id, config, enabled)
            .await
        {
            Ok(rule) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::AutoModRuleUpdated { rule, generation },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::AutoModActionFailed {
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::DeleteAutoModRule {
            server_id,
            rule_id,
            generation,
        } => match api.automod_delete_rule(token, &server_id, &rule_id).await {
            Ok(_) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::AutoModRuleDeleted {
                        rule_id,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::AutoModActionFailed {
                        error: err_text(&e),
                        generation,
                    },
                ));
            }
        },
        ModerationCmd::CreateDataAccessRequest {
            categories,
            generation,
        } => match api.create_data_access_request(token, &categories).await {
            Ok(request) => {
                let _ = ev.send(crate::state::NetEvent::Moderation(
                    moderation::Event::DataAccessRequestCreated {
                        request,
                        generation,
                    },
                ));
            }
            Err(e) => {
                let event = moderation_step_up_event(&e, generation).unwrap_or_else(|| {
                    moderation::Event::DataAccessRequestFailed {
                        error: err_text(&e),
                        generation,
                    }
                });
                let _ = ev.send(crate::state::NetEvent::Moderation(event));
            }
        },
        ModerationCmd::LoadDataAccessRequests { generation } => {
            match api.data_access_requests(token).await {
                Ok(requests) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::DataAccessRequests {
                            requests: requests.requests,
                            generation,
                        },
                    ));
                }
                Err(e) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::DataAccessRequestFailed {
                            error: err_text(&e),
                            generation,
                        },
                    ));
                }
            }
        }
        ModerationCmd::JoinCommunityServer {
            server_id,
            generation,
        } => {
            // Joining a discoverable community goes through `POST /discover/:id/join`;
            // the server applies join authorization (ban, MFA, raid lock) server-side.
            match api.accept_invite(token, &server_id).await {
                Ok(true) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::CommunityJoined {
                            server_id,
                            generation,
                        },
                    ));
                }
                Ok(false) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::CommunityJoinFailed {
                            server_id,
                            error: crate::i18n::t(crate::i18n::Msg::JoinNotConfirmed).into(),
                            generation,
                        },
                    ));
                }
                Err(e) => {
                    let _ = ev.send(crate::state::NetEvent::Moderation(
                        moderation::Event::CommunityJoinFailed {
                            server_id,
                            error: err_text(&e),
                            generation,
                        },
                    ));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ApiError, CONNECT_ATTEMPTS, ChessPromotion, Duration, chess_move_payload,
        chess_session_scope, connect_pause, err_text, patiently, save_path, sign_in_error,
        watch_event,
    };
    use crate::i18n::{Msg, tf};

    #[tokio::test(start_paused = true)]
    async fn a_short_wait_is_waited_out_and_a_long_one_is_told() {
        let asked = std::cell::Cell::new(0);
        let busy = |body: &'static str, times: u32| {
            let asked = &asked;
            move || async move {
                asked.set(asked.get() + 1);
                if asked.get() > times {
                    return Ok(asked.get());
                }
                Err(ApiError::Http {
                    status: 429,
                    body: body.into(),
                })
            }
        };
        assert_eq!(patiently(busy(r#"{"retryAfter":1}"#, 2)).await.unwrap(), 3);
        asked.set(0);
        assert!(patiently(busy(r#"{"retryAfter":1}"#, 99)).await.is_err());
        assert_eq!(asked.replace(0), 4, "not for ever");
        for told in [r#"{"retryAfter":60}"#, "{}"] {
            assert!(patiently(busy(told, 99)).await.is_err());
            assert_eq!(asked.replace(0), 1);
        }
    }

    #[test]
    fn watch_queue_and_names_are_read_from_the_wire() {
        use crate::state::WatchEvent as E;
        let item = serde_json::json!({ "id": "q1", "videoId": "dQw4w9WgXcQ", "addedBy": "u2", "addedByName": "Ben" });
        let broken = serde_json::json!({ "id": "q2" });
        match watch_event(
            "wt:queue",
            &serde_json::json!({ "queue": [item, broken], "revision": 7 }),
        ) {
            Some(E::Queue { queue, revision }) => {
                assert_eq!(revision, 7);
                assert_eq!(queue.len(), 1, "an item that is not whole is left out");
                assert_eq!(
                    (queue[0].video_id.as_str(), queue[0].added_by_name.as_str()),
                    ("dQw4w9WgXcQ", "Ben")
                );
            }
            other => panic!("{other:?}"),
        }
        assert!(watch_event("wt:queue", &serde_json::json!({ "revision": 1 })).is_none());
        match watch_event(
            "wt:load",
            &serde_json::json!({ "videoId": "dQw4w9WgXcQ", "revision": 2 }),
        ) {
            Some(E::Load { queue, .. }) => {
                assert!(queue.is_none(), "a plain load leaves the queue")
            }
            other => panic!("{other:?}"),
        }
        let state = serde_json::json!({
            "sessionId": "s", "positionMs": 0, "participants": [{ "userId": "u1", "displayName": "Ada" }, "u3"],
            "queue": [{ "id": "q1", "videoId": "dQw4w9WgXcQ", "addedBy": "u1" }],
        });
        match watch_event("wt:state", &state) {
            Some(E::State {
                participants,
                names,
                queue,
                ..
            }) => {
                assert_eq!(participants, vec!["u1".to_string(), "u3".to_string()]);
                assert_eq!(names, vec![("u1".to_string(), "Ada".to_string())]);
                assert_eq!(queue[0].added_by_name, "");
            }
            other => panic!("{other:?}"),
        }
        match watch_event(
            "wt:participant-joined",
            &serde_json::json!({ "userId": "u4", "displayName": "Cem" }),
        ) {
            Some(E::ParticipantJoined { display_name, .. }) => {
                assert_eq!(display_name.as_deref(), Some("Cem"))
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_refusal_is_shown_in_words() {
        let http = |status, body: &str| ApiError::Http {
            status,
            body: body.into(),
        };
        let busy = http(
            429,
            r#"{"error":"Too many simultaneous attempts.","retryAfter":3}"#,
        );
        assert_eq!(
            err_text(&busy),
            tf(Msg::TooManyAttempts, &[("seconds", "3")])
        );
        let coded = http(
            403,
            r#"{"error":"EMAIL_NOT_VERIFIED","message":"Verify first."}"#,
        );
        assert_eq!(err_text(&coded), "Verify first.");
        assert_eq!(err_text(&http(400, r#"{"error":"No name"}"#)), "No name");
        assert_eq!(err_text(&http(502, "<html>nginx</html>")), "http 502");
        let away = ApiError::Transport("error sending request for url (…)".into());
        assert_eq!(sign_in_error(&away), Msg::ServerUnreachable.into());
        // What shows follows the language that is chosen, with its number.
        let said = sign_in_error(&http(429, r#"{"retryAfter":600}"#));
        for (l, words) in [
            (crate::i18n::Locale::En, "10 minutes"),
            (crate::i18n::Locale::Tr, "10 dakika"),
        ] {
            assert!(said.text(l).contains(words), "{}", said.text(l));
        }
        let short = sign_in_error(&http(403, r#"{"remainingSeconds":7}"#));
        assert_eq!(
            short,
            crate::i18n::Said::Counted(Msg::TooManyAttempts, "seconds", 7)
        );
    }

    #[test]
    fn the_first_connection_is_tried_for_minutes_without_a_storm() {
        let pauses: Vec<_> = (1..=CONNECT_ATTEMPTS).map(connect_pause).collect();
        assert_eq!(pauses[0], Duration::from_secs(1));
        assert!(pauses.windows(2).all(|w| w[0] <= w[1]));
        assert_eq!(pauses.last(), Some(&Duration::from_secs(30)));
        assert!(pauses.iter().sum::<Duration>() > Duration::from_secs(300));
    }

    #[test]
    fn chess_scope_rejects_partial_and_foreign_routes() {
        let json = |channel_id: &str, session_id: &str| {
            serde_json::json!({
                "channelId": channel_id, "sessionId": session_id,
            })
        };
        assert_eq!(
            chess_session_scope(&serde_json::json!({}), "v1"),
            Some(None)
        );
        assert_eq!(
            chess_session_scope(&json("v1", "s2"), "v1"),
            Some(Some("s2".into()))
        );
        assert_eq!(chess_session_scope(&json("v2", "s2"), "v1"), None);
        assert_eq!(chess_session_scope(&json("v1", ""), "v1"), None);
        assert_eq!(
            chess_session_scope(&serde_json::json!({"sessionId": "s2"}), "v1"),
            None
        );
    }

    #[test]
    fn queued_preferences_cannot_reopen_the_microphone() {
        let gate = super::TalkControl::new();
        gate.set_admission(Some(1));
        let open = super::VoicePrefs::default();
        assert!(gate.controls.transmitting());

        let ptt = super::VoicePrefs {
            push_to_talk: true,
            ..open.clone()
        };
        gate.apply_preferences(&ptt, true);
        assert!(!gate.controls.transmitting());
        gate.apply_preferences(&open, false);
        assert!(!gate.controls.transmitting());

        gate.set_key(Some(1), true);
        assert!(gate.controls.transmitting());
        gate.apply_preferences(
            &super::VoicePrefs {
                muted: true,
                ..ptt.clone()
            },
            true,
        );
        gate.apply_preferences(&ptt, false);
        assert!(!gate.controls.transmitting());
    }

    #[test]
    fn the_microphones_filters_follow_the_preferences() {
        use bridge_voice::processing::Filters;
        let gate = super::TalkControl::new();
        assert_eq!(gate.controls.filters(), Filters::default());
        let music = super::VoicePrefs {
            echo_off: true,
            noise_off: true,
            gain_off: true,
            ..super::VoicePrefs::default()
        };
        gate.apply_preferences(&music, true);
        assert_eq!(gate.controls.filters(), Filters::OFF);
        let noise_only = super::VoicePrefs {
            echo_off: true,
            ..super::VoicePrefs::default()
        };
        gate.apply_preferences(&noise_only, true);
        assert_eq!(
            gate.controls.filters(),
            Filters {
                echo: false,
                noise: true,
                gain: true,
            }
        );
    }

    #[test]
    fn talk_control_requires_current_voice_admission_and_fails_closed_on_rejoin() {
        let gate = super::TalkControl::new();
        gate.controls.set_push_to_talk(true);
        gate.set_key(Some(1), true);
        assert!(!gate.controls.transmitting());

        gate.set_admission(Some(1));
        assert!(
            !gate.controls.transmitting(),
            "press before admission cannot arm a call"
        );
        gate.set_key(Some(1), true);
        assert!(gate.controls.transmitting());
        gate.set_key(Some(1), false);
        assert!(!gate.controls.transmitting());

        gate.set_key(Some(1), true);
        gate.set_admission(None);
        assert!(
            !gate.controls.transmitting(),
            "release during transport loss"
        );
        gate.set_key(Some(1), true);
        gate.set_admission(Some(1));
        assert!(
            !gate.controls.transmitting(),
            "same-room reconnect requires a new press"
        );

        gate.set_admission(Some(2));
        gate.set_key(Some(1), true);
        assert!(
            !gate.controls.transmitting(),
            "stale attempt cannot open another call"
        );
        gate.set_key(Some(2), true);
        assert!(gate.controls.transmitting());
        gate.set_admission(None);
        assert!(!gate.controls.transmitting());
    }

    #[test]
    fn chess_move_payload_omits_promotion_or_sends_the_arbiter_piece_code() {
        assert_eq!(
            chess_move_payload("v1".into(), "game".into(), "e2".into(), "e4".into(), None),
            serde_json::json!({ "channelId": "v1", "sessionId": "game", "from": "e2", "to": "e4" }),
        );
        for (promotion, code) in [
            (ChessPromotion::Queen, "Q"),
            (ChessPromotion::Rook, "R"),
            (ChessPromotion::Bishop, "B"),
            (ChessPromotion::Knight, "N"),
        ] {
            assert_eq!(
                chess_move_payload(
                    "v1".into(),
                    "game".into(),
                    "a7".into(),
                    "a8".into(),
                    Some(promotion)
                ),
                serde_json::json!({ "channelId": "v1", "sessionId": "game", "from": "a7", "to": "a8", "promoteTo": code }),
            );
        }
    }

    #[test]
    fn saved_names_stay_in_the_folder_and_never_overwrite() {
        let dir = std::env::temp_dir().join(format!("g2-save-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = save_path(&dir, "../../etc/passwd");
        assert_eq!(p.parent().unwrap(), dir);
        assert!(!p.file_name().unwrap().to_string_lossy().contains('/'));
        let p = save_path(&dir, "rapor.pdf");
        std::fs::write(&p, b"x").unwrap();
        let q = save_path(&dir, "rapor.pdf");
        assert_eq!(q.file_name().unwrap().to_string_lossy(), "rapor (1).pdf");
        assert_eq!(
            save_path(&dir, "...")
                .file_name()
                .unwrap()
                .to_string_lossy(),
            "ek"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
