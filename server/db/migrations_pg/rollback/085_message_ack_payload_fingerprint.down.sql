-- 085: only reversible while no fingerprint has been persisted. Fail closed
-- instead of silently destroying ACK payload-binding evidence. Run as part of
-- the migration runner's transaction.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM messages WHERE "ackFingerprint" IS NOT NULL) THEN
    RAISE EXCEPTION 'Cannot roll back 085: ACK payload fingerprints exist';
  END IF;
END $$;

-- No CASCADE: a later migration depending on this column must be rolled
-- back first instead of silently destroying its schema.
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_ack_fingerprint_check;
ALTER TABLE messages DROP COLUMN IF EXISTS "ackFingerprint";
