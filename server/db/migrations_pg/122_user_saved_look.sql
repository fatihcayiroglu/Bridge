-- 122: the look of the interface that a person keeps in the account, so that their other devices can wear it.
--
-- {"revision": n, "look": {...}}, at most 64 KiB (server/routes/accountLook.ts). NULL until the person asks for it on
-- a device; nothing is sent otherwise. The column goes with the account.
--
-- ADD COLUMN without a default is metadata-only (no table rewrite). schema.ts and the runtime ensure-list in
-- migrations.ts carry the same statement.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "savedLook" JSONB;
