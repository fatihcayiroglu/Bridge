-- Rollback of 144: the member list goes back to online and offline groups only.
ALTER TABLE roles DROP COLUMN IF EXISTS hoist;
