# P8 Activities V2 — Four-district 3D Social World (V6 staging)

**Status:** STAGED LAB ONLY. Not on the latest Claude/Codex unified tree; not live in Bridge.

- Shared static world: four 32×32 contiguous districts, 64×64 total.
- Single server authority: SocialRoom expanded-world opt-in, world-map-based district IDs.
- User movement: server limits position, time, velocity and monotonic input sequence.
- Interest filtering: snapshotFor(userId) includes only nearby avatars while reporting total occupancy.
- Client rendering: following 3D camera; district-colored terrain, distinctive geometry and bounded per-prop draw distance.
- User navigation: position dot on a 4-quadrant minimap, district label and keyboard/touch controls.
- Existing Mini Golf HTTP server and Controller Pass staged modules unchanged.

**Not implemented:** real collision, animation, friends/roles, authenticated Bridge accounts,
voice proximity, room ownership persistence, portal game launch, 16-person performance load,
real remote clients, browser pixel acceptance, LOD/occlusion streaming, 10 playable games,
macOS/Linux native control and moderation integration.

**Do not ship this laboratory bearer-token service.** It listens only on 127.0.0.1.
Before product integration, replace invitations with verified Bridge account, channel and session
permissions; add reconnect/revocation, abuse mitigation and multi-node correctness tests.
