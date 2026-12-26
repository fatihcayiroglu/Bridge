-- Rollback 116. Addresses that wait for their link are lost and have to be entered again.
ALTER TABLE users DROP COLUMN IF EXISTS "emailPending";
