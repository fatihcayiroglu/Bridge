-- 099: server event recurrence (X-P10-C).
--
-- Two nullable columns: every day / week / month for a fixed number of occurrences (2..52). Both NULL means a
-- one-off event (every row written before this migration). The CHECK keeps the pair consistent: both NULL, or a
-- known frequency with a bounded count; never half-set. The explicit IS NOT NULL terms matter: without them a
-- half-set pair makes the second branch NULL (not false) and a CHECK that evaluates to NULL PASSES (found on a
-- live PostgreSQL 2026-11-25, tests/pg-integration/server-event-recurrence.pgtest.ts). lib/eventRecurrence.ts mirrors the rule and the SQL used
-- for "upcoming" (last occurrence = starts_at + (count - 1) * interval).
--
-- Additive and metadata-only: ADD COLUMN without a default does not rewrite the table; the CHECK validates only
-- the (all-NULL) existing rows. schema.ts and the runtime ensure-list in migrations.ts carry the same statements,
-- so this file is a no-op on an installation that already has them.
ALTER TABLE server_events ADD COLUMN IF NOT EXISTS recurrence_freq TEXT;
ALTER TABLE server_events ADD COLUMN IF NOT EXISTS recurrence_count INTEGER;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'server_events_recurrence_valid') THEN
    ALTER TABLE server_events ADD CONSTRAINT server_events_recurrence_valid CHECK (
      (recurrence_freq IS NULL AND recurrence_count IS NULL)
      OR (recurrence_freq IS NOT NULL AND recurrence_count IS NOT NULL
          AND recurrence_freq IN ('daily', 'weekly', 'monthly') AND recurrence_count BETWEEN 2 AND 52)
    );
  END IF;
END $$;
