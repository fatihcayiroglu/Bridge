-- Migration 138: creator discovery (D10-14-03).
-- "creatorListedAt": when the person asked to be found as a creator in Discover; NULL: not listed (the default).
-- "creatorHeldAt": when staff took the listing out of Discover; NULL: not held. Only staff lift it.
-- Read and written only in SQL by db/repositories/CreatorDiscoveryRepository.ts.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "creatorListedAt" BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS "creatorHeldAt" BIGINT;
CREATE INDEX IF NOT EXISTS idx_users_creator_listed ON users("creatorListedAt" DESC) WHERE "creatorListedAt" IS NOT NULL;
