# ADR-0018: Native mobile clients — Kotlin/Compose and Swift/SwiftUI on the shared Rust core

**Status:** Accepted by the project owner, 2026-12-27 ([directive 46](MASTER-DIRECTIVES.md)). Work starts now, beside P7–P10, not after it.
**Supersedes:** [ADR-0014](ADR-0014-cross-platform-client-architecture.md) **D3** (React Native) and, for phones, **D4** and **D5** (a TypeScript core shared with the phones). ADR-0014 D1 (web) and D6 (media engine) stay. [ADR-0015](ADR-0015-rust-gpui-desktop-target.md) stays; only its sentence "mobile unchanged" ends here.

## Decision

| Client | Interface | Below it |
|---|---|---|
| Android | Kotlin, Jetpack Compose | `rust/bridge-mobile` through generated Kotlin bindings |
| iOS | Swift, SwiftUI | `rust/bridge-mobile` through generated Swift bindings |
| Desktop | Rust, GPUI | the same crates, directly |
| Web | TypeScript, Svelte | as before |
| Server | Node.js, TypeScript | as before |

1. **One crate is the door.** `rust/bridge-mobile` offers what a phone needs from `bridge-net`, `bridge-core`, `bridge-e2ee` and `bridge-game-core`. The bindings are generated with UniFFI from that crate, never written by hand. Its interface is typed; no JSON crosses it.
2. **Rules live in Rust, pictures and system services in Kotlin and Swift.** Which message is where in a list, what is waiting, what an acknowledgement replaces, when a session is renewed: once, in Rust, with tests. Camera, microphone, notifications, passkeys, calls and the key store of the system: Kotlin and Swift.
3. **Secrets stay in the key store of the system.** The refresh token and account keys are handed to an interface that the app implements with Android Keystore or the iOS Keychain (this device only, after first unlock). Access tokens are never handed to Kotlin or Swift, never logged and never written down. If the key store refuses, the person is signed in until the app closes and is told so; there is no plain-text fallback.
4. **The Capacitor apps stay** built, tested and shippable until the native ones pass every row of [NATIVE-PARITY.md](mobile/NATIVE-PARITY.md) and have been accepted on real devices. Until then the native apps have the identifier `com.bridge.app.next` and are not published. On replacement they take over `com.bridge.app`.
5. **Unsafe code** is forbidden in the workspace. `bridge-mobile` is the exception, because generated bindings need it; it contains none of its own.

## Why UniFFI and not hand-written JNI and C

One definition gives both languages the same names, errors, async calls and object lifetimes, and a mismatch between library and bindings is refused when the app starts. By hand it would be two sets of unsafe code to keep the same.

## What decides whether the Capacitor apps may go

- every row of NATIVE-PARITY.md at least `live`, none a placeholder;
- a person who is signed in to the old app is not signed out without a word, and keeps unsent messages (migration row);
- real devices: calls with the screen locked, Bluetooth, changes of network, notifications from a closed app, passkeys;
- battery, memory and start measured beside the Capacitor app on the same device;
- TalkBack and VoiceOver used by people.

## Consequences

- CI builds the crate for four Android and two iOS targets and runs both apps' tests.
- What the phones need in the shared crates is added there, so the desktop gets it too.
- Two user interfaces have to be kept alike; the texts come from the one catalogue of ten languages and the colours from the one table of themes, both generated.
