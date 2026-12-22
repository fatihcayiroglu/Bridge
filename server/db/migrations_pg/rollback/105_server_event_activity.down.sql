-- Drops only the scheduled activity. Every event keeps its channel, time and recurrence; events that named an
-- activity become plain channel events. No other server_events column is touched.
ALTER TABLE server_events DROP CONSTRAINT IF EXISTS server_events_activity_valid;
ALTER TABLE server_events DROP COLUMN IF EXISTS activity;
