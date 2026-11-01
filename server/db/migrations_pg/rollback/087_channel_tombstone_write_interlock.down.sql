-- Never silently downgrade the enforced protocol around retained tombstones.
-- No data is deleted. Operators must not remove security records just to
-- force a downgrade; use a forward repair. The empty ordered rollback gate
-- may remove 087 before 086/084 without leaving dangling trigger functions.
-- Serialize the emptiness proof with INSERT; do not check before waiting
-- for an in-flight tombstone writer and then downgrade its committed row.
LOCK TABLE channel_expiry_tombstones IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM channel_expiry_tombstones) THEN
    RAISE EXCEPTION '087: refusing interlock rollback while durable tombstones exist';
  END IF;
END $$;
DROP TRIGGER IF EXISTS channel_tombstone_write_interlock ON channel_expiry_tombstones;
DROP FUNCTION IF EXISTS channel_tombstone_write_interlock();
