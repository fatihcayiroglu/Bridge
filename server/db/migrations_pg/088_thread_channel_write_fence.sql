-- 088: new thread metadata AND replies must enter a live, correctly owned
-- channel. Historical rows are not rewritten/revalidated. UPDATE/DELETE are
-- intentionally left available for moderation and retention.
-- Lock order: channel, then referenced thread/parent message. The channel
-- FOR SHARE participates in 087's tombstone UPDATE interlock and detects
-- stale repeatable-read/serializable snapshots through its row-version change.
-- This is an INSERT-time fence, not a clock-at-durable-COMMIT guarantee.
CREATE OR REPLACE FUNCTION thread_channel_write_fence() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  owner_server TEXT;
  deadline BIGINT;
  ref_channel TEXT;
  ref_server TEXT;
BEGIN
  SELECT "serverId", "expiresAt" INTO owner_server, deadline
    FROM channels WHERE _id = NEW."channelId" FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE' USING ERRCODE='BR001', DETAIL='channel_missing';
  END IF;
  IF owner_server IS DISTINCT FROM NEW."serverId" THEN
    RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE' USING ERRCODE='BR001', DETAIL='channel_tenant_mismatch';
  END IF;
  IF TG_TABLE_NAME = 'thread_messages' THEN
    SELECT "channelId", "serverId" INTO ref_channel, ref_server
      FROM threads WHERE _id=NEW."threadId" FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE' USING ERRCODE='BR001', DETAIL='thread_missing';
    END IF;
    IF ref_channel IS DISTINCT FROM NEW."channelId" OR ref_server IS DISTINCT FROM NEW."serverId" THEN
      RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE' USING ERRCODE='BR001', DETAIL='thread_scope_mismatch';
    END IF;
  ELSIF NEW."parentMessageId" IS NOT NULL THEN
    -- Forum topics legitimately have no parent message. When a parent is
    -- claimed, verify the actual message, not the caller's scope assertion.
    SELECT "channelId", "serverId" INTO ref_channel, ref_server
      FROM messages WHERE _id=NEW."parentMessageId" FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE' USING ERRCODE='BR001', DETAIL='thread_parent_missing';
    END IF;
    IF ref_channel IS DISTINCT FROM NEW."channelId" OR ref_server IS DISTINCT FROM NEW."serverId" THEN
      RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE' USING ERRCODE='BR001', DETAIL='thread_parent_scope_mismatch';
    END IF;
  END IF;
  -- Reference locks can wait. Evaluate time only AFTER all admission locks;
  -- otherwise a wait on the thread/parent could outlive the checked deadline.
  IF EXISTS (SELECT 1 FROM channel_expiry_tombstones WHERE "channelId"=NEW."channelId") THEN
    RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE' USING ERRCODE='BR001', DETAIL='channel_tombstoned';
  END IF;
  IF deadline IS NOT NULL AND deadline <= FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT THEN
    RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE' USING ERRCODE='BR001', DETAIL='channel_expired';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS threads_channel_write_fence ON threads;
CREATE TRIGGER threads_channel_write_fence BEFORE INSERT ON threads
  FOR EACH ROW EXECUTE FUNCTION thread_channel_write_fence();
DROP TRIGGER IF EXISTS thread_messages_channel_write_fence ON thread_messages;
CREATE TRIGGER thread_messages_channel_write_fence BEFORE INSERT ON thread_messages
  FOR EACH ROW EXECUTE FUNCTION thread_channel_write_fence();
