# Audit of the five integration points (round 3, 2026-11-11)

Method: each changed file was re-read against the code around it, its callers and the tests that reference it. **Nothing was executed.** "Rollback" means how to return to the exact previous behaviour.

## Outcome in one table
| # | Integration | State after this audit | On the default production path? |
|---|---|---|---|
| I1 | Outgoing-webhook signing | **Reverted.** The route is byte-identical to the base again. | No change at all |
| I2 | W3C trace context | Kept, flag off | No |
| I3 | Regional configuration check | Kept, **downgraded to a warning** | Only a possible boot warning, and only if a regional variable is set |
| I4 | Circuit breaker on GIF upstream | Kept, flag off | One extra function call that forwards to `fetchT` |
| I5 | Discovery relevance sort | Kept, flag off | No |

Two further findings came out of the audit and were fixed: an existing repository gate that the round-1/2 client files would have broken (§6), and a type error in the I3 change (§3).

## 1. I1 — `server/routes/outgoingWebhooks.ts` (reverted)
- **Round 2:** `signPayload` called `signWebhookBody` from `lib/webhookSignature.ts`; the route's own `crypto` import was removed. This was the only change live without a flag.
- **Why it was reverted:** the two implementations are the same formula, but that equality had never been executed, and the path signs every webhook of every integration. A defect would break all receivers at once with no flag to turn off. The gain (one implementation instead of two) does not justify unverified code there.
- **Now:** `git diff HEAD -- server/routes/outgoingWebhooks.ts` is empty.
- **Differences between the two implementations, for the later adoption:** identical bytes for any string or Buffer body and any non-empty secret (same `createHmac('sha256', secret).update(body).digest('hex')`). One behavioural difference: `signWebhookBody` throws on an empty secret; the route never calls its signer with one (`if (webhook.secret)`).
- **Gate for adopting the shared signer later:** `server/tests/outgoing-webhook-signature-contract.test.ts` (equality over ASCII, non-ASCII, empty and 100 kB bodies and a non-ASCII secret; asserts the route still has its own HMAC) plus every existing outgoing-webhook suite green.
- **Security notes unchanged from round 2:** the `X-Bridge-Delivery` header is not covered by the signature (decision N4). The sender spreads the payload before `timestamp`, so a payload cannot override the timestamp; a contract test pins that.
- **Existing tests to re-run:** none are affected any more (file unchanged).

## 2. I2 — `server/middleware/requestId.ts`, `server/lib/requestContext.ts`
- **Before:** adopt or create `X-Request-Id`; run the request in a context `{ requestId }`.
- **After, flag off (default):** identical. The context object is built in a local variable instead of inline; no header is read or written; `requestContextMixin` adds fields only when `store.trace` exists, which it never does with the flag off.
- **After, `BRIDGE_TRACE_CONTEXT=1`:** an inbound `traceparent` is adopted only if it matches the strict version-00 grammar; otherwise a new trace starts and the request proceeds. The response carries `traceparent` naming this hop's span. Log lines gain `traceId` and `spanId`.
- **Security edge cases checked:**
  - Header injection: the grammar is anchored and has no multiline flag, so CR/LF cannot pass; the response header is built from validated hex only.
  - Repeated header (array value): rejected by the type check; a new trace starts.
  - Forced sampling: the inbound sampled bit is never trusted in this middleware.
  - Log injection: only validated hex reaches the log fields.
  - Identifier exposure: the response reveals a random span id. No user, account or time data is encoded.
  - Outbound leakage: nothing propagates `traceparent` outward. `outboundTraceHeaders` (added this round, unused) is the only sanctioned producer and returns nothing for external destinations.
- **Backwards compatibility:** `RequestContext.trace` is optional; other code that builds a context (socket handlers) is unaffected. `requestContextMixin` still returns `Record<string, string>`.
- **Failure scenarios:** `crypto.randomBytes` throwing would fail the request — the same dependency `newRequestId` already has. A flag flipped at runtime takes effect on the next request (read per request).
- **Rollback:** unset the variable (immediate), or revert the two files.
- **Existing tests to re-run:** `request-correlation.test.ts` (asserts `mixin: requestContextMixin` in `logger.ts`, unchanged), every suite that mounts `requestIdMiddleware`.
- **Prepared test:** `request-trace-context.test.ts`.

## 3. I3 — `server/lib/env.ts`
- **Before:** no regional rule.
- **Round 2:** an invalid regional variable set failed the rule; in production that exits the process.
- **Finding:** that could stop a working single-region deployment because of a stray or mistyped variable, while protecting nothing — no code consumes the regional configuration.
- **Now:** the rule always returns `ok: true`. An invalid set adds one boot warning ("Regional configuration is invalid and is ignored: …"). It cannot call `process.exit` in any environment. With no regional variable set (every existing deployment) nothing is printed. Blank values count as unset.
- **Also fixed:** the round-2 rule's return type did not match `EnvResult` under the strict typecheck (it compiled in round 2 only because both branches had the same shape). The rule is now typed explicitly.
- **Security edge cases:** the warning echoes only this module's own fixed messages, never the variable's value.
- **Failure scenarios:** any exception from the parser is caught and becomes the warning.
- **Rollback:** remove the rule and the import (one block).
- **Existing tests to re-run:** `env-validation.test.ts` (its "valid production" case asserts no error output; unaffected because no regional variable is set there), `env-webauthn-origin-list.test.ts`.
- **Prepared test:** `env-region-config.test.ts`, rewritten: production **still starts** with five inconsistent configurations.

## 4. I4 — `server/lib/gifProvider.ts` via `server/lib/outboundBreaker.ts`
- **Before:** `fetchT(url, { timeoutMs })`.
- **After, flag off (default):** `guardedFetch('gif-tenor', url, { timeoutMs })` validates the constant dependency name and returns `fetchT(url, options)` — same arguments, same result, same thrown errors. No breaker object is created.
- **After, `BRIDGE_OUTBOUND_BREAKER=1`:** five consecutive failures (a thrown error or an HTTP 5xx) open the circuit for 10 s, doubling up to 5 min on failed probes. A 5xx response is still returned to the caller. `SSRFError` and 4xx never count.
- **Correction to round 2:** I wrote that callers treat a thrown fetch error as "no results". That is wrong. `routes/media.ts` does not catch; a thrown error reaches `errorHandler` and becomes HTTP 500 with the generic body `Internal server error`. With the flag on, an open circuit therefore produces the same 500 a timeout produces today, only without waiting for the timeout. The circuit's name is not exposed (the handler replaces 5xx messages).
- **Security edge cases:** SSRF checks stay inside `fetchT` and run on every admitted call; an open circuit only refuses earlier. State is per process: one node's open circuit does not protect another.
- **Compatibility with existing tests:** `gif-provider-behavior.test.ts` mocks `../lib/fetch` as `{ fetchT }`. `outboundBreaker.ts` takes `SSRFError` from `ssrfGuard.ts` directly, so the mock does not leave it undefined; with the flag off it is never evaluated.
- **Failure scenarios:** flag flipped at runtime changes behaviour for the next call; breaker state starts empty after a restart.
- **Rollback:** unset the variable, or change the one call back to `fetchT` and restore its import.
- **Existing tests to re-run:** `gif-provider.test.ts`, `gif-provider-behavior.test.ts`, the media-route suites.
- **Prepared test:** `outbound-breaker.test.ts`.

## 5. I5 — `server/routes/discover.ts`
- **Before:** `sort` ∈ members / newest / name / online; any other value leaves the filtered order untouched.
- **After, flag off (default):** identical. `sort=relevance` is still "any other value".
- **After, `BRIDGE_DISCOVERY_RELEVANCE=1`:** `sort=relevance` orders the already-filtered list with `rankDiscoveryCandidates`, using the typed query only.
- **Security and privacy edge cases:**
  - A private server cannot be listed: the list comes from `Servers.find({ discoverable: 1 })` as before, and the ranking re-checks `listed` and excludes on anything but `true`.
  - `sort` as an array (`?sort=a&sort=b`) is not `=== 'relevance'`; unchanged behaviour.
  - No viewer history, graph or location is used. The response shape is unchanged; no score or signal is exposed.
  - `safetyHold` is passed as `false` because the schema has no moderation hold. The exclusion exists in the ranking but has no data source.
- **Cost:** reads presence for every candidate, as `sort=online` already does, then again in the serializer (existing behaviour of that sort).
- **Rollback:** unset the variable, or remove the `else if` branch, the helper and the import.
- **Existing tests to re-run:** all `discover*.test.ts`.
- **Prepared test:** `discover-relevance-sort.test.ts`.

## 6. Additional finding: the client reachability gate
`client/tests/production-reachability-guard.test.ts` asserts that **every** `.ts`/`.svelte` file under `client/js/` is reachable from a production entry point (`unwired` must equal `[]`), and says a new unwired module must not be added silently. Rounds 1 and 2 placed seven unwired files under `client/js/core/`. That test would have failed.
- **Fix:** the files moved to `client/staging/bridge-core/` (outside `client/js/`), with a README stating that they are not part of the product. Their tests stay in `client/tests/`.
- **Checked statically:** the gate's own scanner (`client/scripts/production-reachable-coverage.js`), run directly, now reports 262 production sources and 0 unwired. The test itself was not run.
- **Consequences:** the staged files are outside `coverage.include` (`js/**`), the client lint target and the repository tsconfigs. `client/tsconfig.staging.json` typechecks them; no CI job runs it. This is recorded as decision N14.
- **No equivalent gate was found for `server/lib`** (searched tests and scripts for module-enumeration checks).

## 7. What this audit does not establish
It is a reading of the code. It does not show that any flag behaves as described in a running server, that the prepared tests pass, or that no other existing test is sensitive to these edits.

## 8. Final integration review after import (2026-11-11)
The executable lines of `git diff` for the five changed server files were re-read in the imported worktree (comments excluded). Result:
| File | Executable change | Default-off confirmed by reading |
|---|---|---|
| `server/lib/env.ts` | one import; one rule that returns `ok: true` in both branches | yes — it cannot add an error, only a warning, and only when the parser throws |
| `server/lib/gifProvider.ts` | import swap; `fetchT(url, opts)` → `guardedFetch('gif-tenor', url, opts)` | yes — `guardedFetch` returns `fetchT(url, options)` unless `BRIDGE_OUTBOUND_BREAKER === '1'` |
| `server/lib/requestContext.ts` | optional `trace` field; two log fields added only `if (store.trace)` | yes |
| `server/middleware/requestId.ts` | flag function; context built in a variable; trace block inside `if (traceContextEnabled())` | yes — exact string comparison with `'1'` |
| `server/routes/discover.ts` | import; flag function; one `else if (sort === 'relevance' && discoveryRelevanceEnabled())` branch placed after the existing sorts | yes |
- `server/routes/outgoingWebhooks.ts`: no diff.
- Backward compatibility: no exported signature was removed or changed; `RequestContext` gained an optional field; `requestId.ts` gained one export.
- Flags compare with the exact string `'1'`; `true`, `yes`, `on` and `0` leave them off.
- Source and documentation were compared for the status of every module (file headers against `IMPLEMENTATION-REGISTER.md`); after the three corrections above no disagreement was found.
This is still a reading, not an execution.
