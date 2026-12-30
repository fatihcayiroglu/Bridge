-- 127: workflows of a community (directive D10-15; lib/automation/engine.ts, lib/automation/runtime.ts).
-- A workflow keeps every saved version, so a run that waits finishes with the version it started with.
CREATE TABLE IF NOT EXISTS automation_workflows (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  "createdBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  version INTEGER NOT NULL DEFAULT 1,
  definition JSONB NOT NULL,
  "triggerType" TEXT NOT NULL,
  paused BOOLEAN NOT NULL DEFAULT TRUE,
  "pauseReason" TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  "nextRunAt" BIGINT,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_workflows_server ON automation_workflows("serverId", "triggerType");
CREATE INDEX IF NOT EXISTS idx_automation_workflows_due ON automation_workflows("nextRunAt") WHERE "nextRunAt" IS NOT NULL AND paused = FALSE;
CREATE TABLE IF NOT EXISTS automation_versions (
  "workflowId" TEXT NOT NULL REFERENCES automation_workflows(_id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  definition JSONB NOT NULL,
  "savedBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "savedAt" BIGINT NOT NULL,
  PRIMARY KEY ("workflowId", version)
);
CREATE TABLE IF NOT EXISTS automation_runs (
  _id TEXT PRIMARY KEY,
  "workflowId" TEXT NOT NULL REFERENCES automation_workflows(_id) ON DELETE CASCADE,
  "serverId" TEXT NOT NULL,
  version INTEGER NOT NULL,
  "triggerType" TEXT NOT NULL,
  test BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'done', 'failed', 'cancelled')),
  state JSONB NOT NULL,
  context JSONB NOT NULL,
  log JSONB NOT NULL DEFAULT '[]'::jsonb,
  code TEXT,
  "resumeAt" BIGINT,
  "claimOwner" TEXT,
  "claimUntil" BIGINT,
  "startedBy" TEXT,
  "startedAt" BIGINT NOT NULL,
  "finishedAt" BIGINT
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_workflow ON automation_runs("workflowId", "startedAt" DESC);
CREATE INDEX IF NOT EXISTS idx_automation_runs_waiting ON automation_runs("resumeAt") WHERE status = 'waiting';
