-- 130: Bridge Labs (directive D10-24). Operator switches that turn a feature off for everybody, signed by the server
-- (lib/labs/switches.ts), with the history that a rollback goes back through; and what each person chose.
CREATE TABLE IF NOT EXISTS lab_switches (
  id TEXT PRIMARY KEY,
  killed BOOLEAN NOT NULL DEFAULT false,
  note TEXT NOT NULL DEFAULT '',
  "updatedBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "updatedAt" BIGINT NOT NULL,
  signature TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lab_switch_history (
  _id TEXT PRIMARY KEY,
  "featureId" TEXT NOT NULL,
  killed BOOLEAN NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  "changedBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "changedAt" BIGINT NOT NULL,
  signature TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_switch_history_feature ON lab_switch_history("featureId", "changedAt" DESC);
CREATE INDEX IF NOT EXISTS idx_lab_switch_history_changed_by ON lab_switch_history("changedBy");
CREATE INDEX IF NOT EXISTS idx_lab_switches_updated_by ON lab_switches("updatedBy");
ALTER TABLE users ADD COLUMN IF NOT EXISTS labs JSONB;
