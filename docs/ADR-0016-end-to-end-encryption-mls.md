# ADR-0016: End-to-end encryption of private conversations with MLS

**Status:** Implemented on the native client, tested over a real server on Linux; the web client
reads and writes since 2026-12-30. **Not reviewed
independently, and not to be called production-ready until it is.** 2026-12-24.

## Decision

1. The protocol is **MLS (RFC 9420)** and the implementation is **OpenMLS 0.10**. Bridge adds no
   cryptography of its own (`rust/bridge-e2ee`). Suite: `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`,
   private wire format, padding to 128 bytes, no keys kept of past epochs.
2. **Every device is a member of its own**, with its own keys. The server hands out key packages,
   keeps one order of the messages and lets one change of members through at a time. It cannot read
   or alter what is said.
3. **Encryption is begun by a person** in a conversation, after a confirmation, and is never taken
   back by the client or the server. What was said before stays readable where it was: old messages are
   not converted. The server refuses anything readable in such a conversation
   (`ENCRYPTED_CONVERSATION`, `NOT_SEALED`), so a wrong or old client cannot fall back to plain text.
4. **Keys are kept only in the key store of the operating system.** Where there is none, encryption
   is off and says so; keys are never written unprotected. **A browser has no such store, so the web
   client keeps no key at all** (owner's decision, 2026-12-30): each time the device opens, the key is
   derived from the WebAuthn PRF output of the person's passkey (HKDF-SHA256, salt and info bound to
   the account) and handed once to a dedicated worker. A browser or passkey without PRF keeps
   encryption off and says so. The device's rows are sealed with that key in IndexedDB and go with an
   erasure of the account; only which passkey was used is remembered.
5. **Files and voice messages** are sealed on the device with a key of their own (AES-256-GCM); the key
   travels inside the encrypted message. The server keeps opaque bytes: at most 12 MiB each,
   512 MiB per person, 90 days.
6. **Pictures lose place, device and time before they are sealed.** The server does this to all other
   uploads and cannot here. Both implementations are held to the same recorded cases
   (`rust/bridge-e2ee/tests/photos.json`).

### Why MLS and not the Signal Protocol

Conversations here have several devices per person and groups. With the Signal Protocol each pair of
devices has a session and groups need sender keys, whose recovery after a compromise depends on
every sender. MLS gives forward secrecy and recovery after a compromise for the whole group with one
mechanism, is an IETF standard, and has a maintained Rust implementation with a permissive licence.
What it asks for is one order of changes, and Bridge has a server that can give it.

## What it protects against, and what shows it

| Threat | Control | Evidence |
|---|---|---|
| A curious operator, a stolen database | Only sealed bytes leave the device | Live: database dump and server log searched for a marker as text, base64 and hex; none, while the readable control marker was found |
| The server adds a device of its own | A further device of a person is accepted only from one of that person's own devices, after its code was typed there | Tests with a server that tries; live |
| The server replaces the keys of a person | Keys are remembered; a change is reported; a safety code to compare | Tests; the same code seen on both clients live |
| A device is lost | Signing it out removes it from every conversation with the next message | Live |
| Keys of today are stolen | Earlier messages stay closed (ratchets); later ones close again after a change of keys, at the latest after 200 messages or 7 days of use | Tests |
| Messages repeated, reordered, altered or held back in the middle | Refused, or the conversation stops and says so | Tests |
| A client is killed at any moment | Keys and message are written in one transaction | Tests; live restart |
| Somebody blocked or removed | No messages, keys or files for them | Tests against PostgreSQL |

## What it does not protect

- The server knows **who** is in a conversation, **when** something is sent, and about how long it is
  (rounded to 128 bytes; the size of a file is not hidden).
- The server can hold back the **newest** messages, and nobody is told.
- Until two people compare their safety code, a server that lied **from the very beginning** is not found.
- Malware on a device, somebody who looks over a shoulder, and the other person themselves.
- An old copy of the store put back by somebody with access to the computer.
- **Calls**: they are protected on the way (DTLS-SRTP), and the media server can hear them.

## Consequences for the rest of Bridge

| Part | In an encrypted conversation |
|---|---|
| Web client | Reads and writes after the person opens the device with a passkey (point 4). The same module as the desktop (`rust/bridge-e2ee-wasm`) runs in a worker of its own, whose policy alone allows WebAssembly to compile (`server/app/e2eeWorkerCsp.ts`); the page's policy does not |
| Phone clients | Read and write, with the same module and the same courier rules as the desktop (`rust/bridge-mobile/src/sealed.rs`). The device's file is in a folder backups leave out; its key is in the phone's Keystore or Keychain, so a copy of the file elsewhere cannot be opened. Reactions and replies are not carried yet and are not offered |
| Search | The server finds nothing |
| Notifications | Say who, never what. The desktop shows the text only from its own copy |
| Moderation, automod, AI | See nothing. Private conversations have no moderators, so their messages cannot be reported; a person can be blocked |
| Bots and webhooks | Not present |
| A new device | Sees nothing from before it joined, unless a backup is restored on it |
| Backups | Made on the device, sealed with a recovery key that only the person has. They hold messages and the keys of files, not the files |
| Export of personal data | Says when and where the person wrote, and that the server cannot read what |
| Erasure of an account | Devices, keys and files go; sealed lines lose their author |

## Private channels of a server

Not covered. Who may see a channel changes with roles, at any hour and without a member device being
there to let the new one in; moderation, search, bots and history are what people use such channels for.
An encrypted group already serves a small closed circle. Encrypted channels would need an owner's
decision on giving up those functions there.

## Older pieces

`server/lib/e2e.ts`, `server/lib/channelE2EE.ts`, `channelE2EEHandlers.ts` and `BRIDGE_E2EE_ENABLED` are
from an earlier design (X3DH bundles, wrapped channel keys) without a client. They stay off, are not
part of this, and are kept until the owner has them removed. The feature flags the server announces
(`features.e2ee`, `/api/e2e/feature-status`) stay `false`: they would be read as a promise for all clients.

## Computers of the future (post-quantum), looked at on 2026-12-27

What somebody records today could be opened later by a large quantum computer: the key agreement (X25519) is what
is at risk. Signatures would have to be forged while a conversation goes on, so they are not urgent.

- The standard way for MLS is a hybrid, ML-KEM-768 together with X25519: it holds as long as one of the two does.
  [draft-ietf-mls-pq-ciphersuites](https://datatracker.ietf.org/doc/draft-ietf-mls-pq-ciphersuites/) describes it. The
  newest version found (06, July 2026) is still a draft, not an RFC; its numbers may change.
- The library in use has it: `openmls_traits` 0.7.0 and `openmls_rust_crypto` 0.7.0 know
  `MLS_128_MLKEM768X25519_AES256GCM_SHA384_Ed25519` behind the feature `draft-ietf-mls-pq-ciphersuites`.
- **Not switched on.** A group cannot change its suite; it has to be begun again. With a number that may still change,
  devices of two versions could no longer talk, and nobody outside has reviewed what is there now.
- **When it becomes an RFC and OpenMLS has it without the feature:** offer key packages of both suites, begin new
  conversations with the hybrid when every device has it, and begin old ones again. Nobody goes back from the hybrid
  to the older suite without being told. Nothing of our own is invented for it.

## Before it may be called ready

1. An independent review of `rust/bridge-e2ee`, the courier (`prototypes/gpui-client/app/src/sealed`)
   and the delivery routes (`server/routes/e2ee.ts`).
2. The key stores of Windows, macOS and a real Linux desktop. So far a stand-in was used.
3. The web client and the phone clients exist (2026-12-30) and are held to the same courier rules
   as the desktop by their tests. The web module still needs a CI job that builds it and runs its
   own tests in Node, which waits on the owner; the phones' screens are compiled only in CI, and
   nobody has used them on a real phone yet.
