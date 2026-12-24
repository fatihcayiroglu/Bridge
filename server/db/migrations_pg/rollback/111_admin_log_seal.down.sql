-- The rows stay; that they were not changed can no longer be shown.
DROP INDEX IF EXISTS idx_admin_logs_seq;
ALTER TABLE admin_logs DROP COLUMN IF EXISTS "sealKey";
ALTER TABLE admin_logs DROP COLUMN IF EXISTS seal;
ALTER TABLE admin_logs DROP COLUMN IF EXISTS seq;
