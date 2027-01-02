# Native phones: what the Capacitor clients do, and what the native ones do

Directive 46, ADR-0018. The Capacitor clients stay until every row that applies to a phone is **accepted on a real
device**. This page is the list to check against; it is changed in the commit that changes the state of a row.

States, from least to most: `none` · `core` (the rule is in the shared Rust crate with tests, no screen) · `built` (screen
and system service are there) · `run` (the whole journey ran on an emulator or simulator against a real server) ·
`accepted` (a person did it on a real device). A simulator result is never written as `accepted`.

## What the phone itself gives

| # | Capability today | Where today | Android | iOS |
|---|---|---|---|---|
| S1 | Push: register, unregister, clear the number, open the right conversation from a tap | `POST /push/register`, `/unregister`, `/badge/clear`; channel `bridge_default` | core²⁰ | built²⁰ |
| S2 | Local notifications | `@capacitor/local-notifications` | built²³ | built²³ |
| S3 | Links `com.bridge.app://`, `bridge://` and `https://*.bridge.app` | intent filters, associated domains | built¹⁵ | built¹⁵ |
| S4 | Back button: closes what is on top, then leaves the app in the background | `mobile/` shell | built | – |
| S5 | Status bar, safe areas, keyboard: nothing under them | `StatusBar`, `Keyboard` | built | built |
| S6 | No network: say so, keep what was read, send what was written once it is back | `Network`, offline queue | built¹ | built¹ |
| S7 | Unlock with fingerprint or face | biometric plugin | built¹⁴ | built¹⁴ |
| S8 | Camera, one picture, up to ten pictures | `Camera` | built¹⁷ | built¹⁷ |
| S9 | Share out, open a link in the browser, haptics, number on the icon | plugins | built¹³ | built¹³ |
| S10 | Voice goes on in the background, with a bar to mute and leave | background audio | built²¹ | built²¹ |
| S11 | Keys of the local store in the system's vault | `mobile/plugins/local-first-crypto` | built² | built² |
| S12 | Permissions asked for when they are needed, and life goes on without them | manifests | built¹⁸ | built¹⁸ |
| S13 | Opens again where it was: the conversation open last, under its server | `NavigationPreferenceStore`, `navigation-selection.ts` | built | built |

## What the app does

| # | Area | Android | iOS |
|---|---|---|---|
| A1 | Sign in, second step (code, recovery code), sign up, forgotten password | built³ | built³ |
| A2 | Passkeys: sign in, add, remove | part²⁴ | part²⁴ |
| A2b | Account security: password, two-factor sign-in and its recovery codes, e-mail address, passkeys named and removed | built²⁴ | built²⁴ |
| A3 | Stay signed in, several accounts, sign out here and everywhere, devices and pairing by QR | built⁷ | built⁷ |
| A4 | Servers, categories, channels, unread | built⁴ | built⁴ |
| A5 | Messages: read, older ones, write, edit, delete, reply, react, attachments, voice messages, stickers | built⁵ | built⁵ |
| A6 | Direct messages with end-to-end encryption, group messages, requests, blocked people | built⁹ | built⁹ |
| A7 | Threads, forum, pinned, saved, polls, events, pages (read, and written together with others) and tasks, inbox, search | built¹² | built¹² |
| A8 | Voice, video, stage, looking at a shared screen, sharing one's own, soundboard, spatial voice, captions | built²¹ (voice, stage, soundboard, camera, MediaProjection screen sender, others' cameras and screens, spatial voice in the world; CI-verified) | built²¹ (voice, stage, soundboard, camera, ReplayKit Broadcast Upload Extension H.264 screen sender, others' cameras and screens in H.264, spatial voice in the world; CI-verified) |
| A9 | One-to-one calls | built²² (sound, and pictures in a video call) | built²² (sound, and pictures in a video call in H.264) |
| A10 | Friends, profile, presence, privacy, notification rules, quiet hours | built⁹ | built⁹ |
| A10b | Sounds of messages, mentions, calls and the connection, with the line said to the screen reader (web `core/cues`, desktop `cues.rs`; the notes are in `cue-tones.ts`) | built⁸ | built⁸ |
| A11 | Discover, invitations, joining, onboarding | built¹¹ | built¹¹ |
| A12 | Server settings: general, roles, members, moderation, automation, emoji, media, plugins, portable copy, SSO, webhooks, audit log, analytics, boost, health | built¹⁶ | built¹⁶ |
| A13 | Marketplace: packages and bots, installing with the permissions shown | part¹⁹ | part¹⁹ |
| A14 | Activities, the ten games, Bridge World (off by default, as everywhere) | built¹⁰ | built¹⁰ |
| A15 | Themes, text size, density, reduced motion, ten languages, right words for a screen reader | built⁶ | built⁶ |
| A16 | Moving over: signed-in account, drafts and local store of the Capacitor app | none | none |

### Where a row is only partly there (2026-12-27, `native-mobile/`)

1. The line's state is shown and what was written waits and goes once the line is back (core, tested against a server). 2026-12-31: what
   was read is kept on the phone, encrypted with a key in the system's vault, in the same bounded history as the web and the desktop
   (`bridge-mobile/src/kept.rs`, 200 messages a conversation, 30 days), and shown, said to be as it was, when a conversation is
   opened while the server cannot be reached; end-to-end encrypted conversations keep their own store; signing out erases it
   (tested against a real server behind a relay that is cut). 2027-01-01: the app also starts with no network at all
   (`bridge-mobile/src/offline.rs`, as the web's `offline-session.ts`): after each sign-in the server took, a grant bound
   by its digest to the sign-in in the vault is kept in the same encrypted copy, with the lists the server last gave
   (servers, the channels of each one looked at, direct and group conversations). Started without the network, the phone
   opens that copy only with the same sign-in, a grant younger than a week and a clock that has not gone back behind it,
   shows the lists and the kept conversations read only, sends nothing, asks the server again by itself and goes on once it
   takes the sign-in, or signs out here once it refuses it. Tested against a real server behind a relay that is cut and
   mended: opened with no network on yesterday's grant, refused with another sign-in in the vault, back on the server once
   the network is, nothing opened after signing out. Not tried on a phone.
2. The sign-in, in Android Keystore (AES-256-GCM) and the iOS Keychain (this device only); there is no local store yet.
3. Sign-in and the second step with an app's or a recovery code. Making an account and setting a forgotten password anew open the
   server's own page in the browser, as the desktop does, since the server may ask for proof that somebody is no machine
   (`account_page` in `bridge-mobile/src/address.rs`, 2026-12-31).
4. Servers, categories as headings, channels. 2026-12-31: a channel where somebody else wrote since it was read is marked, from
   the server's snapshot and its live watch of the listed server, never a silenced one (`bridge-mobile/src/unread.rs`, tested
   against a real server); a server with such a channel is marked too, known before its channels are listed; direct messages show how many.
5. Read, older pages, write, reply, edit, delete, react, copy, send again or discard what failed. 2026-12-31: a picture or a sticker
   is drawn in the conversation, and any other file opens in the system's viewer (Android) or preview (iOS), fetched with the
   sign-in only from the server's own uploads (`bridge-mobile/src/attachments.rs`, tested against a real server); pictures go
   to a channel (S8). Other files are not sent, and voice messages are neither played nor recorded.
7. Staying signed in, signing out here; signing in with another device both ways (this phone shows a code as squares and
   letters, or lets another in by its typed code after the password or an app's code). The list of devices (2026-12-30):
   where the account is signed in, marking a session as one's own device under a name (the password or an app's code
   again), taking the mark off, ending one session, every other one or only the unmarked ones; the core's steps are
   tested against a real server (`rust/bridge-mobile/tests/live_server.rs`). 2026-12-31: signing out everywhere, after asking, from the
   list of devices (`Bridge::sign_out_everywhere`, tested against a real server). Reading the squares with the camera and
   several accounts are not there.
6. Six themes from `theme.rs` (High contrast among them since 2026-12-31), ten languages from `i18n/catalog.rs`, the system's text size, screen-reader labels and live problems.
   The system's reduced motion is followed, not set in the app: nobody hops or sways in the world, and on iOS a new message
   is jumped to rather than slid to (2026-12-31). No density setting.

CI (`.github/workflows/native-mobile.yml`) builds both apps and runs their session tests against a real server, on an emulator image's
architecture and an iOS simulator; that is not `run` (no journey through the screens) and never `accepted`.

## Measured before a row is accepted

Cold start, memory at rest and in a long conversation, frames while scrolling, battery in an hour of voice and in a night
of rest. The last two need a real phone; an emulator has no battery.

⁸ Direct and group messages and the connection: the core decides (`bridge-mobile/src/cues.rs`) and makes the sound; the phone plays it as a notification sound and says it to TalkBack or VoiceOver. Mentions and calls come with A7 and A9. No setting of its own: the phone's sound mode decides. Compiled and tested only in CI.

⁹ 2026-12-28: friends with how each shows (online, idle, do not disturb, offline) and their status words, friend requests
to the person (accept, decline), asking somebody by user name, ending a friendship, blocking and unblocking
(`bridge-mobile/src/people.rs`, tested in the crate and against a real server in `tests/live_server.rs`; the Friends tab
on both phones). 2026-12-30: direct and group messages read and written with end-to-end encryption, through the same
MLS device and courier rules as the desktop (`bridge-mobile/src/sealed.rs`, `sealed_phone.rs`): turning it on after a second
press, letting another device of the person in by its code, the safety code of a conversation of two and the warning when
keys changed, restarting or rejoining a conversation the phone cannot follow, edits and deletions. The device's file lives
in a folder backups leave out, its key in the Keystore or Keychain. Tested in the crate against a fake server with the
server's rules, and between two phones against a real server (`two_phones_write_end_to_end_encrypted`: the server keeps no
word, and a restarted phone reads its history). Reactions and replies are not carried in an encrypted conversation yet and
are not offered there. How much a server tells the person (every message, only mentions, or nothing), kept by the server for every device
(2026-12-31, `bridge-mobile/src/notices.rs`, tested against a real server). The profile and privacy (2026-12-31,
`bridge-mobile/src/profile.rs`, tested against a real server): the name, a few words, pronouns, who may write first and
hiding that one is online. A channel's own rule (every message, only mentions, nothing, or as its server), kept by the server too (2026-12-31,
tested against a real server). Quiet hours on the phone itself, as the web keeps its own: no message sounds in them, past midnight too, the words
still said to the screen reader (2026-12-31, the rule shared in the core, `cues.rs`, tested there). The profile's picture,
chosen from the phone's photos and taken away again, checked by the server as the web's is (2026-12-31, `profile.rs`, tested
against a real server). Message requests are not in Bridge: neither the server nor the web has them. The
screens are compiled and tested only in CI.
¹⁰ Bridge World and the ten games (D47-01-09): entering the world of a voice channel (in its voice room muted and deaf, or in the call of that channel, ²¹), walking by the four held buttons or to a game's portal by itself, playing, looking on and
following players, the keypad of the Escape Room. What a client decides is shared with the desktop (`rust/bridge-play`), the
picture is drawn by the core's CPU rasteriser (`bridge-soft3d`) and the game's own lines come in ten languages. Two phones
played a round of Tower Chaos against a real server through the core (`live_server.rs`); the screens are compiled and tested
in CI only. Gestures (wave, cheer, dance, sit and stand), and reporting somebody in the world to the moderators or, for whoever
may, taking them out for a while, and choosing one's look part by part, which the account keeps (2026-12-31; two phones
did these against a real server). The results of the community and one's own, and joining or leaving an open tournament
(`bridge-mobile/src/standings.rs`, tested against a real server); making, starting and removing one stays on the desktop and
the web. Not there: Activities.
¹¹ Joining a server by an invite (2026-12-31): its code typed, or its link pasted whole, read by the same rule as the
desktop's (`invite_code` and `Bridge::join_by_invite` in `bridge-mobile/src/bridge.rs`; a phone joined a server by another
person's invite against a real server in `live_server.rs`). Making an invite and passing its link on through the system's
own list, and leaving a server after asking (`bridge-mobile/src/servers.rs`, tested against a real server). Discover and
onboarding are not there.
¹² Pinned messages and search (2026-12-31): the pinned messages of a channel, pinning from a message's menu and taking a
pin away from the list; searching the messages of a server by its words and opening the channel of what was found
and saving a message for later, with the list of saved ones in the settings (`bridge-mobile/src/find.rs`; a phone pinned,
found, unpinned and saved a message against a real server in `live_server.rs`). A server's events still to come, when and
where, how many come, and one's own answer given, changed or taken back (2026-12-31, `bridge-mobile/src/events.rs`, answered
against a real server); making events stays on the web and the desktop. The inbox: mentions, replies and direct messages
that wait, with their counts, each read when it is opened and leading to where it was said, or all read at once
(2026-12-31, `bridge-mobile/src/inbox.rs`, read against a real server). The polls of a channel: each answer with its
count and one's own choice, a vote given, changed or taken back where the poll allows it (2026-12-31, `polls.rs`, voted
against a real server). Both apps have a channel poll form with 2–10 answers, multiple choice, vote changes and optional expiry. Native creation checks are pending. A saved message is brought back to mind in an hour, a
day or a week, or the reminder taken away (2026-12-31, set and taken away against a real server). The pages of a channel
are read and its tasks added and ticked off, those still to do first; a task changed by somebody else meanwhile is not
changed over them (2026-12-31, `notes.rs`, against a real server). Pages are written on the phone too (2027-01-01, `bridge-mobile/src/page_edit.rs`), together with whoever types in them at the same moment: the web's shared text (ADR-0020) in Rust, equal to the web's step by step, what is typed sent a quarter of a second after, what others type taken in when the channel's room says so, the caret kept next to its letter; a phone and another device typed in one page against a real server (`a_phone_and_another_device_write_one_page_together`). The Android and iOS screens are compiled in CI, not tried on a phone; both fields say where their caret is as they are typed in (iOS since 2027-01-02, a text view that counts it in UTF-16 units as the core does), and the others writing are listed by line and column. The
answers to a channel's message are opened as a thread, begun on first use, read and answered; a forum's posts are listed,
pinned ones first, opened, answered and begun with a title and, where wanted, a first message; a locked thread is only
read (2026-12-31, `threads.rs`, against a real server, an answer sent twice written once). Both apps expose pin/unpin and lock/unlock controls when the server reports permission to manage posts. Native build and live permission checks for these controls are pending.
¹³ Sharing a message's words on to another app through the system's own list, and a touch of the phone when a message is
held for its menu (2026-12-31). The message menu offers up to eight distinct, whitespace-separated HTTP(S) links.
Selecting one sends only that URL to the system's handler. No preview is fetched. Native build and device checks
for this action are pending. The number on the icon is still missing.
¹⁴ The lock of the app (2026-12-31): off unless the person turns it on in the settings, and turned on only once the system
has seen the person; then Bridge is covered whenever it goes behind other apps, until the system sees the person again by
fingerprint or face, or else by the screen lock or passcode, so that nobody is locked out by a sensor. Android 11 and later
(`AppLock.kt`, the system's own prompt), iOS (`AppLock.swift`, Face ID or Touch ID). Not tried on a real phone.
¹⁵ Links of the app's own schemes (2026-12-31): an invite (the person is asked before joining), a server, a channel with
or without its server (looked for among the person's own, at most 25 servers, as on the desktop) and a direct conversation
the person already has; a link never starts one, and never carries a sign-in (`bridge-mobile/src/links.rs`, a phone followed
links against a real server in `live_server.rs`). Not there: `https://*.bridge.app`, which needs the site's own files for
app links and associated domains.
¹⁶ Only renaming a server, by its owner (2026-12-31, `bridge-mobile/src/servers.rs`, tested against a real server); the
rest of a server's settings is on the desktop and the web only.
¹⁷ Pictures to a channel (2026-12-31): one taken with the phone's own camera, or up to ten chosen with the system's
picker, the words with the first. Neither asks for a permission of the app on Android (the camera app and the picker
ask themselves); iOS asks for the camera when a picture is taken. HEIC and other kinds become a JPEG on the phone;
the server checks each one as any file and takes away what it says of where it was taken
(`bridge-mobile/src/pictures.rs`, two pictures sent to a real server in `live_server.rs`). Not there: pictures in
direct and group messages, whose sending on the server takes no files yet, and in encrypted conversations.
¹⁸ What the phones need (2026-12-31): Android asks for no permission that a person must answer: the internet, the
state of the network and the lock of the app (granted with the app), and for pictures the system's own camera app and
picker, which ask for themselves. iOS asks for the camera only when a picture is taken, and for Face ID only when the
lock is turned on; the photos picker reads no library. Said no to, a picture is not taken and everything else goes on.
The microphone is asked for when a call is joined (²¹), and on Android 13 and later the notice of the call with it; said
no to, the call is only heard. The camera is asked for when it is turned on in a call; said no to, the call goes on
without it.

¹⁹ The bots of the catalog for a community (2026-12-31, `bridge-mobile/src/market.rs`): found by their words, with what
each asks to be allowed in words; adding one names the bot and what it asks, and agrees to exactly that; one the
community has is removed. An entry that only describes a bot is not added, by the phone or by the server. Read and
refused against a real server; adding a bot that runs was not, as no part of the product makes a catalog entry
installable (an operator binds it). The packages of the marketplace (2026-12-31, `bridge-mobile/src/packages.rs`):
themes, games and community templates, found by kind, category and words; each is looked into on the phone before anybody is
asked, its file checked against the publisher's key (`ring`, as the desktop), with what it asks to be allowed in words.
Installing agrees to exactly the version and the permissions shown, and only after the same check again; a publisher's
new key is agreed to by itself; a template makes a community. Run against a real server with packages that staff let
through (a theme installed and taken off, a game refused where games are off, a community made from a template); the
phone CI has no staff account, so there it reads the shelves and the refusals only. Not there: wearing a theme and
playing a game of a package, which happen in Bridge on the web and the computer (the phone says so), and plugins, which
go into a community from there.

²⁰ Pushed notices (2026-12-31, `bridge-mobile/src/push.rs`): the core gives the server this installation's token with the
sign-in (the server drops it when that sign-in ends), takes it back, clears the number on the icons, and reads where a
tapped notice leads from its ids only: a direct message to the conversation with who wrote, a group's to the group, a
mention to its channel, an event's reminder to its server; it leads only into the person's own places, as a link does.
Run against a real server (`live_server.rs`). iOS asks once signed in, gives the APNs token, lists a notice that comes
while the app is in front without a banner (the conversation has its own sound), opens the place of a tapped one and
clears the number when the app comes to the front (`PushedNotices.swift`). A notice that reaches a phone needs the owner's
APNs key on the server and a build signed with the push service: not tried on a device. Android has no token yet: that
needs Firebase Cloud Messaging, a new dependency and a Firebase project of the owner's.

²¹ Voice calls (2026-12-31, `bridge-mobile/src/call.rs`): the core joins a voice channel's call with the desktop's media
session (`bridge-voice`: mediasoup signalling over the same socket, webrtc-rs, Opus), and takes the microphone's and gives
the speaker's 48 kHz samples, the others' mixed, keeping no more than 100 ms of the one and 200 ms of each other person.
Mute, deafen, leave, who is in the call, who is talking and whether they are muted; a call keeps the connection when the
app goes behind others, and ends when it is lost. Two phones' cores talked against a real server in `live_server.rs`: a
440 Hz tone said into one was heard at 400–480 Hz by the other, the other saw it talking, muted it sent silence, and the
connection stayed behind other apps. Android records and plays with the system's voice processing (`VOICE_COMMUNICATION`)
in a foreground service that holds the call behind other apps (`CallService.kt`); iOS with `AVAudioEngine` in the voice
chat mode and the audio background mode (`CallAudio.swift`). Those are compiled in CI; no call was made on a phone or an
emulator with a microphone. Stages (2027-01-01, `bridge-mobile/src/stage.rs`), as the desktop has them: a listener hears
the stage with no microphone open (Android opens none, iOS starts none), raises a hand, and is made a speaker by who
manages it, connected again with the microphone muted (the server makes every new speaker muted); who manages also sets
the topic and whether it is live; a speaker's being muted and speaking reach the others, speaking only once the
unmuting was taken. The soundboard (2027-01-01, `bridge-mobile/src/soundboard.rs`) in the call of a voice channel or a
stage: the server's sounds and every server's own, found by their words, played for everybody in the call (six in five
seconds, as the server allows), heard when somebody else plays one, read by the desktop's reader
(`bridge_voice::sound_file`) and mixed into the call's speaker; deafened hears none, and who played can be hushed. Two
phones' cores, live against a real server (`two_phones_on_a_stage_raise_a_hand_speak_and_hear_the_soundboard`): a hand
raised and seen, a promotion, a 300 Hz tone said by the new speaker and heard at 270–330 Hz, the topic and live
reaching the other, a built-in sound heard and then hushed, stepping down and leaving. The Android and iOS screens
(`StageScreen.kt`, `StageViews.swift`, the soundboard in both calls) are compiled in CI; none was tried on a phone.
Pictures in a call (2027-01-01, `bridge-mobile/src/video.rs`, `bridge-voice` feature `outside-codec`): the phone's own
system writes and reads them, MediaCodec on Android and VideoToolbox on iOS, and the core only carries them, over the
desktop's media session. The camera is written in a codec everybody in the room shows and the system writes, a chip's
H.264 first; when somebody comes who cannot show it, it goes on in another. The others' cameras and shared screens are
read by the system onto their tiles (Android's TextureView, iOS's AVSampleBufferDisplayLayer). Two phones' cores, live
against a real server (`the_camera_of_one_phone_is_seen_on_another_as_its_system_wrote_it`): written VP8 pictures come
back byte for byte and H.264 ones unit for unit, the first one that stands for itself, then 45 in a row; turned off,
the other sees the camera go. iOS has no VP8 reader in VideoToolbox: a picture the web or the desktop writes in VP8 is
listed on an iPhone with words that it cannot be shown there (libvpx built for iOS would change that, and needs a change
of the CI's build). The camera runs only while the call's screen is shown, as both systems give it to no app behind
others. The Android and iOS screens (`VideoCall.kt`, `VideoCall.swift`) are compiled in CI; no camera of a phone was
tried, and the synthetic pictures of the live test are not a phone's. Spatial voice (2027-01-01): in the world of the
call's channel, each voice is as loud as its speaker is near and comes from their side, by the desktop's model
(`bridge_play::world::heard_from`, now shared); the speaker plays both ears (`Bridge::speaker_stereo`, Android's
stereo AudioTrack, iOS's two-channel source node), and the world's list of people says how near each is heard. Two
phones' cores, live against a real server (`in_the_world_a_voice_is_heard_as_near_as_its_speaker_stands`): a 440 Hz
voice heard from the side the view gives, then, once its speaker walked to a portal, quieter by as much as the view says
(within 35 percent). Places are worked out while the world is drawn; with only the call's screen open they stay where
they were last drawn. No phone with headphones was tried. Android screen sharing (2027-01-01): a call-bound, single-use sender in `bridge-mobile/src/video.rs`, with MediaProjection
consent and a separate foreground service (`ScreenShareService.kt`). Revocation clears queued pictures and stops the
producer; the camera can remain on. The service exposes a stop action and releases the virtual display and encoder.
The sender uses the negotiated system codec with a bounded capture size. A live two-core test for separate screen and
camera producers and stale consent has been added, but it and the Android assembly/lint and actual device capture
have not yet run. iOS screen sharing (2027-01-01): a ReplayKit Broadcast Upload Extension (`BridgeBroadcast`,
`com.bridge.app.next.broadcast`) encodes screen video in H.264 Baseline via VideoToolbox and streams length-prefixed
Annex B frames over an App Group (`group.com.bridge.app.next`) Unix domain socket to the main app's call-bound
`ScreenBroadcastReceiver` (`ScreenShare.swift`) and `bridge-mobile` `ScreenShare`, failing closed when no call is armed
and stopping immediately on call end, sign-out, or broadcast finish; XcodeGen/simulator build, XCTest, and real-device
capture are pending. Captions and a system call bar (Android's call style, iOS's CallKit) remain open.

²² Calls between two people (2026-12-31, `bridge-mobile/src/ring.rs`): the server's `dm:call` protocol as the web and the
desktop speak it, with sound only: call from a direct conversation, be rung above whatever screen is open, answer,
decline, mute, hang up; a second ring while one goes on is declined so its caller does not wait. The sound goes straight
from phone to phone by the desktop's engine (`bridge_voice::direct`), after the server's word on relays. Two phones'
cores, live against a real server (`live_server.rs`): a declined call, then an answered one in which a 330 Hz tone said
into one is heard at 300–360 Hz by the other while its app is behind others, then hung up. No ring reaches a phone whose
app is closed (that needs pushed calls: Firebase on Android, PushKit and CallKit on iOS), and no call was made on a
phone with a microphone. Video calls (2027-01-01): a call started as a video call, or rung as one by the web or the
desktop, carries pictures both ways on the same connection (`bridge_voice::direct::LocalMedia::start_written`): the
phone's own system writes the camera, in VP8 where it can, which the desktop reads too, else in H.264, which browsers
read, and reads what comes onto a tile, as in a channel's call (note ²¹). Two phones' cores, live against a real server
(`in_a_video_call_between_two_phones_each_sees_the_camera_of_the_other`): rung as a video call, answered, each turns
the camera on, 45 of the one's H.264 pictures and 15 of the other's come back unit for unit, the camera goes off, and
it ends with the call. The Android and iOS screens (the camera and the other's picture under the call's bar, a second
button for a video call) are compiled in CI; no camera of a phone was tried, the pictures of the test are synthetic,
and an iPhone's H.264 cannot be shown by the desktop, which reads VP8 alone.

²³ Notices of the phone's own (2026-12-31, `bridge-mobile/src/bridge.rs` `Changed::Notice`): a direct or group message
that comes while the app is behind others yet still connected (only a call or a ring keeps it so, S10) is shown as the
system's notice, with who wrote and the words (none for an encrypted conversation), silent in the quiet hours, and a tap
opens that conversation as a pushed notice's would. The Capacitor app showed its pushed notices this way; the native
apps' pushes come from the system itself (S1). The core, live against a real server (`live_server.rs`): a direct message
to a phone in a call behind other apps is told as a notice that leads to who wrote; the first message of a conversation
new to the phone is told too, once its list is read. The Android and iOS notices are compiled in CI, not shown on a
phone.

²⁴ The account's security (2026-12-31, `bridge-mobile/src/security.rs`), as the desktop's settings have it: the password
changed (the length checked on the phone first, the server's own rules said in the screen's words), sign-in in two steps
turned on with an authenticator app (its QR code and key, then a code it shows, then the recovery codes shown once),
turned off and new recovery codes made, the e-mail address set and its confirmation sent again, and the passkeys made
elsewhere listed, renamed and removed; what could lock the person out asks for the password again, and a code of the app
when the account has one. The core, live against a real server (`live_server.rs`): a wrong current password and a short
new one refused, the password changed with the phone still signed in and again after a restart, the old one refused
after it, and the authenticator's secret and QR code given only for the right password. A code confirmed against the
server is tested by `a_second_step_with_the_code_of_an_app`, since the server allows few such codes in five minutes from
one address. Signing in with a passkey and adding one on the phone are not there: they need the system's passkey
service (Credential Manager on Android, AuthenticationServices on iOS) bound to the server's own domain, which is set up
where Bridge is served.

### Community course selection (A14)

Hosts can choose a saved Parkour Party course or return to the built-in layout. The picker requests only the current
game's courses. The shared game view reads the selected name from the server. The two-phone test in `live_server.rs`
checks list separation, host permission and the course seen by the second player. Native builds, the live run and
physical device verification are pending.
