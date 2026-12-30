-- Migration 143: whiteboards a channel keeps (D10-11-07, D10-18-xx; lib/whiteboards.ts, routes/whiteboards.ts).
-- A board is what was drawn together in a voice channel, saved under a name so that it can be looked at, exported and
-- opened again for drawing. Its strokes name nobody: tool, colour, size, opacity, points and text only. Who saved it is
-- kept so that they may rename or remove it, and is cleared when their account goes. It goes with its channel.
-- Read and written only in SQL by db/repositories/WhiteboardRepository.ts.
CREATE TABLE IF NOT EXISTS channel_whiteboards (
  _id TEXT PRIMARY KEY,
  "channelId" TEXT NOT NULL REFERENCES channels(_id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  strokes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(strokes) = 'array' AND jsonb_array_length(strokes) <= 1000),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  "createdBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_whiteboards_channel ON channel_whiteboards ("channelId", "updatedAt" DESC);
CREATE INDEX IF NOT EXISTS idx_channel_whiteboards_created_by ON channel_whiteboards ("createdBy");
