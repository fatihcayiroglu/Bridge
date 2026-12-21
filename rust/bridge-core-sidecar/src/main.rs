//! `bridge-core-sidecar`: reads one JSON launch line on stdin
//! `{"token":"<64 hex>","userId":"…","db":"/path/cache.sqlite","keySource":"os","runDir":"/path/new-dir"}`,
//! prints its endpoint on stdout, then serves the authenticated
//! `BRIDGE-IPC/2` framing (see the library docs) until stdin closes.
//!
//! - Unix prints `{"socket":"<runDir>/core.sock"}`.
//! - Windows prints `{"pipe":"\\\\.\\pipe\\bridge-core-<hex>"}`. It ignores
//!   `runDir`: the pipe name is random and its DACL is owner-only.
//!
//! The OS credential store holds account keys for durable sessions. A
//! legacy launch with no `keySource` can supply `keyHex` for an isolated
//! injected-key session. OS-keyed launches refuse any `keyHex` field.

#[cfg(any(unix, windows))]
mod launch {
    use std::io::{BufRead, Read};
    use std::path::Path;
    use std::sync::Arc;

    use bridge_core::crypto::LocalKey;
    #[cfg(any(target_os = "linux", windows))]
    use bridge_core::device::LocalDevice;
    use bridge_core::service::{CapabilityToken, CoreService};
    use bridge_core::sqlite::SqliteRecordBackend;
    use bridge_core::store::{EncryptedLocalStore, MemoryErasureRegistry, MemoryKeyProvider};
    use bridge_core_sidecar::Limits;
    use serde_json::Value;
    use zeroize::Zeroizing;

    const MAX_LAUNCH_BYTES: usize = 8 * 1024;

    fn field<'a>(launch: &'a Value, key: &str) -> Result<&'a str, String> {
        launch
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("launch line: {key} must be a string"))
    }

    fn secret(launch: &mut Value, key: &str) -> Result<Zeroizing<String>, String> {
        match launch.get_mut(key).map(Value::take) {
            Some(Value::String(value)) => Ok(Zeroizing::new(value)),
            _ => Err(format!("launch line: {key} must be a string")),
        }
    }

    fn local_key(hex: &str) -> Result<LocalKey, String> {
        let invalid = || "launch line: keyHex must be 64 hex digits".to_owned();
        if hex.len() != 64 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        let mut bytes = Zeroizing::new([0_u8; 32]);
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte =
                u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).map_err(|_| invalid())?;
        }
        Ok(LocalKey::from_bytes(&bytes))
    }

    #[cfg(any(target_os = "linux", windows))]
    fn os_keyed_service(
        token: CapabilityToken,
        database: &Path,
        user_id: &str,
    ) -> Result<(CoreService, std::fs::File), String> {
        if !database.is_absolute() {
            return Err("OS-keyed storage requires an absolute database path".into());
        }
        let database = match database.canonicalize() {
            Ok(path) => path,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                // A dangling symlink must not give a second spelling to this
                // device's lease. Canonicalize the existing parent for new DBs.
                if database.symlink_metadata().is_ok() {
                    return Err("OS-keyed database path cannot be resolved".into());
                }
                let parent = database.parent().and_then(|path| path.canonicalize().ok());
                let file = database.file_name();
                parent
                    .zip(file)
                    .map(|(parent, file)| parent.join(file))
                    .ok_or("OS-keyed database path cannot be resolved")?
            }
            Err(_) => return Err("OS-keyed database path cannot be resolved".into()),
        };
        // One owner for this canonical sidecar database. Hold the file open
        // through the full process lifetime, including shutdown and erasure.
        // The marker stays in the application's private directory, so all
        // subsequent processes take the lock on the same file.
        let mut lock_path = database.as_os_str().to_owned();
        lock_path.push(".bridge-core-sidecar.lock");
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lease = options
            .open(lock_path)
            .map_err(|_| "OS-keyed device storage lock cannot be opened")?;
        lease
            .try_lock()
            .map_err(|_| "OS-keyed device storage is already owned or cannot be locked")?;
        let device = LocalDevice::open_with_os_keystore(&database).map_err(|e| e.to_string())?;
        let service =
            CoreService::with_local_device(token, device, user_id).map_err(|e| e.to_string())?;
        Ok((service, lease))
    }

    fn serve_os_keyed(
        launch: &Value,
        token: CapabilityToken,
        database: &Path,
        user_id: &str,
    ) -> Result<(), String> {
        #[cfg(any(target_os = "linux", windows))]
        {
            #[cfg(unix)]
            field(launch, "runDir")?;
            let (service, _device_lease) = os_keyed_service(token, database, user_id)?;
            listen(launch, Arc::new(service))
        }
        #[cfg(not(any(target_os = "linux", windows)))]
        {
            let _ = (launch, token, database, user_id);
            Err("OS-keyed local-first storage is unavailable on this platform".into())
        }
    }

    /// Bind the private endpoint, announce it, exit when stdin closes, serve.
    #[cfg(unix)]
    fn listen(launch: &Value, service: Arc<CoreService>) -> Result<(), String> {
        use bridge_core_sidecar::{bind_private, serve};
        let (listener, path) = bind_private(std::path::Path::new(field(launch, "runDir")?))
            .map_err(|e| e.to_string())?;
        println!("{}", serde_json::json!({"socket": path}));
        exit_with_parent();
        serve(listener, service, Limits::default()).map_err(|e| e.to_string())
    }

    #[cfg(windows)]
    fn listen(_launch: &Value, service: Arc<CoreService>) -> Result<(), String> {
        use bridge_core_sidecar::pipe::{bind_pipe, serve_pipe};
        let listener = bind_pipe().map_err(|e| e.to_string())?;
        println!("{}", serde_json::json!({"pipe": listener.name()}));
        exit_with_parent();
        serve_pipe(listener, service, Limits::default()).map_err(|e| e.to_string())
    }

    /// Exit when the parent closes stdin (or dies).
    fn exit_with_parent() {
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
            std::process::exit(0);
        });
    }

    pub fn run() -> Result<(), String> {
        let mut line = Zeroizing::new(String::new());
        std::io::stdin()
            .lock()
            .take((MAX_LAUNCH_BYTES + 1) as u64)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
        if line.len() > MAX_LAUNCH_BYTES || !line.ends_with('\n') {
            return Err("invalid launch line length or terminator".into());
        }
        let mut launch: Value =
            serde_json::from_str(&line).map_err(|_| "launch line is not JSON")?;
        drop(line);
        let token_hex = secret(&mut launch, "token")?;
        let token = CapabilityToken::from_hex(&token_hex).map_err(|e| e.to_string())?;
        drop(token_hex);
        if let Some(key_source) = launch.get("keySource") {
            if key_source.as_str() != Some("os") {
                let _ = secret(&mut launch, "keyHex");
                return Err("launch line: keySource must be os when present".into());
            }
            if launch.get("keyHex").is_some() {
                let _ = secret(&mut launch, "keyHex");
                return Err("launch line: OS-keyed storage forbids keyHex".into());
            }
            let user_id = field(&launch, "userId")?;
            let database = Path::new(field(&launch, "db")?);
            return serve_os_keyed(&launch, token, database, user_id);
        }

        let key_hex = secret(&mut launch, "keyHex")?;
        let key = local_key(&key_hex)?;
        drop(key_hex);
        let user_id = field(&launch, "userId")?;
        let keys = Arc::new(MemoryKeyProvider::new());
        keys.insert(user_id, key);
        let backend =
            SqliteRecordBackend::open(field(&launch, "db")?).map_err(|e| e.to_string())?;
        let store = EncryptedLocalStore::with_key_provider(
            user_id,
            Arc::new(backend),
            keys,
            Arc::new(MemoryErasureRegistry::new()),
        )
        .map_err(|e| e.to_string())?;
        let service = Arc::new(CoreService::new(token));
        service
            .open_session(Arc::new(store))
            .map_err(|e| e.to_string())?;
        listen(&launch, service)
    }
}

#[cfg(any(unix, windows))]
fn main() {
    if let Err(message) = launch::run() {
        eprintln!("bridge-core-sidecar: {message}");
        std::process::exit(2);
    }
}

#[cfg(not(any(unix, windows)))]
fn main() {
    eprintln!("bridge-core-sidecar requires a Unix socket or Windows named pipe transport");
    std::process::exit(2);
}
