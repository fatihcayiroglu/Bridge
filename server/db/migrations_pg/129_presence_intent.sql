-- 129: what a person is open to now, and when their status words go (directive D10-22-15, D10-22-16).
--
-- intent: one of the words in server/lib/presenceIntent.ts, or NULL. statusExpiresAt: when the status words, the emoji
-- and the intent are cleared (jobs/statusExpiry.ts); NULL keeps them. Both go with the account.
ALTER TABLE users ADD COLUMN IF NOT EXISTS intent TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS "statusExpiresAt" BIGINT;
CREATE INDEX IF NOT EXISTS idx_users_status_expires ON users("statusExpiresAt") WHERE "statusExpiresAt" IS NOT NULL;
