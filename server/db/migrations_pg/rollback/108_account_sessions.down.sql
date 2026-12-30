-- Sessions stay open; only their description and the activity list go.
DROP TABLE IF EXISTS account_activity;
ALTER TABLE native_push_tokens DROP COLUMN IF EXISTS "sessionId";
ALTER TABLE push_subscriptions DROP COLUMN IF EXISTS "sessionId";
ALTER TABLE refresh_tokens DROP COLUMN IF EXISTS "startedAt";
ALTER TABLE refresh_tokens DROP COLUMN IF EXISTS client;
