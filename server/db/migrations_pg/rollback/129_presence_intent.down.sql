-- Drops only what a person is open to and when their status words go; the words themselves stay.
DROP INDEX IF EXISTS idx_users_status_expires;
ALTER TABLE users DROP COLUMN IF EXISTS "statusExpiresAt";
ALTER TABLE users DROP COLUMN IF EXISTS intent;
