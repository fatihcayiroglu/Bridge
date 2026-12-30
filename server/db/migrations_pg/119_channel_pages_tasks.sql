-- 119: pages (notes and a wiki) and tasks of a channel (routes/channelPages.ts). Whoever may read the channel reads them.
CREATE TABLE IF NOT EXISTS channel_pages (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  "channelId" TEXT NOT NULL REFERENCES channels(_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  "createdBy" TEXT,
  "updatedBy" TEXT,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_channel_pages_title ON channel_pages("channelId", lower(title));
CREATE INDEX IF NOT EXISTS idx_channel_pages_server ON channel_pages("serverId");
CREATE INDEX IF NOT EXISTS idx_channel_pages_created_by ON channel_pages("createdBy");
CREATE INDEX IF NOT EXISTS idx_channel_pages_updated_by ON channel_pages("updatedBy");
-- What a page was before it was changed.
CREATE TABLE IF NOT EXISTS channel_page_versions (
  "pageId" TEXT NOT NULL REFERENCES channel_pages(_id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  "savedBy" TEXT,
  "savedAt" BIGINT NOT NULL,
  PRIMARY KEY ("pageId", version)
);
CREATE INDEX IF NOT EXISTS idx_channel_page_versions_saved_by ON channel_page_versions("savedBy");
CREATE TABLE IF NOT EXISTS channel_tasks (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  "channelId" TEXT NOT NULL REFERENCES channels(_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  done BOOLEAN NOT NULL DEFAULT FALSE,
  "assigneeId" TEXT,
  "dueAt" BIGINT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  "createdBy" TEXT,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_tasks_channel ON channel_tasks("channelId", done, "createdAt");
CREATE INDEX IF NOT EXISTS idx_channel_tasks_server ON channel_tasks("serverId");
CREATE INDEX IF NOT EXISTS idx_channel_tasks_assignee ON channel_tasks("assigneeId");
CREATE INDEX IF NOT EXISTS idx_channel_tasks_created_by ON channel_tasks("createdBy");
