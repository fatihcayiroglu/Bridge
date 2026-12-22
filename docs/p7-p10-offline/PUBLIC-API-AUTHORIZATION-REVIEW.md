# Public API authorisation — review of the existing surface (2026-11-11)

Scope: the bot-token API and API versioning, read from source in this worktree. **Read-only review: no code was changed and nothing was executed.** It closes the "public API authorisation contracts" item that round 3 left open, by recording what exists and what would need a decision — not by adding a parallel implementation.

## 1. What exists
| Concern | Where | What it does |
|---|---|---|
| Bot credential | `server/middleware/botAuth.ts` | `Authorization: Bot brg_bot_…` (24–256 chars). Only the SHA-256 digest is looked up (`Bots.findByTokenHash`); the token is neither stored nor logged. The row must be `active === true` with id, server and username. |
| Failure handling | same | Missing header → 401. Unknown or inactive → 401. Lookup error → **503**, never treated as "unknown bot" and never as success (fail closed). |
| Scopes | `server/lib/botScopes.ts` | Exactly two enforceable scopes: `commands` (always part of a grant) and `messages:reply`. A listing declaring anything else is not installable. A persisted grant that cannot be read collapses to `commands` only. Consent must equal the declaration exactly. |
| Scope enforcement | `server/lib/botInteractionReply.ts` | A reply requires `messages:reply` in the installation's grant, else 403 `scope_required`. |
| Bot routes | `server/routes/bots.ts` | `GET /me`; `PATCH /me/context-commands`; `PATCH /me/slash-commands`; `POST /interactions/:messageId/reply`. All four use `botAuthMiddleware`; the three writes also use `limits.bots()` (20 per 60 s by default). |
| Versioning | `server/app/setupRoutes.ts` | Routes are mounted under `/api/v1` (canonical) and `/api` (versionless, marked deprecated with a `Link: </api/v1>; rel="successor-version"` header). |
| Webhooks | `server/routes/outgoingWebhooks.ts` | HMAC-signed deliveries, durable bounded retries, SSRF-checked targets (unchanged by this work). |

## 2. Assessment against the round-3 checklist
| Item | Finding |
|---|---|
| Authentication | Sound as read: digest lookup, strict token shape, fail closed on storage errors. |
| Scoped permissions | Deliberately minimal and honest: a scope exists only if the server enforces it. No private user data is reachable through a scope by default. |
| Token lifecycle | Issue and revoke (via `active`) exist. **Not found in this review:** token expiry, rotation with overlap, or last-used tracking. Not verified whether they exist elsewhere. |
| Authorisation placement | Enforced at the single use site today. With two scopes that is adequate; if scopes grow, a shared guard would prevent a route from forgetting the check. Not added now: it would be another unused module until a third scope exists. |
| Rate limiting | `GET /me` has no route-level `limits.bots()`. Each request with a well-formed but invalid token costs one database lookup. Whether a global limiter covers it was **not verified**. Low severity; recorded for a decision rather than changed, because rate-limit behaviour is pinned by tests that could not be run. |
| Versioning | Implemented in code. **Documentation drift:** `server/API_VERSIONING.md` still describes the earlier dual-mount as the current state and lists the migration as pending. Not edited here (it predates this work and its remaining checklist items are owner planning). |
| Idempotency, pagination, error shape across the whole public API | **Not audited.** It needs a route-by-route pass and, to be meaningful, the route suites. |
| Webhook verification | Reference verifier and parity test prepared (`server/lib/webhookSignature.ts`); the delivery id is outside the signature (decision N4). |

## 3. Proposed follow-ups (none applied)
1. Decide N4 (signature v2 covering timestamp and delivery id).
2. Decide whether `GET /api/bots/me` gets `limits.bots()`; confirm with the bot route suite.
3. Decide a token lifecycle policy (expiry, rotation) if it is not already implemented elsewhere.
4. Bring `server/API_VERSIONING.md` in line with `setupRoutes.ts`.
5. Schedule the route-by-route audit of idempotency, pagination and error shape with tests running.

Recorded as decision N17 in `ARCHITECTURE-DECISIONS-PENDING.md`.
