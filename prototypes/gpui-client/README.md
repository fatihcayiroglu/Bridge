# Bridge GPUI development client (workstream D)

An isolated native client that talks to the real Bridge server contracts. It is a development
prototype: Electron remains the production shell and nothing here is wired into `client/` or
`electron/`.

| Crate | What it is |
|---|---|
| `../../rust/bridge-net/` (moved from `bridge-api/` on 2026-12-03, owned by workstream C) | REST + Socket.IO client (no GPUI): login, register, refresh (httpOnly cookie), `/me`, CSRF, servers, channels, cursor-paged history, channel rooms, idempotent `message:send` with `message:ack`, refusal events, reconnect with room re-join, cleanup. Contract notes are at the top of `src/lib.rs`. |
| `app/` | `bridge-gpui` binary and library: pure state reducer (`state.rs`), network backend on its own tokio thread (`backend.rs`), encrypted per-channel drafts through `rust/bridge-core` (`drafts.rs`), GPUI views with sidebar, virtualised message list, spike-1 composer and status bar (`ui.rs`), AccessKit tree and action mapping (`a11y.rs`). |
| `devserver/` | `setup.sh` builds a private Linux copy of the live `server/` on D: (the live tree is never touched); `up.sh start|stop|status` runs one disposable node with private PostgreSQL and Redis. |

Reused, not copied: `prototypes/gpui-spikes/text-field` (composer), `prototypes/gpui-spikes/vendor/gpui`
(GPUI 0.2.2 with the AccessKit patch), `rust/bridge-core` (workstream C).

## Build and test (WSL only)

Check `continuation/LOCKS/` first, and hold `heavy-D.lock` while building.

```
W="wsl.exe -d BridgeP7-Acceptance-20261115 -u root -- bash /mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/gpui-client"
(cd ../../rust && cargo test -p bridge-net --lib)  # API unit tests (rust/ workspace, owner C)
$W/scripts/cargo.sh test -p bridge-gpui-client # app state and headless GPUI tests
$W/devserver/setup.sh                         # once per server change
$W/devserver/up.sh start
(cd ../../rust && BRIDGE_DEV_URL=http://127.0.0.1:3901 cargo test -p bridge-net --test live_server -- --nocapture --test-threads=1)  # named target: test = false keeps it out of plain runs
$W/devserver/up.sh stop
```

Targets live in `/mnt/d/bridge-build/gpui/target-client`; sources are mirrored to
`/root/gpui-client-src` for fast reads.

## Keyboard

- Tab / Shift+Tab cycle focus: channel list → message list → composer.
- Alt+Up / Alt+Down: previous / next channel. Ctrl+Alt+Up / Ctrl+Alt+Down: previous / next server.
- In the channel list: Up / Down select, Enter goes to the composer.
- In the message list: Up / Down, PageUp / PageDown, Home loads older history, End jumps to the newest.
- Escape returns to the composer.
- Composer: Enter sends, Shift+Enter inserts a newline, Ctrl+Z / Ctrl+Shift+Z undo / redo, Alt+U / Alt+L Turkish upper / lower case.

## Known gaps

Audited against the code on 2026-12-22: see
[`docs/p7-p10-offline/GPUI-ROADMAP-AUDIT-20261222.md`](../../docs/p7-p10-offline/GPUI-ROADMAP-AUDIT-20261222.md).
The text surfaces, friends, pinned, saved and scheduled messages, forums, polls, direct calls and making and joining servers were run by two native clients
against a real server; those tests are run by hand. Voice, camera and screen share need a run on
devices.

- Server events, stickers, the soundboard, stage channels, voice messages, video in direct calls, calls in groups, icons and categories, account security settings, themes and bots are missing here.
- Sign-in happens in the app (masked password, then the TOTP or backup code for accounts with
  two-factor authentication); `--user/--password` or `BRIDGE_USER/BRIDGE_PASSWORD` still sign in
  by themselves.
- The 3D world and its ten games are off by default and were not measured on a real graphics card.
