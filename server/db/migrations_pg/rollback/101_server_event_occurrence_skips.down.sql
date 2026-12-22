-- Drops only the cancelled-occurrence list. Every recurring series keeps its rule and shows all its occurrences
-- again; no other server_events column is touched.
ALTER TABLE server_events DROP CONSTRAINT IF EXISTS server_events_recurrence_skips_valid;
ALTER TABLE server_events DROP COLUMN IF EXISTS recurrence_skips;
