-- 114: the log of every community shows when it was changed (lib/logSeal.ts), like admin_logs since 111.
--
-- One chain for each community. audit_log_cuts says up to where old rows were let go (AUDIT_LOG_RETENTION_DAYS), sealed
-- so that nobody else can say it. Rows from before stay without a seal. Additive only; schema.ts and migrations.ts
-- carry the same statements.
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS seq BIGINT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS seal TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS "sealKey" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_logs_seq ON audit_logs("serverId", seq) WHERE seq IS NOT NULL;
CREATE TABLE IF NOT EXISTS audit_log_cuts (
  "serverId" TEXT PRIMARY KEY,
  seq BIGINT NOT NULL,
  seal TEXT NOT NULL,
  "cutSeal" TEXT NOT NULL,
  "cutKey" TEXT NOT NULL,
  "cutAt" BIGINT NOT NULL
);
