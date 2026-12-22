//! Native Draw Together canvas state (G6).
//!
//! Mirrors the server-side canvas contract (server/socket/handlers/canvas.ts):
//! server-authoritative strokes, undo (own stroke only), clear and reconnect
//! restoration. Permission enforcement lives in canvas:join / canvas:draw; the
//! client never mutates a canvas it has not joined.

use crate::i18n::Locale;
use crate::state::AppState;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Tool {
    #[default]
    Pen,
    Eraser,
    Line,
    Rect,
    Circle,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StrokePoint {
    pub x: i32,
    pub y: i32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Stroke {
    pub id: String,
    pub tool: Tool,
    pub color: String,
    pub width: u8,
    pub points: Vec<StrokePoint>,
    pub user_id: String,
    pub display_name: Option<String>,
    pub ts: u64,
}

#[derive(Clone, Debug, Default)]
pub struct DrawUi {
    pub channel_id: Option<String>,
    pub strokes: Vec<Stroke>,
    pub cleared_at: Option<u64>,
    pub joined: bool,
    pub active_tool: Tool,
    pub active_color: String,
    pub active_width: u8,
    /// In-progress stroke being dragged; finalized on mouse-up.
    pub current_stroke: Option<Stroke>,
    pub stroke_counter: u64,
    /// Keyboard cursor for accessibility (arrow-key navigation).
    pub cursor: Option<(i32, i32)>,
}

impl Stroke {
    pub fn from_json(value: &serde_json::Value) -> Option<Self> {
        let obj = value.as_object()?;
        let id = obj.get("id")?.as_str()?.to_string();
        let tool_str = obj.get("tool").and_then(|v| v.as_str()).unwrap_or("pen");
        let tool = match tool_str {
            "eraser" => Tool::Eraser,
            "line" => Tool::Line,
            "rect" => Tool::Rect,
            "circle" => Tool::Circle,
            _ => Tool::Pen,
        };
        let color = obj
            .get("color")
            .and_then(|v| v.as_str())
            .filter(|s| {
                let hex = s.strip_prefix('#').unwrap_or("");
                (3..=8).contains(&hex.len()) && hex.chars().all(|c| c.is_ascii_hexdigit())
            })
            .unwrap_or("#ffffff")
            .to_string();
        let width = obj
            .get("width")
            .and_then(|v| v.as_u64())
            .unwrap_or(2)
            .min(40) as u8;
        let points = obj
            .get("points")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .take(512)
                    .filter_map(|p| {
                        let o = p.as_object()?;
                        let x = o.get("x").and_then(|v| v.as_i64()).unwrap_or(0);
                        let y = o.get("y").and_then(|v| v.as_i64()).unwrap_or(0);
                        // Bound coordinates to a sane canvas range.
                        if !(-1_000_000..=1_000_000).contains(&x)
                            || !(-1_000_000..=1_000_000).contains(&y)
                        {
                            return None;
                        }
                        Some(StrokePoint {
                            x: x as i32,
                            y: y as i32,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let user_id = obj
            .get("userId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && s.len() <= 64)
            .unwrap_or("")
            .to_string();
        if user_id.is_empty() {
            return None;
        }
        let display_name = obj
            .get("displayName")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let ts = obj.get("ts").and_then(|v| v.as_u64()).unwrap_or(0);
        if points.is_empty() {
            return None;
        }
        Some(Self {
            id,
            tool,
            color,
            width: width.max(1),
            points,
            user_id,
            display_name,
            ts,
        })
    }
}

impl DrawUi {
    pub fn new() -> Self {
        Self {
            channel_id: None,
            strokes: Vec::new(),
            cleared_at: None,
            joined: false,
            active_tool: Tool::Pen,
            active_color: String::from("#ffffff"),
            active_width: 2,
            current_stroke: None,
            stroke_counter: 0,
            cursor: None,
        }
    }

    pub fn clear(&mut self) {
        self.strokes.clear();
        self.cleared_at = Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        );
    }

    /// Maximum strokes retained locally (mirrors server CANVAS_MAX_STROKES).
    pub const MAX_STROKES: usize = 2_000;

    pub fn apply_stroke(&mut self, stroke: Stroke) {
        if self.strokes.len() >= Self::MAX_STROKES {
            // Drop the oldest stroke to mirror server LTRIM behaviour.
            self.strokes.remove(0);
        }
        self.strokes.push(stroke);
    }

    /// Start a new in-progress stroke attributed to `user_id`.
    /// Returns an empty string if `user_id` is empty (no authenticated identity).
    pub fn begin_stroke_as(&mut self, user_id: &str, x: i32, y: i32) -> String {
        if user_id.is_empty() {
            return String::new();
        }
        self.stroke_counter += 1;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        // Globally collision-resistant: user + counter + nanos.
        let id = format!("s-{}-{}-{}", user_id, self.stroke_counter, nanos);
        let stroke = Stroke {
            id: id.clone(),
            tool: self.active_tool,
            color: self.active_color.clone(),
            width: self.active_width,
            points: vec![StrokePoint { x, y }],
            user_id: user_id.to_string(),
            display_name: None,
            ts: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
        };
        self.current_stroke = Some(stroke);
        id
    }

    /// Append a point to the in-progress stroke.
    pub fn append_point(&mut self, x: i32, y: i32) {
        if let Some(stroke) = self.current_stroke.as_mut() {
            stroke.points.push(StrokePoint { x, y });
        }
    }

    /// Finalize the in-progress stroke, returning it (if any).
    pub fn end_stroke(&mut self) -> Option<Stroke> {
        let stroke = self.current_stroke.take()?;
        if !stroke.points.is_empty() {
            self.strokes.push(stroke.clone());
            Some(stroke)
        } else {
            None
        }
    }

    /// Undo the last stroke owned by `user_id`, returning its id if removed.
    pub fn undo_last(&mut self, user_id: &str) -> Option<String> {
        // Find the last stroke owned by this user.
        let idx = self.strokes.iter().rposition(|s| s.user_id == user_id)?;
        let id = self.strokes[idx].id.clone();
        self.strokes.remove(idx);
        Some(id)
    }

    pub fn remove_stroke(&mut self, stroke_id: &str, user_id: &str) -> bool {
        let before = self.strokes.len();
        self.strokes
            .retain(|s| !(s.id == stroke_id && s.user_id == user_id));
        self.strokes.len() != before
    }
}

/// One stroke on the activity-scoped Draw Together canvas (`draw:*` wire).
/// Distinct from the persistent channel canvas stub above: activity strokes
/// stream point windows (`pointOffset`), carry `size`/`opacity`/`complete`,
/// and live only for one activity session.
#[derive(Clone, Debug, PartialEq)]
pub struct ActivityStroke {
    pub id: String,
    pub tool: String,
    pub color: String,
    pub size: u8,
    pub opacity: f64,
    pub points: Vec<StrokePoint>,
    pub user_id: String,
    pub display_name: Option<String>,
    pub ts: u64,
    pub complete: bool,
    pub text: Option<String>,
}

pub const ACTIVITY_TOOLS: [&str; 7] = ["pen", "eraser", "line", "rect", "circle", "fill", "text"];
pub const ACTIVITY_MAX_POINTS_PER_STROKE: usize = 500;
pub const ACTIVITY_MAX_STROKES: usize = 1_000;
pub const ACTIVITY_MAX_PARTICIPANTS: usize = 50;
pub const ACTIVITY_MAX_TEXT_LEN: usize = 200;

fn parse_activity_points(value: Option<&serde_json::Value>) -> Vec<StrokePoint> {
    value
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(ACTIVITY_MAX_POINTS_PER_STROKE)
                .filter_map(|p| {
                    let o = p.as_object()?;
                    let x = o.get("x").and_then(|v| v.as_f64())?;
                    let y = o.get("y").and_then(|v| v.as_f64())?;
                    if !x.is_finite()
                        || !y.is_finite()
                        || x.abs() > 1_000_000.0
                        || y.abs() > 1_000_000.0
                    {
                        return None;
                    }
                    Some(StrokePoint {
                        x: x.round() as i32,
                        y: y.round() as i32,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

impl ActivityStroke {
    /// Parse one server stroke object. `size` is the activity wire field;
    /// `width` is accepted as a legacy alias. Points must be non-empty.
    pub fn from_json(value: &serde_json::Value) -> Option<Self> {
        let obj = value.as_object()?;
        let id = obj.get("id")?.as_str()?.to_string();
        if id.is_empty() || id.len() > 128 {
            return None;
        }
        let tool = obj.get("tool").and_then(|v| v.as_str()).unwrap_or("pen");
        let tool = if ACTIVITY_TOOLS.contains(&tool) {
            tool
        } else {
            "pen"
        }
        .to_string();
        let color = obj
            .get("color")
            .and_then(|v| v.as_str())
            .filter(|s| {
                let hex = s.strip_prefix('#').unwrap_or("");
                (3..=8).contains(&hex.len()) && hex.chars().all(|c| c.is_ascii_hexdigit())
            })
            .unwrap_or("#ffffff")
            .to_string();
        let size = obj
            .get("size")
            .or_else(|| obj.get("width"))
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite())
            .map(|n| n.round().clamp(1.0, 100.0) as u8)
            .unwrap_or(2);
        let opacity = obj
            .get("opacity")
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite())
            .map(|n| n.clamp(0.0, 1.0))
            .unwrap_or(1.0);
        let points = parse_activity_points(obj.get("points"));
        if points.is_empty() {
            return None;
        }
        let user_id = obj
            .get("userId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && s.len() <= 64)?
            .to_string();
        Some(Self {
            id,
            tool,
            color,
            size,
            opacity,
            points,
            user_id,
            display_name: obj
                .get("displayName")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            ts: obj.get("ts").and_then(|v| v.as_u64()).unwrap_or(0),
            complete: obj
                .get("complete")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            text: obj
                .get("text")
                .and_then(|v| v.as_str())
                .map(|s| s.chars().take(ACTIVITY_MAX_TEXT_LEN).collect::<String>())
                .filter(|s| !s.is_empty()),
        })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DrawParticipant {
    pub user_id: String,
    pub display_name: String,
    pub color: String,
}

impl DrawParticipant {
    pub fn from_json(value: &serde_json::Value) -> Option<Self> {
        let obj = value.as_object()?;
        let user_id = obj.get("userId").and_then(|v| v.as_str())?;
        if user_id.is_empty() || user_id.len() > 64 {
            return None;
        }
        Some(Self {
            user_id: user_id.to_string(),
            display_name: obj
                .get("displayName")
                .and_then(|v| v.as_str())
                .map(|s| s.chars().take(128).collect())
                .unwrap_or_default(),
            color: obj
                .get("color")
                .and_then(|v| v.as_str())
                .filter(|s| {
                    let hex = s.strip_prefix('#').unwrap_or("");
                    (3..=8).contains(&hex.len()) && hex.chars().all(|c| c.is_ascii_hexdigit())
                })
                .unwrap_or("#2d9cdb")
                .to_string(),
        })
    }
}

/// Native Draw Together activity panel (session-scoped, voice-channel bound).
#[derive(Clone, Debug, Default)]
pub struct DrawActivityUi {
    pub channel_id: String,
    pub session_id: String,
    /// Completed strokes plus in-progress remote strokes (merged windows).
    pub strokes: Vec<ActivityStroke>,
    pub participants: Vec<DrawParticipant>,
    /// Remote cursor positions by user id (normalized 0..=1 as sent).
    pub cursors: std::collections::HashMap<String, (f64, f64)>,
    pub host_user_id: Option<String>,
    pub joined: bool,
    pub notice: Option<String>,
    /// Our own in-progress stroke (local preview; completed on stroke-end).
    pub local_stroke: Option<ActivityStroke>,
    pub local_sent_points: usize,
    pub stroke_counter: u64,
    pub active_tool: String,
    pub active_color: String,
    pub active_size: u8,
    pub active_opacity: f64,
    /// Draft for the text tool, committed at the cursor anchor.
    pub text_draft: String,
    /// Keyboard cursor (px) for accessibility navigation/drawing.
    pub keyboard_cursor: Option<(i32, i32)>,
}

impl DrawActivityUi {
    pub fn new(channel_id: String, session_id: String) -> Self {
        Self {
            channel_id,
            session_id,
            strokes: Vec::new(),
            participants: Vec::new(),
            cursors: std::collections::HashMap::new(),
            host_user_id: None,
            joined: false,
            notice: None,
            local_stroke: None,
            local_sent_points: 0,
            stroke_counter: 0,
            active_tool: "pen".to_string(),
            active_color: "#1a1a2e".to_string(),
            active_size: 4,
            active_opacity: 1.0,
            text_draft: String::new(),
            keyboard_cursor: Some((320, 240)),
        }
    }

    pub fn is_host(&self, me: &str) -> bool {
        self.host_user_id.as_deref() == Some(me)
    }

    fn push_stroke(&mut self, stroke: ActivityStroke) {
        if self.strokes.len() >= ACTIVITY_MAX_STROKES {
            if let Some(oldest_complete) = self.strokes.iter().position(|s| s.complete) {
                self.strokes.remove(oldest_complete);
            } else {
                self.strokes.remove(0);
            }
        }
        self.strokes.push(stroke);
    }

    /// Merge one remote stroke window, mirroring the web page's
    /// `applyRemoteStroke`: indexed windows append after the overlap,
    /// legacy windows append after the last matching point. Completed
    /// strokes and our own strokes are never modified.
    pub fn merge_remote(
        &mut self,
        incoming: ActivityStroke,
        point_offset: Option<usize>,
        my_user_id: &str,
    ) {
        if incoming.user_id == my_user_id {
            return;
        }
        let Some(existing) = self.strokes.iter_mut().find(|s| s.id == incoming.id) else {
            self.push_stroke(incoming);
            return;
        };
        if existing.complete {
            return;
        }
        let held_len = existing.points.len();
        let merged: Vec<StrokePoint> = match point_offset {
            Some(offset) => {
                if offset > held_len {
                    return;
                }
                let from = held_len - offset;
                let room = ACTIVITY_MAX_POINTS_PER_STROKE.saturating_sub(held_len);
                existing
                    .points
                    .iter()
                    .chain(incoming.points.iter().skip(from).take(room))
                    .copied()
                    .collect()
            }
            None => {
                let last = existing.points.last().copied();
                let from = last
                    .and_then(|last| incoming.points.iter().rposition(|p| p == &last))
                    .map(|i| i + 1)
                    .unwrap_or(0);
                let room = ACTIVITY_MAX_POINTS_PER_STROKE.saturating_sub(held_len);
                existing
                    .points
                    .iter()
                    .chain(incoming.points.iter().skip(from).take(room))
                    .copied()
                    .collect()
            }
        };
        if merged.len() == held_len {
            return;
        }
        existing.points = merged;
        existing.tool = incoming.tool;
        existing.color = incoming.color;
        existing.size = incoming.size;
        existing.opacity = incoming.opacity;
        existing.display_name = incoming.display_name;
        existing.text = incoming.text;
    }

    /// Finalize a remote stroke; full server points replace the merged path.
    pub fn finalize_remote(&mut self, stroke_id: &str, points: Option<Vec<StrokePoint>>) {
        let Some(stroke) = self.strokes.iter_mut().find(|s| s.id == stroke_id) else {
            return;
        };
        if let Some(points) = points.filter(|p| !p.is_empty()) {
            stroke.points = points
                .into_iter()
                .take(ACTIVITY_MAX_POINTS_PER_STROKE)
                .collect();
        }
        stroke.complete = true;
    }

    /// Remove a stroke only when attribution matches the actor (undo guard).
    pub fn remove_attributed(&mut self, stroke_id: &str, by_user_id: &str) -> bool {
        let before = self.strokes.len();
        self.strokes
            .retain(|s| !(s.id == stroke_id && s.user_id == by_user_id));
        self.strokes.len() != before
    }

    /// Append a locally completed stroke through the same eviction cap as
    /// every remote insertion path (server: 1,000 strokes/session).
    pub fn push_local_completed(&mut self, stroke: ActivityStroke) {
        self.push_stroke(stroke);
    }

    pub fn upsert_participant(&mut self, participant: DrawParticipant) {
        if let Some(existing) = self
            .participants
            .iter_mut()
            .find(|p| p.user_id == participant.user_id)
        {
            *existing = participant;
        } else if self.participants.len() < ACTIVITY_MAX_PARTICIPANTS {
            self.participants.push(participant);
        }
    }

    pub fn remove_participant(&mut self, user_id: &str) {
        self.participants.retain(|p| p.user_id != user_id);
        self.cursors.remove(user_id);
    }
}

/// Start/join/leave controls for the Draw/Watch activities (shared by the
/// GPUI buttons and the accessibility tree, like `chess_ui::Control`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActivityButton {
    DrawStart,
    DrawJoin,
    DrawLeave,
    WatchStart,
    WatchJoin,
    WatchLeave,
}

impl ActivityButton {
    pub const ALL: [Self; 6] = [
        Self::DrawStart,
        Self::DrawJoin,
        Self::DrawLeave,
        Self::WatchStart,
        Self::WatchJoin,
        Self::WatchLeave,
    ];

    pub fn label(self) -> crate::i18n::Msg {
        match self {
            Self::DrawStart => crate::i18n::Msg::DrawStart,
            Self::DrawJoin => crate::i18n::Msg::DrawJoin,
            Self::DrawLeave | Self::WatchLeave => crate::i18n::Msg::Leave,
            Self::WatchStart => crate::i18n::Msg::WatchStart,
            Self::WatchJoin => crate::i18n::Msg::WatchJoin,
        }
    }

    pub fn visible(self, state: &AppState) -> bool {
        use crate::state::VoicePhase;
        let connected = state
            .voice
            .as_ref()
            .is_some_and(|v| v.phase == VoicePhase::Connected);
        match self {
            Self::DrawStart => {
                connected && state.voice_activity.is_none() && state.draw_activity.is_none()
            }
            Self::DrawJoin => {
                connected
                    && state.voice_activity.as_ref().is_some_and(|a| {
                        a.activity_id == "draw-together"
                            && !state
                                .draw_activity
                                .as_ref()
                                .is_some_and(|p| p.joined && p.session_id == a.session_id)
                    })
            }
            Self::DrawLeave => state.draw_activity.is_some(),
            Self::WatchStart => {
                connected && state.voice_activity.is_none() && state.watch.is_none()
            }
            Self::WatchJoin => {
                connected
                    && state.voice_activity.as_ref().is_some_and(|a| {
                        a.activity_id == "watch-together"
                            && state
                                .watch
                                .as_ref()
                                .is_none_or(|p| p.session_id != a.session_id)
                    })
            }
            Self::WatchLeave => state.watch.is_some(),
        }
    }

    pub fn activate(self, state: &mut AppState) -> Vec<crate::state::Command> {
        if !self.visible(state) {
            return vec![];
        }
        match self {
            Self::DrawStart => state.start_draw_activity(),
            Self::DrawJoin => state.join_draw_activity(),
            Self::DrawLeave => state.leave_draw_activity(),
            Self::WatchStart => state.start_watch(),
            Self::WatchJoin => state.join_watch(),
            Self::WatchLeave => state.leave_watch(),
        }
    }
}

impl AppState {
    pub fn draw_activity_status(&self, locale: Locale) -> Option<String> {
        self.voice_activity
            .as_ref()
            .filter(|session| session.activity_id == "draw-together")
            .map(|session| {
                format!(
                    "{} ({})",
                    crate::i18n::text(locale, crate::i18n::Msg::DrawTogetherActivity),
                    session.participants.len()
                )
            })
    }
}
