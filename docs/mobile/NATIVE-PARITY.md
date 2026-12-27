# Native phones: what the Capacitor clients do, and what the native ones do

Directive 46, ADR-0018. The Capacitor clients stay until every row that applies to a phone is **accepted on a real
device**. This page is the list to check against; it is changed in the commit that changes the state of a row.

States, from least to most: `none` · `core` (the rule is in the shared Rust crate with tests, no screen) · `built` (screen
and system service are there) · `run` (the whole journey ran on an emulator or simulator against a real server) ·
`accepted` (a person did it on a real device). A simulator result is never written as `accepted`.

## What the phone itself gives

| # | Capability today | Where today | Android | iOS |
|---|---|---|---|---|
| S1 | Push: register, unregister, clear the number, open the right conversation from a tap | `POST /push/register`, `/unregister`, `/badge/clear`; channel `bridge_default` | none | none |
| S2 | Local notifications | `@capacitor/local-notifications` | none | none |
| S3 | Links `com.bridge.app://`, `bridge://` and `https://*.bridge.app` | intent filters, associated domains | none | none |
| S4 | Back button: closes what is on top, then leaves the app in the background | `mobile/` shell | none | – |
| S5 | Status bar, safe areas, keyboard: nothing under them | `StatusBar`, `Keyboard` | none | none |
| S6 | No network: say so, keep what was read, send what was written once it is back | `Network`, offline queue | none | none |
| S7 | Unlock with fingerprint or face | biometric plugin | none | none |
| S8 | Camera, one picture, up to ten pictures | `Camera` | none | none |
| S9 | Share out, open a link in the browser, haptics, number on the icon | plugins | none | none |
| S10 | Voice goes on in the background, with a bar to mute and leave | background audio | none | none |
| S11 | Keys of the local store in the system's vault | `mobile/plugins/local-first-crypto` | none | none |
| S12 | Permissions asked for when they are needed, and life goes on without them | manifests | none | none |

## What the app does

| # | Area | Android | iOS |
|---|---|---|---|
| A1 | Sign in, second step (code, recovery code), sign up, forgotten password | none | none |
| A2 | Passkeys: sign in, add, remove | none | none |
| A3 | Stay signed in, several accounts, sign out here and everywhere, devices and pairing by QR | none | none |
| A4 | Servers, categories, channels, unread | none | none |
| A5 | Messages: read, older ones, write, edit, delete, reply, react, attachments, voice messages, stickers | none | none |
| A6 | Direct messages with end-to-end encryption, group messages, requests, blocked people | none | none |
| A7 | Threads, forum, pinned, saved, polls, events, pages and tasks, inbox, search | none | none |
| A8 | Voice, video, stage, looking at a shared screen, sharing one's own, soundboard, spatial voice, captions | none | none |
| A9 | One-to-one calls | none | none |
| A10 | Friends, profile, presence, privacy, notification rules, quiet hours | none | none |
| A11 | Discover, invitations, joining, onboarding | none | none |
| A12 | Server settings: general, roles, members, moderation, automation, emoji, media, plugins, portable copy, SSO, webhooks, audit log, analytics, boost, health | none | none |
| A13 | Marketplace: packages and bots, installing with the permissions shown | none | none |
| A14 | Activities, the ten games, Bridge World (off by default, as everywhere) | none | none |
| A15 | Themes, text size, density, reduced motion, ten languages, right words for a screen reader | none | none |
| A16 | Moving over: signed-in account, drafts and local store of the Capacitor app | none | none |

## Measured before a row is accepted

Cold start, memory at rest and in a long conversation, frames while scrolling, battery in an hour of voice and in a night
of rest. The last two need a real phone; an emulator has no battery.
