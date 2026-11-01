-- 087: enforce the tombstone side of migration 086's channel-row protocol.
-- A lock alone would not invalidate an older REPEATABLE READ snapshot.
-- A no-op UPDATE both conflicts with messages' FOR SHARE and creates a new
-- row version: stale repeatable-read/serializable writers must abort instead
-- of missing a tombstone committed after their snapshot. No expiry/version
-- value is changed and no message or historical tombstone is deleted.
-- Tombstones without a parent remain valid: they must survive channel/server
-- deletion. This is NOT a clock-at-COMMIT fence or a lifecycle cleanup worker.
CREATE OR REPLACE FUNCTION channel_tombstone_write_interlock() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  channel_server_id TEXT;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."channelId" IS DISTINCT FROM OLD."channelId"
       OR NEW."serverId" IS DISTINCT FROM OLD."serverId" THEN
      RAISE EXCEPTION 'BRIDGE_CHANNEL_TOMBSTONE_IDENTITY_IMMUTABLE'
        USING ERRCODE = 'BR002';
    END IF;
    RETURN NEW;
  END IF;

  UPDATE channels SET "expiryVersion" = "expiryVersion"
   WHERE _id = NEW."channelId"
   RETURNING "serverId" INTO channel_server_id;
  IF FOUND AND channel_server_id IS DISTINCT FROM NEW."serverId" THEN
    RAISE EXCEPTION 'BRIDGE_CHANNEL_TOMBSTONE_TENANT_MISMATCH'
      USING ERRCODE = 'BR002';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS channel_tombstone_write_interlock ON channel_expiry_tombstones;
CREATE TRIGGER channel_tombstone_write_interlock
  BEFORE INSERT OR UPDATE OF "channelId", "serverId" ON channel_expiry_tombstones
  FOR EACH ROW EXECUTE FUNCTION channel_tombstone_write_interlock();
