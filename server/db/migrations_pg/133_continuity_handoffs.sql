-- 133: Bridge Continuity (directive D10-17, lib/handoff.ts). An offer from one session of an account to another: kept
-- for one minute, read once by accepting it, gone with the account. And whether the account lets clipboard text be
-- handed over (NULL: no, the default).
CREATE TABLE IF NOT EXISTS handoffs (
  _id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  "fromSession" TEXT NOT NULL,
  "fromClient" TEXT,
  "toSession" TEXT NOT NULL,
  kind TEXT NOT NULL CONSTRAINT handoffs_kind_check CHECK (kind IN ('conversation', 'message', 'link', 'call', 'game', 'clipboard')),
  payload JSONB NOT NULL,
  "createdAt" BIGINT NOT NULL,
  "expiresAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_handoffs_to ON handoffs("toSession", "expiresAt");
CREATE INDEX IF NOT EXISTS idx_handoffs_user ON handoffs("userId", "expiresAt");
ALTER TABLE users ADD COLUMN IF NOT EXISTS continuity JSONB;
