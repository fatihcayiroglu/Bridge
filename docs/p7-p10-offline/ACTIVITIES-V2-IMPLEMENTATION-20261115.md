# Bridge P7–P10 / Activities V2 implementation ledger — 2026-11-15

**Status: ISOLATED P8 PREPARATION, NOT RELEASED.** This is engineering progress against the recovered **2026-11-12** branch with base `1c24c53af2add4d0942ad235f9ac8b045b9f9cba`. It is **not** the independently reported 2026-11-15 Claude/Codex merged 113-path tree (`f32fa9ea…`), which is not available in this checkout. Do not apply this tree over that newer one without a file-by-file merge.

## Source hierarchy / phase gates

1. **P7: trust/social/local-first** — remains OPEN. Exact-merged-source gates include the previously reported `plugin-actions.test.ts` full-server failure, two root contract failures, environment-dependent webhook DNS cases, full Chromium result, MEDIA-11 and final native/CI acceptance. These cannot be reclassified from this older source.
2. **P8: next-generation client/media/games** — staged only. Preserve scope: QUIC/WebTransport; SVC/adaptive SFU; hardware capture/encoding; overlay/SDK/proximity/radio voice; async voice/transcription; safe WASM; encrypted P2P file/community relay; Matrix/IRC portability; React Native transition; Controller Pass; Activities V2.
3. **P9: global production resilience** — existing staging modules for leases, queues, tracing, regions and breakers are not a verified production global deployment. Preserve multi-node, edge, PostgreSQL/Redis, zero-downtime upgrade, PITR/DR, soak/performance and physical-device/a11y lab gates.
4. **P10: social ecosystem** — existing staging for discovery, moderation, appeals and webhooks is not accepted production. Preserve social graph, discovery, community memory, listen-together/music, creator/community economics, human review and public bot/API security.

**Release boundary:** the authoritative P7 contract requires P7 acceptance before P8 release. All new modules are under `client/staging/bridge-core/activities/` and are intentionally invisible to the production application. They do not change `server/socket/handlers/activities.ts`, the server allowlist, or client production imports.

## Activities V2 catalog

Exactly **10 scoped 3D mini-games**:

| ID | Game | Current status in this branch |
|---|---|---|
| mini-golf | Mini Golf 3D | Staged deterministic game state engine, **no 3D renderer or network** |
| eight-ball-pool | 8-Ball Pool 3D | Catalog definition only |
| tower-chaos | Tower Chaos 3D | Catalog definition only |
| mini-kart-racing | Mini Kart Racing | Catalog definition only |
| parkour-party | Parkour Party | Catalog definition only |
| mini-football | Mini Football | Catalog definition only |
| hide-and-seek | Hide & Seek 3D | Catalog definition only |
| dodgeball-arena | Dodgeball Arena | Catalog definition only |
| escape-room | Escape Room 3D | Catalog definition only |
| last-one-standing | Last One Standing | Catalog definition only |

**Separate:** 3D Social Room (up to 16 occupants). Its staged authority core validates identity, capacity, bounded floor-plane movement, sequence numbers and rate limits; **no avatar renderer, voice, physics engine, authorization/socket adapter or persistent room service is present**. It is *not* the eleventh mini-game.

The original five **production** activities remain as found: watch-together, chess, draw-together, word-snack and trivia. The staged catalog is deliberately not added to their production allowlist.

## Code delivered in this increment

- `activities/catalog.ts` — explicit stable IDs and player capacity; stage flags; strict off-by-default production marker.
- `activities/mini-golf.ts` — one-hole turn-based authoritative stroke engine for 2–8 authenticated players; in-memory version/replay protection; course/obstacle validation; fixed-size substeps to avoid collision tunneling; stroke limit; hole completion; defensive copies.
- `activities/social-room.ts` — in-memory avatar presence for up to 16 identities; unique spawns; trusted-clock movement speed + rate checks; monotonic client sequence; immutable snapshots and cleanup.
- `activities/tests/activities.test.mjs` — executable Node unit tests (real game state, not screenshot mocks).
- `client/tsconfig.activities-staging.json` — isolated strict TypeScript check; does not alter the existing production client tsconfig.

## Security boundary and missing adapters

The staged game/room modules assume that the **server** supplies an authenticated `actorId`. Untrusted client-provided user IDs must never be forwarded to them directly. Real integration still needs:

- Server-side permission checks and voice-channel membership; grants revoked on role/channel/account/session changes.
- Server-hosted authoritative game/room state with Redis or other cross-node coordination; versioned protocol, disconnect and reconnect semantics; resource quotas.
- Three.js/WebGL rendering and authoritative reconciliation for desktop/web/mobile. A 2D ball coordinate in the rules engine does not constitute a 3D game.
- Browser Playwright real multiuser scenarios, security abuse tests, cross-node failures, latency/CPU/memory and native acceptance.
- Bridge Controller Pass remains independently staged; never route Controller Pass native input through an Activities socket grant.
- Game catalog and 3D social room stay **disabled** until explicit release/rollback plan and P7 gate acceptance.

## Deterministic local checks

```bash
node --experimental-strip-types --test client/staging/bridge-core/activities/tests/activities.test.mjs
node --experimental-strip-types --test client/staging/bridge-core/controller-pass/tests/session.test.mjs
tsc -p client/tsconfig.activities-staging.json --noEmit
git diff --check
```

These checks do **not** stand in for full Bridge tests or platform validation. No cloud resources, GitHub remote operations or third-party credentials are required.

## Next executable development order

1. Acquire and verify latest Claude/Codex merged export, **merge instead of overwrite**. Repeat P7 exact-head server / contract / Chromium first-failure tests and repair the identified failures.
2. Keep Controller Pass and Activities V2 behind the disabled-by-default gate; add server-side authenticated events and test against a disposable multi-socket fixture.
3. Add first playable 3D Mini Golf hole with real WebGL rendering and real multiuser synchronization; prove ownership, concurrency and disconnect behavior.
4. Add social room render, join/leave, avatar movement and voice-scoped permissions.
5. Progress the remaining nine game engines with individual designs, abuse controls and actual play tests; don't mark a catalog entry as delivered.
6. In parallel, continue P9 and P10 scoped isolated modules and full integration only after their phase gates are legitimately met.
