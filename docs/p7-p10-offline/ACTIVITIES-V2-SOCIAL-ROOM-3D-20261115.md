# Bridge P8 Activities V2 — Social Room 3D independent loopback prototype

Status: **STAGING / LOCAL LAB ONLY**. Production feature flags unchanged / OFF.

## Deliverables
- Minimal WebGL 3D social-room renderer using local GPU drawing only, without network CDN dependencies.
- Separate Social Room page with avatar list, keyboard/on-screen movement, clear local status, join/leave and a link back to Mini Golf.
- Reuse of the existing authoritative `SocialRoom` TypeScript core (no duplicated physics/rate rules).
- Real HTTP join, leave, movement and state APIs sharing the established demo invitation identity; membership renewal prevents replay after rejoining.
- Existing Mini Golf game/server and its original endpoints preserved.
- Two distinct local invitation links; both users can occupy the same social room on one computer.

## Security properties verified by tests
- Unauthenticated requests rejected; token never serialized in the state response.
- Actor derived from the server's bearer invitation, not a user-provided identifier.
- Client-supplied extra identity fields rejected, and another user's membership ID cannot be used for movement.
- Coordinates limited to the room and speeds/delta timing enforced by the original SocialRoom class.
- Monotonic movement sequences; minimum event interval; rejected movement leaves accepted state unmodified.
- Leave immediately withdraws membership. Rejoin rotates the grant ID; a delayed move from an old grant fails.
- Restrictive CSP, no-referrer and origin/host validation remain on the shared loopback service.
- Browser extracts invitation from the URL fragment and removes it from the visible URL using `history.replaceState`.

## Not yet delivered
- Cross-computer networking or real Bridge voice/video channels.
- Bridge authentication/session revocation, user-to-channel membership checks, authorization backend or multi-node Redis coordination.
- 16-user shared-room network test (the laboratory issues exactly 2 invitations).
- WebRTC media and proximity voice, persistence, avatar customization, physics collisions, access to all ten planned mini-games.
- Real browser pixel E2E acceptance: Chromium in this runtime timed out while starting the graphics stack.
- P7 closure or completion of P8–P10; the latest Claude/Codex unified `f32fa9ea…` source is still unavailable here.

Do not merge this lab server into production server routes or weaken the current Bridge authentication gate. Treat the exported patch as an isolated candidate to review and integrate against the current source tree.
