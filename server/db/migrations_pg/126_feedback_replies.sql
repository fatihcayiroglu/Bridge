-- 126: answers to feedback, which turns feedback the person allowed to be answered into a support ticket
-- (directive 44; routes/feedback.ts). The text is redacted before it is kept.
CREATE TABLE IF NOT EXISTS feedback_replies (
  _id TEXT PRIMARY KEY,
  "feedbackId" TEXT NOT NULL REFERENCES feedback(_id) ON DELETE CASCADE,
  "fromSupport" BOOLEAN NOT NULL,
  "authorId" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  "createdAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_replies_feedback ON feedback_replies("feedbackId", "createdAt");
CREATE INDEX IF NOT EXISTS idx_feedback_replies_author ON feedback_replies("authorId");
-- When the person last saw the answers, so the app can say there is a new one.
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS "seenAt" BIGINT;
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS "answeredAt" BIGINT;
