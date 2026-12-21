# P7 B3 finding: dormant `client_error_events` table with IP and user-agent columns (2026-11-07)

**State: OWNER DECISION.**
- No row deleted, erasure unchanged, no migration added.
- Builds on the 10-27 audit's B3-3 inventory (`P7_CLOSURE_AUDIT_20261027.md`), which already listed "No writer". This record re-verifies that and adds what was missing.

## Facts verified in this repository (branch `claude/p7-integration-wayland`, HEAD `43ebf516`)
| Question | Answer | How verified |
|---|---|---|
| Table and columns | `client_error_events`: `_id, type, message, source, line, col, stack, url, user_agent, lang, user_id, ip, created_at`, plus two indexes. Created by `migrations_pg/001` and, earlier, by `server/db/migrations/002` | read both migrations |
| Columns that can hold personal data | `ip`, `user_agent`, `user_id`, `url`; `message`/`stack` may contain user-supplied text | schema |
| Application writers | **None in any local revision** (history starts at the import `88a27a86`; see below). From the earliest commit (`88a27a86`, 2026-05-09) to now, `server/routes/client-error.ts` stores reports in **Redis** (`client_error_stats_v1`, 24 h TTL); since #312 without IP, user id, URL or user agent | `git log --all -S'client_error_events'` and `-S"'client_error"` over all local refs; no insert, collection mapping or raw SQL anywhere. Only the migrations, `accountLifecycle.ts`, a migration-order test and docs reference the table |
| Workers, admin routes, scripts, CI | none reference it | the same search covers every path |
| Account erasure | `accountLifecycle.ts:204`: `ANONYMIZE` of `user_id` only. `ip` and `user_agent` would stay if rows existed | source |
| Retention or purge | none in the repository | search |
| Backups | `backup/backup.sh` runs a whole-database `pg_dump`, so any rows would be in every dump. Dumps are owner-only since `0f0a9520` | source |
| Exports | not in the personal-data export (no reference) | search |

## Schema history (all local refs)
- `server/db/migrations/002_client_error_events.sql`: the old migration system, with `created_at INTEGER`. Same columns, including `ip` and `user_agent`. Present from the earliest commit `88a27a86` (2026-05-09) until `013af23e` (2026-09-27) removed it.
- `server/db/migrations_pg/001_client_error_events.sql`: PostgreSQL, `created_at BIGINT`. Current. Applied on every install by the boot-time chain (`versionedMigrations.ts`). The table is not in the inline `schema.ts`.
- **History starts at an import.** `88a27a86` ("inceleme") imported an existing project that already contained this migration. Code from before that import is not in any local ref, so **a pre-import writer cannot be ruled out**. That is one more reason to count rows before choosing a remedy.

## Read-only census (operator runs it; never run against production from here)
`server/scripts/b3-client-error-events-census.sql`:
```
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f server/scripts/b3-client-error-events-census.sql
```
- **Safety:** it runs inside `BEGIN TRANSACTION READ ONLY` with a 60 s statement timeout and ends with `ROLLBACK`. It selects only aggregates; no IP, user agent, URL, user id or message value is ever returned.
- **Output:** `table_present`, `total_rows`, `rows_with_ip`, `rows_with_user_agent`, `rows_with_user_id` (excluding `deleted-user`), `rows_with_url`, `oldest_created_at`, `newest_created_at`.
- **Local verification on a throwaway PostgreSQL 16 (2026-11-07):**

| Database | Result |
|---|---|
| Fully migrated test DB | present, 0 rows |
| Synthetic rows (documentation-range IPs) | correct counts; blank/whitespace and `deleted-user` excluded; correct time bounds; **0 values leaked** into the output |
| Table absent | `table_present = f` |

  A `DELETE` inside the read-only transaction is rejected (`cannot execute DELETE in a read-only transaction`).

## Decision flow (owner)
1. **Run the census on every deployment**, and check backup retention.
2. **If `total_rows = 0` everywhere and no external writer is known:** Option A (preferred proposal, **not approved**). A new migration after 095 refuses if any row exists, then `DROP TABLE`. Its rollback recreates the empty table. `accountLifecycle` and the docs change with it.
3. **If any deployment has rows:** stop the drop path. Use Option B: null `ip`, `user_agent` and `url` on erasure, plus a bounded retention purge (for example 30 days) and a backup-retention note. Deleting existing rows needs separate explicit approval.

## Not verifiable here (stated as unknown, not assumed)
- **Production contents:** whether any deployment's table holds rows, for example from an operator, an external tool, a fork or pre-import code. Check with the read-only census above.
- **Old backups:** whether existing backups contain such rows.
- **Purpose:** no document gives this table a current security or operational purpose. `docs/DATABASE_SCHEMA.md` describes it only as "client-side error logs".

## Impact
- If empty everywhere, the risk is latent: an unused schema that invites a future writer to store IP and user agent without retention, and erasure would not clear those columns.
- If any deployment has rows, IP and user agent are kept indefinitely, survive account erasure, and are copied into every backup.

## Remedies (owner chooses; none applied)
| Option | Change | Migration and rollback | Consequence |
|---|---|---|---|
| A. Drop the table (recommended) | new migration after 095: refuse if any row exists, otherwise `DROP TABLE` | Rollback recreates the empty table (lossless when empty). The precondition makes it non-destructive. `accountLifecycle` entry and docs updated together | Removes the latent risk. Needs the per-deployment count to be zero first, or a separate approved purge |
| B. Keep, minimize | extend erasure to null `ip`, `user_agent`, `url`; add a retention purge (e.g. 30 days) | Additive code plus job. A purge of old rows is destructive and not reversible | Keeps a table nobody writes; adds code to maintain |
| C. Keep as is | none | — | Documented latent risk; P7 B3 stays partial |

**Prerequisites before A or B:** the per-deployment row count, and an explicit owner approval for any deletion of existing rows (including backup handling).
