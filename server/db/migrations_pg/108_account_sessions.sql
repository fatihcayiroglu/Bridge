-- 108: the sessions of an account, one by one, and what recently happened to its security.
--
-- A session is a refresh-token family. `client` is a pair of fixed words such as `firefox/linux`
-- (lib/accountSessions.ts), never the header, a version or an address; sessions from before have none. A push
-- target remembers the session that registered it, so that it can end with it. Activity is kept for 90 days.
--
-- Additive only. schema.ts and the runtime ensure-list in migrations.ts carry the same statements.
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS client TEXT;
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS "startedAt" BIGINT;
ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS "sessionId" TEXT;
ALTER TABLE native_push_tokens ADD COLUMN IF NOT EXISTS "sessionId" TEXT;
CREATE TABLE IF NOT EXISTS account_activity (
  _id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  client TEXT,
  "createdAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_account_activity_user ON account_activity("userId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS idx_account_activity_age ON account_activity("createdAt");
