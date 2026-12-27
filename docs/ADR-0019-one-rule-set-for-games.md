# ADR-0019: One rule set for the games — the Rust core on the server, Rapier where bodies stack

**Status:** Accepted under [directive 47](MASTER-DIRECTIVES.md) (shared game logic and physics) and [directive 45](MASTER-DIRECTIVES.md)
(D45-01-08), 2026-12-27. The owner asked for this work and for ADRs to be updated without waiting for routine approval; nothing in it
switches a behaviour on by default.
**Builds on:** [ADR-0015](ADR-0015-rust-gpui-desktop-target.md) (GPUI desktop on Rust crates), [ADR-0018](ADR-0018-native-mobile-clients.md)
(phones on the same crates).

## Where it stood

The ten games exist twice: TypeScript in `client/staging/bridge-core/activities/games` (copied to `server/lib/social-world/games`),
which **decides every match on the server** and draws on the web, and Rust in `rust/bridge-game-core`, which the desktop and the
phones draw and foresee with. Golden vectors written by TypeScript (`tools/gen-rust-vectors.mjs`, `tests/parity.rs`) keep the two
equal. Every rule is written and reviewed twice, and nothing uses a physics engine: each game moves its bodies by hand.

## Decision

1. **The Rust core is the one rule set.** `rust/bridge-game-rules` puts `bridge-game-core` behind the `GameModule` contract of
   `match.ts` — strict input reading (`exactKeys`, `finiteIn`, the same refusals), apply, tick, remove, result, and the view in the
   exact wire shape of each TypeScript `view()` — and exports it to WebAssembly through a C door that imports nothing (no clock,
   network, randomness or storage; the seed is the match's own).
2. **The server chooses its engine** (`server/lib/social-world/game-engine.ts`, `SOCIAL_GAMES_ENGINE`):
   - `ts` — the TypeScript rules alone. **Default**, until the step below is done.
   - `shadow` — TypeScript decides; the Rust rules receive every input and tick of the same match. The first difference of a match
     (reading an input, a refusal, a view or a result) is logged and counted; whatever the Rust side throws only counts as a
     difference. Nobody sees anything else.
   - `wasm` — the Rust rules decide. Names, limits and `secret` stay those of the TypeScript module.
   A missing or broken module, or an unknown name, leaves `ts` in charge and says so in the log; the server never stops for it.
3. **The switch to `wasm` as default** comes after a shadow run on a real server with real players shows no difference for a week,
   with the parity test below green. Then the TypeScript rules stop being authority; they stay as the web's drawing and foresight
   until the web can load WebAssembly (`'wasm-unsafe-eval'` is the owner's decision, listed in the handoff).
4. **Parity is proved, not assumed.** `server/tests/game-engine.test.ts` plays 12 random matches per game, up to 600 steps each, with
   the same seed for both engines: good and bad inputs from every player, ticks and players leaving; after every step the reading,
   the refusal, the views of every player and of an onlooker, and the result must be equal. CI builds the module before the server
   suite and the test fails, never skips, without it.
5. **Rapier where bodies stack, not where circles roll.** A game gets [Rapier](https://rapier.rs) when its rules imitate rigid bodies
   badly by hand. Only **Tower Chaos** does: it decides a collapse by a static centre-of-mass check, blocks never tip, slide or knock
   others down. There Rapier (`rapier2d-f64`, feature `enhanced-determinism`) replaces the check with real stacking. The other nine
   move points and circles on flat ground with arena walls; a general engine would change how they feel and add nothing a test
   could show, so they keep their own code (directive 47: "do not rewrite working games unnecessarily").
6. **Determinism is tested where it can break.** The Rapier simulation must give bit-identical results natively (x86-64, AArch64)
   and in WebAssembly; a test hashes every body after a scripted match on each. A change of Rapier's version that moves a body is
   a change of the game and changes the golden vectors on purpose, in its own commit.
7. **A game whose rules differ on purpose is not shadowed.** Tower Chaos with Rapier is a new rule set: under `shadow` it runs the
   TypeScript rules only, and under `wasm` the Rust ones with Rapier. Its view adds the angle of each block; the TypeScript and Rust
   scene builders draw it when present, so either engine is drawn right on every client.

## What this changes for security and cheating

Nothing a client sends changes: intents only, read strictly, rate-limited and ordered by `match.ts`, which stays in TypeScript and
keeps identities, seats, generations, replay protection and grace. The WebAssembly module has no imports, so it cannot reach the
network, files or clock; a fault in it closes the match (`game-host.ts`), never the server. Hidden information (Hide & Seek) is
filtered by the same view rules, now proved equal by the parity test.

## What is not done by this ADR

The web loading WebAssembly; the server's default engine; matches that outlive their node. Each is recorded in the handoff.
