//! Packages of the marketplace: themes, plugins, games and templates of communities
//! (`server/routes/marketplace.ts`, docs/MARKETPLACE.md). What is going to be used is checked here
//! again: the server is not believed about who made it.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::Method;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::messaging::RawBody;
use crate::rest::url_encode;
use crate::{Api, ApiError, Result};

pub const PACKAGES_PER_PAGE: usize = 24;
/// How long the details of a report may be.
pub const PACKAGE_REPORT_MAX: usize = 1000;
/// The program of the desktop, where a package names the ones it is for.
const THIS_CLIENT: &str = "native";

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Publisher {
    pub handle: String,
    pub name: String,
    pub verified: bool,
    /// The domain that has the key, when it is verified.
    pub domain: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default)]
pub struct Package {
    pub id: String,
    pub kind: String,
    pub version: String,
    pub name: String,
    pub summary: String,
    pub category: String,
    pub license: String,
    /// What it asks to be allowed.
    pub permissions: Vec<String>,
    /// The programs it is for; none means all.
    pub clients: Vec<String>,
    pub featured: bool,
    pub installs: u64,
    /// Why the server cannot run it.
    pub incompatible: Vec<String>,
    pub publisher: Publisher,
}

impl Package {
    /// Why it cannot be used here; empty when it can.
    pub fn obstacles(&self) -> Vec<&str> {
        let elsewhere = !self.clients.is_empty() && !self.clients.iter().any(|c| c == THIS_CLIENT);
        let server = self.incompatible.iter().map(String::as_str);
        server.chain(elsewhere.then_some("other_client")).collect()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PackageDetail {
    #[serde(flatten)]
    pub package: Package,
    pub description: Option<String>,
    pub changelog: Option<String>,
    pub homepage: Option<String>,
    pub source: Option<String>,
    pub public_key: String,
    /// `revoked` when it was stopped for everybody, and why.
    pub state: String,
    pub reason: Option<String>,
}

/// A package this account has or, for a plugin, a community.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct InstalledPackage {
    pub id: String,
    pub package_id: String,
    pub kind: String,
    pub version: String,
    pub name: String,
    pub permissions: Vec<String>,
    pub server_id: Option<String>,
    /// Why it was stopped. It must not be used any longer.
    pub blocked: Option<String>,
    /// The newer version there is.
    pub update: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct PackagePage {
    pub packages: Vec<Package>,
    pub total: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct PackageKind {
    pub kind: String,
    #[serde(default)]
    pub categories: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PackageQuery {
    pub kind: String,
    pub words: String,
    /// All of them when empty.
    pub category: String,
    pub offset: usize,
}

/// What the person agreed to: exactly this version with exactly these permissions.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PackageConsent {
    pub id: String,
    pub version: String,
    pub permissions: Vec<String>,
    /// The community that gets a plugin.
    pub server: Option<String>,
    /// The new key of the publisher, when they were shown that it is another one.
    pub key: Option<String>,
}

/// The file as its publisher signed it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Signed {
    version: String,
    signature: String,
    public_key: String,
    package: String,
}

impl Signed {
    /// What is in it, when the owner of `key` signed exactly this package.
    fn opened(&self, id: &str, version: &str, key: &str) -> Option<Value> {
        let bytes = |text: &str| URL_SAFE_NO_PAD.decode(text).ok();
        let message = format!("bridge-package/v1\n{}", self.package);
        let theirs =
            ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, bytes(key)?);
        let signature = bytes(&self.signature)?;
        theirs.verify(message.as_bytes(), &signature).ok()?;
        let content: Value = serde_json::from_str(&self.package).ok()?;
        let named = content["id"] == id && content["version"] == version;
        (named && self.public_key == key && self.version == version).then_some(content)
    }
}

fn typed<T: DeserializeOwned>(value: Value) -> Result<T> {
    serde_json::from_value(value).map_err(|e| ApiError::Decode(e.to_string()))
}

fn path_of(id: &str) -> String {
    format!("/api/v1/marketplace/packages/{}", url_encode(id))
}

impl Api {
    /// The kinds of packages with their categories.
    pub async fn package_kinds(&self, token: &str) -> Result<Vec<PackageKind>> {
        let path = "/api/v1/marketplace/categories";
        let answer = self.answered(Method::GET, path, token, RawBody::None);
        typed(answer.await?["kinds"].take())
    }

    pub async fn packages(&self, token: &str, query: &PackageQuery) -> Result<PackagePage> {
        let mut path = format!(
            "/api/v1/marketplace/packages?kind={}&limit={PACKAGES_PER_PAGE}&offset={}",
            url_encode(&query.kind),
            query.offset
        );
        for (name, value) in [("q", query.words.trim()), ("category", &query.category)] {
            if !value.is_empty() {
                path = format!("{path}&{name}={}", url_encode(value));
            }
        }
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?)
    }

    pub async fn package(&self, token: &str, id: &str) -> Result<PackageDetail> {
        let path = path_of(id);
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?)
    }

    /// What this account has or, with `server`, what that community has.
    pub async fn installed_packages(
        &self,
        token: &str,
        server: Option<&str>,
    ) -> Result<Vec<InstalledPackage>> {
        let of = server.map(|server| format!("?serverId={}", url_encode(server)));
        let path = format!("/api/v1/marketplace/installs{}", of.unwrap_or_default());
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        typed(answer.await?["installs"].take())
    }

    /// The content of a version; `None` when it is not what the owner of `key` signed.
    pub async fn package_content(
        &self,
        token: &str,
        id: &str,
        version: &str,
        key: &str,
    ) -> Result<Option<Value>> {
        let path = format!("{}/versions/{}/download", path_of(id), url_encode(version));
        let answer = self.answered(Method::GET, &path, token, RawBody::None);
        let signed: Signed = typed(answer.await?)?;
        Ok(signed.opened(id, version, key))
    }

    pub async fn install_package(&self, token: &str, consent: &PackageConsent) -> Result<()> {
        let mut body = json!({
            "packageId": consent.id,
            "version": consent.version,
            "acceptedPermissions": consent.permissions,
        });
        if let Some(server) = &consent.server {
            body["serverId"] = server.as_str().into();
        }
        if let Some(key) = &consent.key {
            body["acceptedKey"] = key.as_str().into();
        }
        let path = "/api/v1/marketplace/installs";
        self.finish(Method::POST, path, token, RawBody::Json(body))
            .await
    }

    pub async fn remove_package(&self, token: &str, install: &str) -> Result<()> {
        let path = format!("/api/v1/marketplace/installs/{}", url_encode(install));
        self.finish(Method::DELETE, &path, token, RawBody::None)
            .await
    }

    /// Makes a community from a template.
    pub async fn use_template(
        &self,
        token: &str,
        id: &str,
        version: &str,
        name: &str,
    ) -> Result<()> {
        let body = RawBody::Json(json!({ "version": version, "name": name }));
        let path = format!("{}/use", path_of(id));
        self.finish(Method::POST, &path, token, body).await
    }

    pub async fn report_package(
        &self,
        token: &str,
        id: &str,
        version: &str,
        reason: &str,
        detail: &str,
    ) -> Result<()> {
        let body = json!({ "reason": reason, "detail": detail, "version": version });
        let path = format!("{}/report", path_of(id));
        self.finish(Method::POST, &path, token, RawBody::Json(body))
            .await
    }
}

#[cfg(test)]
mod tests {
    use ring::signature::{Ed25519KeyPair, KeyPair};

    use super::*;

    fn signed(seed: u8, package: &str) -> (Signed, String) {
        let pair = Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap();
        let key = URL_SAFE_NO_PAD.encode(pair.public_key().as_ref());
        let message = format!("bridge-package/v1\n{package}");
        let signed = Signed {
            version: "1.0.0".into(),
            signature: URL_SAFE_NO_PAD.encode(pair.sign(message.as_bytes())),
            public_key: key.clone(),
            package: package.into(),
        };
        (signed, key)
    }

    #[test]
    fn only_what_the_publisher_signed_is_opened() {
        let text = r#"{"id":"ada.sea","version":"1.0.0","content":{"look":{}}}"#;
        let (good, key) = signed(1, text);
        assert!(good.opened("ada.sea", "1.0.0", &key).is_some());
        assert!(good.opened("ada.lake", "1.0.0", &key).is_none(), "another");
        assert!(good.opened("ada.sea", "1.0.1", &key).is_none(), "version");
        let (_, other) = signed(2, text);
        assert!(good.opened("ada.sea", "1.0.0", &other).is_none(), "key");
        let mut changed = good.clone();
        changed.package = text.replace("{}", "{ }");
        assert!(changed.opened("ada.sea", "1.0.0", &key).is_none(), "text");
        let mut cut = good.clone();
        cut.signature.pop();
        assert!(cut.opened("ada.sea", "1.0.0", &key).is_none(), "signature");
        // The server says it is somebody else's: then one of the two is wrong.
        let mut told = good;
        told.public_key = other;
        assert!(told.opened("ada.sea", "1.0.0", &key).is_none());
    }

    #[test]
    fn a_package_for_another_program_says_so() {
        let one: PackageDetail = serde_json::from_value(json!({
            "id": "ada.sea", "kind": "theme", "version": "1.0.0", "name": "Sea", "summary": "s",
            "category": "dark", "tags": [], "license": "MIT", "permissions": [], "clients": ["web"],
            "featured": false, "installs": 3, "incompatible": ["needs_newer_bridge"],
            "publisher": {"handle": "ada", "name": "Ada", "verified": false, "domain": null},
            "homepage": null, "publicKey": "k", "state": "listed", "reason": null, "versions": []
        }))
        .unwrap();
        assert_eq!((&*one.public_key, &*one.state), ("k", "listed"));
        let why = one.package.obstacles();
        assert_eq!(why, ["needs_newer_bridge", "other_client"]);
        let here = Package {
            clients: vec!["native".into()],
            ..Package::default()
        };
        assert!(here.obstacles().is_empty());
    }
}
