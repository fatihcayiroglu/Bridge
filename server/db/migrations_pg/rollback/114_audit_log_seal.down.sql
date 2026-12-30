-- Rollback 114. The rows stay; what vouched for them goes.
DROP TABLE IF EXISTS audit_log_cuts;
DROP INDEX IF EXISTS idx_audit_logs_seq;
ALTER TABLE audit_logs DROP COLUMN IF EXISTS "sealKey";
ALTER TABLE audit_logs DROP COLUMN IF EXISTS seal;
ALTER TABLE audit_logs DROP COLUMN IF EXISTS seq;
