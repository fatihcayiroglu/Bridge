# GPUI desktop client: update signing, key management and secure installation

Owner: workstream G5 (native platform shell). Code: `prototypes/gpui-client/shell/src/update/`,
`src/bin/bridge-update-sign.rs`, `src/bin/bridge-launcher.rs`, `packaging/`.
Status, 11 December 2026: verification, staging, install layout and tooling are implemented and tested.
**No production signing key exists.** Creating one is an owner action (§3). Until then every GPUI
build refuses every update (`UpdateError::NoTrustedKeys`, `update::Disabled::NoTrustedKeys`).

## 1. What changes compared with Electron

Electron (`electron/updatePolicy.ts`) trusted electron-updater. It accepted an installer whose
SHA-512 came from the same feed, and it accepted Authenticode only when the feed named a
publisher. Unsigned channels were allowed when the build said so. The GPUI client has:

- **One trust root that does not depend on the transport.** It is an Ed25519 public key compiled into the
  binary (`PRODUCTION_PUBLIC_KEYS` in `update/manifest.rs`). TLS, the CDN and the hosting
  account are not trusted. Whoever controls them can serve files but cannot make the client
  accept them.
- **No unsigned channel.** No flag, environment variable or manifest field disables
  verification. Development builds do not update at all, just as in Electron.
- OS code signing (Authenticode, Developer ID with notarization) stays as well. It is a
  second, independent layer that the OS enforces at launch (§5).

## 2. What the client verifies (fail closed, in this order)

Each release publishes `manifest.json` and `manifest.json.sig`.

1. The trust store is not empty.
2. Size limits: manifest ≤ 64 KiB, signature file ≤ 1 KiB.
3. `manifest.json.sig` is `{"algorithm":"ed25519","key_id":"ed25519:<16 hex>","signature":"<base64>"}`
   (unknown fields are rejected). `key_id` must name a trusted key.
4. **Ed25519 strict verification** (RFC 8032; `verify_strict` rejects malleable and small-order
   inputs) of the signature over `"bridge-desktop-update-manifest/v1\n" || manifest bytes`.
   The domain-separation prefix means a signature made for any other purpose never verifies
   here. Nothing in the manifest is parsed before this step succeeds.
5. Manifest JSON, with unknown fields rejected: `schema` = 1, `product` = `bridge-desktop`,
   and `channel` equal to the client's channel. Prereleases are accepted only on `beta`.
6. Time window: `published_at` is at most 10 minutes in the future, `expires_at` is later than
   `published_at`, validity is at most 30 days, and the manifest has not expired.
   This bounds freeze attacks (serving an old, still-signed manifest forever).
7. Replay and rollback, against the persisted floor (`update-floor.json`, the highest version and
   `published_at` ever accepted):
   - an older version is rejected (`Rollback`);
   - an older `published_at` is rejected (`StaleManifest`);
   - a corrupt floor file is an error, never "no floor";
   - a version lower than the installed one is `Downgrade`.
8. Exactly one artifact for this `<os>-<arch>`, with these checks:
   - `kind` = `binary`;
   - `file_name` is a single safe path component;
   - `url` is `https://`, without credentials, whitespace or backslashes;
   - 0 < `size` ≤ 2 GiB;
   - `sha256` is 64 lowercase hex characters.
9. **Staged download** (`update/stage.rs`):
   - bytes go to a new owner-only temporary file;
   - writing stops the moment the size exceeds the signed size;
   - at the end, the length and SHA-256 must equal the signed values;
   - only then does the file get its final name;
   - any failure, or abandoning the download, deletes the partial file.
10. **Install** (`update/layout.rs`):
    - the staged file is hashed again;
    - it is moved into `versions/<v>.installing-*`, hashed again there, then renamed to `versions/<v>/`;
    - it is recorded as *pending* in `install-state.json` (write to temp, fsync, rename, fsync directory).
11. **Trial and rollback:**
    - `bridge-launcher` runs a pending version at most twice (`BRIDGE_SHELL_TRIAL=1`);
    - the app calls `InstallRoot::mark_healthy(version)` once it has started properly, which makes the version current and keeps one previous version;
    - a version that never reports healthy is added to `bad`, is never run or installed again, and the launcher goes back to the current version.

Corrupt state files make the launcher fail with an error. They are never reset silently.

## 3. Key management (owner actions)

**Workstreams never create, hold or commit a production private key.** The repository holds
only public keys and the test-only key derivation in `update/manifest.rs` tests. That key is
derived at test time from a public constant, labelled `TEST ONLY`, and is not in
`PRODUCTION_PUBLIC_KEYS`.

### 3.1 Generate the release key (once, offline)

On an offline machine, or one that is not used for anything else, whose disk is encrypted:

```sh
bridge-update-sign keygen --out /media/OFFLINE-USB/bridge-update-2027.key
```

How it behaves:
- It writes a 32-byte seed (base64) to a new owner-only (0600) file. It refuses to overwrite.
- It refuses any path inside a source checkout (any ancestor with `.git` or `.evren-handoff`).
- It prints `public_key=<base64>` and `key_id=ed25519:<hex>`.

Keep two copies of the key file on separate encrypted offline media, stored in different places.
An HSM or a cloud KMS that can sign Ed25519 is a better home. That would be a paid resource, so
it needs the owner's decision. The tool can then be adapted to sign through the HSM, which keeps
the seed off disk.

### 3.2 Trust the key in the client

Add the printed `public_key` to `PRODUCTION_PUBLIC_KEYS` in `shell/src/update/manifest.rs` through the normal reviewed change. Record `key_id`, date and custodian in the release register. Builds made before this change cannot update and must be reinstalled; that is the intended fail-closed behaviour.

### 3.3 Rotation and compromise

- **Planned rotation:**
  1. Generate a new key.
  2. Ship a release that trusts both keys, signed with the old key.
  3. Once most installs run it, sign with the new key.
  4. Remove the old key in a later release.
- **Compromise:**
  1. Ship, signed with a key the attacker does not have (a second key added in advance is recommended), a release that removes the compromised key.
  2. Clients on older builds must be reinstalled manually; announce it.
  3. The floor (§2.7) stops the attacker from rolling those clients back below what they already accepted, and the 30-day validity cap limits replay.

## 4. Release procedure

1. Build `bridge-gpui` and `bridge-launcher` for each target in CI (no secrets in CI).
2. OS-sign the executables (§5).
3. Compute size and SHA-256 and write `manifest.json`:

   ```json
   {"schema":1,"product":"bridge-desktop","channel":"stable","version":"1.4.0",
    "published_at":1767225600,"expires_at":1768435200,
    "artifacts":[{"target":"windows-x86_64","kind":"binary","file_name":"bridge-gpui.exe",
      "url":"https://updates.example/stable/1.4.0/bridge-gpui.exe","size":51234567,
      "sha256":"<64 lowercase hex>"}]}
   ```

   `target` is Rust's `std::env::consts::OS`-`ARCH`: `windows-x86_64`, `linux-x86_64`,
   `linux-aarch64`, `macos-aarch64` or `macos-x86_64`.
4. On the offline signing machine: `bridge-update-sign sign --key <key> --manifest manifest.json`
   (it refuses a manifest that does not parse).
5. Check it before publishing: `bridge-update-sign verify --pubkey <b64> --manifest manifest.json
   --signature manifest.json.sig --installed <previous version> --channel stable --target <t>`.
6. Upload the artifacts first, then `manifest.json.sig` and `manifest.json` last. The manifest
   expires after at most 30 days, so a channel with no release must re-sign (with a new
   `published_at`) before `expires_at`.

## 5. Installers and OS code signing (owner actions; no certificates are bought by workstreams)

| OS | Definition | Layout | OS signing (owner) |
|---|---|---|---|
| Windows | `shell/packaging/windows/bridge.wxs` (WiX 5, per-user MSI) | `%LOCALAPPDATA%\Programs\Bridge\bridge-launcher.exe`, `versions\<v>\bridge-gpui.exe`. HKCU `bridge:` points at the launcher. Custom actions run `--bridge-shell-init` and, on uninstall, `--bridge-shell-remove` | Authenticode (OV or EV) on both executables and on the `.msi`. SmartScreen reputation follows the certificate. |
| macOS | `shell/packaging/macos/bundle.sh`, `Info.plist` (`CFBundleURLTypes` = `bridge`) | `Bridge.app` runs the launcher. Versions live in `~/Library/Application Support/Bridge/versions/`, so the signed bundle is never modified | Developer ID Application on the bundle **and on each version binary**. Notarization and stapling. Hardened runtime with microphone and camera entitlements. |
| Linux | `shell/packaging/linux/install-user.sh`, `uninstall-user.sh` | `$XDG_DATA_HOME/bridge/…`, desktop entry + `xdg-mime` for `x-scheme-handler/bridge` | The release archive is distributed with a detached signature by the same Ed25519 key, or a distribution-package signature. |

The launcher checks only the state file and the version layout. The hash checks happen when an
update is staged and installed (§2.9–2.10), and the OS enforces code signing on Windows and macOS.

## 6. How the app uses it

- `shell/src/update/check.rs` is one look at the feed: manifest and signature, `verify`, the floor
  (`update-floor.json`), the hash-checked download, `install_staged`. `bridge-net`'s `ReleaseFeed`
  fetches: HTTPS only, also after a redirect; no cookies, no account.
- `app/src/updates.rs` runs it a minute after the start and then at the usual interval, on its own
  thread. The feed address is set when a release is built (`BRIDGE_UPDATE_MANIFEST_URL`, the full
  `https://…/manifest.json`; the signature is at the same address plus `.sig`). Without it, or
  without a trusted key, nothing is requested. **Both are missing today, so updates are off.**
- A version that waits is offered as a button; it starts with the next launch otherwise. The
  launcher waits for the running app to end before it starts the new one.
- The app reports itself healthy when its window has been up for five seconds or was closed in the
  normal way. Two starts without that, and the launcher goes back to the version before.
- Installers record the version through `--bridge-shell-init` (also as a repair or upgrade; an older
  one is refused). `--bridge-shell-remove` clears what the app added: the MSI runs it on uninstall
  (refused while such a version runs), `uninstall-user.sh` on Linux. `Bridge.app` carries its first
  version and installs it in Application Support when it is opened. The person's data stays.

Tested: `shell/tests/update_flow.rs` (real launcher, processes and, on Linux and macOS, installers;
a key made for the run), `packaging/windows/test-msi.ps1` (CI only), the CI job *Installers*.

Not done: a release signed with the production key, OS signatures and notarization (§5, owner), and
a download from a real release host.
