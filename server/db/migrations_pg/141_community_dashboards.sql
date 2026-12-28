-- Migration 141: dashboards a community's managers put together (D10-20-07; lib/dashboards.ts, routes/dashboards.ts).
-- A dashboard is a name and its tiles; what a tile shows is read when it is looked at, with the rights of whoever looks.
-- It names nobody: who made or changed it is not kept. It goes with the community.
-- Read and written only in SQL by db/repositories/DashboardRepository.ts.
CREATE TABLE IF NOT EXISTS community_dashboards (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  tiles JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(tiles) = 'array' AND jsonb_array_length(tiles) <= 24),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_community_dashboards_name ON community_dashboards ("serverId", lower(name));
