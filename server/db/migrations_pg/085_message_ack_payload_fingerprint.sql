-- 085: durable ACK payload binding (P7).
--
-- The per-user unique index (userId, ackId) makes an ACK replay idempotent,
-- but the row never recorded WHICH payload that id delivered. A replay of
-- the same ackId with different content in the same channel was still
-- acknowledged as the original message: the server confirmed delivery of
-- content it never persisted (docs/P7_D2_MESSAGE_WRITE_FENCE.md, the
-- "immutable original-payload binding" limitation).
--
-- This column stores a SHA-256 fingerprint of the canonical send payload,
-- computed identically at first send and at replay
-- (server/lib/ackPayloadBinding.ts). It is written once with the row and is
-- never compared against the row's CURRENT content, so a faithful retry
-- after a later edit is still acknowledged. Rows written before this
-- migration keep NULL and retain the pre-binding replay behaviour.

ALTER TABLE messages ADD COLUMN IF NOT EXISTS "ackFingerprint" TEXT;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'messages'::regclass
       AND conname = 'messages_ack_fingerprint_check'
  ) THEN
    ALTER TABLE messages ADD CONSTRAINT messages_ack_fingerprint_check
      CHECK ("ackFingerprint" IS NULL OR char_length("ackFingerprint") = 64);
  END IF;
END $$;
