-- 102: opt-in friend suggestions (P10-02 / X-P10-B).
--
-- One boolean per account: may this account be suggested to, and receive suggestions from, people it shares
-- friends or communities with? FALSE for every existing and new account: nobody becomes discoverable through
-- suggestions without turning it on. Suggestions are reciprocal (only opted-in accounts see them and only
-- opted-in accounts appear in them); blocks, friendships and pending requests are excluded at query time.
--
-- ADD COLUMN ... NOT NULL DEFAULT FALSE is metadata-only on PostgreSQL 11+ (no table rewrite). schema.ts and the
-- runtime ensure-list in migrations.ts carry the same statement.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "friendSuggestions" BOOLEAN NOT NULL DEFAULT FALSE;
