-- 105: the voice-channel activity a scheduled server event is for (X-P10-C).
--
-- One nullable column, NULL for every existing row and for events that are not activity sessions. The CHECK
-- admits only the activities a client can mount in a voice room (server/lib/scheduledActivities.ts carries the
-- same list). The route refuses an activity unless the event's channel is a voice channel of the same community;
-- that rule spans two tables and is enforced there, not here.
--
-- Additive and metadata-only: ADD COLUMN without a default does not rewrite the table, and the CHECK validates only
-- the (all-NULL) existing rows. schema.ts and the runtime ensure-list in migrations.ts carry the same statements.
ALTER TABLE server_events ADD COLUMN IF NOT EXISTS activity TEXT;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'server_events_activity_valid') THEN
    ALTER TABLE server_events ADD CONSTRAINT server_events_activity_valid CHECK (
      activity IS NULL OR activity IN ('watch-together', 'chess', 'draw-together')
    );
  END IF;
END $$;
