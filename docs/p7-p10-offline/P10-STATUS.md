# P10 status — offline pass of 2026-11-11

**P10 is not started as an accepted phase.** No model was called, no provider credential exists in the repository, no route was added and no private content leaves the server because of this pass.

Scope note: the P7 contract's frozen P10 lists explainable discovery, a user-controlled social graph, permission-aware community memory and AI indexing, music/social listening, value transfer and analytics. The request for this pass adds AI moderation and external-API foundations (`ARCHITECTURE-DECISIONS-PENDING.md` N1).

## 1. Implemented in this pass
| Task | Files | Notes | Status |
|---|---|---|---|
| Moderation provider abstraction and policy boundary | `server/lib/moderationProvider.ts`, `server/tests/moderation-provider.test.ts` | Provider interface (`model` or `rules`, local or external); eligibility check before any call; per-provider timeout with abort; verdict validation; decision record with policy/provider versions and a digest instead of the text. | `IMPLEMENTED_UNVERIFIED` |
| Appeal workflow | `server/lib/moderationAppeal.ts`, `server/tests/moderation-appeal.test.ts` | Pure state machine with separation of duties (neither the original decision maker nor the appellant can review), reason codes, final states, content-free audit events. | `IMPLEMENTED_UNVERIFIED`; no storage, route or UI |
| Explainable discovery ranking | `server/lib/discoveryRanking.ts`, `server/tests/discovery-ranking.test.ts` | Every point of a score is attributed to a named signal; opt-in and safety hold are exclusions; logarithmic size and a minimum size for the activity signal; deterministic order. | `IMPLEMENTED_UNVERIFIED`; wired behind a flag in round 2 (§5) |
| Webhook verification for receivers | `server/lib/webhookSignature.ts`, `server/tests/webhook-signature.test.ts` | Reference verifier for the existing `X-Bridge-Signature` format: raw-byte HMAC in constant time, then timestamp freshness, then replay check. | `IMPLEMENTED_UNVERIFIED`; standalone — round 3 restored the sender's own signer (§6) |

### Safety properties built into the moderation boundary
- **No fabricated predictions.** No model provider exists (the only provider is the adapter over the existing rules, §5). With none configured or none answering, the result is `status: 'unavailable'` listing why each provider was skipped. It is never converted to "no violation".
- **Rules are not a model.** A rules provider is labelled `basis: 'rules'`, may not return a confidence (a verdict that does is rejected), and can only request human review.
- **No irreversible automation.** The outcomes are `no_action`, `human_review`, `reversible_action`. High-impact labels go to a human at any confidence. Bans and deletions have no automatic path here.
- **Privacy boundary.** Encrypted content is never eligible. Direct and restricted content is not sent to an external provider without recorded consent. An unknown visibility is refused.
- **Audit without content.** Decisions store a SHA-256 digest, not the text; the header notes that a digest of short text is guessable and must be treated as sensitive.

### Finding recorded while writing the verifier
In the existing webhook format the `X-Bridge-Delivery` header is **not covered by the signature** (only the body is). A replay check keyed on the delivery id could be bypassed by changing that header, so the verifier keys replay protection on the signature and marks the delivery id `deliveryIdSigned: false`. Signing the id and timestamp in a versioned scheme is a wire-format change: owner decision N4. The sender is unchanged (round 3 restored its original code; see §6).

## 2. Already present (not duplicated)
| Request item | Where |
|---|---|
| AI provider chain, per-server AI switch, installation policy | `server/lib/aiProvider.ts`, `aiServerPolicy.ts`, `aiInstallation.ts`, `aiContext.ts`, `docs/AI.md` |
| Rule-based moderation, AutoMod, reports, evidence retention | `server/lib/modRules.ts`, `automodPolicy.ts`, `automodRuntime.ts`, `reportEvidence.ts`, `server/routes/moderation.ts`, `server/routes/automod.ts`, `server/jobs/reportEvidenceRetention.ts` |
| Discovery listing with opt-in | `server/routes/discover.ts` (`discoverable`), `client/js/core/DiscoverPanel.svelte` |
| Search and semantic search | `server/routes/search.ts`, `server/routes/semantic.ts`, `server/lib/pgvector.ts`, `docs/ADR-0011-pgvector-semantic-search.md` |
| Versioned API, OpenAPI, error handling | `server/API_VERSIONING.md`, `server/lib/swagger.ts`, `docs/api/`, `server/middleware/errorHandler.ts` |
| Bot authentication, scopes, rate limits | `server/middleware/botAuth.ts`, `server/lib/botScopes.ts`, `server/middleware/rateLimit.ts`, `docs/ADR-0007-rate-limit-strategy.md` |
| Outgoing webhooks: durable delivery, bounded retries, SSRF-safe targets | `server/routes/outgoingWebhooks.ts`, `server/lib/ssrfGuard.ts`, `server/lib/urlSafety.ts` |
| Bot SDK | `bot-sdk/` |

These were located by reading the source. Their request-level properties (idempotency keys on every public write, pagination consistency, error-shape uniformity) were **not audited** in this pass.

## 3. Not implemented, with the reason
| Request item | State | Reason |
|---|---|---|
| A real moderation model or vendor adapter | `NOT_IMPLEMENTED` — `BLOCKED_BY_OWNER_DECISION` / `BLOCKED_BY_INFRASTRUCTURE` | Needs a provider choice, credentials outside the repository, a consent design and measured false-positive rates (N6). |
| Wiring moderation decisions into message ingress or AutoMod | `NOT_IMPLEMENTED` | Abuse Lab B1 must not be touched; B1 policy is owner decision D4. |
| Appeal storage, routes, notifications, UI | `NOT_IMPLEMENTED` — `BLOCKED_BY_OWNER_DECISION` | Needs the appeal window, reviewer eligibility, what an overturned decision restores, and retention (N5); a migration and its rollback evidence. |
| Enabling `sort=relevance` for users, client UI for it, recommendations | `NOT_IMPLEMENTED` — `BLOCKED_BY_OWNER_DECISION` / `BLOCKED_BY_TESTS` | The route accepts it only behind an off-by-default flag (§5). Weights are unmeasured (N9); the client never sends it. |
| Privacy-preserving search beyond the current implementation | `NOT_IMPLEMENTED` | Depends on B3/B4 outcomes (D6, D11, M7–M9). |
| New public API surface, token lifecycle changes, webhook format v2 | `NOT_IMPLEMENTED` — `BLOCKED_BY_OWNER_DECISION` | API contracts are compatibility commitments; N4. |
| Community memory, AI indexing, music, value transfer, analytics | `NOT_IMPLEMENTED` | Legal and owner decisions (licensing, payments compliance, indexing privacy policy). |

## 4. Acceptance still required
Measured precision/recall and false-positive rate per label on an agreed data set; a human-review workflow exercised end to end; a privacy review of every content flow to a provider; ranking evaluated against an agreed quality measure; webhook verification interoperability with the real sender. None was attempted, and no quality number is claimed.

**P10 is not declared complete.**

## 5. Round 2 (2026-11-11, integration pass)
| Integration point | Changed existing file | New file | Flag (default) | Behaviour when off | Status |
|---|---|---|---|---|---|
| One signing implementation for sender and verifier | `server/routes/outgoingWebhooks.ts` | — | none (always on) | n/a — the signature bytes are identical to before | `IMPLEMENTED_UNVERIFIED`; test `server/tests/outgoing-webhook-signature-contract.test.ts`. **This is the one change that is live without a flag.** |
| Relevance ordering in discovery | `server/routes/discover.ts` | — | `BRIDGE_DISCOVERY_RELEVANCE=1` (off) | `sort=relevance` is an unknown sort value, as before | `IMPLEMENTED_UNVERIFIED`; test `server/tests/discover-relevance-sort.test.ts`. Response shape unchanged; no ranking internals exposed. |
| Existing rules engine as a moderation provider | — | `server/lib/moderationRulesProvider.ts` | — | — | `IMPLEMENTED_UNVERIFIED`; test `server/tests/moderation-rules-provider.test.ts`. Adapter over `rulesMod`; labelled `rules`, no confidence, local only. |

**Still standalone in P10:**
- `moderationProvider.ts` + `moderationRulesProvider.ts`: usable together, called by nothing. The two places that moderate today (`routes/ai/moderation.ts`, `jobs/autoModeration.ts`) return a `safe/score` contract that their suites pin, and the job is part of the abuse path that must not be touched. Moving them onto the decision contract is a behaviour change, not a wiring step.
- `moderationAppeal.ts`: needs storage and policy (N5).
- `verifyWebhookDelivery` and `DeliveryReplayCache`: the server only sends webhooks; the verifier is for receivers and for the contract test.
- In discovery: no moderation hold exists in the schema, so the route passes `safetyHold: false`. The exclusion is implemented in the ranking but has no data source yet.

**No AI model, vendor adapter or credential was added, and no content leaves the server because of this work.**

## 6. Round 3 (2026-11-11, hardening)
- **Webhook signing reverted.** The row "One signing implementation for sender and verifier" in §5 no longer applies: `server/routes/outgoingWebhooks.ts` is identical to the base. The shared signer stays as the reference for receivers; `outgoing-webhook-signature-contract.test.ts` pins that it produces the sender's exact bytes and is the gate for adopting it later. **No P10 change is live.**
- **Human-review queue added:** `server/lib/moderationReview.ts` with `server/tests/moderation-review.test.ts`. Only a decision that asked for review can be queued; the content's author never reviews; claims expire; a single reviewer can confirm a reversible measure or dismiss; there is no irreversible outcome, only `needs_second_review`, which bars the first reviewer. Standalone: no storage, route or UI.
- **Chain now expressible in code, end to end, with nothing connected:** `evaluateModeration` → `openReview` / `transitionReview` → `openAppeal` / `transitionAppeal`.
- **Not advanced this round:** public API authorisation contracts and versioning. The existing surface (`botScopes.ts`, `botAuth.ts`, `API_VERSIONING.md`) was not audited request by request, and changing it is a compatibility commitment (N4, N12).
- **Correction:** with the breaker flag on, an open circuit on the GIF upstream yields the same generic HTTP 500 a timeout yields today, not empty results (`INTEGRATION-AUDIT.md` §4).

## 7. Round 3 completion (2026-11-11, after import into the isolated worktree)
- **Public API authorisation reviewed** (read-only): `PUBLIC-API-AUTHORIZATION-REVIEW.md`. The bot-token API is sound as read (digest lookup, fail closed, two enforced scopes). Recorded for decision, not changed: no route-level limiter on `GET /api/bots/me`; no token expiry or rotation found; `server/API_VERSIONING.md` lags behind `setupRoutes.ts`; idempotency, pagination and error shape are still unaudited. This supersedes the "not advanced this round" line in §6.
- No new P10 module was added: every remaining P10 step needs storage, a response-contract change or a policy decision (N4, N5, N6, N12, N17).

## 8. Round 4 (2026-12-20) — provider-neutral entitlement interface (P10-05 / X-P10-F)

The owner guidance row "Payment activation" in `P8-P10-DECISION-OPTIONS.md` reads: implement
provider-neutral entitlements with explicit issuer authority before reviewing payment activation.
That non-payment step is now written in source:

- `server/lib/entitlements.ts` — **INTERFACE AND EVALUATION ONLY, standalone, never wired.**
  - Issuers are registered explicitly (`registerEntitlementIssuer`) with the exact capability
    list they may grant; nothing is registered by default; duplicate, malformed, empty or
    oversized authority is refused. Registered authority lists are frozen copies.
  - `issueEntitlement` validates every field (`id`, `subjectId`, `capability`, `issuedAt`,
    optional `notBefore`, optional `expiresAt`) and refuses unknown issuers or capabilities
    outside the issuer's authority.
  - `evaluateEntitlement(record, { subjectId, capability, now })` never throws and fails closed:
    malformed requests/records, unknown issuers, un-authorised issuers, subject/capability
    mismatches, revocation, not-yet-valid and expired are all refusals. Validity is the
    half-open interval `[notBefore, expiresAt)` (`null` = no expiry).
  - Revocation is a permanent tombstone (`revokedAt` non-null refuses at every time, including
    after expiry); a second revocation is refused so the first timestamp cannot be replaced.
  - `hasEntitlement` and `grantedCapabilities` fail closed on non-list, oversized (>1000),
    malformed or invalid requests.
  - Records hold no amount, currency, price, provider or payment reference. No value moves, no
    provider is contacted, nothing is stored, no route exists. Payment collection, provider
    provisioning and value transfer still need explicit owner approval and compliance review.
- `server/tests/entitlements.test.ts` — unit tests covering every rule above (issuer list,
  invalid inputs, time-window boundaries, revocation priority, malformed records, bounds).

**Status: VERIFIED 2026-12-20 (interface only; not wired).** The owner-recovered shell ran:

| Check | Result |
|---|---|
| `node node_modules/jest/bin/jest.js tests/entitlements.test.ts --runInBand --coverage=false` from `server/` | **82/82 PASS**, exit 0 |
| `tsc -p server/tsconfig.json --noEmit` | **exit 0** |
| `tsc -p server/tsconfig.test-strict.json --noEmit` | **exit 0** |
| `eslint --no-warn-ignored lib/entitlements.ts tests/entitlements.test.ts` | **exit 0, 0 errors/0 warnings** |

This module changes no existing behaviour and is imported by nothing except its test.
Payment collection, provider provisioning and value transfer still need explicit owner
approval and compliance review.

## 9. Round 5 (2026-12-20) — X-P10-C calendar export in Capacitor (blocked, documented)

The web/Electron calendar export remains implemented and covered by the focused
X-P10-C suites: `GET /api/servers/:sid/events/:eid/ics` with the same membership
and channel-visibility checks as event detail, RFC 5545 encoding/escaping/folding,
RRULE/EXDATE for recurring and cancelled occurrences, and the client's
authenticated fetch → blob → anchor `event.ics` download in
`client/js/core/ServerEventsPanel.svelte`.

Capacitor native persistence is **BLOCKED, not implemented**:

- `mobile/package.json` has `@capacitor/share` but not `@capacitor/filesystem`;
  `mobile/capacitor.config.ts` has no filesystem plugin and the client has no
  native export path.
- In a native WebView the anchor+blob download depends on platform/WebView
  behavior and cannot be claimed to write to device storage or open in the
  device calendar app. This host has no Xcode, Android SDK/device or working
  WSL/GPU environment, so the native behavior is unverified.
- No dependency, lockfile or `capacitor.config.ts` change was made without a
  verifiable build/test environment. See
  `features/CALENDAR-EXPORT-CAPACITOR-20261220.md` for the implementation,
  blocker and closing steps.

**Status:** X-P10-C web/Electron implemented; native acceptance open. P10 remains
not accepted.
