# Bridge Activities V2 — V7 Collisions, Portals and Avatar Movement

**Status:** staging-only, recovered historical Bridge base; NOT installed in latest Claude/Codex integrated source.
**Scope:** P8 social-world local lab; P7/P9/P10 production gates remain OPEN.

## Authoritative world rules

- Four 32×32 districts on a contiguous 64×64 world remain unchanged.
- The world map is the single source of truth for **static collision boxes** associated with visible props (stage, fountain, tree trunks, benches, arcade booths, festival decorations).
- The server validates the complete swept movement segment with an avatar radius of 0.45m, rather than just checking the destination. It rejects movement through obstacles and movement that touches a world edge too closely.
- Existing member binding, monotonic sequence, minimum input interval (50ms) and maximum speed (4m/s) remain in place. Additionally, one accepted movement packet cannot jump more than 1m after a long client delay.
- Rejected movement must never mutate the avatar, revision, sequence or clock.
- The classic non-expanded room retains its historical rules and snapshots.

## Game portals

- The arcade district contains **ten** gateways corresponding one-to-one with the ten Activities V2 catalog entries.
- The only active gateway is the **local Mini Golf lab**. All nine other gateways are marked unavailable and must not launch placeholder games.
- `POST /api/room/portal` requires an authenticated local invitation, a current room membership identifier, an exact portal ID and an actual server-accepted avatar position within 2m of the portal.
- The server returns a narrow, known local route (`/`) for Mini Golf; no untrusted URL is returned or followed.
- There is **no teleport** and no claim that these temporary invitation tokens are Bridge user identities.
- The existing legacy direct Mini Golf link remains in the lab for test convenience; production sessions must use proper Bridge account authorization.

## Visual avatar motion

- The WebGL renderer uses server-authored positions to compute a facing marker and bounded arm/leg stride.
- This is only a lightweight avatar animation prototype (not a production-quality rigging, walk blend, animation tree or emote system).
- No predicted or user-supplied position is accepted as a server movement command.
- Render poses of departed users are removed to avoid stale state.

## Verification scope

- Local HTTP integration, deterministic movement/portal tests, mocked DOM and mocked WebGL tests.
- Offline generated JS must match canonical TypeScript modules.
- Strict staging TypeScript typecheck and clean replay onto the V6 Git tree.
- **NOT VERIFIED:** real Chromium/WebGL pixels, cross-machine network, Bridge voice/channel/account integration, native input, production authentication and the 15 November `f32fa9ea…` unified source.

## Safe handoff

The incremental V7 patch is intended ONLY for a verified V6 source tree:
`42717c57210bd59500b6c392f5890357e5aa7df7`.

Never apply the patch blindly to the newer Claude/Codex unified source. Compare file paths and three-way merge with tests; preserve the later P7 fixes.
