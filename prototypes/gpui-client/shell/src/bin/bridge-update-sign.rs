//! Release tool for signed update manifests (owner use; see
//! docs/p7-p10-offline/GPUI-UPDATE-SIGNING.md).
//!
//! ```text
//! bridge-update-sign keygen --out <secret-key-file>      new Ed25519 key, owner-only file
//! bridge-update-sign pubkey --key <secret-key-file>      print public key and key id
//! bridge-update-sign sign   --key <secret-key-file> --manifest <manifest.json> [--out <sig>]
//! bridge-update-sign verify --pubkey <base64> --manifest <manifest.json> --signature <sig>
//!                           --installed <version> --channel stable|beta [--target <os-arch>]
//! ```
//!
//! `keygen` refuses to write inside a source checkout (any ancestor holding `.git` or
//! `.evren-handoff`), so a private key cannot land in the repository by accident.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use bridge_shell::fsutil;
use bridge_shell::update::manifest::{self, Channel, Decision, Policy, TrustStore};
use bridge_shell::update::version::Version;
use ed25519_dalek::SigningKey;
use zeroize::Zeroizing;

fn usage() -> ExitCode {
    eprintln!(
        "usage: bridge-update-sign keygen --out FILE | pubkey --key FILE | sign --key FILE --manifest FILE [--out FILE] |\n       verify --pubkey B64 --manifest FILE --signature FILE --installed VERSION --channel stable|beta [--target OS-ARCH]"
    );
    ExitCode::from(2)
}

fn flags(args: &[String]) -> Option<HashMap<String, String>> {
    let mut map = HashMap::new();
    let mut it = args.iter();
    while let Some(flag) = it.next() {
        let name = flag.strip_prefix("--")?;
        map.insert(name.to_owned(), it.next()?.clone());
    }
    Some(map)
}

fn inside_source_tree(path: &Path) -> bool {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    absolute
        .ancestors()
        .skip(1)
        .any(|dir| dir.join(".git").exists() || dir.join(".evren-handoff").exists())
}

fn read_key(path: &Path) -> Result<SigningKey, String> {
    let text = Zeroizing::new(
        String::from_utf8(fsutil::read_limited(path, 256).map_err(|e| e.to_string())?)
            .map_err(|_| "key file is not UTF-8".to_string())?,
    );
    let seed = Zeroizing::new(
        B64.decode(text.trim())
            .map_err(|_| "key file is not base64".to_string())?,
    );
    let seed: &[u8; 32] = seed
        .as_slice()
        .try_into()
        .map_err(|_| "key file does not hold a 32-byte seed".to_string())?;
    Ok(SigningKey::from_bytes(seed))
}

fn run(command: &str, f: &HashMap<String, String>) -> Result<(), String> {
    let need = |name: &str| {
        f.get(name)
            .cloned()
            .ok_or_else(|| format!("missing --{name}"))
    };
    match command {
        "keygen" => {
            let out = PathBuf::from(need("out")?);
            if inside_source_tree(&out) {
                return Err("refusing to write a private key inside a source checkout".into());
            }
            let mut seed = Zeroizing::new([0u8; 32]);
            getrandom::getrandom(seed.as_mut()).map_err(|e| e.to_string())?;
            let key = SigningKey::from_bytes(&seed);
            let encoded = Zeroizing::new(format!("{}\n", B64.encode(seed.as_ref())));
            let mut file =
                fsutil::create_new_private(&out).map_err(|e| format!("{}: {e}", out.display()))?;
            std::io::Write::write_all(&mut file, encoded.as_bytes()).map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
            println!("public_key={}", B64.encode(key.verifying_key().as_bytes()));
            println!("key_id={}", manifest::key_id(&key.verifying_key()));
            Ok(())
        }
        "pubkey" => {
            let key = read_key(Path::new(&need("key")?))?;
            println!("public_key={}", B64.encode(key.verifying_key().as_bytes()));
            println!("key_id={}", manifest::key_id(&key.verifying_key()));
            Ok(())
        }
        "sign" => {
            let key = read_key(Path::new(&need("key")?))?;
            let manifest_path = PathBuf::from(need("manifest")?);
            let bytes = fsutil::read_limited(&manifest_path, manifest::MAX_MANIFEST_BYTES)
                .map_err(|e| e.to_string())?;
            let signature = manifest::sign(&bytes, &key).map_err(|e| e.to_string())?;
            let out = f.get("out").map(PathBuf::from).unwrap_or_else(|| {
                let mut p = manifest_path.clone().into_os_string();
                p.push(".sig");
                PathBuf::from(p)
            });
            let json = serde_json::to_vec(&signature).map_err(|e| e.to_string())?;
            fsutil::write_atomic(&out, &json).map_err(|e| e.to_string())?;
            println!(
                "signed {} with {} -> {}",
                manifest_path.display(),
                signature.key_id,
                out.display()
            );
            Ok(())
        }
        "verify" => {
            let trust =
                TrustStore::from_base64(&[need("pubkey")?.as_str()]).map_err(|e| e.to_string())?;
            let bytes =
                fsutil::read_limited(Path::new(&need("manifest")?), manifest::MAX_MANIFEST_BYTES)
                    .map_err(|e| e.to_string())?;
            let sig = fsutil::read_limited(
                Path::new(&need("signature")?),
                manifest::MAX_SIGNATURE_BYTES,
            )
            .map_err(|e| e.to_string())?;
            let channel = match need("channel")?.as_str() {
                "stable" => Channel::Stable,
                "beta" => Channel::Beta,
                other => return Err(format!("unknown channel {other}")),
            };
            let policy = Policy {
                channel,
                installed: Version::parse(&need("installed")?).map_err(|e| e.to_string())?,
                target: f
                    .get("target")
                    .cloned()
                    .unwrap_or_else(manifest::current_target),
                now_unix: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|e| e.to_string())?
                    .as_secs(),
                floor: None,
            };
            match manifest::verify(&bytes, &sig, &trust, &policy).map_err(|e| e.to_string())? {
                Decision::UpToDate { .. } => println!("valid: up to date"),
                Decision::Update { update, .. } => println!(
                    "valid: update to {} ({} bytes, {})",
                    update.version, update.artifact.size, update.artifact.url
                ),
            }
            Ok(())
        }
        _ => Err(format!("unknown command {command}")),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some((command, rest)) = args.split_first() else {
        return usage();
    };
    let Some(f) = flags(rest) else {
        return usage();
    };
    match run(command, &f) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("bridge-update-sign: {e}");
            ExitCode::FAILURE
        }
    }
}
