-- Drops only the spaces kept in the account: every device keeps its own list.
ALTER TABLE users DROP COLUMN IF EXISTS "savedSpaces";
