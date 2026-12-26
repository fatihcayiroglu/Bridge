-- 116: a new recovery address waits beside the verified one until its owner opens the link, so that a mistyped address (or one that
-- belongs to somebody else) never takes the place of the one that works. Links are kept as digests from now on: links sent before
-- this version no longer open and are asked for again.
-- Additive only; schema.ts and migrations.ts carry the same statement.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "emailPending" TEXT;
