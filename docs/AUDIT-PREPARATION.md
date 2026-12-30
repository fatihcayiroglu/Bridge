# Preparing an independent security audit (directive 44)

What an outside reviewer needs on day one. No audit has been commissioned; choosing and paying an auditor is the
owner's decision. The 2026-10-09 assessment in `docs/security-audits/` was an internal, targeted review, not an
independent audit.

## Scope to offer

| Area | Code | Why it matters |
|---|---|---|
| Authentication and sessions | `server/routes/auth.ts`, `server/routes/twoFactor.ts`, `server/middleware/auth.ts`, step-up (`docs/P7_LOCKED_OWNER_STEPUP.md`) | account takeover |
| Permissions | `server/lib/permissions.ts`, `server/lib/adminAuthority.ts`, platform roles | cross-community and admin escalation |
| End-to-end encryption | `docs/ADR-0016-end-to-end-encryption-mls.md`, `docs/P7_E2EE_SECURITY_BOUNDARY.md`, `rust/` | confidentiality claims; off by default |
| Federation | `server/routes/federation/`, HTTP signatures, `docs/FEDERATION_KEY_ROTATION_RUNBOOK.md` | forged activities, key misuse |
| Uploads and media | `server/routes/upload.ts`, SFU (`docs/P7_SFU_ROOM_INFO_PRIVACY.md`) | file parsing, room isolation |
| Plugins and bots | `PLUGIN_MODERATION.md`, `bot-sdk/` | sandbox escape |
| Desktop shell | `electron/ipcSecurity.ts`, `electron/navigationPolicy.ts`, `electron/updatePolicy.ts` | IPC abuse, update hijack |
| Age assurance and parental controls | `server/lib/ageAssurance.ts`, `server/lib/guardians.ts` | protection of 13–17 year olds |
| Privacy of diagnostics | `server/lib/redact.ts`, `server/routes/client-error.ts`, `server/routes/feedback.ts` | personal data in logs |

## What to hand over

- The commit to review, and the exact CI runs that were green on it.
- `docs/THREAT_MODEL.md`, `docs/P7_LOCAL_DATA_THREAT_MODEL.md`, `docs/SECURITY-TESTING.md`.
- How to run everything locally: `npm ci`, `npm test` (server), `npm run test:svelte` (web client),
  `npm run test:recovered`, and the labs in `scripts/abuse-lab`, `scripts/federation-lab`, `scripts/stepup-lab`,
  `scripts/medialab` and `scripts/regionlab`; PostgreSQL and Redis versions as in `docker-compose.yml`.
- Known gaps, stated plainly: E2EE not independently reviewed; desktop builds unsigned; Safari and assistive
  technology not tested by people; second physical region not exercised (`docs/MULTI-REGION.md`).
- A test server with seeded accounts of each role, never production data.

## Rules for the engagement

- Findings go through private advisories (`SECURITY.md`), never public issues.
- Each finding gets a test that fails before the fix and passes after, in the suite that runs in CI.
- The audit report is published, if at all, by the owner.
