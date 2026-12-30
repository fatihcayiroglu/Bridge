//! The marketplace: looking around, what is installed, and installing after what a package asks for
//! was shown. The backend checks the signature before anything is written down or used.

use bridge_net::{
    ApiError, InstalledPackage, Package, PackageConsent, PackageDetail, PackageKind, PackagePage,
    PackageQuery,
};

use super::{Cmd, Listing, MANAGE_SERVER, s};
use crate::appearance::Look;
use crate::i18n::{self, Msg, t, tf};
use crate::state::{AppState, Command, ConnState, Panel};

const RETRY_MS: i64 = 30_000;
pub const REPORT_REASONS: [(&str, Msg); 6] = [
    ("malicious", Msg::MktReasonMalicious),
    ("broken", Msg::MktReasonBroken),
    ("copied", Msg::MktReasonCopied),
    ("offensive", Msg::MktReasonOffensive),
    ("misleading", Msg::MktReasonMisleading),
    ("other", Msg::MktReasonOther),
];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PackageView {
    #[default]
    Themes,
    Plugins,
    Games,
    Templates,
    Installed,
}

impl PackageView {
    pub const ALL: [(PackageView, &'static str, Msg); 5] = [
        (Self::Themes, "theme", Msg::MktKindTheme),
        (Self::Plugins, "plugin", Msg::MktKindPlugin),
        (Self::Games, "game", Msg::MktKindGame),
        (Self::Templates, "template", Msg::MktKindTemplate),
        (Self::Installed, "", Msg::MktMine),
    ];

    fn kind(self) -> &'static str {
        Self::ALL[self as usize].1
    }
}

/// What the panel shows.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Shelf {
    pub kinds: Vec<PackageKind>,
    pub page: PackagePage,
    /// Of this account and of the open community.
    pub installs: Vec<InstalledPackage>,
}

/// Whether the file is the one its publisher signed.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Integrity {
    Whole,
    Changed,
    /// The file could not be had.
    #[default]
    Unknown,
}

/// What there is to see of a package, out of the file that was signed.
#[derive(Debug, Clone, PartialEq)]
pub enum Preview {
    Theme(Box<Look>),
    /// The symbol of the community, its channels with their kind, and how many there are.
    Template(String, Vec<(String, bool)>, usize),
}

const CHANNELS_SHOWN: usize = 6;

/// `None` for what cannot be seen before it runs.
fn preview(kind: &str, content: &serde_json::Value) -> Option<Preview> {
    let content = &content["content"];
    if kind == "theme" {
        let look = Look::read(content["look"].to_string().as_bytes()).ok()?;
        return Some(Preview::Theme(Box::new(look.0)));
    }
    let categories = content["categories"].as_array()?;
    let channels = categories.iter().filter_map(|c| c["channels"].as_array());
    let channels: Vec<_> = channels.flatten().collect();
    let shown = channels.iter().take(CHANNELS_SHOWN).map(|one| {
        let name = one["name"].as_str().unwrap_or_default();
        (name.to_string(), one["type"] == "voice")
    });
    let icon = content["icon"].as_str().unwrap_or_default().to_string();
    let all = channels.len();
    (kind == "template").then(|| Preview::Template(icon, shown.collect(), all))
}

/// A package, and what looking into its file told.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Examined {
    pub one: PackageDetail,
    pub integrity: Integrity,
    pub preview: Option<Preview>,
}

impl Examined {
    /// `file` is what came of fetching it: `Some(None)` when the signature is not right.
    pub(crate) fn new(one: PackageDetail, file: Option<Option<serde_json::Value>>) -> Self {
        let (integrity, content) = match file {
            Some(Some(content)) => (Integrity::Whole, Some(content)),
            Some(None) => (Integrity::Changed, None),
            None => (Integrity::Unknown, None),
        };
        let preview = content.and_then(|content| preview(&one.package.kind, &content));
        Examined {
            one,
            integrity,
            preview,
        }
    }

    /// Why it must not be installed here.
    pub fn halted(&self) -> Option<String> {
        if self.one.state == "revoked" {
            let reason = self.one.reason.as_deref().unwrap_or_default();
            return Some(tf(Msg::MktBlocked, &[("reason", reason)]));
        }
        obstacles(&self.one.package).or_else(|| match self.integrity {
            Integrity::Whole => None,
            Integrity::Changed => Some(t(Msg::MktErrSignature).into()),
            Integrity::Unknown => Some(t(Msg::MktIntegrityUnknown).into()),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PackageChange {
    Install {
        consent: PackageConsent,
        kind: String,
        name: String,
        /// The publisher's key, as it was when the package was shown.
        key: String,
    },
    /// An installed theme again, after another look was worn.
    Wear(InstalledPackage),
    Remove(InstalledPackage),
    Create {
        id: String,
        version: String,
        name: String,
    },
    Report {
        id: String,
        version: String,
        reason: &'static str,
        detail: String,
    },
}

/// What came of a change.
#[derive(Debug, Clone, Default, PartialEq)]
pub enum PackageDone {
    #[default]
    Read,
    Installed(String),
    Worn {
        id: String,
        look: Box<Look>,
    },
    Removed(InstalledPackage),
    Created,
    Reported,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PackageRefusal {
    /// The publisher has another key than when this was installed. It is this one.
    Key(String),
    Words(String),
}

impl From<Msg> for PackageRefusal {
    fn from(msg: Msg) -> Self {
        PackageRefusal::Words(t(msg).into())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageWriting {
    /// The name of the community that is made from the open template.
    Name,
    /// Why the open package is reported, by its place in [`REPORT_REASONS`].
    Report(usize),
}

#[derive(Debug, Default)]
pub struct Packages {
    pub view: PackageView,
    pub query: PackageQuery,
    /// Whose plugins are shown, and when that was asked for.
    asked: Option<Option<String>>,
    asked_at: i64,
    pub list: Listing<Shelf>,
    /// The package that is looked at.
    pub open: Option<String>,
    pub detail: Listing<Examined>,
    pub asking: Option<PackageChange>,
    pub writing: Option<PackageWriting>,
    pub refused: Option<String>,
    /// Whether the worn look was stopped was asked since this connection began.
    watched: bool,
    pub(crate) clear_fields: bool,
    pub(crate) fill: Option<String>,
    /// Another look is worn, which the window has to be told.
    pub(crate) look_changed: bool,
}

impl Packages {
    pub(super) fn of_another_account() -> Self {
        Packages {
            clear_fields: true,
            ..Packages::default()
        }
    }

    pub(super) fn interrupted(&mut self) {
        (self.list.loading, self.list.changing) = (false, false);
        self.detail.loading = false;
        (self.asked, self.watched) = (None, false);
    }

    pub fn changing(&self) -> bool {
        self.list.changing
    }

    /// The categories of the kind that is shown.
    pub fn categories(&self) -> &[String] {
        let kinds = self.list.items.iter().flat_map(|shelf| &shelf.kinds);
        let mut kinds = kinds.into_iter();
        let mine = kinds.find(|one| one.kind == self.view.kind());
        mine.map_or(&[], |one| &one.categories)
    }

    /// The open package, once it was read.
    pub fn opened(&self) -> Option<&PackageDetail> {
        self.examined().map(|seen| &seen.one)
    }

    pub fn examined(&self) -> Option<&Examined> {
        let id = self.open.as_ref()?;
        let detail = self.detail.items.as_ref();
        detail.filter(|seen| &seen.one.package.id == id)
    }
}

/// Why a package cannot be used, in words.
pub fn obstacle(why: &str) -> String {
    let known = match why {
        "needs_newer_bridge" => Msg::MktErrNewerBridge,
        "needs_older_bridge" | "unknown_server_version" => Msg::MktErrOlderBridge,
        "plugins_off" => Msg::MktErrPluginsOff,
        "games_off" => Msg::MktErrGamesOff,
        "other_client" => Msg::MktOnlyBrowser,
        other => return other.into(),
    };
    t(known).into()
}

pub fn obstacles(package: &Package) -> Option<String> {
    let all: Vec<String> = package.obstacles().into_iter().map(obstacle).collect();
    (!all.is_empty()).then(|| all.join(" · "))
}

/// What a package asks to be allowed, in words.
pub fn permission(name: &str) -> String {
    let known = match name {
        "messages:read" => Msg::MktPermMessagesRead,
        "messages:send" => Msg::MktPermMessagesSend,
        "messages:delete" => Msg::MktPermMessagesDelete,
        "members:read" => Msg::MktPermMembersRead,
        "roles:assign" => Msg::MktPermRolesAssign,
        "presence:write" => Msg::MktPermPresenceWrite,
        "voice:party" => Msg::MktPermVoiceParty,
        other => return tf(Msg::MktPermUnknown, &[("name", other)]),
    };
    t(known).into()
}

/// What the server has against it, if that is something about packages.
pub(crate) fn refusal(error: &ApiError) -> Option<PackageRefusal> {
    let ApiError::Http { body, .. } = error else {
        return None;
    };
    let body: serde_json::Value = serde_json::from_str(body).ok()?;
    let known = match body["error"].as_str()? {
        "publisher_key_changed" => {
            return Some(PackageRefusal::Key(body["publicKey"].as_str()?.into()));
        }
        "incompatible" => {
            let reasons = body["reasons"].as_array()?.iter();
            let reasons = reasons.filter_map(|why| Some(obstacle(why.as_str()?)));
            return Some(PackageRefusal::Words(
                reasons.collect::<Vec<_>>().join(" · "),
            ));
        }
        // It asks for something else by now: it has to be shown again.
        "not_available" | "not_found" | "consent_required" => Msg::MktErrNotAvailable,
        "not_what_was_signed" => Msg::MktErrSignature,
        "older_version" => Msg::MktErrOlderVersion,
        "too_many" => Msg::MktErrTooMany,
        _ => return None,
    };
    Some(known.into())
}

impl AppState {
    /// The open community, when this person may give it plugins.
    pub fn plugin_community(&self) -> Option<&str> {
        let server = self.selected_server.as_deref()?;
        self.may(MANAGE_SERVER).then_some(server)
    }

    /// What there is of `package` already, here where it would go.
    pub fn installed_package(&self, package: &Package) -> Option<&InstalledPackage> {
        let community = self.plugin_community().filter(|_| package.kind == "plugin");
        let shelf = self.social.packages.list.items.as_ref()?;
        let mut all = shelf.installs.iter();
        all.find(|one| one.package_id == package.id && one.server_id.as_deref() == community)
    }

    pub fn open_packages(&mut self, now: i64) -> Vec<Command> {
        let packages = &mut self.social.packages;
        packages.asked = None;
        self.show_package(None);
        self.packages_due(now)
    }

    /// The panel is read when it is open; a worn look is asked about without it.
    pub(super) fn packages_due(&mut self, now: i64) -> Vec<Command> {
        if self.conn != Some(ConnState::Online) {
            return vec![];
        }
        let mut due = vec![];
        if !self.social.packages.watched {
            self.social.packages.watched = true;
            if self.looks.profiles().iter().any(|l| l.package.is_some()) {
                due = s(Cmd::PackageWatch);
            }
        }
        if !self.is_panel_open(Panel::Marketplace) {
            return due;
        }
        let community = self.plugin_community().map(str::to_string);
        let packages = &mut self.social.packages;
        let same = packages.asked.as_ref() == Some(&community);
        let failed = packages.list.error.is_some() && now - packages.asked_at >= RETRY_MS;
        if packages.list.loading || (same && !failed) {
            return due;
        }
        (packages.asked, packages.asked_at) = (Some(community), now);
        packages.query.offset = 0;
        due.extend(self.read_packages(None));
        due
    }

    fn read_packages(&mut self, change: Option<PackageChange>) -> Vec<Command> {
        let online = self.conn == Some(ConnState::Online);
        let generation = self.social.next();
        let packages = &mut self.social.packages;
        let server = packages.asked.clone().filter(|_| online);
        let Some(server) = server.filter(|_| packages.list.ask(generation, change.is_some()))
        else {
            return vec![];
        };
        packages.asking = None;
        packages.refused = None;
        packages.query.kind = packages.view.kind().into();
        s(Cmd::Packages {
            generation,
            query: packages.query.clone(),
            server,
            change,
        })
    }

    /// From the beginning, with what is chosen now.
    fn look_around(&mut self) -> Vec<Command> {
        let packages = &mut self.social.packages;
        if packages.changing() {
            return vec![];
        }
        packages.query.offset = 0;
        if let Some(shelf) = &mut packages.list.items {
            shelf.page = PackagePage::default();
        }
        self.show_package(None);
        self.read_packages(None)
    }

    pub fn view_packages(&mut self, view: PackageView) -> Vec<Command> {
        let packages = &mut self.social.packages;
        if packages.changing() {
            return vec![];
        }
        packages.view = view;
        packages.query.category.clear();
        self.look_around()
    }

    pub fn choose_package_category(&mut self, category: &str) -> Vec<Command> {
        if self.social.packages.changing() {
            return vec![];
        }
        self.social.packages.query.category = category.into();
        self.look_around()
    }

    pub fn search_packages(&mut self, words: &str) -> Vec<Command> {
        if self.social.packages.changing() {
            return vec![];
        }
        self.social.packages.query.words = words.trim().into();
        self.look_around()
    }

    pub fn more_packages(&mut self) -> Vec<Command> {
        let packages = &mut self.social.packages;
        let Some(shelf) = packages.list.items.as_ref() else {
            return vec![];
        };
        if packages.list.loading || shelf.page.packages.len() >= shelf.page.total {
            return vec![];
        }
        packages.query.offset = shelf.page.packages.len();
        self.read_packages(None)
    }

    /// Look at one package, or go back to all of them.
    pub fn show_package(&mut self, id: Option<&str>) -> Vec<Command> {
        let packages = &mut self.social.packages;
        packages.open = id.map(str::to_string);
        (packages.asking, packages.refused) = (None, None);
        self.write_package(None);
        let generation = self.social.next();
        let packages = &mut self.social.packages;
        packages.detail = Listing::default();
        match id {
            Some(id) if packages.detail.ask(generation, false) => s(Cmd::PackageDetail {
                generation,
                id: id.into(),
            }),
            _ => vec![],
        }
    }

    pub fn write_package(&mut self, writing: Option<PackageWriting>) {
        let packages = &mut self.social.packages;
        // Another reason for the same report: what was written stays.
        let same = matches!(
            (packages.writing, writing),
            (
                Some(PackageWriting::Report(_)),
                Some(PackageWriting::Report(_))
            )
        );
        packages.writing = writing;
        packages.refused = None;
        if same {
            return;
        }
        let name = packages.opened().map(|one| one.package.name.clone());
        let name = name.filter(|_| writing == Some(PackageWriting::Name));
        packages.fill = Some(name.unwrap_or_default());
    }

    /// The first press shows what is agreed to; the second agrees.
    pub fn install_open_package(&mut self) -> Vec<Command> {
        let community = self.plugin_community().map(str::to_string);
        let Some(seen) = self.social.packages.examined() else {
            return vec![];
        };
        let one = &seen.one;
        let package = &one.package;
        let plugin = package.kind == "plugin";
        let refused = seen
            .halted()
            .or_else(|| (plugin && community.is_none()).then(|| t(Msg::MktNeedsCommunity).into()));
        if refused.is_some() {
            self.social.packages.refused = refused;
            return vec![];
        }
        self.change_packages(PackageChange::Install {
            consent: PackageConsent {
                id: package.id.clone(),
                version: package.version.clone(),
                permissions: package.permissions.clone(),
                server: community.filter(|_| plugin),
                key: None,
            },
            kind: package.kind.clone(),
            name: package.name.clone(),
            key: one.public_key.clone(),
        })
    }

    pub fn change_packages(&mut self, change: PackageChange) -> Vec<Command> {
        let packages = &mut self.social.packages;
        let asks = matches!(
            change,
            PackageChange::Install { .. } | PackageChange::Remove(_)
        );
        if asks && packages.asking.as_ref() != Some(&change) {
            packages.asking = Some(change);
            packages.refused = None;
            return vec![];
        }
        packages.query.offset = 0;
        self.read_packages(Some(change))
    }

    pub fn submit_package(&mut self, text: &str) -> Vec<Command> {
        let packages = &mut self.social.packages;
        let Some((writing, seen)) = packages.writing.zip(packages.examined()) else {
            return vec![];
        };
        let halted = seen.halted();
        let one = &seen.one;
        let (id, version) = (one.package.id.clone(), one.package.version.clone());
        let text = text.trim();
        match writing {
            PackageWriting::Name if text.is_empty() => {
                packages.refused = Some(t(Msg::AssetNameNeeded).into());
                vec![]
            }
            PackageWriting::Name => {
                if let Some(why) = halted {
                    packages.refused = Some(why);
                    return vec![];
                }
                let name = text.into();
                self.change_packages(PackageChange::Create { id, version, name })
            }
            PackageWriting::Report(reason) => self.change_packages(PackageChange::Report {
                id,
                version,
                reason: REPORT_REASONS[reason].0,
                detail: text.into(),
            }),
        }
    }

    pub(super) fn apply_package(&mut self, generation: u64, result: Result<Examined, String>) {
        self.social.packages.detail.answer(generation, result);
    }

    pub(super) fn apply_packages(
        &mut self,
        generation: u64,
        change: Option<PackageChange>,
        made: Result<PackageDone, PackageRefusal>,
        offset: usize,
        result: Result<Shelf, String>,
    ) -> Vec<Command> {
        let packages = &mut self.social.packages;
        if generation != packages.list.generation {
            // The connection was lost in between: read again, but what was made was made.
            packages.asked = None;
            return made.map_or(vec![], |done| self.package_done(done));
        }
        // Those shown already stay above the ones that came after them.
        let result = result.map(|mut shelf| {
            let before = packages.list.items.take();
            if let Some(before) = before.filter(|_| offset > 0) {
                let mut all = before.page.packages;
                all.truncate(offset);
                let new = shelf.page.packages.into_iter();
                let new: Vec<_> = new.filter(|p| all.iter().all(|a| a.id != p.id)).collect();
                all.extend(new);
                shelf.page.packages = all;
            }
            shelf
        });
        let failed = result.is_err();
        packages.list.answer(generation, result);
        if failed {
            packages.query.offset = 0;
        }
        match made {
            Ok(done) => self.package_done(done),
            Err(PackageRefusal::Key(new)) => {
                if let Some(PackageChange::Install {
                    mut consent,
                    kind,
                    name,
                    ..
                }) = change
                {
                    consent.key = Some(new.clone());
                    self.social.packages.asking = Some(PackageChange::Install {
                        consent,
                        kind,
                        name,
                        key: new,
                    });
                }
                vec![]
            }
            Err(PackageRefusal::Words(why)) => {
                self.social.packages.refused = Some(why);
                vec![]
            }
        }
    }

    fn package_done(&mut self, done: PackageDone) -> Vec<Command> {
        let said = match done {
            PackageDone::Read => return vec![],
            PackageDone::Installed(name) => tf(Msg::MktInstalled, &[("name", &name)]),
            PackageDone::Worn { id, look } => {
                let name = look.name.clone();
                if self.wear_package(&id, *look) {
                    self.social.packages.look_changed = true;
                    tf(Msg::MktInstalled, &[("name", &name)])
                } else {
                    t(Msg::MktErrTooMany).into()
                }
            }
            PackageDone::Removed(one) => {
                if one.kind == "theme" {
                    let gone = self.take_off_package(&one.package_id);
                    self.social.packages.look_changed |= gone;
                }
                tf(Msg::MktRemoved, &[("name", &one.name)])
            }
            PackageDone::Created => {
                self.write_package(None);
                self.inbox.notice = Some(t(Msg::MktCreated).into());
                return vec![self.reload_servers()];
            }
            PackageDone::Reported => {
                self.write_package(None);
                t(Msg::MktReported).into()
            }
        };
        self.inbox.notice = Some(said);
        vec![]
    }

    /// A theme that was stopped is not worn any longer. One this account does not have stays: the
    /// looks belong to the computer.
    pub(super) fn apply_package_watch(&mut self, installs: &[InstalledPackage]) {
        for one in installs.iter().filter(|one| one.kind == "theme") {
            let Some(reason) = &one.blocked else { continue };
            if self.take_off_package(&one.package_id) {
                self.social.packages.look_changed = true;
                self.inbox.notice = Some(i18n::tf(Msg::MktLookStopped, &[("reason", reason)]));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::appearance::Looks;
    use crate::social::Event;

    fn package(id: &str, kind: &str, permissions: &[&str]) -> Package {
        Package {
            id: id.into(),
            kind: kind.into(),
            version: "1.0.0".into(),
            name: "Deniz".into(),
            permissions: permissions.iter().map(|p| p.to_string()).collect(),
            ..Package::default()
        }
    }

    fn have(package: &Package, server: Option<&str>) -> InstalledPackage {
        InstalledPackage {
            id: "i1".into(),
            package_id: package.id.clone(),
            kind: package.kind.clone(),
            version: package.version.clone(),
            name: package.name.clone(),
            server_id: server.map(Into::into),
            ..InstalledPackage::default()
        }
    }

    /// The open panel with the first answer there, and what it was asked with.
    fn open(bits: u64) -> (AppState, Option<String>) {
        let mut s = AppState::default();
        s.conn = Some(ConnState::Online);
        s.me = Some(serde_json::from_value(json!({"_id": "u1", "username": "u"})).unwrap());
        s.selected_server = Some("s1".into());
        s.social.permissions = Some(("s1".into(), bits));
        s.toggle_panel(Panel::Marketplace);
        let sent = s.open_packages(1_000);
        let [Command::Social(Cmd::Packages { server, query, .. })] = &sent[..] else {
            panic!("{sent:?}")
        };
        assert_eq!(query.kind, "theme");
        let server = server.clone();
        answer(&mut s, None, Ok(PackageDone::Read), Shelf::default());
        (s, server)
    }

    fn answer(
        s: &mut AppState,
        change: Option<PackageChange>,
        made: Result<PackageDone, PackageRefusal>,
        shelf: Shelf,
    ) -> Vec<Command> {
        s.apply_social(Event::Packages {
            generation: s.social.packages.list.generation,
            change,
            made,
            offset: s.social.packages.query.offset,
            result: Ok(shelf),
        })
    }

    fn look_at(s: &mut AppState, package: &Package) {
        assert_eq!(s.show_package(Some(&package.id)).len(), 1);
        s.apply_social(Event::PackageDetail {
            generation: s.social.packages.detail.generation,
            result: Ok(examined(package, Some(Some(json!({}))))),
        });
    }

    fn examined(package: &Package, file: Option<Option<serde_json::Value>>) -> Examined {
        let one = PackageDetail {
            package: package.clone(),
            public_key: "old".into(),
            ..PackageDetail::default()
        };
        Examined::new(one, file)
    }

    fn sent_change(sent: &[Command]) -> PackageChange {
        let [
            Command::Social(Cmd::Packages {
                change: Some(change),
                ..
            }),
        ] = sent
        else {
            panic!("{sent:?}")
        };
        change.clone()
    }

    #[test]
    fn a_plugin_goes_into_a_community_only_after_what_it_wants_was_agreed_to() {
        let plugin = package("ada.bell", "plugin", &["messages:read"]);
        let (mut s, server) = open(0);
        assert_eq!(server, None, "somebody who may not manage it");
        look_at(&mut s, &plugin);
        assert!(s.install_open_package().is_empty());
        assert!(s.social.packages.refused.is_some());

        let (mut s, server) = open(MANAGE_SERVER);
        assert_eq!(server.as_deref(), Some("s1"));
        look_at(&mut s, &plugin);
        assert!(s.install_open_package().is_empty(), "it asks first");
        let asked = s.social.packages.asking.clone().unwrap();
        let sent = sent_change(&s.change_packages(asked));
        let PackageChange::Install { consent, key, .. } = sent else {
            panic!("{sent:?}")
        };
        assert_eq!(consent.permissions, ["messages:read"]);
        assert_eq!((consent.server.as_deref(), consent.key), (Some("s1"), None));
        assert_eq!(key, "old");
        assert!(s.view_packages(PackageView::Games).is_empty(), "it is sent");
    }

    #[test]
    fn another_key_of_the_publisher_is_agreed_to_by_itself() {
        let (mut s, _) = open(0);
        look_at(&mut s, &package("ada.sea", "theme", &[]));
        s.install_open_package();
        let asked = s.social.packages.asking.clone().unwrap();
        let change = sent_change(&s.change_packages(asked));
        let new = PackageRefusal::Key("new".into());
        answer(&mut s, Some(change), Err(new), Shelf::default());
        let asked = s.social.packages.asking.clone();
        let Some(PackageChange::Install { consent, key, .. }) = asked.clone() else {
            panic!("{asked:?}")
        };
        assert_eq!((consent.key.as_deref(), &*key), (Some("new"), "new"));
        assert_eq!(s.change_packages(asked.unwrap()).len(), 1);
    }

    #[test]
    fn what_cannot_run_here_is_not_sent() {
        let (mut s, _) = open(0);
        let mut theme = package("ada.sea", "theme", &[]);
        theme.clients = vec!["web".into()];
        look_at(&mut s, &theme);
        assert!(s.install_open_package().is_empty());
        assert!(s.social.packages.asking.is_none());
        let why = s.social.packages.refused.clone().unwrap();
        assert_eq!(why, t(Msg::MktOnlyBrowser));
    }

    #[test]
    fn what_is_changed_stopped_or_unchecked_is_not_installed_nor_used() {
        let theme = package("ada.sea", "theme", &[]);
        let mut revoked = examined(&theme, Some(Some(json!({}))));
        assert_eq!(revoked.halted(), None);
        revoked.one.state = "revoked".into();
        revoked.one.reason = Some("zararlı".into());
        assert!(revoked.halted().unwrap().contains("zararlı"));
        let changed = examined(&theme, Some(None));
        let unknown = examined(&theme, None);
        assert_eq!(changed.halted().unwrap(), t(Msg::MktErrSignature));
        assert_eq!(unknown.halted().unwrap(), t(Msg::MktIntegrityUnknown));
        for seen in [revoked, changed, unknown] {
            let (mut s, _) = open(0);
            look_at(&mut s, &theme);
            s.social.packages.detail.items = Some(seen);
            assert!(s.install_open_package().is_empty());
            assert!(s.social.packages.asking.is_none());
            assert!(s.social.packages.refused.is_some());
            s.write_package(Some(PackageWriting::Name));
            assert!(s.submit_package("Kulüp").is_empty());
        }
    }

    #[test]
    fn what_is_shown_comes_out_of_the_file() {
        let of = |kind: &str, content: serde_json::Value| {
            examined(&package("a.b", kind, &[]), Some(Some(content))).preview
        };
        let look = Look::default().export();
        let look: serde_json::Value = serde_json::from_str(&look).unwrap();
        let theme = of("theme", json!({"content": {"look": look}}));
        assert!(matches!(theme, Some(Preview::Theme(_))));
        assert_eq!(of("theme", json!({"content": {"look": {}}})), None);
        let channels: Vec<_> = (0..5)
            .map(
                |i| json!({"name": format!("k{i}"), "type": if i == 0 { "voice" } else { "text" }}),
            )
            .collect();
        let categories = json!([{"channels": channels}, {"channels": channels}, {}]);
        let content = json!({"content": {"icon": "🎲", "categories": categories}});
        let Some(Preview::Template(icon, shown, all)) = of("template", content.clone()) else {
            panic!("a template can be seen")
        };
        assert_eq!((&*icon, shown.len(), all), ("🎲", 6, 10));
        assert_eq!(shown[..2], [("k0".into(), true), ("k1".into(), false)]);
        assert_eq!(of("game", content), None);
    }

    #[test]
    fn the_next_ones_come_after_those_that_are_there() {
        let (mut s, _) = open(0);
        let shelf = |ids: &[&str]| Shelf {
            page: PackagePage {
                packages: ids.iter().map(|id| package(id, "theme", &[])).collect(),
                total: 3,
            },
            ..Shelf::default()
        };
        answer(&mut s, None, Ok(PackageDone::Read), shelf(&["a.a", "a.b"]));
        assert_eq!(s.more_packages().len(), 1);
        assert!(s.more_packages().is_empty(), "it is being read");
        assert_eq!(s.social.packages.query.offset, 2);
        // One was published in between: the list moved by one.
        answer(&mut s, None, Ok(PackageDone::Read), shelf(&["a.b", "a.c"]));
        let shelf = s.social.packages.list.items.as_ref().unwrap();
        let ids: Vec<_> = shelf.page.packages.iter().map(|p| &*p.id).collect();
        assert_eq!(ids, ["a.a", "a.b", "a.c"]);
        assert!(s.more_packages().is_empty(), "these are all");
    }

    #[test]
    fn a_theme_is_worn_beside_ones_own_and_goes_when_it_was_stopped() {
        let (mut s, _) = open(0);
        let mine = s.looks.kept().clone();
        let worn = |name: &str| {
            let mut look = Look::default();
            look.name = name.into();
            let id = "ada.sea".to_string();
            PackageDone::Worn {
                id,
                look: Box::new(look),
            }
        };
        answer(&mut s, None, Ok(worn("Deniz")), Shelf::default());
        answer(&mut s, None, Ok(worn("Deniz 2")), Shelf::default());
        assert_eq!(s.looks.profiles().len(), 2, "a newer one replaces it");
        assert_eq!(s.looks.kept().package.as_deref(), Some("ada.sea"));
        // A file that is given away does not say where the look came from.
        assert!(!s.looks.kept().export().contains("ada.sea"));

        s.social.packages.interrupted();
        let due = s.packages_due(2_000);
        assert!(due.contains(&Command::Social(Cmd::PackageWatch)));
        let mut one = have(&package("ada.sea", "theme", &[]), None);
        s.apply_social(Event::PackageWatch(vec![one.clone()]));
        assert_eq!(s.looks.profiles().len(), 2, "nothing is wrong with it");
        one.blocked = Some("zararlı".into());
        s.apply_social(Event::PackageWatch(vec![one]));
        assert_eq!(s.looks.kept(), &mine);
        assert!(s.inbox.notice.as_ref().unwrap().contains("zararlı"));
        assert_eq!(s.looks.profiles().len(), Looks::default().profiles().len());
    }

    #[test]
    fn a_community_is_made_from_a_template_and_a_report_keeps_its_words() {
        let (mut s, _) = open(0);
        look_at(&mut s, &package("ada.club", "template", &[]));
        s.write_package(Some(PackageWriting::Name));
        assert_eq!(s.social.packages.fill.as_deref(), Some("Deniz"));
        assert!(s.submit_package("  ").is_empty());
        assert!(s.social.packages.refused.is_some());
        let sent = sent_change(&s.submit_package(" Kulüp "));
        assert!(matches!(&sent, PackageChange::Create { name, .. } if name == "Kulüp"));
        let next = answer(&mut s, None, Ok(PackageDone::Created), Shelf::default());
        assert!(matches!(&next[..], [Command::LoadServers { .. }]));

        s.write_package(Some(PackageWriting::Report(0)));
        s.social.packages.fill = None;
        s.write_package(Some(PackageWriting::Report(2)));
        assert!(s.social.packages.fill.is_none(), "what was written stays");
        let sent = sent_change(&s.submit_package("kopya"));
        assert!(matches!(
            sent,
            PackageChange::Report {
                reason: "copied",
                ..
            }
        ));
    }

    #[test]
    fn what_the_server_refuses_is_said_in_words() {
        let error = |body: serde_json::Value| ApiError::Http {
            status: 409,
            body: body.to_string(),
        };
        let key = error(json!({"error": "publisher_key_changed", "publicKey": "k"}));
        assert_eq!(refusal(&key), Some(PackageRefusal::Key("k".into())));
        let why = error(json!({"error": "incompatible", "reasons": ["plugins_off"]}));
        assert_eq!(refusal(&why), Some(Msg::MktErrPluginsOff.into()));
        assert_eq!(refusal(&error(json!({"error": "No permission"}))), None);
    }
}
