-- Drops only the recurrence rule. Every event keeps its first occurrence (starts_at/ends_at); recurring series
-- become one-off events. No other server_events column is touched.
ALTER TABLE server_events DROP CONSTRAINT IF EXISTS server_events_recurrence_valid;
ALTER TABLE server_events DROP COLUMN IF EXISTS recurrence_count;
ALTER TABLE server_events DROP COLUMN IF EXISTS recurrence_freq;
