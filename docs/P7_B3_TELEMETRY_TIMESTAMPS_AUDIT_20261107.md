# P7 B3: telemetry and activity-timestamp audit (2026-11-07)

- **Scope:** the two B3 classes the 10-27 audit left unaudited.
- **Source:** audit read on branch `claude/p7-integration-wayland` at `ddcde649`. B3-T1 and B3-T2 were then fixed in `538d338c` (`fix(telemetry): allow-list Sentry events and filter OTLP span attributes`; see Status).
- **Companions:** `P7_B3_CLIENT_ERROR_EVENTS_FINDING_20261107.md` and the 10-27 B3-3 inventory.

## 1. Telemetry beyond logs and Prometheus labels
| Channel | When active | What leaves the process | Finding |
|---|---|---|---|
| Server Sentry (`server/lib/telemetry.ts`) | only if `SENTRY_DSN` is set **and** the optional `@sentry/node` package is installed (it is not a dependency in any manifest) | errors with request context | `beforeSend` removes cookies and the `authorization`, `cookie`, `set-cookie`, `x-api-key` and `proxy-authorization` headers. It does **not** remove `x-forwarded-for`/`x-real-ip` (client IP behind a proxy), `user-agent`, or URL query strings, which can carry tokens (for example `/uploads?...`). **B3-T1: FIXED** (allow-list, see Status) |
| Server OpenTelemetry (`telemetry.ts`) | only if `OTEL_EXPORTER_OTLP_ENDPOINT` is set (and `OTEL_ENABLED` ≠ `false`), with optional OTel packages installed | traces to the OTLP endpoint | Full `getNodeAutoInstrumentations()` with no attribute filtering (only `instrumentation-fs` disabled). Standard HTTP span attributes include the client address, user agent and full URL target. **B3-T2: FIXED** (exporter filter, see Status) |
| Client Sentry | **not wired** | nothing | `CLIENT_SENTRY_DSN` is injected as `window.BRIDGE_SENTRY_DSN` and the CSP allows the Sentry CDN and ingest host, but no client code reads the DSN, initializes Sentry or registers the `'sentry'` service that `ErrorBoundary` looks up. Dead configuration (**B3-T3**: remove it or wire it with scrubbing; owner) |
| Client error reports | always | Redis summary, 24 h TTL, no IP, user id, URL or user agent (#312) | covered by B3 (#312) |
| Prometheus metrics | always | label cardinality (#385) | covered by #385 |

**Remedy applied (engineering, not policy)** in `server/lib/telemetry.ts`. Both integrations stay opt-in and off by default; this was hardening, not an active leak in a default deployment.
- **Sentry:** `beforeSend` is now an allow-list (`scrubSentryEvent`). `request` keeps only `method` and the URL without query or fragment. All headers (including `x-forwarded-for`, `x-real-ip`, `forwarded`, `user-agent`), cookies, bodies, `env`, `user` and `extra` are dropped. Breadcrumbs keep only category, level, type, timestamp and `data.{method, status_code, url without query}`.
- **OTel:** the OTLP trace exporter is wrapped (`privacyFilteringExporter`). Exported spans are read through sanitized attributes. Dropped: `http.user_agent`, `user_agent.original`, `http.client_ip`, `client.address`/`port`, `net.peer.*`, `net.sock.peer.*`, `network.peer.*`, `url.query`, and every `http.request.header.*`, `http.response.header.*` and `enduser.*` attribute. The query is stripped from `http.url`, `http.target` and `url.full`. Live spans are not mutated.
- **Not done:** reducing URL paths to route templates. Paths stay (they carry ids, not tokens); `http.route` already gives the template.
- **Tests:** `server/tests/telemetry-privacy.test.ts` drives the real `Sentry.init` and `NodeSDK` wiring with a leak matrix (IP, UA, token, cookie, message content, email, bearer, fragment) and a class-based span with private fields. `telemetry-sentry-behavior.test.ts` was updated from the old deny-list expectation. Negative control: 4 of the 12 tests fail on the previous `telemetry.ts`.

## 2. Activity timestamps (when a person was active), beyond content creation times
| Data | Where | Who can see it | Retention | Finding |
|---|---|---|---|---|
| DM read receipts | `dm_messages.readAt` (004), `dm_conversations.readAt` (003), `group_dm_members.readAt` | the other DM participants (read receipts, `socket/contracts.ts` `read_receipt`) | message lifetime | Sent automatically. **No user opt-out:** the Privacy tab shows a disabled toggle with "no server-side user preference yet". **B3-T4: OWNER** (add a server-side preference or accept) |
| Channel read positions | `channel_read_positions.lastReadAt`, `lastReadMessageId` | the user only (unread state) | while a member | Private to the user; needed for unread counts |
| Group DM join time | `group_dm_members.joinedAt` | group members | membership | Ordinary membership metadata |
| Soundboard usage | `soundboard_user_stats.lastPlayedAt` | the user (own stats) | while the stat exists | Low sensitivity |
| Passkey last use | `webauthn_credentials.lastUsedAt` | the account holder (security page) | credential lifetime | Security purpose (spot unused or stolen credentials) |
| Presence | `users.presenceVisibility` (`visible`/`hidden`); no persistent `lastSeen` column for users | per the user's setting | live only | A user control exists |
| Federation | `federation_peers.lastSeen` | admins | peer lifetime | A server, not a person |

## Status
- **B3 overall: OWNER DECISION.** The audit is complete and the engineering items are fixed; closure waits on D11, M7, M8 and M9.
- **Engineering work:** B3-T1 and B3-T2 are fixed with tests (hardening; both integrations remain off by default).
- **Owner decisions:** B3-T3 (M8), B3-T4 (M9) and the `client_error_events` remedy (M7), in `P7_OWNER_DECISION_REGISTER.md`. No client telemetry is added and no read-receipt opt-out is implemented until the owner decides.
- **Remaining unaudited class:** none from the 10-27 list. Free-text user content in logs is covered by B3-2.
