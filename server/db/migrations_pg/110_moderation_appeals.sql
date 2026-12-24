-- 110: appeals against moderation (lib/moderationAppeal.ts, routes/appeals.ts).
--
-- One appeal for one decision; a decision is a ban, timeout or kick in audit_logs. What the person wrote and what
-- they were answered is cleared some time after the end, with the evidence of reports; that there was an appeal and
-- how it ended stays. audit_logs gets the index that "decisions about me" needs.
--
-- Additive only. schema.ts and the runtime ensure-list in migrations.ts carry the same statements.
CREATE TABLE IF NOT EXISTS moderation_appeals (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  "decisionId" TEXT NOT NULL,
  action TEXT NOT NULL,
  "appellantId" TEXT NOT NULL,
  "originalActorId" TEXT,
  statement TEXT NOT NULL,
  "appealState" TEXT NOT NULL,
  "decidedAt" BIGINT NOT NULL,
  "submittedAt" BIGINT NOT NULL,
  "reviewerId" TEXT,
  "resolvedAt" BIGINT,
  "reasonCode" TEXT,
  answer TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_moderation_appeals_once ON moderation_appeals("decisionId");
CREATE INDEX IF NOT EXISTS idx_moderation_appeals_server ON moderation_appeals("serverId", "appealState", "submittedAt");
CREATE INDEX IF NOT EXISTS idx_moderation_appeals_appellant ON moderation_appeals("appellantId");
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs("targetId", "createdAt" DESC);
