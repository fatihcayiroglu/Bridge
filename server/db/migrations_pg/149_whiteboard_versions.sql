-- Migration 149: earlier versions of a channel's saved whiteboards (D10-20-10). Each change keeps the board as it was
-- before it, the newest 20 a board. Like the board, a version's strokes name nobody. It refers to the channel and not to
-- the board, so that each migration can be undone by itself; it goes with the channel by this key, and with the board in
-- the statement that removes it. Read and written only in SQL by db/repositories/WhiteboardRepository.ts.
CREATE TABLE IF NOT EXISTS whiteboard_versions (
  "channelId" TEXT NOT NULL REFERENCES channels(_id) ON DELETE CASCADE,
  "boardId" TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  strokes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(strokes) = 'array' AND jsonb_array_length(strokes) <= 1000),
  "savedAt" BIGINT NOT NULL,
  PRIMARY KEY ("boardId", version)
);
CREATE INDEX IF NOT EXISTS idx_whiteboard_versions_channel ON whiteboard_versions("channelId");
