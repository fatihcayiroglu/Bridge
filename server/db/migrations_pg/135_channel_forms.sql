-- 135: forms of a channel (directive D10-20-06, lib/channelForms.ts). A form is made in a channel and read by whoever
-- may read the channel; each person answers once and may change or withdraw their answer while the form is open. The
-- form stays with the community when its maker leaves; an answer goes with the person who gave it.
CREATE TABLE IF NOT EXISTS channel_forms (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  "channelId" TEXT NOT NULL REFERENCES channels(_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  questions JSONB NOT NULL,
  anonymous BOOLEAN NOT NULL DEFAULT FALSE,
  closed BOOLEAN NOT NULL DEFAULT FALSE,
  "createdBy" TEXT,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_forms_channel ON channel_forms("channelId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS idx_channel_forms_server ON channel_forms("serverId");
CREATE INDEX IF NOT EXISTS idx_channel_forms_created_by ON channel_forms("createdBy");
CREATE TABLE IF NOT EXISTS channel_form_responses (
  "formId" TEXT NOT NULL REFERENCES channel_forms(_id) ON DELETE CASCADE,
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  answers JSONB NOT NULL,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL,
  PRIMARY KEY ("formId", "userId")
);
CREATE INDEX IF NOT EXISTS idx_channel_form_responses_user ON channel_form_responses("userId");
