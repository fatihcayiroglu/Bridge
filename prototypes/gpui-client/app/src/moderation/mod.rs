//! Native moderation (workstream G7): reports, audit log, timeout, kick, ban/unban.
//!
//! Pure reducer + backend commands; see `messaging/mod.rs`. Wire types come from
//! `bridge_net`, which mirror the real server contracts in `server/routes/moderation.ts`.
//! Every route is permission-checked server-side; permission gates (403s) surface as
//! notices, never as hidden client-side gates pretending authority.

pub mod automod;
mod role_view;
pub(crate) use role_view::{
    COMMAND_PERMISSIONS, NEW_ROLE_PERMISSIONS, permission_called, permission_names,
};

use bridge_net::{
    AutomodRule, BanEntry, DataAccessRequest, DiscoverServer, LogReport, ModerationAuditEntry,
    ModerationAuditLog, ModerationReportEvidence, ModerationReportResolution, ModerationReports,
    PortabilityExport, Role,
};

use crate::i18n::{self, Locale, Msg};
use crate::messaging::report::Reason;
use crate::state::Command;

static NEXT_MODERATION_GENERATION: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(1);

fn next_generation() -> u64 {
    NEXT_MODERATION_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
}

/// Validate a role color string (hex format: #RRGGBB or #RGB).
fn is_valid_role_color(color: &str) -> bool {
    let color = color.trim();
    if !color.starts_with('#') {
        return false;
    }
    let hex = &color[1..];
    matches!(hex.len(), 3 | 6) && hex.chars().all(|c| c.is_ascii_hexdigit())
}

/// Validate a role permission bitmask (must fit in u32 for Discord compatibility).
fn is_valid_permissions(permissions: u64) -> bool {
    permissions <= u32::MAX as u64
}

fn m(cmd: Cmd) -> Command {
    Command::Moderation(cmd)
}

/// Which pending export slot a save applies to.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ExportSlot {
    Personal,
    Server,
}

/// Reduce an arbitrary filename (e.g. `../evil`, `C:\x\y`, `CON`, `a/b.json`) to a safe
/// single-component `.json` filename. Only ASCII alphanumerics, `-` and `_` survive;
/// everything else becomes `_`. Reserved Windows device names and empty results fall
/// back to `fallback`.
fn sanitize_export_filename(raw: &str, fallback: &str) -> String {
    let mut stem = raw.trim();
    if let Some((prefix, ext)) = stem.rsplit_once('.')
        && ext.eq_ignore_ascii_case("json")
    {
        stem = prefix;
    }
    let mut out = String::new();
    for ch in stem.chars() {
        let safe = ch.is_ascii_alphanumeric() || ch == '-' || ch == '_';
        out.push(if safe { ch } else { '_' });
        if out.len() >= 64 {
            break;
        }
    }
    let out = out.trim_matches(|c| c == '_' || c == '-');
    if out.is_empty() {
        return fallback.to_string();
    }
    const RESERVED: &[&str] = &[
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.contains(&out.to_ascii_uppercase().as_str()) {
        return fallback.to_string();
    }
    format!("{out}.json")
}

fn add_filename_suffix(filename: &str, n: u32) -> String {
    match filename.rsplit_once('.') {
        Some((stem, ext)) => format!("{stem}-{n}.{ext}"),
        None => format!("{filename}-{n}"),
    }
}

/// Write `data` to a brand-new file in `dir` without ever overwriting an existing file.
/// `filename` must be a single normal path component. On any write failure the partial
/// file is removed and an error is returned. Returns the path that was created.
fn write_new_export_file(
    dir: &std::path::Path,
    filename: &str,
    data: &[u8],
) -> Result<std::path::PathBuf, String> {
    // Reject any separator/drive/NUL characters explicitly so the check does not depend
    // on the host platform (a payload synced to Windows must still be a single component).
    if filename.is_empty()
        || filename
            .chars()
            .any(|c| matches!(c, '/' | '\\' | ':' | '\0'))
    {
        return Err("güvenli olmayan dosya adı".into());
    }
    let mut components = std::path::Path::new(filename).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => {}
        _ => return Err("güvenli olmayan dosya adı".into()),
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    for attempt in 0..10_000u32 {
        let candidate = if attempt == 0 {
            filename.to_string()
        } else {
            add_filename_suffix(filename, attempt)
        };
        let path = dir.join(&candidate);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut file) => {
                use std::io::Write;
                if let Err(e) = file.write_all(data) {
                    drop(file);
                    let _ = std::fs::remove_file(&path);
                    return Err(e.to_string());
                }
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("benzersiz dosya adı bulunamadı".into())
}

/// Save the pending download in `slot` to `dir`. The pending bytes are removed from
/// state only when the write succeeds; on failure they stay so the user can retry.
fn save_pending_export(
    m: &mut Moderation,
    slot: ExportSlot,
    dir: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    let fallback = match slot {
        ExportSlot::Personal => "bridge-personal-export.json",
        ExportSlot::Server => "bridge-server-export.json",
    };
    let pending = match slot {
        ExportSlot::Personal => m.portability_download.as_ref(),
        ExportSlot::Server => m.server_portability_download.as_ref(),
    };
    let Some((data, filename)) = pending else {
        let msg = crate::i18n::t(crate::i18n::Msg::NothingToSave).to_string();
        match slot {
            ExportSlot::Personal => m.portability_download_error = Some(msg.clone()),
            ExportSlot::Server => m.server_portability_download_error = Some(msg.clone()),
        }
        return Err(msg);
    };
    let safe_name = sanitize_export_filename(filename, fallback);
    let result = write_new_export_file(dir, &safe_name, data);
    match result {
        Ok(path) => {
            let shown = path.to_string_lossy().to_string();
            match slot {
                ExportSlot::Personal => {
                    m.portability_download = None;
                    m.portability_download_saved = Some(shown);
                    m.portability_download_error = None;
                }
                ExportSlot::Server => {
                    m.server_portability_download = None;
                    m.server_portability_download_saved = Some(shown);
                    m.server_portability_download_error = None;
                }
            }
            Ok(path)
        }
        Err(e) => {
            let msg = crate::i18n::tf(crate::i18n::Msg::SaveFailed, &[("error", &e.to_string())]);
            match slot {
                ExportSlot::Personal => m.portability_download_error = Some(msg),
                ExportSlot::Server => m.server_portability_download_error = Some(msg),
            }
            Err(e)
        }
    }
}

/// Backend work for moderation (wrapped in `state::Command::Moderation`).
#[derive(Debug, Clone, PartialEq)]
pub enum Cmd {
    /// `GET /servers/:serverId/reports` — list open reports for a server.
    LoadReports { server_id: String, generation: u64 },
    /// `PUT /servers/:serverId/reports/:reportId` — resolve or dismiss a report.
    ResolveReport {
        server_id: String,
        report_id: String,
        resolution: String,
        generation: u64,
    },
    /// `GET /servers/:serverId/audit-log` — audit log entries.
    LoadAuditLog {
        server_id: String,
        generation: u64,
        limit: u32,
        offset: u32,
    },
    /// `GET /servers/:serverId/audit-log/verify` — whether the log is what was written.
    VerifyAuditLog { server_id: String, generation: u64 },
    /// `POST /servers/:serverId/members/:user_id/timeout` — apply timeout.
    TimeoutMember {
        server_id: String,
        user_id: String,
        duration_ms: u64,
        generation: u64,
    },
    /// `POST /servers/:serverId/members/:user_id/kick` — kick a member.
    KickMember {
        server_id: String,
        user_id: String,
        reason: String,
        generation: u64,
    },
    /// Mute someone for everyone in a call, or lift it.
    VoiceMute {
        server_id: String,
        channel_id: String,
        user_id: String,
        muted: bool,
        generation: u64,
    },
    /// End someone's place in a call.
    VoiceRemove {
        server_id: String,
        channel_id: String,
        user_id: String,
        generation: u64,
    },
    /// Load ban list for a server.
    LoadBans { server_id: String, generation: u64 },
    /// Ban a member.
    BanMember {
        server_id: String,
        user_id: String,
        reason: String,
        generation: u64,
    },
    /// Unban a member.
    UnbanMember {
        server_id: String,
        user_id: String,
        generation: u64,
    },
    /// Load server roles.
    LoadRoles { server_id: String, generation: u64 },
    /// Create a role.
    CreateRole {
        server_id: String,
        name: String,
        color: String,
        permissions: u64,
        generation: u64,
    },
    /// Update a role.
    UpdateRole {
        server_id: String,
        role_id: String,
        name: Option<String>,
        color: Option<String>,
        permissions: Option<u64>,
        generation: u64,
    },
    /// Delete a role.
    DeleteRole {
        server_id: String,
        role_id: String,
        generation: u64,
    },
    /// Assign a role to a member.
    AssignRole {
        server_id: String,
        user_id: String,
        role_id: String,
        generation: u64,
    },
    /// Remove a role from a member.
    RemoveRole {
        server_id: String,
        user_id: String,
        role_id: String,
        generation: u64,
    },
    /// Load AutoMod rules.
    LoadAutoMod { server_id: String, generation: u64 },
    /// Create an AutoMod rule.
    CreateAutoModRule {
        server_id: String,
        rule_type: String,
        config: serde_json::Value,
        enabled: bool,
        generation: u64,
    },
    /// Update an AutoMod rule.
    UpdateAutoModRule {
        server_id: String,
        rule_id: String,
        config: serde_json::Value,
        enabled: bool,
        generation: u64,
    },
    /// Delete an AutoMod rule.
    DeleteAutoModRule {
        server_id: String,
        rule_id: String,
        generation: u64,
    },
    /// Load discoverable community servers.
    LoadCommunity { generation: u64 },
    /// Load portability export summary.
    LoadPortability { generation: u64 },
    /// Create a personal data access request.
    CreateDataAccessRequest {
        categories: Vec<String>,
        generation: u64,
    },
    /// Load data access requests.
    LoadDataAccessRequests { generation: u64 },
    /// Join a discoverable community server.
    JoinCommunityServer { server_id: String, generation: u64 },
    /// Download full personal data export (requires step-up).
    DownloadPortability { generation: u64 },
    /// Download server/community data export.
    DownloadServerPortability { server_id: String, generation: u64 },
    /// Download attested server export pair.
    DownloadServerPortabilityAttested { server_id: String, generation: u64 },
    /// Submit the password for the active step-up prompt.
    SubmitStepUp {
        /// `password` is a code of the second factor.
        code: bool,
        password: String,
        scope: String,
        generation: u64,
    },
}

/// Backend → state moderation events (wrapped in `state::NetEvent::Moderation`).
#[derive(Debug, Clone)]
pub enum Event {
    Reports {
        generation: u64,
        reports: Box<ModerationReports>,
    },
    ReportsFailed {
        generation: u64,
        error: String,
    },
    ReportResolved {
        resolution: Box<ModerationReportResolution>,
        generation: u64,
    },
    ReportResolveFailed {
        error: String,
        generation: u64,
    },
    AuditLog {
        generation: u64,
        log: ModerationAuditLog,
    },
    AuditLogVerified {
        generation: u64,
        report: LogReport,
    },
    AuditLogFailed {
        generation: u64,
        error: String,
    },
    MemberActioned {
        action: String,
        user_id: String,
        generation: u64,
    },
    MemberActionFailed {
        action: String,
        error: String,
        generation: u64,
    },
    Bans {
        server_id: String,
        bans: Vec<BanEntry>,
        generation: u64,
    },
    BansFailed {
        server_id: String,
        error: String,
        generation: u64,
    },
    Roles {
        server_id: String,
        roles: Vec<Role>,
        generation: u64,
    },
    RolesFailed {
        server_id: String,
        error: String,
        generation: u64,
    },
    AutoMod {
        server_id: String,
        rules: Vec<AutomodRule>,
        generation: u64,
    },
    AutoModFailed {
        server_id: String,
        error: String,
        generation: u64,
    },
    Community {
        servers: Vec<DiscoverServer>,
        generation: u64,
    },
    CommunityFailed {
        error: String,
        generation: u64,
    },
    CommunityJoined {
        server_id: String,
        generation: u64,
    },
    CommunityJoinFailed {
        server_id: String,
        error: String,
        generation: u64,
    },
    Portability {
        export: PortabilityExport,
        generation: u64,
    },
    PortabilityFailed {
        error: String,
        generation: u64,
    },
    PortabilityDownloaded {
        data: Vec<u8>,
        filename: String,
        generation: u64,
    },
    PortabilityDownloadFailed {
        error: String,
        generation: u64,
    },
    ServerPortabilityDownloaded {
        server_id: String,
        data: Vec<u8>,
        filename: String,
        generation: u64,
    },
    ServerPortabilityDownloadFailed {
        server_id: String,
        error: String,
        generation: u64,
    },
    /// A protected export action was refused with `403 STEP_UP_REQUIRED`.
    StepUpRequired {
        action: String,
        scope: String,
        generation: u64,
    },
    /// A fresh step-up grant was obtained and cached by the backend.
    StepUpGranted {
        scope: String,
        generation: u64,
    },
    StepUpNeedsCode {
        generation: u64,
    },
    StepUpFailed {
        error: String,
        generation: u64,
    },
    RoleCreated {
        role: Role,
        generation: u64,
    },
    RoleUpdated {
        role: Role,
        generation: u64,
    },
    RoleDeleted {
        role_id: String,
        generation: u64,
    },
    RoleActionFailed {
        error: String,
        generation: u64,
    },
    AutoModRuleCreated {
        rule: AutomodRule,
        generation: u64,
    },
    AutoModRuleUpdated {
        rule: AutomodRule,
        generation: u64,
    },
    AutoModRuleDeleted {
        rule_id: String,
        generation: u64,
    },
    AutoModActionFailed {
        error: String,
        generation: u64,
    },
    DataAccessRequestCreated {
        request: DataAccessRequest,
        generation: u64,
    },
    DataAccessRequests {
        requests: Vec<DataAccessRequest>,
        generation: u64,
    },
    DataAccessRequestFailed {
        error: String,
        generation: u64,
    },
}

impl Event {
    fn generation(&self) -> u64 {
        match self {
            Self::Reports { generation, .. }
            | Self::ReportsFailed { generation, .. }
            | Self::ReportResolved { generation, .. }
            | Self::ReportResolveFailed { generation, .. }
            | Self::AuditLog { generation, .. }
            | Self::AuditLogVerified { generation, .. }
            | Self::AuditLogFailed { generation, .. }
            | Self::MemberActioned { generation, .. }
            | Self::MemberActionFailed { generation, .. }
            | Self::Bans { generation, .. }
            | Self::BansFailed { generation, .. }
            | Self::Roles { generation, .. }
            | Self::RolesFailed { generation, .. }
            | Self::AutoMod { generation, .. }
            | Self::AutoModFailed { generation, .. }
            | Self::Community { generation, .. }
            | Self::CommunityFailed { generation, .. }
            | Self::CommunityJoined { generation, .. }
            | Self::CommunityJoinFailed { generation, .. }
            | Self::Portability { generation, .. }
            | Self::PortabilityFailed { generation, .. }
            | Self::PortabilityDownloaded { generation, .. }
            | Self::PortabilityDownloadFailed { generation, .. }
            | Self::ServerPortabilityDownloaded { generation, .. }
            | Self::ServerPortabilityDownloadFailed { generation, .. }
            | Self::RoleCreated { generation, .. }
            | Self::RoleUpdated { generation, .. }
            | Self::RoleDeleted { generation, .. }
            | Self::RoleActionFailed { generation, .. }
            | Self::AutoModRuleCreated { generation, .. }
            | Self::AutoModRuleUpdated { generation, .. }
            | Self::AutoModRuleDeleted { generation, .. }
            | Self::AutoModActionFailed { generation, .. }
            | Self::DataAccessRequestCreated { generation, .. }
            | Self::DataAccessRequests { generation, .. }
            | Self::DataAccessRequestFailed { generation, .. }
            | Self::StepUpRequired { generation, .. }
            | Self::StepUpGranted { generation, .. }
            | Self::StepUpNeedsCode { generation }
            | Self::StepUpFailed { generation, .. } => *generation,
        }
    }
}

/// What to retry automatically once a step-up grant has been obtained.
#[derive(Debug, Clone, PartialEq)]
pub enum StepUpRetry {
    PortabilitySummary,
    DownloadPersonal,
    DownloadServer {
        server_id: String,
    },
    DownloadServerAttested {
        server_id: String,
    },
    CreateDataAccessRequest {
        categories: Vec<String>,
    },
    /// Something deleted for everybody.
    Server(crate::social::ServerChange),
}

/// Active password step-up prompt (password itself lives only in the UI field and
/// in the transient command, never in reducer state).
#[derive(Debug, Clone, PartialEq)]
pub struct StepUpPrompt {
    pub action: String,
    pub scope: String,
    /// The account has a second factor, whose code is asked for in place of the password.
    pub code: bool,
    pub busy: bool,
    pub error: Option<String>,
    pub retry: Option<StepUpRetry>,
}

/// One report row shown in the moderation queue.
#[derive(Debug, Clone, PartialEq)]
pub struct ReportRow {
    pub id: String,
    pub server_id: String,
    pub message_id: String,
    pub channel_id: String,
    pub channel_name: Option<String>,
    pub channel_available: bool,
    pub reason: String,
    pub detail: String,
    pub created_at: f64,
    pub author_name: String,
    /// The message as it is now; empty when it is gone.
    pub message_preview: String,
    pub reporter_name: String,
    pub in_thread: bool,
    /// The message as it was when it was reported.
    pub evidence: ModerationReportEvidence,
    pub current_state: String,
}

impl ReportRow {
    /// The lines of the queue. What is reviewed is the copy taken with the report, so that its
    /// author cannot change it by editing or deleting the message (as `ModerationTab.svelte`).
    pub fn lines(&self, l: Locale) -> Vec<String> {
        let tx = |msg| i18n::text(l, msg).to_string();
        let with = |msg, key, value: &str| i18n::textf(l, msg, &[(key, value)]);
        let evidence = &self.evidence;
        let captured = evidence.state == "captured";
        let given = |s: &Option<String>| s.clone().filter(|s| !s.trim().is_empty());
        let author = given(&evidence.author_name).filter(|_| captured);
        let author = author.unwrap_or_else(|| self.author_name.clone());
        let mut content = if captured {
            if let Some(text) = given(&evidence.text) {
                text.trim().to_string()
            } else if evidence.message_type.as_deref() == Some("e2ee") {
                tx(Msg::ReportEncrypted)
            } else if let Some(name) = given(&evidence.file_name) {
                with(Msg::ReportAttachment, "name", &name)
            } else {
                tx(Msg::ReportNoContent)
            }
        } else if evidence.state == "scrubbed" {
            tx(Msg::ReportCleared)
        } else if self.message_preview.is_empty() {
            tx(Msg::ReportNoContent)
        } else {
            self.message_preview.clone()
        };
        if captured && evidence.truncated {
            content = format!("{content} {}", tx(Msg::ReportTruncated));
        }
        let channel = match &self.channel_name {
            _ if !self.channel_available => tx(Msg::ReportChannelGone),
            Some(name) => format!("#{name}"),
            None => format!("#{}", self.channel_id),
        };
        let mut head = format!("{} · {channel}", tx(Reason::of(&self.reason).label()));
        if self.in_thread {
            head = format!("{head} · {}", tx(Msg::ReportThreadReply));
        }
        let mut lines = vec![head, format!("{author}: {content}")];
        let since = match self.current_state.as_str() {
            "edited" => Some(Msg::ReportEditedSince),
            "deleted" => Some(Msg::ReportDeletedSince),
            "removed" => Some(Msg::ReportRemoved),
            "unknown" => Some(Msg::ReportNoSnapshot),
            _ => None,
        };
        lines.extend(since.map(tx));
        if self.current_state == "edited" && !self.message_preview.is_empty() {
            lines.push(with(Msg::ReportNow, "text", &self.message_preview));
        }
        if !self.detail.is_empty() {
            lines.push(with(Msg::ReportNote, "detail", &self.detail));
        }
        lines.push(with(Msg::ReportedBy, "name", &self.reporter_name));
        lines
    }
}

/// Moderation state held by the reducer.
#[derive(Debug, Default, Clone)]
pub struct Moderation {
    pub reports: Vec<ReportRow>,
    pub reports_loading: bool,
    pub reports_error: Option<String>,
    pub reports_server_id: Option<String>,
    pub selected_report_idx: Option<usize>,
    pub roles: Vec<Role>,
    pub roles_error: Option<String>,
    pub automod_rules: Vec<AutomodRule>,
    pub automod_error: Option<String>,
    pub community_servers: Vec<DiscoverServer>,
    pub community_error: Option<String>,
    /// Discover list is being refreshed.
    pub community_loading: bool,
    /// Server id whose join request is in flight (Join button disabled until settled).
    pub community_join_pending: Option<String>,
    /// Server ids joined during this scope (shown as joined; join button disabled).
    pub community_joined_ids: Vec<String>,
    pub portability: Option<PortabilityExport>,
    pub portability_error: Option<String>,
    /// Downloaded personal export data (bytes, filename). Kept until a save succeeds.
    pub portability_download: Option<(Vec<u8>, String)>,
    /// Error from personal export download.
    pub portability_download_error: Option<String>,
    /// Path where personal export was saved.
    pub portability_download_saved: Option<String>,
    /// Downloaded server export data (bytes, filename). Kept until a save succeeds.
    pub server_portability_download: Option<(Vec<u8>, String)>,
    /// Error from server export download.
    pub server_portability_download_error: Option<String>,
    /// Path where server export was saved.
    pub server_portability_download_saved: Option<String>,
    /// Server whose export is pending in `server_portability_download` (server isolation).
    pub server_portability_download_server: Option<String>,
    /// Whether the pending server export request is the attested pair variant.
    pub server_portability_download_attested: bool,
    /// Categories of an in-flight data access request (used to retry after step-up).
    pub data_access_pending_categories: Option<Vec<String>>,
    pub data_access_requests: Vec<DataAccessRequest>,
    pub data_access_error: Option<String>,
    /// Active password step-up prompt, if the server asked for a fresh proof.
    pub step_up_prompt: Option<StepUpPrompt>,
    /// Account that owns this moderation scope; events for another account are dropped.
    pub account_id: Option<String>,
    pub audit_log: Vec<ModerationAuditEntry>,
    pub audit_total: u64,
    pub audit_loading: bool,
    pub audit_error: Option<String>,
    /// The last answer to "is the log what was written?", until it is loaded again.
    pub audit_report: Option<LogReport>,
    pub bans: Vec<BanEntry>,
    pub bans_loading: bool,
    pub bans_error: Option<String>,
    pub last_action: Option<(String, String)>, // (action, user_id)
    pub last_action_error: Option<String>,
    /// Highest issued generation and first generation of this state scope.
    pub current_generation: u64,
    pub generation_floor: u64,
    pub reports_generation: u64,
    pub roles_generation: u64,
    pub automod_generation: u64,
    /// Per-request generations: a response is accepted only when it matches the latest
    /// request of its own kind (request isolation across concurrent/overlapping calls).
    pub community_generation: u64,
    pub community_join_generation: u64,
    pub portability_generation: u64,
    pub portability_download_generation: u64,
    pub server_portability_download_generation: u64,
    pub data_access_generation: u64,
    pub data_access_create_generation: u64,
    pub step_up_generation: u64,
    /// Index of the role currently being edited (inline edit mode).
    pub editing_role_idx: Option<usize>,
    /// Original role data for cancel/restore when editing.
    pub editing_role_original: Option<Role>,
    /// The AutoMod rule that is being written.
    pub rule: Option<automod::RuleDraft>,
}

/// What the server's word for an action on a member is called.
pub(crate) fn action_name(action: &str) -> &'static str {
    use crate::i18n::Msg;
    crate::i18n::t(match action {
        "timeout" => Msg::ModerationTimeoutFive,
        "kick" => Msg::KickMember,
        "ban" => Msg::BanMember,
        "unban" => Msg::UnbanMember,
        "assign_role" => Msg::ModerationAssignRole,
        "remove_role" => Msg::ModerationRemoveRole,
        "voice_mute" => Msg::VoiceMuteForAll,
        "voice_unmute" => Msg::VoiceUnmuteForAll,
        "voice_remove" => Msg::VoiceRemoveFromCall,
        _ => Msg::Moderation,
    })
}

impl crate::state::AppState {
    /// Load open reports for a server (permission-checked server-side; 403 → notice).
    pub fn load_reports(&mut self, server_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            reports_loading: true,
            reports_error: None,
            reports_server_id: Some(server_id.to_string()),
            reports: vec![],
            selected_report_idx: None,
            reports_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::LoadReports {
            server_id: server_id.to_string(),
            generation,
        })]
    }

    /// Resolve or dismiss a report. `resolution` is "resolved" or "dismissed".
    pub fn resolve_report(
        &mut self,
        _server_id: &str,
        report_id: &str,
        resolution: &str,
    ) -> Vec<Command> {
        if resolution != "resolved" && resolution != "dismissed" {
            if let Some(m) = self.moderation.as_mut() {
                m.last_action_error =
                    Some(crate::i18n::t(crate::i18n::Msg::ModerationInvalidTarget).into());
            }
            return vec![];
        }
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        if let Some(m) = self.moderation.as_mut() {
            m.last_action = Some(("rapor".into(), report_id.to_string()));
        }
        vec![m(Cmd::ResolveReport {
            server_id: _server_id.to_string(),
            report_id: report_id.to_string(),
            resolution: resolution.to_string(),
            generation,
        })]
    }

    /// Load the audit log for a server.
    pub fn load_audit_log(&mut self, server_id: &str, limit: u32, offset: u32) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            audit_loading: true,
            audit_error: None,
            audit_report: None,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::LoadAuditLog {
            server_id: server_id.to_string(),
            limit,
            offset,
            generation,
        })]
    }

    /// Ask whether the audit log is still what was written.
    pub fn verify_audit_log(&mut self, server_id: &str) -> Vec<Command> {
        let generation = next_generation();
        let Some(moderation) = self.moderation.as_mut() else {
            return vec![];
        };
        moderation.audit_error = None;
        moderation.audit_report = None;
        moderation.current_generation = generation;
        vec![m(Cmd::VerifyAuditLog {
            server_id: server_id.to_string(),
            generation,
        })]
    }

    /// Apply timeout to a member (`duration_ms` 0 = remove).
    pub fn timeout_member(
        &mut self,
        server_id: &str,
        user_id: &str,
        duration_ms: u64,
    ) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::TimeoutMember {
            server_id: server_id.to_string(),
            user_id: user_id.to_string(),
            duration_ms,
            generation,
        })]
    }

    /// Kick a member.
    pub fn kick_member(&mut self, server_id: &str, user_id: &str, reason: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::KickMember {
            server_id: server_id.to_string(),
            user_id: user_id.to_string(),
            reason: reason.to_string(),
            generation,
        })]
    }

    /// Mute someone in the call this person is in, for everyone, or lift it. The server decides.
    pub fn voice_mute(&mut self, user_id: &str, muted: bool) -> Vec<Command> {
        let (Some(server_id), Some(channel_id)) =
            (self.selected_server.clone(), self.voice_channel_id())
        else {
            return vec![];
        };
        vec![m(Cmd::VoiceMute {
            server_id,
            channel_id,
            user_id: user_id.to_string(),
            muted,
            generation: next_generation(),
        })]
    }

    /// Remove someone from the call this person is in. They may join again.
    pub fn voice_remove(&mut self, user_id: &str) -> Vec<Command> {
        let (Some(server_id), Some(channel_id)) =
            (self.selected_server.clone(), self.voice_channel_id())
        else {
            return vec![];
        };
        vec![m(Cmd::VoiceRemove {
            server_id,
            channel_id,
            user_id: user_id.to_string(),
            generation: next_generation(),
        })]
    }

    fn voice_channel_id(&self) -> Option<String> {
        let voice = self.voice.as_ref()?;
        let here = self.selected_server.as_deref()?;
        // The call has to be in the community on screen, whose permissions are known.
        let of = self.channels.get(here)?;
        of.iter()
            .any(|c| c.id == voice.channel_id)
            .then(|| voice.channel_id.clone())
    }

    /// Load the ban list for a server.
    pub fn load_bans(&mut self, server_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            bans_loading: true,
            bans_error: None,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::LoadBans {
            server_id: server_id.to_string(),
            generation,
        })]
    }

    /// Ban a member.
    pub fn ban_member(&mut self, server_id: &str, user_id: &str, reason: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::BanMember {
            server_id: server_id.to_string(),
            user_id: user_id.to_string(),
            reason: reason.to_string(),
            generation,
        })]
    }

    /// Unban a member.
    pub fn unban_member(&mut self, server_id: &str, user_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::UnbanMember {
            server_id: server_id.to_string(),
            user_id: user_id.to_string(),
            generation,
        })]
    }

    /// Load server roles.
    pub fn load_roles(&mut self, server_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            roles: vec![],
            roles_error: None,
            roles_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::LoadRoles {
            server_id: server_id.to_string(),
            generation,
        })]
    }

    /// Load AutoMod rules for a server.
    pub fn load_automod(&mut self, server_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            automod_rules: vec![],
            automod_error: None,
            automod_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::LoadAutoMod {
            server_id: server_id.to_string(),
            generation,
        })]
    }

    /// Load discoverable community servers.
    pub fn load_community(&mut self) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            community_loading: true,
            community_error: None,
            community_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::LoadCommunity { generation })]
    }

    /// Load portability export summary.
    pub fn load_portability(&mut self) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            portability_error: None,
            portability_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::LoadPortability { generation })]
    }

    /// Download full personal data export (requires step-up auth).
    pub fn download_portability(&mut self) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            portability_download: None,
            portability_download_error: None,
            portability_download_saved: None,
            portability_download_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::DownloadPortability { generation })]
    }

    /// Download server/community data export. Scoped to one server: data from a previous
    /// server is cleared and only the response for this server id/generation is accepted.
    pub fn download_server_portability(&mut self, server_id: &str) -> Vec<Command> {
        if server_id.trim().is_empty() {
            if let Some(m) = self.moderation.as_mut() {
                m.server_portability_download_error =
                    Some(crate::i18n::t(crate::i18n::Msg::ChooseServerFirst).into());
            }
            return vec![];
        }
        let generation = next_generation();
        self.moderation = Some(Moderation {
            server_portability_download: None,
            server_portability_download_error: None,
            server_portability_download_saved: None,
            server_portability_download_server: Some(server_id.to_string()),
            server_portability_download_attested: false,
            server_portability_download_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::DownloadServerPortability {
            server_id: server_id.to_string(),
            generation,
        })]
    }

    /// Download attested server export pair.
    pub(crate) fn download_server_portability_attested(&mut self, server_id: &str) -> Vec<Command> {
        if server_id.trim().is_empty() {
            if let Some(m) = self.moderation.as_mut() {
                m.server_portability_download_error =
                    Some(crate::i18n::t(crate::i18n::Msg::ChooseServerFirst).into());
            }
            return vec![];
        }
        let generation = next_generation();
        self.moderation = Some(Moderation {
            server_portability_download: None,
            server_portability_download_error: None,
            server_portability_download_saved: None,
            server_portability_download_server: Some(server_id.to_string()),
            server_portability_download_attested: true,
            server_portability_download_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::DownloadServerPortabilityAttested {
            server_id: server_id.to_string(),
            generation,
        })]
    }

    /// Save downloaded personal export to Downloads folder. The pending data is kept in
    /// state when saving fails so the user can retry without downloading again.
    pub fn save_portability_download(&mut self) -> Vec<Command> {
        let Some(m) = self.moderation.as_mut() else {
            return vec![];
        };
        let downloads = dirs::download_dir()
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        match save_pending_export(m, ExportSlot::Personal, &downloads) {
            Ok(path) => {
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::SavedTo,
                    &[("path", &path.to_string_lossy())],
                ));
            }
            Err(e) => {
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::SaveFailed,
                    &[("error", &e.to_string())],
                ));
            }
        }
        vec![]
    }

    /// Save downloaded server export to Downloads folder (data preserved on failure).
    pub fn save_server_portability_download(&mut self) -> Vec<Command> {
        let Some(m) = self.moderation.as_mut() else {
            return vec![];
        };
        let downloads = dirs::download_dir()
            .or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        match save_pending_export(m, ExportSlot::Server, &downloads) {
            Ok(path) => {
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::SavedTo,
                    &[("path", &path.to_string_lossy())],
                ));
            }
            Err(e) => {
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::SaveFailed,
                    &[("error", &e.to_string())],
                ));
            }
        }
        vec![]
    }

    /// Join a discoverable community server (rejects already-joined/pending servers).
    pub fn join_community_server(&mut self, server_id: &str) -> Vec<Command> {
        if server_id.trim().is_empty() || self.servers.iter().any(|s| s.id == server_id) {
            return vec![];
        }
        let generation = next_generation();
        let moderation = self.moderation.get_or_insert_with(|| Moderation {
            generation_floor: generation,
            ..Moderation::default()
        });
        if moderation
            .community_joined_ids
            .iter()
            .any(|id| id == server_id)
            || moderation.community_join_pending.is_some()
        {
            return vec![];
        }
        moderation.current_generation = generation;
        moderation.community_join_generation = generation;
        moderation.community_join_pending = Some(server_id.to_string());
        moderation.community_error = None;
        vec![m(Cmd::JoinCommunityServer {
            server_id: server_id.to_string(),
            generation,
        })]
    }

    /// Submit the password for the active step-up prompt. The password is carried only by
    /// the transient command; reducer state never stores it.
    pub fn asks_step_up(&self) -> bool {
        let moderation = self.moderation.as_ref();
        moderation.is_some_and(|m| m.step_up_prompt.is_some())
    }

    pub fn submit_step_up(&mut self, password: &str) -> Vec<Command> {
        let Some(moderation) = self.moderation.as_mut() else {
            return vec![];
        };
        let Some(prompt) = moderation.step_up_prompt.as_ref() else {
            return vec![];
        };
        if prompt.busy {
            return vec![];
        }
        if password.is_empty() || password.len() > 128 {
            if let Some(p) = moderation.step_up_prompt.as_mut() {
                p.error = Some(crate::i18n::t(crate::i18n::Msg::PasswordLength).into());
            }
            return vec![];
        }
        let scope = prompt.scope.clone();
        let generation = next_generation();
        moderation.current_generation = generation;
        moderation.step_up_generation = generation;
        if let Some(p) = moderation.step_up_prompt.as_mut() {
            p.busy = true;
            p.error = None;
        }
        let code = moderation.step_up_prompt.as_ref().is_some_and(|p| p.code);
        vec![m(Cmd::SubmitStepUp {
            code,
            password: password.to_string(),
            scope,
            generation,
        })]
    }

    /// Ask for the password, then do what `retry` says.
    pub(crate) fn ask_password(&mut self, action: String, scope: String, retry: StepUpRetry) {
        let moderation = self.moderation.get_or_insert_default();
        moderation.step_up_prompt = Some(StepUpPrompt {
            code: false,
            action,
            scope,
            busy: false,
            error: None,
            retry: Some(retry),
        });
    }

    /// Dismiss the active step-up prompt without retrying.
    pub(crate) fn cancel_step_up(&mut self) {
        if let Some(m) = self.moderation.as_mut() {
            m.step_up_prompt = None;
        }
    }

    /// Create a role.
    pub fn create_role(
        &mut self,
        server_id: &str,
        name: &str,
        color: &str,
        permissions: u64,
    ) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::CreateRole {
            server_id: server_id.to_string(),
            name: name.to_string(),
            color: color.to_string(),
            permissions,
            generation,
        })]
    }

    /// Update a role with validation.
    pub fn update_role(
        &mut self,
        server_id: &str,
        role_id: &str,
        name: Option<&str>,
        color: Option<&str>,
        permissions: Option<u64>,
    ) -> Vec<Command> {
        // Validate color if provided
        if let Some(c) = color
            && !is_valid_role_color(c)
            && let Some(m) = self.moderation.as_mut()
        {
            m.roles_error = Some(crate::i18n::t(crate::i18n::Msg::RoleColorInvalid).into());
            return vec![];
        }
        // Validate permissions if provided
        if let Some(p) = permissions
            && !is_valid_permissions(p)
            && let Some(m) = self.moderation.as_mut()
        {
            m.roles_error = Some(crate::i18n::t(crate::i18n::Msg::RolePermissionsInvalid).into());
            return vec![];
        }
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::UpdateRole {
            server_id: server_id.to_string(),
            role_id: role_id.to_string(),
            name: name.map(|s| s.to_string()),
            color: color.map(|s| s.to_string()),
            permissions,
            generation,
        })]
    }

    /// Enter inline edit mode for a role. Pre-fills form with current values.
    pub(crate) fn start_role_edit(&mut self, idx: usize) -> Vec<Command> {
        if let Some(m) = self.moderation.as_mut()
            && idx < m.roles.len()
        {
            m.editing_role_idx = Some(idx);
            m.editing_role_original = Some(m.roles[idx].clone());
        }
        vec![]
    }

    /// Save the edited role and exit edit mode.
    pub(crate) fn save_role_edit(
        &mut self,
        server_id: &str,
        name: &str,
        color: &str,
        permissions: u64,
    ) -> Vec<Command> {
        let Some(m) = self.moderation.as_mut() else {
            return vec![];
        };
        let Some(idx) = m.editing_role_idx else {
            return vec![];
        };
        if idx >= m.roles.len() {
            return vec![];
        }
        // Validate
        if !is_valid_role_color(color) {
            m.roles_error = Some(crate::i18n::t(crate::i18n::Msg::RoleColorInvalid).into());
            return vec![];
        }
        if !is_valid_permissions(permissions) {
            m.roles_error = Some(crate::i18n::t(crate::i18n::Msg::RolePermissionsInvalid).into());
            return vec![];
        }
        m.roles_error = None;
        let role_id = m.roles[idx].id.clone();
        // Clear editing state
        m.editing_role_idx = None;
        m.editing_role_original = None;
        // Send update command
        self.update_role(
            server_id,
            &role_id,
            Some(name),
            Some(color),
            Some(permissions),
        )
    }

    /// Save the role that is changed, or make a new one.
    pub(crate) fn submit_role(
        &mut self,
        server_id: &str,
        name: &str,
        color: &str,
        permissions: u64,
    ) -> Vec<Command> {
        let Some(m) = self.moderation.as_mut() else {
            return vec![];
        };
        if name.is_empty() {
            m.roles_error = Some(crate::i18n::t(crate::i18n::Msg::AssetNameNeeded).into());
            return vec![];
        }
        if m.editing_role_idx.is_some() {
            return self.save_role_edit(server_id, name, color, permissions);
        }
        if !is_valid_role_color(color) {
            m.roles_error = Some(crate::i18n::t(crate::i18n::Msg::RoleColorInvalid).into());
            return vec![];
        }
        m.roles_error = None;
        self.create_role(server_id, name, color, permissions)
    }

    /// Cancel role edit and restore original values.
    pub(crate) fn cancel_role_edit(&mut self) -> Vec<Command> {
        if let Some(m) = self.moderation.as_mut()
            && let Some(idx) = m.editing_role_idx
            && let Some(original) = m.editing_role_original.take()
            && idx < m.roles.len()
        {
            m.roles[idx] = original;
            m.editing_role_idx = None;
        }
        vec![]
    }

    /// Delete a role.
    pub fn delete_role(&mut self, server_id: &str, role_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::DeleteRole {
            server_id: server_id.to_string(),
            role_id: role_id.to_string(),
            generation,
        })]
    }

    /// Assign a role to a member.
    pub fn assign_role(&mut self, server_id: &str, user_id: &str, role_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::AssignRole {
            server_id: server_id.to_string(),
            user_id: user_id.to_string(),
            role_id: role_id.to_string(),
            generation,
        })]
    }

    /// Remove a role from a member.
    pub fn remove_role(&mut self, server_id: &str, user_id: &str, role_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::RemoveRole {
            server_id: server_id.to_string(),
            user_id: user_id.to_string(),
            role_id: role_id.to_string(),
            generation,
        })]
    }

    /// Create an AutoMod rule.
    pub fn create_automod_rule(
        &mut self,
        server_id: &str,
        rule_type: &str,
        config: serde_json::Value,
        enabled: bool,
    ) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::CreateAutoModRule {
            server_id: server_id.to_string(),
            rule_type: rule_type.to_string(),
            config,
            enabled,
            generation,
        })]
    }

    /// Update an AutoMod rule.
    pub fn update_automod_rule(
        &mut self,
        server_id: &str,
        rule_id: &str,
        config: serde_json::Value,
        enabled: bool,
    ) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::UpdateAutoModRule {
            server_id: server_id.to_string(),
            rule_id: rule_id.to_string(),
            config: automod::without_bindings(config),
            enabled,
            generation,
        })]
    }

    /// Delete an AutoMod rule.
    pub fn delete_automod_rule(&mut self, server_id: &str, rule_id: &str) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::DeleteAutoModRule {
            server_id: server_id.to_string(),
            rule_id: rule_id.to_string(),
            generation,
        })]
    }

    /// Create a personal data access request.
    pub fn create_data_access_request(&mut self, categories: Vec<String>) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            data_access_error: None,
            data_access_pending_categories: Some(categories.clone()),
            data_access_create_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::CreateDataAccessRequest {
            categories,
            generation,
        })]
    }

    /// Load data access requests.
    pub fn load_data_access_requests(&mut self) -> Vec<Command> {
        let generation = next_generation();
        self.moderation = Some(Moderation {
            data_access_error: None,
            data_access_generation: generation,
            current_generation: generation,
            ..self.moderation.take().unwrap_or_else(|| Moderation {
                generation_floor: generation,
                ..Moderation::default()
            })
        });
        vec![m(Cmd::LoadDataAccessRequests { generation })]
    }

    /// Apply one backend moderation event.
    pub(crate) fn apply_moderation(&mut self, ev: Event) -> Vec<Command> {
        let me_id = self.me.as_ref().map(|u| u.id.clone());
        let Some(m) = self.moderation.as_mut() else {
            return vec![];
        };
        // Account isolation: a moderation scope is owned by the account that was signed in
        // when it was created. Events are dropped if the signed-in account changed without
        // the scope being reset (defence in depth alongside `invalidate_moderation_scope`).
        match (&m.account_id, &me_id) {
            (Some(bound), Some(current)) if bound != current => return vec![],
            (Some(_), None) => return vec![],
            (None, Some(current)) => m.account_id = Some(current.clone()),
            _ => {}
        }
        let generation = ev.generation();
        if generation < m.generation_floor || generation > m.current_generation {
            return vec![];
        }
        // Independent audit/ban/member requests can complete out of order.
        // Repeated list/download requests, however, must never replace newer results and
        // server-scoped export responses must match the server they were requested for.
        let stale = match &ev {
            Event::Reports { .. } | Event::ReportsFailed { .. } => {
                generation != m.reports_generation
            }
            Event::Roles { .. } | Event::RolesFailed { .. } => generation != m.roles_generation,
            Event::AutoMod { .. } | Event::AutoModFailed { .. } => {
                generation != m.automod_generation
            }
            Event::Community { .. } | Event::CommunityFailed { .. } => {
                generation != m.community_generation
            }
            Event::CommunityJoined { .. } | Event::CommunityJoinFailed { .. } => {
                generation != m.community_join_generation
            }
            Event::Portability { .. } | Event::PortabilityFailed { .. } => {
                generation != m.portability_generation
            }
            Event::PortabilityDownloaded { .. } | Event::PortabilityDownloadFailed { .. } => {
                generation != m.portability_download_generation
            }
            Event::ServerPortabilityDownloaded { server_id, .. }
            | Event::ServerPortabilityDownloadFailed { server_id, .. } => {
                generation != m.server_portability_download_generation
                    || m.server_portability_download_server.as_deref() != Some(server_id.as_str())
            }
            Event::DataAccessRequests { .. } => generation != m.data_access_generation,
            Event::DataAccessRequestCreated { .. } => generation != m.data_access_create_generation,
            Event::DataAccessRequestFailed { .. } => {
                generation != m.data_access_generation
                    && generation != m.data_access_create_generation
            }
            Event::StepUpRequired { .. } => generation <= m.step_up_generation,
            Event::StepUpGranted { .. } | Event::StepUpFailed { .. } => {
                generation != m.step_up_generation
            }
            _ => false,
        };
        if stale {
            return vec![];
        }
        match ev {
            Event::Reports {
                generation: _,
                reports,
            } => {
                let Some(m) = self.moderation.as_mut() else {
                    return vec![];
                };
                m.reports_loading = false;
                m.selected_report_idx = None;
                let server_id = m.reports_server_id.clone().unwrap_or_default();
                m.reports = reports
                    .reports
                    .into_iter()
                    .map(|r| ReportRow {
                        id: r.id,
                        server_id: server_id.clone(),
                        message_id: r.message_id,
                        channel_id: r.channel_id,
                        channel_name: r.channel.name,
                        channel_available: r.channel.available,
                        reason: r.reason,
                        detail: r.detail,
                        created_at: r.created_at,
                        author_name: r.message.display_name,
                        message_preview: r.message.preview,
                        reporter_name: r.reporter.display_name,
                        in_thread: r.thread_id.is_some(),
                        evidence: r.evidence,
                        current_state: r.current_state,
                    })
                    .collect();
                vec![]
            }
            Event::ReportsFailed {
                generation: _,
                error,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.reports_loading = false;
                    m.reports_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::labeled(crate::i18n::Msg::Reports, &error));
                vec![]
            }
            Event::ReportResolved {
                resolution,
                generation,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.last_action = Some(("rapor".into(), resolution.report.id.clone()));
                    m.reports.retain(|r| r.id != resolution.report.id);
                    m.selected_report_idx = None;
                    // A list request issued before this mutation must not resurrect the report.
                    if m.reports_generation < generation {
                        m.reports_generation = generation;
                        m.reports_loading = false;
                    }
                }
                self.inbox.notice = Some(format!(
                    "Rapor {}: {}",
                    resolution.resolution, resolution.report.id
                ));
                vec![]
            }
            Event::ReportResolveFailed {
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.last_action_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::labeled(crate::i18n::Msg::Reports, &error));
                vec![]
            }
            Event::AuditLog { generation: _, log } => {
                let Some(m) = self.moderation.as_mut() else {
                    return vec![];
                };
                m.audit_loading = false;
                m.audit_log = log.entries;
                m.audit_total = log.total;
                vec![]
            }
            Event::AuditLogVerified {
                generation: _,
                report,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.audit_report = Some(report);
                }
                vec![]
            }
            Event::AuditLogFailed {
                generation: _,
                error,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.audit_loading = false;
                    m.audit_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::labeled(crate::i18n::Msg::AuditLog, &error));
                vec![]
            }
            Event::MemberActioned {
                action,
                user_id,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.last_action = Some((action.clone(), user_id.clone()));
                    m.last_action_error = None;
                }
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::ActionDone,
                    &[("action", action_name(&action))],
                ));
                // The list on screen is from before the change.
                match self.selected_server.clone() {
                    Some(server) if action == "ban" || action == "unban" => self.load_bans(&server),
                    _ => vec![],
                }
            }
            Event::MemberActionFailed {
                action,
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.last_action_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::LabeledError,
                    &[("label", action_name(&action)), ("error", &error)],
                ));
                vec![]
            }
            Event::Bans {
                server_id: _,
                bans,
                generation: _,
            } => {
                let Some(m) = self.moderation.as_mut() else {
                    return vec![];
                };
                m.bans_loading = false;
                m.bans = bans;
                vec![]
            }
            Event::BansFailed {
                server_id: _,
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.bans_loading = false;
                    m.bans_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::labeled(crate::i18n::Msg::BanList, &error));
                vec![]
            }
            Event::Roles {
                server_id: _,
                roles,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.roles = roles.clone();
                    m.roles_error = None;
                }
                vec![]
            }
            Event::RolesFailed {
                server_id: _,
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.roles_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::labeled(crate::i18n::Msg::Roles, &error));
                vec![]
            }
            Event::AutoMod {
                server_id: _,
                rules,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.automod_rules = rules.clone();
                    m.automod_error = None;
                }
                vec![]
            }
            Event::AutoModFailed {
                server_id: _,
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.automod_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::labeled(crate::i18n::Msg::AutoMod, &error));
                vec![]
            }
            Event::Community {
                servers,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.community_loading = false;
                    m.community_servers = servers.clone();
                    m.community_error = None;
                }
                vec![]
            }
            Event::CommunityFailed {
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.community_loading = false;
                    m.community_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::labeled(crate::i18n::Msg::Community, &error));
                vec![]
            }
            Event::CommunityJoined {
                server_id,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.community_error = None;
                    m.community_join_pending = None;
                    if !m.community_joined_ids.iter().any(|id| id == &server_id) {
                        m.community_joined_ids.push(server_id.clone());
                    }
                }
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::ServerJoined).into());
                // Refresh the guild list and the discover directory so member counts and
                // joined state reflect the new membership.
                let mut cmds = vec![self.reload_servers()];
                cmds.extend(self.load_community());
                cmds
            }
            Event::CommunityJoinFailed {
                server_id,
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.community_join_pending = None;
                    m.community_error = Some(format!("{server_id}: {error}"));
                }
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::ServerJoinFailed,
                    &[("error", &error)],
                ));
                vec![]
            }
            Event::Portability {
                export,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.portability = Some(export.clone());
                    m.portability_error = None;
                }
                vec![]
            }
            Event::PortabilityFailed {
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.portability_error = Some(error.clone());
                }
                self.inbox.notice = Some(format!("Portabilite: {error}"));
                vec![]
            }
            Event::PortabilityDownloaded {
                data,
                filename,
                generation: _,
            } => {
                // Account isolation: only accept a personal export whose embedded userId
                // matches the signed-in account.
                let Some(me_id) = self.me.as_ref().map(|u| u.id.clone()) else {
                    if let Some(m) = self.moderation.as_mut() {
                        m.portability_download = None;
                        m.portability_download_error =
                            Some(crate::i18n::t(crate::i18n::Msg::SignedOut).into());
                    }
                    return vec![];
                };
                match bridge_net::validate_personal_export(&data, Some(&me_id)) {
                    Ok(_) => {
                        if let Some(m) = self.moderation.as_mut() {
                            m.portability_download = Some((data.clone(), filename.clone()));
                            m.portability_download_error = None;
                        }
                        self.inbox.notice = Some(crate::i18n::tf(
                            crate::i18n::Msg::DownloadComplete,
                            &[("file", &filename), ("bytes", &data.len().to_string())],
                        ));
                    }
                    Err(e) => {
                        if let Some(m) = self.moderation.as_mut() {
                            m.portability_download = None;
                            m.portability_download_error = Some(crate::i18n::tf(
                                crate::i18n::Msg::ExportInvalid,
                                &[("error", &e.to_string())],
                            ));
                        }
                        self.inbox.notice = Some(crate::i18n::tf(
                            crate::i18n::Msg::ExportInvalid,
                            &[("error", &e.to_string())],
                        ));
                    }
                }
                vec![]
            }
            Event::PortabilityDownloadFailed {
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.portability_download_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::DownloadFailed,
                    &[("error", &error)],
                ));
                vec![]
            }
            Event::ServerPortabilityDownloaded {
                server_id,
                data,
                filename,
                generation: _,
            } => {
                // Server isolation: the payload must describe the server it was requested
                // for (already checked by the stale filter, re-checked here defensively).
                if self
                    .moderation
                    .as_ref()
                    .and_then(|m| m.server_portability_download_server.as_deref())
                    != Some(server_id.as_str())
                {
                    return vec![];
                }
                let valid = bridge_net::validate_community_structure(&data, &server_id).is_ok()
                    || bridge_net::validate_community_attested_pair(&data, &server_id).is_ok();
                if !valid {
                    if let Some(m) = self.moderation.as_mut() {
                        m.server_portability_download = None;
                        m.server_portability_download_error =
                            Some(crate::i18n::t(crate::i18n::Msg::ExportOtherServer).into());
                    }
                    self.inbox.notice =
                        Some(crate::i18n::t(crate::i18n::Msg::ExportOtherServer).into());
                    return vec![];
                }
                if let Some(m) = self.moderation.as_mut() {
                    m.server_portability_download = Some((data.clone(), filename.clone()));
                    m.server_portability_download_error = None;
                }
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::DownloadComplete,
                    &[("file", &filename), ("bytes", &data.len().to_string())],
                ));
                vec![]
            }
            Event::ServerPortabilityDownloadFailed {
                server_id: _,
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.server_portability_download_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::DownloadFailed,
                    &[("error", &error)],
                ));
                vec![]
            }
            Event::StepUpRequired {
                action,
                scope,
                generation,
            } => {
                let retry = if let Some(m) = self.moderation.as_mut() {
                    if generation != 0 && generation == m.portability_generation {
                        m.portability_error =
                            Some(crate::i18n::t(crate::i18n::Msg::PasswordNeeded).into());
                        Some(StepUpRetry::PortabilitySummary)
                    } else if generation != 0 && generation == m.portability_download_generation {
                        m.portability_download_error =
                            Some(crate::i18n::t(crate::i18n::Msg::PasswordNeeded).into());
                        Some(StepUpRetry::DownloadPersonal)
                    } else if generation != 0
                        && generation == m.server_portability_download_generation
                    {
                        let sid = m
                            .server_portability_download_server
                            .clone()
                            .unwrap_or_default();
                        m.server_portability_download_error =
                            Some(crate::i18n::t(crate::i18n::Msg::PasswordNeeded).into());
                        Some(if m.server_portability_download_attested {
                            StepUpRetry::DownloadServerAttested { server_id: sid }
                        } else {
                            StepUpRetry::DownloadServer { server_id: sid }
                        })
                    } else if generation != 0 && generation == m.data_access_create_generation {
                        m.data_access_error =
                            Some(crate::i18n::t(crate::i18n::Msg::PasswordNeeded).into());
                        m.data_access_pending_categories
                            .clone()
                            .map(|categories| StepUpRetry::CreateDataAccessRequest { categories })
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some(m) = self.moderation.as_mut() {
                    m.step_up_prompt = Some(StepUpPrompt {
                        code: false,
                        action: action.clone(),
                        scope: scope.clone(),
                        busy: false,
                        error: None,
                        retry,
                    });
                }
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::PasswordNeeded).into());
                vec![]
            }
            Event::StepUpGranted {
                scope,
                generation: _,
            } => {
                let retry = self.moderation.as_mut().and_then(|m| {
                    if m.step_up_prompt.as_ref().map(|p| p.scope.as_str()) != Some(scope.as_str()) {
                        return None;
                    }
                    m.step_up_prompt.take().and_then(|p| p.retry)
                });
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::PasswordAccepted).into());
                match retry {
                    Some(StepUpRetry::PortabilitySummary) => self.load_portability(),
                    Some(StepUpRetry::DownloadPersonal) => self.download_portability(),
                    Some(StepUpRetry::DownloadServer { server_id }) => {
                        self.download_server_portability(&server_id)
                    }
                    Some(StepUpRetry::DownloadServerAttested { server_id }) => {
                        self.download_server_portability_attested(&server_id)
                    }
                    Some(StepUpRetry::CreateDataAccessRequest { categories }) => {
                        self.create_data_access_request(categories)
                    }
                    Some(StepUpRetry::Server(change)) => self.retry_server(change),
                    None => vec![],
                }
            }
            Event::StepUpNeedsCode { .. } => {
                if let Some(prompt) = self
                    .moderation
                    .as_mut()
                    .and_then(|m| m.step_up_prompt.as_mut())
                {
                    prompt.busy = false;
                    prompt.code = true;
                    prompt.error =
                        Some(crate::i18n::t(crate::i18n::Msg::TwoFactorCodeNeeded).into());
                }
                vec![]
            }
            Event::StepUpFailed {
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut()
                    && let Some(p) = m.step_up_prompt.as_mut()
                {
                    p.busy = false;
                    p.error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::PasswordRefused,
                    &[("error", &error)],
                ));
                vec![]
            }
            Event::RoleCreated { role, generation } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.roles_generation = m.roles_generation.max(generation);
                    m.roles.push(role.clone());
                }
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::RoleSaved,
                    &[("name", &role.name)],
                ));
                vec![]
            }
            Event::RoleUpdated { role, generation } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.roles_generation = m.roles_generation.max(generation);
                    if let Some(existing) = m.roles.iter_mut().find(|r| r.id == role.id) {
                        *existing = role.clone();
                    }
                }
                self.inbox.notice = Some(crate::i18n::tf(
                    crate::i18n::Msg::RoleSaved,
                    &[("name", &role.name)],
                ));
                vec![]
            }
            Event::RoleDeleted {
                role_id,
                generation,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.roles_generation = m.roles_generation.max(generation);
                    m.roles.retain(|r| r.id != role_id);
                }
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::RoleDeleted).into());
                vec![]
            }
            Event::RoleActionFailed {
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.last_action_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::labeled(crate::i18n::Msg::Roles, &error));
                vec![]
            }
            Event::AutoModRuleCreated { rule, generation } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.automod_generation = m.automod_generation.max(generation);
                    m.automod_rules.push(rule.clone());
                }
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::RuleSaved).into());
                vec![]
            }
            Event::AutoModRuleUpdated { rule, generation } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.automod_generation = m.automod_generation.max(generation);
                    if let Some(existing) = m.automod_rules.iter_mut().find(|r| r.id == rule.id) {
                        *existing = rule.clone();
                    }
                }
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::RuleSaved).into());
                vec![]
            }
            Event::AutoModRuleDeleted {
                rule_id,
                generation,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.automod_generation = m.automod_generation.max(generation);
                    m.automod_rules.retain(|r| r.id != rule_id);
                }
                self.inbox.notice = Some(crate::i18n::t(crate::i18n::Msg::RuleDeleted).into());
                vec![]
            }
            Event::AutoModActionFailed {
                error,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.last_action_error = Some(error.clone());
                }
                self.inbox.notice = Some(crate::i18n::labeled(crate::i18n::Msg::AutoMod, &error));
                vec![]
            }
            Event::DataAccessRequestCreated {
                request,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.data_access_pending_categories = None;
                    m.data_access_error = None;
                    if !m.data_access_requests.iter().any(|r| r.id == request.id) {
                        m.data_access_requests.push(request.clone());
                    }
                }
                self.inbox.notice =
                    Some(crate::i18n::t(crate::i18n::Msg::DataRequestCreated).into());
                vec![]
            }
            Event::DataAccessRequests {
                requests,
                generation: _,
            } => {
                if let Some(m) = self.moderation.as_mut() {
                    m.data_access_requests = requests.clone();
                    m.data_access_error = None;
                }
                vec![]
            }
            Event::DataAccessRequestFailed { error, generation } => {
                if let Some(m) = self.moderation.as_mut() {
                    if generation == m.data_access_create_generation {
                        m.data_access_pending_categories = None;
                    }
                    m.data_access_error = Some(error.clone());
                }
                self.inbox.notice =
                    Some(crate::i18n::labeled(crate::i18n::Msg::DataAccess, &error));
                vec![]
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{AppState, Command};
    use bridge_net::{
        AutomodRule, DataAccessRequest, ModerationReport, ModerationReportChannel,
        ModerationReportEvidence, ModerationReportMessage, ModerationReportReporter, Role,
    };

    #[test]
    fn load_reports_starts_loading() {
        let mut s = AppState::default();
        let cmds = s.load_reports("s1");
        assert_eq!(cmds.len(), 1);
        let m = s.moderation.as_ref().unwrap();
        assert!(m.reports_loading);
        assert_eq!(m.reports_server_id, Some("s1".to_string()));
        assert!(
            matches!(&cmds[0], Command::Moderation(Cmd::LoadReports { server_id, .. }) if server_id == "s1")
        );
    }

    #[test]
    fn apply_reports_replaces_rows() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            reports: vec![],
            reports_loading: true,
            reports_error: None,
            reports_server_id: Some("s1".to_string()),
            roles: vec![],
            roles_error: None,
            automod_rules: vec![],
            automod_error: None,
            community_servers: vec![],
            community_error: None,
            portability: None,
            portability_error: None,
            portability_download: None,
            portability_download_error: None,
            portability_download_saved: None,
            server_portability_download: None,
            server_portability_download_error: None,
            server_portability_download_saved: None,
            data_access_requests: vec![],
            data_access_error: None,
            audit_log: vec![],
            audit_total: 0,
            audit_loading: false,
            audit_error: None,
            audit_report: None,
            bans: vec![],
            bans_loading: false,
            bans_error: None,
            last_action: None,
            last_action_error: None,
            selected_report_idx: None,
            current_generation: 1,
            generation_floor: 1,
            reports_generation: 1,
            roles_generation: 0,
            automod_generation: 0,
            editing_role_idx: None,
            editing_role_original: None,
            rule: None,
            ..Moderation::default()
        });
        let reports = ModerationReports {
            count: 1,
            reports: vec![ModerationReport {
                id: "r1".to_string(),
                message_id: "m1".to_string(),
                channel_id: "c1".to_string(),
                thread_id: None,
                reason: "spam".to_string(),
                detail: "repeated spam".to_string(),
                created_at: 7.0,
                channel: ModerationReportChannel {
                    id: "c1".to_string(),
                    name: Some("genel".to_string()),
                    available: true,
                },
                message: ModerationReportMessage {
                    display_name: "Ayşe".to_string(),
                    preview: "spam spam".to_string(),
                },
                evidence: ModerationReportEvidence {
                    state: "captured".to_string(),
                    author_name: Some("Ayşe".to_string()),
                    text: Some("as it was".to_string()),
                    truncated: false,
                    message_type: None,
                    file_name: None,
                },
                current_state: "edited".to_string(),
                reporter: ModerationReportReporter {
                    id: "u2".to_string(),
                    display_name: "Bob".to_string(),
                },
            }],
        };
        let _ = s.apply_moderation(Event::Reports {
            generation: 1,
            reports: Box::new(reports),
        });
        let m = s.moderation.as_ref().unwrap();
        assert!(!m.reports_loading);
        assert_eq!(m.reports.len(), 1);
        assert_eq!(m.reports[0].reason, "spam");
        assert_eq!(m.reports[0].author_name, "Ayşe");
        assert_eq!(m.reports[0].reporter_name, "Bob");
        // The moderator judges what was reported, not what it was changed into.
        let lines = m.reports[0].lines(Locale::En);
        assert_eq!(
            lines,
            [
                "Spam · #genel",
                "Ayşe: as it was",
                "Edited after it was reported — showing what was reported.",
                "Now: spam spam",
                "Report note: repeated spam",
                "Reported by: Bob",
            ]
        );
        let mut row = m.reports[0].clone();
        row.evidence.state = "scrubbed".into();
        assert!(row.lines(Locale::En)[1].contains("retention"));
        row.evidence.state = "captured".into();
        row.evidence.text = Some(" ".into());
        row.evidence.file_name = Some("a.png".into());
        row.evidence.truncated = true;
        assert_eq!(
            row.lines(Locale::En)[1],
            "Ayşe: Attachment: a.png (shortened)"
        );
        row.evidence.message_type = Some("e2ee".into());
        assert!(row.lines(Locale::En)[1].contains("Encrypted"));
        row.evidence.state = "not_captured".into();
        row.message_preview.clear();
        row.channel_available = false;
        row.in_thread = true;
        let lines = row.lines(Locale::En);
        assert_eq!(lines[0], "Spam · Channel no longer exists · Thread reply");
        assert_eq!(lines[1], "Ayşe: No message content");
    }

    #[test]
    fn resolve_report_rejects_invalid_resolution() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation::default());
        let cmds = s.resolve_report("s1", "r1", "bogus");
        assert!(cmds.is_empty());
        let m = s.moderation.as_ref().unwrap();
        assert!(m.last_action_error.is_some());
    }

    #[test]
    fn resolve_report_accepts_valid_resolution() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation::default());
        let cmds = s.resolve_report("s1", "r1", "resolved");
        assert_eq!(cmds.len(), 1);
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.last_action, Some(("rapor".into(), "r1".to_string())));
    }

    #[test]
    fn a_ban_or_its_end_reads_the_list_again() {
        let mut s = AppState::default();
        s.selected_server = Some("s1".into());
        let _ = s.load_bans("s1");
        s.moderation.as_mut().unwrap().last_action_error = Some("old".into());
        for (action, reads) in [("ban", 1), ("unban", 1), ("kick", 0), ("timeout", 0)] {
            let generation = s.moderation.as_ref().unwrap().current_generation;
            let commands = s.apply_moderation(Event::MemberActioned {
                action: action.into(),
                user_id: "u1".into(),
                generation,
            });
            assert_eq!(commands.len(), reads, "{action}");
        }
        assert_eq!(s.moderation.unwrap().last_action_error, None);
    }

    #[test]
    fn a_moderator_mutes_or_removes_somebody_in_the_call_they_are_in() {
        use crate::state::{NetEvent, VoicePhase, VoiceUi};
        let mut s = AppState::default();
        s.me = Some(
            serde_json::from_value(serde_json::json!({"_id": "u1", "username": "u1"})).unwrap(),
        );
        s.selected_server = Some("s1".into());
        assert!(s.voice_mute("u2", true).is_empty(), "not in a call");
        let channels =
            serde_json::json!([{"_id": "v1", "serverId": "s1", "name": "lobi", "type": "voice"}]);
        s.channels
            .insert("s1".into(), serde_json::from_value(channels).unwrap());
        s.voice = Some(VoiceUi {
            channel_id: "v1".into(),
            phase: VoicePhase::Connected,
            sent_frames: 0,
            peers: 1,
            received_rtp: 0,
            lost_rtp: 0,
        });
        assert!(
            !s.mutes_members() && !s.moves_members(),
            "nothing is offered without the permission"
        );
        s.social.permissions = Some(("s1".into(), 1 << 18));
        assert!(s.mutes_members() && !s.moves_members());
        let sent = s.voice_mute("u2", true);
        assert!(
            matches!(&sent[..], [Command::Moderation(Cmd::VoiceMute { server_id, channel_id, user_id, muted: true, .. })]
            if server_id == "s1" && channel_id == "v1" && user_id == "u2")
        );
        let sent = s.voice_remove("u2");
        assert!(
            matches!(&sent[..], [Command::Moderation(Cmd::VoiceRemove { channel_id, user_id, .. })]
            if channel_id == "v1" && user_id == "u2")
        );
        // What the room is told.
        let told = |muted, user: &str, channel: &str| NetEvent::VoiceServerMuted {
            channel_id: channel.into(),
            user_id: user.into(),
            muted,
        };
        s.apply(told(true, "u2", "v9"));
        assert!(s.voice_server_muted.is_empty(), "another call");
        s.apply(told(true, "u2", "v1"));
        assert!(s.voice_server_muted.contains("u2"));
        assert!(s.inbox.notice.is_none(), "only the one muted is told");
        s.apply(told(true, "u1", "v1"));
        assert_eq!(
            s.inbox.notice.as_deref(),
            Some(crate::i18n::t(crate::i18n::Msg::VoiceMutedByModerator))
        );
        s.apply(told(false, "u2", "v1"));
        assert!(!s.voice_server_muted.contains("u2"));
        s.selected_server = Some("s2".into());
        assert!(
            s.voice_mute("u2", false).is_empty(),
            "the call is in another community"
        );
    }

    #[test]
    fn moderation_action_commands() {
        let mut s = AppState::default();
        assert_eq!(s.timeout_member("s1", "u2", 300000).len(), 1);
        assert_eq!(s.kick_member("s1", "u2", "spam").len(), 1);
        assert_eq!(s.ban_member("s1", "u2", "spam").len(), 1);
        assert_eq!(s.unban_member("s1", "u2").len(), 1);
        assert_eq!(s.load_bans("s1").len(), 1);
        assert_eq!(s.create_role("s1", "Moderator", "#ff0000", 0x1).len(), 1);
        assert_eq!(s.update_role("s1", "r1", Some("Mod"), None, None).len(), 1);
        assert_eq!(s.delete_role("s1", "r1").len(), 1);
        assert_eq!(s.assign_role("s1", "u2", "r1").len(), 1);
        assert_eq!(s.remove_role("s1", "u2", "r1").len(), 1);
        assert_eq!(
            s.create_automod_rule("s1", "link_filter", serde_json::json!({}), true)
                .len(),
            1
        );
        assert_eq!(
            s.update_automod_rule("s1", "r1", serde_json::json!({}), true)
                .len(),
            1
        );
        assert_eq!(s.delete_automod_rule("s1", "r1").len(), 1);
        assert_eq!(s.create_data_access_request(vec!["test".into()]).len(), 1);
        assert_eq!(s.load_data_access_requests().len(), 1);
    }

    #[test]
    fn apply_role_events() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            ..Moderation::default()
        });
        let role = Role {
            id: "r1".to_string(),
            server_id: "s1".to_string(),
            name: "Moderator".to_string(),
            color: "#ff0000".to_string(),
            permissions: 0x1,
            position: 1,
            display_on_profile: true,
        };
        let _ = s.apply_moderation(Event::RoleCreated {
            role: role.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.roles.len(), 1);
        assert_eq!(m.roles[0].name, "Moderator");

        let updated = Role {
            id: "r1".to_string(),
            server_id: "s1".to_string(),
            name: "Mod".to_string(),
            color: "#00ff00".to_string(),
            permissions: 0x2,
            position: 2,
            display_on_profile: false,
        };
        let _ = s.apply_moderation(Event::RoleUpdated {
            role: updated.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.roles.len(), 1);
        assert_eq!(m.roles[0].name, "Mod");

        let _ = s.apply_moderation(Event::RoleDeleted {
            role_id: "r1".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.roles.len(), 0);
    }

    #[test]
    fn apply_roles_list_event_loads_roles() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles_generation: 1,
            ..Moderation::default()
        });
        let roles = vec![
            Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "Admin".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0xFFFF,
                position: 0,
                display_on_profile: true,
            },
            Role {
                id: "r2".to_string(),
                server_id: "s1".to_string(),
                name: "Member".to_string(),
                color: "#00ff00".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            },
        ];
        let _ = s.apply_moderation(Event::Roles {
            server_id: "s1".to_string(),
            roles: roles.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.roles.len(), 2);
        assert_eq!(m.roles[0].name, "Admin");
        assert_eq!(m.roles[1].name, "Member");
        assert!(m.roles_error.is_none());
    }

    #[test]
    fn apply_roles_failed_sets_error() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles_generation: 1,
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::RolesFailed {
            server_id: "s1".to_string(),
            error: "Forbidden".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.roles_error, Some("Forbidden".to_string()));
    }

    #[test]
    fn apply_role_action_failed_sets_error() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::RoleActionFailed {
            error: "Missing permission".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.last_action_error, Some("Missing permission".to_string()));
    }

    #[test]
    fn stale_roles_response_is_ignored() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 10,
            generation_floor: 1,
            roles_generation: 5,
            ..Moderation::default()
        });
        // Stale response (generation 3 < roles_generation 5) should be ignored
        let roles = vec![Role {
            id: "r1".to_string(),
            server_id: "s1".to_string(),
            name: "Stale".to_string(),
            color: "#000000".to_string(),
            permissions: 0,
            position: 0,
            display_on_profile: false,
        }];
        let _ = s.apply_moderation(Event::Roles {
            server_id: "s1".to_string(),
            roles,
            generation: 3,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.roles.len(), 0);
    }

    #[test]
    fn apply_automod_events() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            ..Moderation::default()
        });
        let rule = AutomodRule {
            id: "a1".to_string(),
            server_id: "s1".to_string(),
            rule_type: "link_filter".to_string(),
            enabled: true,
            config: serde_json::json!({}),
            created_by: "u1".to_string(),
            updated_at: 1000,
        };
        let _ = s.apply_moderation(Event::AutoModRuleCreated {
            rule: rule.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.automod_rules.len(), 1);

        let _ = s.apply_moderation(Event::AutoModRuleDeleted {
            rule_id: "a1".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.automod_rules.len(), 0);
    }

    #[test]
    fn apply_automod_list_event_loads_rules() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            automod_generation: 1,
            ..Moderation::default()
        });
        let rules = vec![
            AutomodRule {
                id: "a1".to_string(),
                server_id: "s1".to_string(),
                rule_type: "keyword_filter".to_string(),
                enabled: true,
                config: serde_json::json!({"keywords": ["spam", "scam"]}),
                created_by: "u1".to_string(),
                updated_at: 1000,
            },
            AutomodRule {
                id: "a2".to_string(),
                server_id: "s1".to_string(),
                rule_type: "link_filter".to_string(),
                enabled: false,
                config: serde_json::json!({}),
                created_by: "u1".to_string(),
                updated_at: 2000,
            },
        ];
        let _ = s.apply_moderation(Event::AutoMod {
            server_id: "s1".to_string(),
            rules: rules.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.automod_rules.len(), 2);
        assert_eq!(m.automod_rules[0].rule_type, "keyword_filter");
        assert_eq!(m.automod_rules[1].rule_type, "link_filter");
        assert!(m.automod_error.is_none());
    }

    #[test]
    fn apply_automod_failed_sets_error() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            automod_generation: 1,
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::AutoModFailed {
            server_id: "s1".to_string(),
            error: "Forbidden".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.automod_error, Some("Forbidden".to_string()));
    }

    #[test]
    fn apply_automod_rule_updated() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            automod_generation: 1,
            ..Moderation::default()
        });
        let rule = AutomodRule {
            id: "a1".to_string(),
            server_id: "s1".to_string(),
            rule_type: "keyword_filter".to_string(),
            enabled: true,
            config: serde_json::json!({"keywords": ["spam"]}),
            created_by: "u1".to_string(),
            updated_at: 1000,
        };
        let _ = s.apply_moderation(Event::AutoModRuleCreated {
            rule: rule.clone(),
            generation: 1,
        });

        let updated = AutomodRule {
            id: "a1".to_string(),
            server_id: "s1".to_string(),
            rule_type: "keyword_filter".to_string(),
            enabled: false,
            config: serde_json::json!({"keywords": ["spam", "scam"]}),
            created_by: "u1".to_string(),
            updated_at: 2000,
        };
        let _ = s.apply_moderation(Event::AutoModRuleUpdated {
            rule: updated.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.automod_rules.len(), 1);
        assert!(!m.automod_rules[0].enabled);
        assert_eq!(
            m.automod_rules[0].config["keywords"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn apply_automod_action_failed_sets_error() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::AutoModActionFailed {
            error: "Missing permission".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.last_action_error, Some("Missing permission".to_string()));
    }

    #[test]
    fn stale_automod_response_is_ignored() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 10,
            generation_floor: 1,
            automod_generation: 5,
            ..Moderation::default()
        });
        // Stale response (generation 3 < automod_generation 5) should be ignored
        let rules = vec![AutomodRule {
            id: "a1".to_string(),
            server_id: "s1".to_string(),
            rule_type: "stale".to_string(),
            enabled: true,
            config: serde_json::json!({}),
            created_by: "u1".to_string(),
            updated_at: 1000,
        }];
        let _ = s.apply_moderation(Event::AutoMod {
            server_id: "s1".to_string(),
            rules,
            generation: 3,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.automod_rules.len(), 0);
    }

    #[test]
    fn apply_data_access_request_events() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            data_access_generation: 1,
            data_access_create_generation: 1,
            ..Moderation::default()
        });
        let request = DataAccessRequest {
            id: "d1".to_string(),
            categories: vec!["client_error_metadata".into()],
            status: "pending".to_string(),
            resolution: None,
            created_at: 1000,
            due_at: 2000,
            closed_at: None,
        };
        let _ = s.apply_moderation(Event::DataAccessRequestCreated {
            request: request.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.data_access_requests.len(), 1);

        let _ = s.apply_moderation(Event::DataAccessRequests {
            requests: vec![request.clone()],
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.data_access_requests.len(), 1);
    }

    #[test]
    fn load_community_produces_command() {
        let mut s = AppState::default();
        assert_eq!(s.load_community().len(), 1);
    }

    #[test]
    fn apply_community_event_loads_servers() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            community_generation: 1,
            community_loading: true,
            ..Moderation::default()
        });
        let servers = vec![
            DiscoverServer {
                id: "s1".to_string(),
                name: "Community One".to_string(),
                icon: Some("icon1.png".to_string()),
                icon_url: Some("https://example.com/icon1.png".to_string()),
                banner_url: None,
                description: Some("A great community".to_string()),
                tags: vec!["gaming".to_string(), "rust".to_string()],
                category: Some("Technology".to_string()),
                member_count: 1500,
                featured: true,
            },
            DiscoverServer {
                id: "s2".to_string(),
                name: "Community Two".to_string(),
                icon: None,
                icon_url: None,
                banner_url: Some("https://example.com/banner2.png".to_string()),
                description: Some("Another community".to_string()),
                tags: vec!["music".to_string()],
                category: Some("Entertainment".to_string()),
                member_count: 800,
                featured: false,
            },
        ];
        let _ = s.apply_moderation(Event::Community {
            servers: servers.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.community_servers.len(), 2);
        assert_eq!(m.community_servers[0].name, "Community One");
        assert_eq!(m.community_servers[1].name, "Community Two");
        assert_eq!(m.community_servers[0].member_count, 1500);
        assert!(m.community_servers[0].featured);
        assert!(!m.community_servers[1].featured);
        assert!(m.community_error.is_none());
    }

    #[test]
    fn apply_community_failed_sets_error() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            community_generation: 1,
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::CommunityFailed {
            error: "Service unavailable".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.community_error, Some("Service unavailable".to_string()));
    }

    #[test]
    fn apply_community_joined() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            community_join_generation: 1,
            community_join_pending: Some("s1".into()),
            community_error: Some("old error".into()),
            ..Moderation::default()
        });
        let cmds = s.apply_moderation(Event::CommunityJoined {
            server_id: "s1".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert!(m.community_error.is_none());
        assert!(m.community_join_pending.is_none());
        assert_eq!(m.community_joined_ids, vec!["s1".to_string()]);
        // Triggers guild list reload and discover refresh.
        assert!(!cmds.is_empty());
        assert!(
            cmds.iter()
                .any(|c| matches!(c, Command::Moderation(Cmd::LoadCommunity { .. })))
        );
    }

    #[test]
    fn apply_community_join_failed() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            community_join_generation: 1,
            community_join_pending: Some("s1".into()),
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::CommunityJoinFailed {
            server_id: "s1".to_string(),
            error: "Server full".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.community_error, Some("s1: Server full".to_string()));
        assert!(m.community_join_pending.is_none());
    }

    #[test]
    fn stale_community_response_is_ignored() {
        // Community doesn't have a dedicated generation field, but global
        // generation floor/ceiling check still applies
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 10,
            generation_floor: 11, // floor > current
            ..Moderation::default()
        });
        let servers = vec![DiscoverServer {
            id: "s1".to_string(),
            name: "Stale".to_string(),
            icon: None,
            icon_url: None,
            banner_url: None,
            description: None,
            tags: vec![],
            category: None,
            member_count: 0,
            featured: false,
        }];
        // Generation 5 < floor 11 should be ignored
        let _ = s.apply_moderation(Event::Community {
            servers,
            generation: 5,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.community_servers.len(), 0);
    }

    #[test]
    fn join_community_server_produces_command() {
        let mut s = AppState::default();
        assert_eq!(s.join_community_server("s1").len(), 1);
    }

    #[test]
    fn load_portability_produces_command() {
        let mut s = AppState::default();
        assert_eq!(s.load_portability().len(), 1);
    }

    #[test]
    fn apply_portability_stores_export() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            portability: None,
            portability_error: None,
            current_generation: 1,
            generation_floor: 1,
            portability_generation: 1,
            ..Moderation::default()
        });
        let export = PortabilityExport {
            format: "bridge-personal-export".to_string(),
            version: 1,
            generated_at: "2026-12-19T00:00:00.000Z".to_string(),
            user_id: "u1".to_string(),
            username: "testuser".to_string(),
            email: Some("test@example.com".to_string()),
            servers: vec!["s1".to_string(), "s2".to_string()],
            channels: vec!["c1".to_string(), "c2".to_string()],
            messages_count: 1500,
            withheld: vec!["pii".to_string()],
        };
        let _ = s.apply_moderation(Event::Portability {
            export: export.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert!(m.portability.is_some());
        let stored = m.portability.as_ref().unwrap();
        assert_eq!(stored.format, "bridge-personal-export");
        assert_eq!(stored.version, 1);
        assert_eq!(stored.generated_at, "2026-12-19T00:00:00.000Z");
        assert_eq!(stored.user_id, "u1");
        assert_eq!(stored.username, "testuser");
        assert_eq!(stored.messages_count, 1500);
        assert_eq!(stored.servers.len(), 2);
        assert_eq!(stored.channels.len(), 2);
        assert!(m.portability_error.is_none());
    }

    #[test]
    fn apply_portability_failed_sets_error() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            portability: None,
            portability_error: None,
            current_generation: 1,
            generation_floor: 1,
            portability_generation: 1,
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::PortabilityFailed {
            error: "Export not ready".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.portability_error, Some("Export not ready".to_string()));
        assert!(m.portability.is_none());
    }

    #[test]
    fn apply_data_access_request_created_adds_request() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            data_access_create_generation: 1,
            ..Moderation::default()
        });
        let request = DataAccessRequest {
            id: "d1".to_string(),
            categories: vec!["messages".into(), "servers".into()],
            status: "pending".to_string(),
            resolution: None,
            created_at: 1000,
            due_at: 2000,
            closed_at: None,
        };
        let _ = s.apply_moderation(Event::DataAccessRequestCreated {
            request: request.clone(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.data_access_requests.len(), 1);
        assert_eq!(m.data_access_requests[0].id, "d1");
        assert_eq!(m.data_access_requests[0].categories.len(), 2);
    }

    #[test]
    fn apply_data_access_requests_replaces_list() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            data_access_requests: vec![DataAccessRequest {
                id: "old".to_string(),
                categories: vec!["old".into()],
                status: "completed".to_string(),
                resolution: Some("done".into()),
                created_at: 0,
                due_at: 0,
                closed_at: Some(100),
            }],
            data_access_error: Some("old error".into()),
            data_access_generation: 1,
            ..Moderation::default()
        });
        let request = DataAccessRequest {
            id: "d1".to_string(),
            categories: vec!["messages".into()],
            status: "pending".to_string(),
            resolution: None,
            created_at: 1000,
            due_at: 2000,
            closed_at: None,
        };
        let _ = s.apply_moderation(Event::DataAccessRequests {
            requests: vec![request.clone()],
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.data_access_requests.len(), 1);
        assert_eq!(m.data_access_requests[0].id, "d1");
        assert!(m.data_access_error.is_none());
    }

    #[test]
    fn apply_data_access_request_failed_sets_error() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            data_access_create_generation: 1,
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::DataAccessRequestFailed {
            error: "Rate limited".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.data_access_error, Some("Rate limited".to_string()));
    }

    #[test]
    fn portability_below_generation_floor_is_rejected() {
        // Test that the global generation floor/ceiling check works for portability
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 10,
            generation_floor: 11, // floor > current generation
            ..Moderation::default()
        });
        let export = PortabilityExport {
            format: "bridge-personal-export".to_string(),
            version: 1,
            generated_at: "2026-12-19T00:00:00.000Z".to_string(),
            user_id: "u1".to_string(),
            username: "testuser".to_string(),
            email: None,
            servers: vec![],
            channels: vec![],
            messages_count: 0,
            withheld: vec![],
        };
        // Generation 5 < floor 11 should be ignored
        let _ = s.apply_moderation(Event::Portability {
            export,
            generation: 5,
        });
        let m = s.moderation.as_ref().unwrap();
        assert!(m.portability.is_none());
    }
    #[test]
    fn stale_scope_and_repeated_report_responses_are_ignored() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            generation_floor: 10,
            current_generation: 13,
            reports_generation: 12,
            reports_loading: true,
            ..Moderation::default()
        });
        s.apply_moderation(Event::ReportsFailed {
            generation: 9,
            error: "old scope".into(),
        });
        s.apply_moderation(Event::ReportsFailed {
            generation: 11,
            error: "old request".into(),
        });
        assert!(s.moderation.as_ref().unwrap().reports_loading);
        assert!(s.moderation.as_ref().unwrap().reports_error.is_none());
        // An independent later request does not invalidate the current reports request.
        s.apply_moderation(Event::ReportsFailed {
            generation: 12,
            error: "current".into(),
        });
        assert_eq!(
            s.moderation.as_ref().unwrap().reports_error.as_deref(),
            Some("current")
        );
    }

    #[test]
    fn role_edit_start_sets_editing_state() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "TestRole".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        // Start editing role at index 0
        let cmds = s.start_role_edit(0);
        assert!(cmds.is_empty()); // No backend command, just state change
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.editing_role_idx, Some(0));
        assert!(m.editing_role_original.is_some());
        assert_eq!(m.editing_role_original.as_ref().unwrap().name, "TestRole");
    }

    #[test]
    fn role_edit_cancel_restores_original() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "OriginalName".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        // Start editing
        s.start_role_edit(0);
        // Simulate form changes (not persisted yet)
        // Cancel edit
        let cmds = s.cancel_role_edit();
        assert!(cmds.is_empty());
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.editing_role_idx, None);
        assert!(m.editing_role_original.is_none());
        // Original role should be unchanged
        assert_eq!(m.roles[0].name, "OriginalName");
    }

    #[test]
    fn role_edit_save_validates_color() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "TestRole".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        s.start_role_edit(0);
        // Try to save with invalid color
        let cmds = s.save_role_edit("s1", "NewName", "invalid-color", 1);
        assert!(cmds.is_empty());
        let m = s.moderation.as_ref().unwrap();
        assert!(m.roles_error.is_some());
        assert_eq!(
            m.roles_error.as_deref(),
            Some(crate::i18n::t(crate::i18n::Msg::RoleColorInvalid))
        );
        // What was written stays, to be corrected.
        assert_eq!(m.editing_role_idx, Some(0));
    }

    #[test]
    fn role_edit_save_validates_permissions() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "TestRole".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        s.start_role_edit(0);
        // Try to save with invalid permissions (exceeds u32)
        let cmds = s.save_role_edit("s1", "NewName", "#00ff00", 5000000000);
        assert!(cmds.is_empty());
        let m = s.moderation.as_ref().unwrap();
        assert!(m.roles_error.is_some());
        assert_eq!(
            m.roles_error.as_deref(),
            Some(crate::i18n::t(crate::i18n::Msg::RolePermissionsInvalid))
        );
        // What was written stays, to be corrected.
        assert_eq!(m.editing_role_idx, Some(0));
    }

    #[test]
    fn role_edit_save_valid_inputs_emits_update_command() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "TestRole".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        s.start_role_edit(0);
        // Save with valid inputs
        let cmds = s.save_role_edit("s1", "NewName", "#00ff00", 2);
        assert_eq!(cmds.len(), 1);
        assert!(
            matches!(&cmds[0], Command::Moderation(Cmd::UpdateRole { server_id, role_id, name, color, permissions, generation }) if server_id == "s1" && role_id == "r1" && *name == Some("NewName".to_string()) && *color == Some("#00ff00".to_string()) && *permissions == Some(2) && *generation > 1)
        );
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.editing_role_idx, None);
        assert!(m.editing_role_original.is_none());
    }

    #[test]
    fn role_edit_preserves_input_on_validation_failure() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "TestRole".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        s.start_role_edit(0);
        // Try to save with invalid color - editing state cleared but we can check error
        let cmds = s.save_role_edit("s1", "NewName", "not-a-color", 1);
        assert!(cmds.is_empty());
        let m = s.moderation.as_ref().unwrap();
        assert!(m.roles_error.is_some());
        // Original role data preserved in state
        assert_eq!(m.roles[0].name, "TestRole");
        assert_eq!(m.roles[0].color, "#ff0000");
    }

    #[test]
    fn role_assignment_removal_checks_boolean_result() {
        let mut s = AppState::default();
        // Test that assign_role/remove_role properly check boolean return
        // This is tested at backend level - here we just verify the command structure
        let cmds = s.assign_role("s1", "u1", "r1");
        assert_eq!(cmds.len(), 1);
        assert!(
            matches!(&cmds[0], Command::Moderation(Cmd::AssignRole { server_id, user_id, role_id, generation }) if server_id == "s1" && user_id == "u1" && role_id == "r1" && *generation > 0)
        );

        let cmds = s.remove_role("s1", "u1", "r1");
        assert_eq!(cmds.len(), 1);
        assert!(
            matches!(&cmds[0], Command::Moderation(Cmd::RemoveRole { server_id, user_id, role_id, generation }) if server_id == "s1" && user_id == "u1" && role_id == "r1" && *generation > 0)
        );
    }

    #[test]
    fn role_edit_rejects_invalid_permissions_bitmask() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "TestRole".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        s.start_role_edit(0);
        // Try to save with invalid permissions (too large for u32)
        let cmds = s.save_role_edit("s1", "NewName", "#00ff00", 5000000000);
        assert!(cmds.is_empty());
        let m = s.moderation.as_ref().unwrap();
        assert!(m.roles_error.is_some());
        // Original role data preserved
        assert_eq!(m.roles[0].name, "TestRole");
        assert_eq!(m.roles[0].permissions, 0x1);
    }

    #[test]
    fn role_edit_rejects_invalid_color_format() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "TestRole".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        s.start_role_edit(0);
        // Try to save with invalid color (not hex)
        let cmds = s.save_role_edit("s1", "NewName", "not-a-color", 1);
        assert!(cmds.is_empty());
        let m = s.moderation.as_ref().unwrap();
        assert!(m.roles_error.is_some());
        // Original role data preserved
        assert_eq!(m.roles[0].name, "TestRole");
        assert_eq!(m.roles[0].color, "#ff0000");
    }

    #[test]
    fn role_edit_valid_color_formats_accepted() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "TestRole".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        s.start_role_edit(0);
        // Test #RGB format
        let cmds = s.save_role_edit("s1", "NewName", "#abc", 1);
        assert_eq!(cmds.len(), 1);
        // Reset
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            roles: vec![Role {
                id: "r1".to_string(),
                server_id: "s1".to_string(),
                name: "TestRole".to_string(),
                color: "#ff0000".to_string(),
                permissions: 0x1,
                position: 1,
                display_on_profile: false,
            }],
            ..Moderation::default()
        });
        s.start_role_edit(0);
        // Test #RRGGBB format
        let cmds = s.save_role_edit("s1", "NewName", "#aabbcc", 1);
        assert_eq!(cmds.len(), 1);
    }

    #[test]
    fn member_actioned_event_sets_last_action() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            last_action_error: Some("Previous error".to_string()),
            ..Moderation::default()
        });
        // Member actioned event sets last_action
        let _ = s.apply_moderation(Event::MemberActioned {
            action: "assign_role".to_string(),
            user_id: "u1".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(
            m.last_action,
            Some(("assign_role".to_string(), "u1".to_string()))
        );
    }

    #[test]
    fn member_action_failed_event_sets_error() {
        let mut s = AppState::default();
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::MemberActionFailed {
            action: "assign_role".to_string(),
            error: "Hierarchy too low".to_string(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.last_action_error, Some("Hierarchy too low".to_string()));
    }

    fn test_user(id: &str) -> bridge_net::User {
        serde_json::from_value(serde_json::json!({ "_id": id, "username": "alice" })).unwrap()
    }

    fn valid_export_bytes(user_id: &str) -> Vec<u8> {
        serde_json::json!({
            "format": "bridge-personal-export",
            "version": 1,
            "generatedAt": "2026-12-19T00:00:00.000Z",
            "userId": user_id,
            "profile": { "username": "alice", "email": "a@example.com" },
            "data": { "messages": [{ "id": "m1" }], "ownedServers": ["s1"], "channels": ["c1"] },
            "notes": { "withheld": ["email"] }
        })
        .to_string()
        .into_bytes()
    }

    fn structure_for(server_id: &str) -> Vec<u8> {
        serde_json::json!({
            "format": "bridge-portable-community-structure",
            "version": 1,
            "community": { "sourceServerId": server_id, "name": "Test" },
            "categories": [],
            "roles": [],
            "channels": [],
            "integrity": {},
            "portability": {}
        })
        .to_string()
        .into_bytes()
    }

    fn test_dir(tag: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("bridge-g7-export-{tag}-{}", next_generation()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitize_export_filename_blocks_traversal_and_unsafe_names() {
        assert_eq!(
            sanitize_export_filename("bridge-personal-export-2026-12-19.json", "fallback.json"),
            "bridge-personal-export-2026-12-19.json"
        );
        for bad in [
            "../../evil.json",
            "..\\..\\evil.json",
            "C:\\Windows\\system32\\x.json",
            "..",
            ".",
            "",
            "   ",
            "CON",
            "nul.json",
            "a/b/c.json",
            "evil\u{202e}json.json",
            "export.json.exe",
        ] {
            let safe = sanitize_export_filename(bad, "fallback.json");
            let p = std::path::Path::new(&safe);
            assert_eq!(p.components().count(), 1, "bad input {bad:?} -> {safe:?}");
            assert!(
                matches!(p.components().next(), Some(std::path::Component::Normal(_))),
                "bad input {bad:?} -> {safe:?}"
            );
            assert!(safe.ends_with(".json"), "bad input {bad:?} -> {safe:?}");
            assert!(
                safe.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
            );
            assert!(!safe.contains(".."));
        }
        assert_eq!(
            sanitize_export_filename("../../evil.json", "fallback.json"),
            "evil.json"
        );
        assert_eq!(
            sanitize_export_filename("CON", "fallback.json"),
            "fallback.json"
        );
    }

    #[test]
    fn write_new_export_file_rejects_non_component_names() {
        let dir = test_dir("unsafe");
        for bad in ["../x.json", "a/b.json", "..", "", "C:\\x.json"] {
            assert!(write_new_export_file(&dir, bad, b"x").is_err());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_export_never_overwrites_existing_file() {
        let dir = test_dir("nooverwrite");
        let mut m = Moderation {
            portability_download: Some((b"first".to_vec(), "bridge-personal-export.json".into())),
            ..Moderation::default()
        };
        let p1 = save_pending_export(&mut m, ExportSlot::Personal, &dir).unwrap();
        assert_eq!(p1.parent(), Some(dir.as_path()));
        assert_eq!(std::fs::read(&p1).unwrap(), b"first");
        assert!(m.portability_download.is_none());
        assert!(m.portability_download_error.is_none());
        assert!(m.portability_download_saved.is_some());

        m.portability_download = Some((b"second".to_vec(), "bridge-personal-export.json".into()));
        let p2 = save_pending_export(&mut m, ExportSlot::Personal, &dir).unwrap();
        assert_ne!(p1, p2);
        assert_eq!(p1.file_name().unwrap(), "bridge-personal-export.json");
        assert_eq!(p2.file_name().unwrap(), "bridge-personal-export-1.json");
        assert_eq!(std::fs::read(&p1).unwrap(), b"first");
        assert_eq!(std::fs::read(&p2).unwrap(), b"second");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_failure_keeps_downloaded_data_for_retry() {
        let dir = test_dir("fail");
        let blocker = dir.join("not-a-dir");
        std::fs::write(&blocker, b"file").unwrap();
        let mut m = Moderation {
            server_portability_download: Some((
                b"payload".to_vec(),
                "bridge-server-export-s1.json".into(),
            )),
            ..Moderation::default()
        };
        assert!(save_pending_export(&mut m, ExportSlot::Server, &blocker).is_err());
        assert_eq!(
            m.server_portability_download.as_ref().unwrap().0.as_slice(),
            b"payload"
        );
        assert!(m.server_portability_download_error.is_some());
        assert!(m.server_portability_download_saved.is_none());
        // Retry against a writable directory succeeds without re-downloading.
        let out = save_pending_export(&mut m, ExportSlot::Server, &dir).unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), b"payload");
        assert!(m.server_portability_download.is_none());
        assert!(m.server_portability_download_error.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn personal_download_rejects_foreign_account_and_invalid_format() {
        let mut s = AppState::default();
        s.me = Some(test_user("u1"));
        s.moderation = Some(Moderation {
            current_generation: 1,
            generation_floor: 1,
            portability_download_generation: 1,
            ..Moderation::default()
        });
        // Export belonging to another account is rejected.
        let _ = s.apply_moderation(Event::PortabilityDownloaded {
            data: valid_export_bytes("u2"),
            filename: "bridge-personal-export.json".into(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert!(m.portability_download.is_none());
        assert!(m.portability_download_error.is_some());

        // Invalid format/schema is rejected even for the matching account.
        for invalid in [
            br#"{"format":"other","version":1}"#.to_vec(),
            br#"{"format":"bridge-personal-export","version":2,"generatedAt":"2026-12-19T00:00:00.000Z","userId":"u1","profile":{"username":"alice"},"data":{}}"#.to_vec(),
            b"not json".to_vec(),
        ] {
            let _ = s.apply_moderation(Event::PortabilityDownloaded {
                data: invalid,
                filename: "bridge-personal-export.json".into(),
                generation: 1,
            });
            assert!(s.moderation.as_ref().unwrap().portability_download.is_none());
        }

        // Valid export for the signed-in account is accepted.
        let good = valid_export_bytes("u1");
        let _ = s.apply_moderation(Event::PortabilityDownloaded {
            data: good.clone(),
            filename: "bridge-personal-export.json".into(),
            generation: 1,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(m.portability_download.as_ref().unwrap().0, good);
        assert!(m.portability_download_error.is_none());
    }

    #[test]
    fn overlapping_server_export_responses_are_request_and_server_isolated() {
        let mut s = AppState::default();
        s.me = Some(test_user("u1"));
        let c1 = s.download_server_portability("s1");
        let c2 = s.download_server_portability("s2");
        let gen1 = match &c1[0] {
            Command::Moderation(Cmd::DownloadServerPortability { generation, .. }) => *generation,
            _ => panic!("expected DownloadServerPortability"),
        };
        let gen2 = match &c2[0] {
            Command::Moderation(Cmd::DownloadServerPortability { generation, .. }) => *generation,
            _ => panic!("expected DownloadServerPortability"),
        };
        assert!(gen2 > gen1);
        // Stale response from the first request is ignored even though it matches s1.
        let _ = s.apply_moderation(Event::ServerPortabilityDownloaded {
            server_id: "s1".into(),
            data: structure_for("s1"),
            filename: "a.json".into(),
            generation: gen1,
        });
        assert!(
            s.moderation
                .as_ref()
                .unwrap()
                .server_portability_download
                .is_none()
        );
        // A response for s2 carrying s1's structure is rejected (source mismatch).
        let _ = s.apply_moderation(Event::ServerPortabilityDownloaded {
            server_id: "s2".into(),
            data: structure_for("s1"),
            filename: "a.json".into(),
            generation: gen2,
        });
        let m = s.moderation.as_ref().unwrap();
        assert!(m.server_portability_download.is_none());
        assert!(m.server_portability_download_error.is_some());
        // Matching response for s2 is accepted.
        let _ = s.apply_moderation(Event::ServerPortabilityDownloaded {
            server_id: "s2".into(),
            data: structure_for("s2"),
            filename: "bridge-server-export-s2.json".into(),
            generation: gen2,
        });
        let m = s.moderation.as_ref().unwrap();
        assert_eq!(
            m.server_portability_download.as_ref().unwrap().0,
            structure_for("s2")
        );
        assert!(m.server_portability_download_error.is_none());
    }

    #[test]
    fn moderation_events_drop_when_account_changes_without_scope_reset() {
        let mut s = AppState::default();
        s.me = Some(test_user("u1"));
        s.moderation = Some(Moderation {
            current_generation: 5,
            generation_floor: 1,
            community_generation: 5,
            ..Moderation::default()
        });
        let _ = s.apply_moderation(Event::Community {
            servers: vec![],
            generation: 5,
        });
        assert_eq!(
            s.moderation.as_ref().unwrap().account_id.as_deref(),
            Some("u1")
        );
        // Simulate an account switch without invalidating the moderation scope.
        s.me = Some(test_user("u2"));
        let _ = s.apply_moderation(Event::CommunityFailed {
            error: "leak".into(),
            generation: 5,
        });
        assert!(s.moderation.as_ref().unwrap().community_error.is_none());
    }

    #[test]
    fn step_up_required_raises_prompt_and_retries_after_grant() {
        let mut s = AppState::default();
        s.me = Some(test_user("u1"));
        let cmds = s.download_portability();
        let request_generation = match &cmds[0] {
            Command::Moderation(Cmd::DownloadPortability { generation }) => *generation,
            _ => panic!("expected DownloadPortability"),
        };
        let _ = s.apply_moderation(Event::StepUpRequired {
            action: "account.export".into(),
            scope: "sensitive-export".into(),
            generation: request_generation,
        });
        let prompt = s
            .moderation
            .as_ref()
            .unwrap()
            .step_up_prompt
            .clone()
            .unwrap();
        assert_eq!(prompt.action, "account.export");
        assert_eq!(prompt.scope, "sensitive-export");
        assert_eq!(prompt.retry, Some(StepUpRetry::DownloadPersonal));
        assert!(!prompt.busy);

        // Empty password is rejected locally without emitting a command.
        assert!(s.submit_step_up("").is_empty());
        assert!(
            s.moderation
                .as_ref()
                .unwrap()
                .step_up_prompt
                .as_ref()
                .unwrap()
                .error
                .is_some()
        );

        let cmds = s.submit_step_up("correct horse battery staple");
        let (pwd, scope, sug) = match &cmds[0] {
            Command::Moderation(Cmd::SubmitStepUp {
                password,
                scope,
                generation,
                code: false,
            }) => (password.clone(), scope.clone(), *generation),
            _ => panic!("expected SubmitStepUp"),
        };
        assert_eq!(pwd, "correct horse battery staple");
        assert_eq!(scope, "sensitive-export");
        assert!(
            s.moderation
                .as_ref()
                .unwrap()
                .step_up_prompt
                .as_ref()
                .unwrap()
                .busy
        );

        // Grant for a different scope does not dismiss or retry.
        let _ = s.apply_moderation(Event::StepUpGranted {
            scope: "account-security".into(),
            generation: sug,
        });
        assert!(s.moderation.as_ref().unwrap().step_up_prompt.is_some());

        // Matching grant dismisses the prompt and retries the original download.
        let cmds = s.apply_moderation(Event::StepUpGranted {
            scope: "sensitive-export".into(),
            generation: sug,
        });
        assert!(
            cmds.iter()
                .any(|c| matches!(c, Command::Moderation(Cmd::DownloadPortability { .. })))
        );
        assert!(s.moderation.as_ref().unwrap().step_up_prompt.is_none());
    }

    #[test]
    fn step_up_failed_reports_error_and_allows_retry() {
        let mut s = AppState::default();
        s.me = Some(test_user("u1"));
        let cmds = s.load_portability();
        let request_generation = match &cmds[0] {
            Command::Moderation(Cmd::LoadPortability { generation }) => *generation,
            _ => panic!("expected LoadPortability"),
        };
        let _ = s.apply_moderation(Event::StepUpRequired {
            action: "account.export".into(),
            scope: "sensitive-export".into(),
            generation: request_generation,
        });
        assert_eq!(
            s.moderation
                .as_ref()
                .unwrap()
                .step_up_prompt
                .as_ref()
                .unwrap()
                .retry,
            Some(StepUpRetry::PortabilitySummary)
        );
        let cmds = s.submit_step_up("wrong password");
        let sug = match &cmds[0] {
            Command::Moderation(Cmd::SubmitStepUp { generation, .. }) => *generation,
            _ => panic!("expected SubmitStepUp"),
        };
        let _ = s.apply_moderation(Event::StepUpFailed {
            error: "bad password".into(),
            generation: sug,
        });
        let prompt = s
            .moderation
            .as_ref()
            .unwrap()
            .step_up_prompt
            .clone()
            .unwrap();
        assert!(!prompt.busy);
        assert_eq!(prompt.error.as_deref(), Some("bad password"));
        // User can cancel the prompt; password is never stored in reducer state.
        s.cancel_step_up();
        assert!(s.moderation.as_ref().unwrap().step_up_prompt.is_none());
    }

    #[test]
    fn join_community_is_pending_until_settled_and_not_duplicated() {
        let mut s = AppState::default();
        let cmds = s.join_community_server("s1");
        assert_eq!(cmds.len(), 1);
        assert_eq!(
            s.moderation
                .as_ref()
                .unwrap()
                .community_join_pending
                .as_deref(),
            Some("s1")
        );
        // A second join while one is in flight emits no command.
        assert!(s.join_community_server("s2").is_empty());
        let request_generation = match &cmds[0] {
            Command::Moderation(Cmd::JoinCommunityServer { generation, .. }) => *generation,
            _ => panic!("expected JoinCommunityServer"),
        };
        let _ = s.apply_moderation(Event::CommunityJoined {
            server_id: "s1".into(),
            generation: request_generation,
        });
        assert!(
            s.moderation
                .as_ref()
                .unwrap()
                .community_joined_ids
                .iter()
                .any(|i| i == "s1")
        );
        assert!(s.join_community_server("s1").is_empty());
        assert_eq!(s.join_community_server("s2").len(), 1);
    }
}
