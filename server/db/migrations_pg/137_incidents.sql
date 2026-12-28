-- 137: incidents of the installation, their updates and postmortems, and who wants to hear of them (directives
-- D10-39-07, -08, -09; lib/incidents.ts). Staff write them for the public: the status page and the feed show them.
-- An incident stays when the staff member who wrote it leaves; only who wrote it is forgotten. A subscription is the
-- person's own and goes with them.
CREATE TABLE IF NOT EXISTS incidents (
  _id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('minor', 'major', 'critical')),
  stage TEXT NOT NULL CHECK (stage IN ('investigating', 'identified', 'monitoring', 'resolved')),
  parts JSONB NOT NULL,
  maintenance BOOLEAN NOT NULL DEFAULT FALSE,
  updates JSONB NOT NULL DEFAULT '[]'::jsonb,
  postmortem TEXT,
  "createdBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "startedAt" BIGINT NOT NULL,
  "resolvedAt" BIGINT,
  "updatedAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_incidents_open ON incidents("updatedAt" DESC) WHERE stage <> 'resolved';
CREATE INDEX IF NOT EXISTS idx_incidents_resolved ON incidents("resolvedAt" DESC) WHERE stage = 'resolved';
CREATE INDEX IF NOT EXISTS idx_incidents_created_by ON incidents("createdBy");
CREATE TABLE IF NOT EXISTS incident_subscriptions (
  "userId" TEXT PRIMARY KEY REFERENCES users(_id) ON DELETE CASCADE,
  "createdAt" BIGINT NOT NULL
);
