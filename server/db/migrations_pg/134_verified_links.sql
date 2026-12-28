-- 134: verified links on a profile (directive D10-22-11/12, lib/linkVerification.ts): pages the person showed to be
-- theirs, with when. NULL: none.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "verifiedLinks" JSONB;
