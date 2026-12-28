-- 128: the spaces a person keeps in their account, so that their other devices have the same (directive D10-16).
--
-- {"revision": n, "spaces": [...], "removed": [...]}, at most 64 KiB (server/routes/accountSpaces.ts). NULL until the
-- person turns on "the same on all my devices"; nothing is sent otherwise. What a device changes only for itself
-- never comes here. The column goes with the account.
--
-- ADD COLUMN without a default is metadata-only (no table rewrite). schema.ts and the runtime ensure-list in
-- migrations.ts carry the same statement.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "savedSpaces" JSONB;
