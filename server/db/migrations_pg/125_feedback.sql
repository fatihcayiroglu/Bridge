-- 125: feedback from people to the operators (directive 43; routes/feedback.ts).
--
-- The text is redacted before it is kept (lib/redact.ts). Diagnostics are a short list of named facts the person
-- saw before sending, never identifiers. "userId" is kept only when the person allows to be answered.
CREATE TABLE IF NOT EXISTS feedback (
  _id TEXT PRIMARY KEY,
  "userId" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('problem', 'idea', 'praise')),
  area TEXT,
  body TEXT NOT NULL,
  diagnostics JSONB,
  "createdAt" BIGINT NOT NULL,
  "closedAt" BIGINT
);
CREATE INDEX IF NOT EXISTS idx_feedback_open ON feedback("createdAt") WHERE "closedAt" IS NULL;
CREATE INDEX IF NOT EXISTS idx_feedback_user ON feedback("userId");
