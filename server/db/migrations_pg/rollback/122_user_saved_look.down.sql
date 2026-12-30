-- Drops only the look kept in the account: every device keeps the one it wears.
ALTER TABLE users DROP COLUMN IF EXISTS "savedLook";
