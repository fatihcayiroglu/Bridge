//! The packages of the marketplace on the phone (A13): themes, games and templates of communities, as the desktop
//! shows them (`social/packages.rs` of the desktop client). Each one is looked into here before anybody is asked: the
//! file is checked against the publisher's key on the phone, and what it asks to be allowed is shown. Installing agrees
//! to exactly that version with exactly those permissions, and only after the same check again; a publisher who has
//! another key than when it was installed is agreed to by itself. A template makes a community. Wearing a theme and
//! playing a game of a package happen in Bridge on the web and the computer; a plugin goes into a community from there.

use bridge_net::{ApiError, InstalledPackage, PackageConsent, PackageDetail, PackageQuery};

use crate::Trouble;
use crate::bridge::Bridge;

/// The kinds a phone shows. Plugins are for a community and are given to it on the web and the computer.
pub const PHONE_PACKAGE_KINDS: [&str; 3] = ["theme", "game", "template"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum PackageWhole {
    /// Checked on this phone: the file is exactly what the publisher signed.
    Whole,
    /// The file is not what the publisher signed.
    Changed,
    /// The file could not be fetched, so it was not checked.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PackageRow {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub summary: String,
    /// Who published it.
    pub by: String,
    pub verified: bool,
    pub installs: u64,
    /// This account has it.
    pub mine: bool,
    /// Why it cannot be used here, as the server and the package name it; empty when it can.
    pub stopped: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PackageShelf {
    pub rows: Vec<PackageRow>,
    pub total: u64,
    /// There are more after these.
    pub more: bool,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct MyPackage {
    pub install_id: String,
    pub version: String,
    /// Why it was stopped; it must not be used any longer.
    pub blocked: Option<String>,
    /// The newer version there is.
    pub update: Option<String>,
}

#[derive(Debug, Clone, PartialEq, uniffi::Record)]
pub struct PackageView {
    pub id: String,
    pub kind: String,
    pub version: String,
    pub name: String,
    pub summary: String,
    pub by: String,
    pub verified: bool,
    /// The domain that has the publisher's key, when it is verified.
    pub domain: Option<String>,
    pub license: String,
    pub category: String,
    pub description: Option<String>,
    /// What it asks to be allowed, as the server names it; installing agrees to exactly these.
    pub asks: Vec<String>,
    pub whole: PackageWhole,
    /// Why it must not be installed here (see [`halted`]); `None` when it may.
    pub halted: Option<String>,
    /// Why it was stopped for everybody, in the words of staff.
    pub reason: Option<String>,
    /// The publisher's key it was checked against.
    pub key: String,
    pub mine: Option<MyPackage>,
}

/// Why a package must not be installed: stopped for everybody, a reason the server or the package gives, a file
/// that is not what was signed, or one that could not be checked.
fn halted(one: &PackageDetail, whole: PackageWhole) -> Option<String> {
    if one.state == "revoked" {
        return Some("PACKAGE_STOPPED".into());
    }
    if !PHONE_PACKAGE_KINDS.contains(&one.package.kind.as_str()) {
        return Some("NEEDS_COMMUNITY".into());
    }
    if let Some(first) = one.package.obstacles().first() {
        return Some((*first).to_string());
    }
    match whole {
        PackageWhole::Whole => None,
        PackageWhole::Changed => Some("NOT_WHAT_WAS_SIGNED".into()),
        PackageWhole::Unknown => Some("NOT_CHECKED".into()),
    }
}

fn mine_of(installs: &[InstalledPackage], id: &str) -> Option<MyPackage> {
    let one = installs
        .iter()
        .find(|one| one.package_id == id && one.server_id.is_none())?;
    Some(MyPackage {
        install_id: one.id.clone(),
        version: one.version.clone(),
        blocked: one.blocked.clone(),
        update: one.update.clone(),
    })
}

/// `file` is what came of fetching it: `Some(None)` when the signature is not right, `None` when it was not fetched.
fn view(one: PackageDetail, file: Option<bool>, installs: &[InstalledPackage]) -> PackageView {
    let whole = match file {
        Some(true) => PackageWhole::Whole,
        Some(false) => PackageWhole::Changed,
        None => PackageWhole::Unknown,
    };
    let halted = halted(&one, whole);
    let mine = mine_of(installs, &one.package.id);
    let p = one.package;
    PackageView {
        id: p.id,
        kind: p.kind,
        version: p.version,
        name: p.name,
        summary: p.summary,
        by: p.publisher.name,
        verified: p.publisher.verified,
        domain: p.publisher.domain,
        license: p.license,
        category: p.category,
        description: one.description,
        asks: p.permissions,
        whole,
        halted,
        reason: one.reason,
        key: one.public_key,
        mine,
    }
}

/// What the server has against an install or a template, by the name it gives it; other answers as usual.
fn refusal(error: &ApiError) -> Option<Trouble> {
    let ApiError::Http {
        status: 400 | 409,
        body,
    } = error
    else {
        return None;
    };
    let body: serde_json::Value = serde_json::from_str(body).ok()?;
    let code = match body["error"].as_str()? {
        "publisher_key_changed" => "PUBLISHER_KEY_CHANGED",
        // It asks for something else by now, or it was taken away: it has to be shown again.
        "not_available" | "consent_required" => "NOT_AVAILABLE",
        "incompatible" => "INCOMPATIBLE",
        "not_what_was_signed" => "NOT_WHAT_WAS_SIGNED",
        "older_version" => "OLDER_VERSION",
        "too_many" => "TOO_MANY",
        _ => return None,
    };
    Some(Trouble::Refused { code: code.into() })
}

/// What is installed is exactly what was shown: the same version, the same permissions, the same publisher's key.
fn same_as_shown(shown: &PackageView, now: &PackageDetail) -> bool {
    shown.version == now.package.version
        && shown.asks == now.package.permissions
        && shown.key == now.public_key
}

#[uniffi::export(async_runtime = "tokio")]
impl Bridge {
    /// The categories of `kind`, as the server names them; the phone puts them in words.
    pub async fn package_categories(&self, kind: String) -> Result<Vec<String>, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let kinds = inner.heard(inner.api.package_kinds(&session).await)?;
        let of = kinds.into_iter().find(|one| one.kind == kind);
        Ok(of.map(|one| one.categories).unwrap_or_default())
    }

    /// The packages of `kind` in `category` (all of them where it is empty) that answer `words` (all of them where
    /// it is empty), from `offset` on.
    pub async fn packages(
        &self,
        kind: String,
        words: String,
        category: String,
        offset: u64,
    ) -> Result<PackageShelf, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let query = PackageQuery {
            kind,
            words,
            category,
            offset: offset as usize,
        };
        let page = inner.heard(inner.api.packages(&session, &query).await)?;
        let installs = inner.heard(inner.api.installed_packages(&session, None).await)?;
        let shown = offset as usize + page.packages.len();
        let rows = page
            .packages
            .into_iter()
            .map(|p| PackageRow {
                mine: mine_of(&installs, &p.id).is_some(),
                stopped: p.obstacles().into_iter().map(str::to_string).collect(),
                id: p.id,
                kind: p.kind,
                name: p.name,
                summary: p.summary,
                by: p.publisher.name,
                verified: p.publisher.verified,
                installs: p.installs,
            })
            .collect();
        Ok(PackageShelf {
            rows,
            total: page.total as u64,
            more: shown < page.total,
        })
    }

    /// One package, looked into: its file is fetched and checked against the publisher's key on this phone.
    pub async fn package_of(&self, id: String) -> Result<PackageView, Trouble> {
        let inner = self.inner();
        let session = inner.session()?;
        let one = inner.heard(inner.api.package(&session, &id).await)?;
        let (version, key) = (&one.package.version, &one.public_key);
        // Not fetched is not the same as not signed: the first only says it could not be checked.
        let file = inner.api.package_content(&session, &id, version, key).await;
        let file = file.ok().map(|content| content.is_some());
        let installs = inner.heard(inner.api.installed_packages(&session, None).await)?;
        Ok(view(one, file, &installs))
    }

    /// Installs the package as it was shown, after looking into it again. `new_key` agrees to the publisher's new key,
    /// after the person was told that it is another one than when they installed it.
    pub async fn install_package(
        &self,
        shown: PackageView,
        new_key: bool,
    ) -> Result<PackageView, Trouble> {
        if shown.halted.is_some() {
            return Err(Trouble::Refused {
                code: "NOT_INSTALLABLE".into(),
            });
        }
        let inner = self.inner();
        let session = inner.session()?;
        let now = inner.heard(inner.api.package(&session, &shown.id).await)?;
        let content = inner
            .api
            .package_content(&session, &shown.id, &shown.version, &shown.key);
        let checked = inner.heard(content.await)?.is_some();
        let again = view(now.clone(), Some(checked), &[]);
        if !same_as_shown(&shown, &now) || again.halted.is_some() {
            // Something else is there by now; it is shown again before anybody agrees to it.
            return Err(Trouble::Refused {
                code: "NOT_AVAILABLE".into(),
            });
        }
        let consent = PackageConsent {
            id: shown.id.clone(),
            version: shown.version.clone(),
            permissions: shown.asks.clone(),
            server: None,
            key: new_key.then(|| shown.key.clone()),
        };
        let done = inner.api.install_package(&session, &consent).await;
        if let Err(e) = &done
            && let Some(refused) = refusal(e)
        {
            return Err(refused);
        }
        inner.heard(done)?;
        self.package_of(shown.id).await
    }

    pub async fn remove_package(&self, shown: PackageView) -> Result<PackageView, Trouble> {
        let Some(mine) = &shown.mine else {
            return Ok(shown);
        };
        let inner = self.inner();
        let session = inner.session()?;
        inner.heard(inner.api.remove_package(&session, &mine.install_id).await)?;
        self.package_of(shown.id).await
    }

    /// Makes a community named `name` from the template as it was shown.
    pub async fn use_template(&self, shown: PackageView, name: String) -> Result<(), Trouble> {
        let name = name.trim().to_string();
        if shown.kind != "template" || shown.halted.is_some() || name.is_empty() {
            return Err(Trouble::Refused {
                code: "NOT_INSTALLABLE".into(),
            });
        }
        let inner = self.inner();
        let session = inner.session()?;
        let made = inner
            .api
            .use_template(&session, &shown.id, &shown.version, &name)
            .await;
        if let Err(e) = &made
            && let Some(refused) = refusal(e)
        {
            return Err(refused);
        }
        inner.heard(made)
    }
}

#[cfg(test)]
mod tests {
    use bridge_net::{Package, Publisher};

    use super::*;

    fn detail(kind: &str, permissions: &[&str]) -> PackageDetail {
        PackageDetail {
            package: Package {
                id: "ada.maze".into(),
                kind: kind.into(),
                version: "1.0.0".into(),
                name: "Maze".into(),
                permissions: permissions.iter().map(|p| p.to_string()).collect(),
                publisher: Publisher {
                    handle: "ada".into(),
                    name: "Ada".into(),
                    ..Publisher::default()
                },
                ..Package::default()
            },
            public_key: "k1".into(),
            state: "listed".into(),
            ..PackageDetail::default()
        }
    }

    #[test]
    fn only_a_checked_file_that_can_run_here_may_be_installed() {
        let one = detail("game", &["presence:write"]);
        assert_eq!(view(one.clone(), Some(true), &[]).halted, None);
        let changed = view(one.clone(), Some(false), &[]);
        assert_eq!(
            (changed.whole, changed.halted.as_deref()),
            (PackageWhole::Changed, Some("NOT_WHAT_WAS_SIGNED"))
        );
        assert_eq!(
            view(one.clone(), None, &[]).halted.as_deref(),
            Some("NOT_CHECKED")
        );
        let mut stopped = one.clone();
        stopped.state = "revoked".into();
        stopped.reason = Some("malware".into());
        let stopped = view(stopped, Some(true), &[]);
        assert_eq!(
            (stopped.halted.as_deref(), stopped.reason.as_deref()),
            (Some("PACKAGE_STOPPED"), Some("malware"))
        );
        let mut elsewhere = one.clone();
        elsewhere.package.clients = vec!["web".into()];
        assert_eq!(
            view(elsewhere, Some(true), &[]).halted.as_deref(),
            Some("other_client")
        );
        // A plugin goes into a community, from the web or the computer.
        assert_eq!(
            view(detail("plugin", &[]), Some(true), &[])
                .halted
                .as_deref(),
            Some("NEEDS_COMMUNITY")
        );
    }

    #[test]
    fn what_this_account_has_is_its_own_and_not_a_communitys() {
        let have = |server: Option<&str>| InstalledPackage {
            id: "i1".into(),
            package_id: "ada.maze".into(),
            version: "0.9.0".into(),
            server_id: server.map(str::to_string),
            update: Some("1.0.0".into()),
            ..InstalledPackage::default()
        };
        let shown = view(detail("game", &[]), Some(true), &[have(Some("s1"))]);
        assert_eq!(shown.mine, None);
        let shown = view(detail("game", &[]), Some(true), &[have(None)]);
        let mine = shown.mine.unwrap();
        assert_eq!(
            (&*mine.install_id, &*mine.version, mine.update.as_deref()),
            ("i1", "0.9.0", Some("1.0.0"))
        );
    }

    #[test]
    fn what_is_installed_is_exactly_what_was_shown() {
        let shown = view(detail("game", &["presence:write"]), Some(true), &[]);
        assert!(same_as_shown(&shown, &detail("game", &["presence:write"])));
        assert!(
            !same_as_shown(
                &shown,
                &detail("game", &["presence:write", "messages:read"])
            ),
            "asks for more"
        );
        let mut newer = detail("game", &["presence:write"]);
        newer.package.version = "1.1.0".into();
        assert!(!same_as_shown(&shown, &newer), "another version");
        let mut rekeyed = detail("game", &["presence:write"]);
        rekeyed.public_key = "k2".into();
        assert!(!same_as_shown(&shown, &rekeyed), "another key");
    }

    #[test]
    fn the_servers_refusals_are_named() {
        let http = |status: u16, body: &str| ApiError::Http {
            status,
            body: body.into(),
        };
        let named = |e: ApiError| match refusal(&e) {
            Some(Trouble::Refused { code }) => code,
            other => format!("{other:?}"),
        };
        assert_eq!(
            named(http(
                409,
                r#"{"error":"publisher_key_changed","publicKey":"k2"}"#
            )),
            "PUBLISHER_KEY_CHANGED"
        );
        assert_eq!(
            named(http(
                400,
                r#"{"error":"consent_required","permissions":[]}"#
            )),
            "NOT_AVAILABLE"
        );
        assert_eq!(named(http(409, r#"{"error":"too_many"}"#)), "TOO_MANY");
        assert_eq!(
            named(http(409, r#"{"error":"older_version"}"#)),
            "OLDER_VERSION"
        );
        assert!(
            refusal(&http(403, r#"{"error":"publisher_key_changed"}"#)).is_none(),
            "403 stays not allowed"
        );
        assert!(refusal(&http(409, r#"{"error":"something else"}"#)).is_none());
    }
}
