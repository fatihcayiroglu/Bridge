-- 101: cancel single occurrences of a recurring server event (X-P10-C).
--
-- One nullable column: the 0-based indexes of cancelled occurrences, NULL when none is cancelled (every row written
-- before this migration). Indexes, not dates: lib/eventRecurrence.ts derives each date from starts_at, and the
-- route clears the list whenever starts_at or the rule changes, so an index never silently points at a new date.
--
-- The CHECK keeps the list meaningful: only on a recurring event, 1..count-1 entries (at least one occurrence
-- always remains), no NULL entries, every index inside 0..count-1. As in 099, every term is written so that a
-- half-set row evaluates to FALSE, not NULL: `recurrence_count IS NOT NULL` is FALSE for a one-off event, and a
-- NULL entry makes `array_position(...) IS NULL` FALSE, so the AND is FALSE even where `ALL` would yield NULL.
--
-- Additive and metadata-only: ADD COLUMN without a default does not rewrite the table; the CHECK validates only
-- the (all-NULL) existing rows. schema.ts and the runtime ensure-list in migrations.ts carry the same statements.
ALTER TABLE server_events ADD COLUMN IF NOT EXISTS recurrence_skips INTEGER[];
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'server_events_recurrence_skips_valid') THEN
    ALTER TABLE server_events ADD CONSTRAINT server_events_recurrence_skips_valid CHECK (
      recurrence_skips IS NULL
      OR (recurrence_count IS NOT NULL
          AND cardinality(recurrence_skips) BETWEEN 1 AND recurrence_count - 1
          AND array_position(recurrence_skips, NULL) IS NULL
          AND 0 <= ALL (recurrence_skips)
          AND recurrence_count > ALL (recurrence_skips))
    );
  END IF;
END $$;
