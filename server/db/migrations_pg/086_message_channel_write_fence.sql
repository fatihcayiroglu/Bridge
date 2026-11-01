-- 086: commit-time channel write fence on messages (P7 D2).
--
-- The write preflight (lib/channelWriteExpiryGuard.ts) proves channel
-- liveness BEFORE a write, but a channel can still expire between that
-- proof and the INSERT commit: the residual race documented in
-- docs/P7_D2_MESSAGE_WRITE_FENCE.md. This trigger moves the final decision
-- into the database itself: every NEW message row — from ANY writer
-- (socket send, file send, thread reply, scheduled dispatch, webhook,
-- bridge crosspost, plugin, system log) — is refused at statement time
-- unless its channel is provably live AT the insert.
--
-- Refused (SQLSTATE BR001, message BRIDGE_CHANNEL_WRITE_FENCE) when the
-- channel row is missing, belongs to another tenant, carries an expiry
-- tombstone, or its expiresAt has passed the SQL clock.
-- server/lib/channelWriteFenceError.ts maps the error to the same bounded
-- CHANNEL_NOT_FOUND denial the preflight emits (no existence oracle).
--
-- Lock protocol: the fence takes FOR SHARE on the channels row. A shared
-- lock does not serialise concurrent message inserts, but it waits for any
-- in-flight channel-row UPDATE/DELETE (an expiry claim bumping
-- expiryVersion/expiresAt, a deletion) to commit first, and it holds the
-- row until this insert commits. The future tombstone writer (issue #321,
-- lifecycle work) MUST therefore lock or update the channels row before
-- inserting into channel_expiry_tombstones; a tombstone written without
-- touching the channel row could still interleave with an in-flight
-- insert. Idempotent replays (ON CONFLICT DO NOTHING) also fire BEFORE
-- INSERT triggers, so a no-op replay into an expired channel is refused
-- too: fail closed, never write into a dead channel.
--
-- Edits, reactions, pins and soft deletes are UPDATEs and are NOT fenced
-- here: moderation and retention must keep working on expired channels.

CREATE OR REPLACE FUNCTION messages_channel_write_fence() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  fence_serverId TEXT;
  fence_expiresAt BIGINT;
BEGIN
  SELECT c."serverId", c."expiresAt"
    INTO fence_serverId, fence_expiresAt
    FROM channels c
   WHERE c._id = NEW."channelId"
     FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE'
      USING ERRCODE = 'BR001', DETAIL = 'channel_missing';
  END IF;
  IF fence_serverId IS DISTINCT FROM NEW."serverId" THEN
    RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE'
      USING ERRCODE = 'BR001', DETAIL = 'channel_tenant_mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM channel_expiry_tombstones t
              WHERE t."channelId" = NEW."channelId") THEN
    RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE'
      USING ERRCODE = 'BR001', DETAIL = 'channel_tombstoned';
  END IF;
  IF fence_expiresAt IS NOT NULL
     AND fence_expiresAt <= FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT THEN
    RAISE EXCEPTION 'BRIDGE_CHANNEL_WRITE_FENCE'
      USING ERRCODE = 'BR001', DETAIL = 'channel_expired';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS messages_channel_write_fence ON messages;
CREATE TRIGGER messages_channel_write_fence
  BEFORE INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_channel_write_fence();
