-- 107: how an account's avatar looks in the social world.
--
-- A handful of small indexes (server/lib/social-world/avatar.ts), no text and no file. NULL until the person first
-- enters a world; from then on every device of the account shows the same avatar. The column goes with the account.
--
-- ADD COLUMN without a default is metadata-only (no table rewrite). schema.ts and the runtime ensure-list in
-- migrations.ts carry the same statement.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "worldAppearance" JSONB;
