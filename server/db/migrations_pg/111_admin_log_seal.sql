-- 111: the administration log shows when it was changed (lib/adminLogSeal.ts).
--
-- A number, a seal over the row and the seal before it, and which key made it. Rows from before stay without one:
-- nobody can vouch for them now. Additive only; schema.ts and migrations.ts carry the same statements.
ALTER TABLE admin_logs ADD COLUMN IF NOT EXISTS seq BIGINT;
ALTER TABLE admin_logs ADD COLUMN IF NOT EXISTS seal TEXT;
ALTER TABLE admin_logs ADD COLUMN IF NOT EXISTS "sealKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_logs_seq ON admin_logs(seq) WHERE seq IS NOT NULL;
