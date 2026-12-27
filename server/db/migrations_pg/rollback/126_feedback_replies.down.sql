-- The answers to feedback are lost; the feedback itself stays.
DROP TABLE IF EXISTS feedback_replies;
ALTER TABLE feedback DROP COLUMN IF EXISTS "seenAt";
ALTER TABLE feedback DROP COLUMN IF EXISTS "answeredAt";
