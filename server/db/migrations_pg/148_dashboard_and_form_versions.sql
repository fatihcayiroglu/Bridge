-- Migration 148: earlier versions of a community's dashboards and of a channel's forms (D10-20-10). Each change keeps the
-- dashboard or the form as it was before it, the newest 20 of each. A dashboard names nobody, and its versions do not
-- either. A form's version keeps what was asked and how, never an answer. They refer to the community and the channel,
-- not to the dashboard or the form, so that each migration can be undone by itself; they go with the community or the
-- channel by these keys, and with the dashboard or the form in the statement that removes it. Read and written only in
-- SQL by db/repositories/DashboardRepository.ts and db/repositories/ChannelFormRepository.ts.
CREATE TABLE IF NOT EXISTS dashboard_versions (
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  "dashboardId" TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  tiles JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(tiles) = 'array' AND jsonb_array_length(tiles) <= 24),
  "savedAt" BIGINT NOT NULL,
  PRIMARY KEY ("dashboardId", version)
);
CREATE INDEX IF NOT EXISTS idx_dashboard_versions_server ON dashboard_versions("serverId");
CREATE TABLE IF NOT EXISTS channel_form_versions (
  "channelId" TEXT NOT NULL REFERENCES channels(_id) ON DELETE CASCADE,
  "formId" TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  questions JSONB NOT NULL CHECK (jsonb_typeof(questions) = 'array'),
  anonymous BOOLEAN NOT NULL DEFAULT FALSE,
  "savedAt" BIGINT NOT NULL,
  PRIMARY KEY ("formId", version)
);
CREATE INDEX IF NOT EXISTS idx_channel_form_versions_channel ON channel_form_versions("channelId");
