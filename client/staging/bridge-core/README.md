# client/staging/bridge-core — staged shared-core modules (NOT part of the product)

**Nothing in the application imports these files.** They are outside `client/js/`
on purpose.

## Why they are here and not in `client/js/`
`client/tests/production-reachability-guard.test.ts` enforces that every source
file under `client/js/` is reachable from a production entry point ("no new
unwired module may be added silently"). These modules are prepared P8 work
(platform contracts for the shared TypeScript core of ADR-0014) that has not been
tested and is not wired into the app. Putting them in `client/js/` would either
break that gate or require wiring unverified code into the production bundle.
Neither is acceptable, so they are staged here:

- outside the production source tree (the reachability guard and the bundle);
- outside `coverage.include` (`js/**`), so they neither dilute nor inflate the
  client coverage thresholds;
- with their tests in `client/tests/` (owned by the client vitest runner).

## Consequences to be aware of
- The repository's lint (`eslint js`) and typecheck (`tsconfig*.json` include
  `js/**`) do not cover this folder. `client/tsconfig.staging.json` typechecks it
  explicitly; no CI job runs that yet.
- Their tests run with the client suite but their coverage is not measured.

## Leaving staging
A module moves to `client/js/` (or to `packages/bridge-core`, see
`docs/P8_CLIENT_READINESS_PLAN.md` § 2) in the same change that wires it into a
production path, with its tests passing and the reachability guard green.
Whether to keep, wire or drop each module is an owner decision
(`docs/p7-p10-offline/ARCHITECTURE-DECISIONS-PENDING.md`, N14).

| File | Purpose |
|---|---|
| `platform/capabilities.ts` | capability contract (available / unavailable / unknown) |
| `platform/browser-adapter.ts` | probes for browser, Electron, Capacitor |
| `platform/native-operation.ts` | cancellable, time-limited native calls |
| `platform/feature-flags.ts` | native migration flags, resolution and lifecycle |
| `platform/desktop-shell.ts` | desktop host port (Electron implementation) |
| `offline/sqlite-record-backend.ts` | SQLite backend for the local-first store |
| `controller-pass/session.ts` | P8 staged host-side remote game-input permission gate (not wired, native adapter pending) |
| `activities/catalog.ts` | P8 planned ten-game catalog and separate 3D social-room definition (production disabled) |
| `activities/mini-golf.ts` | P8 staged authoritative turn/stroke core for Mini Golf (no renderer/network) |
| `activities/social-room.ts` | P8 staged 3D social-room presence/movement gate (no renderer/network) |

Activities V2 implementation/acceptance notes: `docs/p7-p10-offline/ACTIVITIES-V2-IMPLEMENTATION-20261115.md`.
