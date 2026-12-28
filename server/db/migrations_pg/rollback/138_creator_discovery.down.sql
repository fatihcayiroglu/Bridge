-- Takes every creator out of Discover; they ask again to be listed.
DROP INDEX IF EXISTS idx_users_creator_listed;
ALTER TABLE users DROP COLUMN IF EXISTS "creatorHeldAt";
ALTER TABLE users DROP COLUMN IF EXISTS "creatorListedAt";
