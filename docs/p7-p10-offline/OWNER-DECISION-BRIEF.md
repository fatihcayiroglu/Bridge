# Owner decision brief (2026-11-11)

Why this exists: after four rounds, **safe source-level work that needs neither a test run nor a decision is exhausted** (see `IMPLEMENTATION-REGISTER.md`, "Round 4"). What moves the project now is decisions and test execution. This brief orders the open decisions by what each one unlocks. Recommendations are suggestions only; **apart from the three directions marked "Settled" in §B, nothing below is decided, and no code assumes an answer.** The per-decision analysis for approval is `OWNER-DECISION-REPORT.md`. Full wording: `docs/P7_OWNER_DECISION_REGISTER.md` (D, M) and `ARCHITECTURE-DECISIONS-PENDING.md` (N).

## A. Decisions that unblock P7 exit
| ID | Question | Unlocks | Suggested answer (register's own recommendation where one exists) |
|---|---|---|---|
| D2, D1 | Is the integration line the closure candidate; merge order; #413 | exact-head CI, post-merge `main` | one candidate after exact-head CI (register) |
| D12 | Physical devices: P7 gate or release gate | whether P7 can close without hardware | release gate (register) |
| D13 | Offline reload before `/api/me` | A4/A7 closure after the iOS simulator log-privacy run | allow as implemented, after that run passes (register) |
| D6 | Does P7 need an E2EE cryptosystem | B4 | close on truthful capability (register) |
| D7 | B5 evidence retention values | B5; any new migration | per `P7_B5_EVIDENCE_POLICY_DECISION_20261107.md` |
| D4 | B1: NFKC, timed-out voting, display names | B1 (Abuse Lab stays untouched until decided) | register's per-item recommendation |
| D5, D8, D9, D10, D11 | B2 answers, C4 scope, no-partition, P2P expiry wording, INFO line | their rows | accept current state (register) |
| M7, M8, M9 | `client_error_events`, unused Sentry config, read receipts | B3 | census then drop/minimise; remove config; owner choice (register) |
| — | MEDIA-11: obtain an official mediasoup 3.31.0 worker, or accept the intermittent risk | media gate | not a recommendation this work can make |

## B. Decisions about this P7–P10 work, most blocking first
| ID | Question | If "yes" | If "no" | Suggested |
|---|---|---|---|---|
| N3 | Is offline preparation of P8–P10 acceptable while P7 is open (acceptance still withheld)? | — | — | **Settled by the owner (2026-11-11):** permitted as preparation; no acceptance or release without verification. |
| N1 | Which P8–P10 scope governs: the contract's frozen list or the 2026-11-11 request? | the status files are judged against the right list | — | amend the contract explicitly either way |
| N14 | Staged client modules: keep staged, wire, move to `packages/bridge-core`, or drop? | — | — | **Settled (2026-11-11):** stay isolated until compatibility and regression evidence exists. Open: CI typecheck of the staging folder. |
| N11 | Who may enable `BRIDGE_TRACE_CONTEXT`, `BRIDGE_OUTBOUND_BREAKER`, `BRIDGE_DISCOVERY_RELEVANCE`, and after which evidence? | — | — | **Settled (2026-11-11):** off by default; verified evidence plus explicit authorisation before activation. Open: who authorises, documentation, CI jobs. |
| N2 | Electron (ADR-0014) or the Tauri spike? | spike authorised | ADR stands, no further work | keep ADR-0014 unless a size/memory target makes the spike worthwhile |
| N4, N15 | Webhook signature v2; sender adopts the shared signer | receiver-side replay protection becomes complete | current format stays | v2 with a transition period; adopt the shared signer after the parity test passes |
| N17 | Bot API: rate-limit `GET /me`; token expiry/rotation; update `API_VERSIONING.md` | small, testable changes | — | yes to the limiter and the document; lifecycle needs a design |
| N12, N6, N5 | Moderation: move routes to the decision contract; thresholds/providers/consent; appeals policy and storage | moderation chain can be wired | modules stay standalone | decide N6 first; it determines the other two |
| N7, N16 | Region model; strictness of regional configuration | P9 schema and routing design can start | — | one writable region per record; revisit strictness when a consumer exists |
| N8 | Wire the MEDIA-11 receive-stall mitigation? | needs media-lab evidence first | detector stays unwired | no, until the worker fix is evaluated |
| N9, N13, N10 | Relevance weights; RN SQLite driver; workspace location | — | — | measure; decide in the P8 spike |

## C. What needs no decision, only execution (after GitHub returns)
1. Run the 23 prepared test files, then the full suites with coverage and the reachability guard.
2. Fix whatever fails by correcting code or the test's own mistake — never by skipping or loosening.
3. Run the control workflows on the new head (`CI-VALIDATION-MATRIX.md`).
