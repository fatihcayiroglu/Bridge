-- Empty-instance rollback only; never silently remove the new protection
-- around retained thread content. Lock before proving emptiness so a writer
-- cannot commit new content between the check and trigger removal. No data
-- is deleted; populated installations require a forward repair.
LOCK TABLE threads, thread_messages IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM threads) OR EXISTS (SELECT 1 FROM thread_messages) THEN
    RAISE EXCEPTION '088: refusing write-fence rollback while thread content exists';
  END IF;
END $$;
DROP TRIGGER IF EXISTS thread_messages_channel_write_fence ON thread_messages;
DROP TRIGGER IF EXISTS threads_channel_write_fence ON threads;
DROP FUNCTION IF EXISTS thread_channel_write_fence();
