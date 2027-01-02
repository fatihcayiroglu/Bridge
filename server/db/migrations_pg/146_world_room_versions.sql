-- Migration 146: earlier versions of the room of a voice channel's world (D10-20-10, routes/worldRooms.ts). Each change
-- keeps the room as it was before it, the newest 20 a channel; one goes with its channel. It refers to the channel and
-- not to world_rooms, so that each migration can be undone by itself. Read and written only in SQL by
-- db/repositories/WorldRoomRepository.ts.
CREATE TABLE IF NOT EXISTS world_room_versions (
  "channelId" TEXT NOT NULL REFERENCES channels(_id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  theme TEXT NOT NULL CHECK (theme IN ('classic', 'night', 'garden', 'festival', 'winter')),
  decor JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(decor) = 'array' AND jsonb_array_length(decor) <= 24),
  "savedBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "savedAt" BIGINT NOT NULL,
  PRIMARY KEY ("channelId", version)
);
CREATE INDEX IF NOT EXISTS idx_world_room_versions_saved_by ON world_room_versions("savedBy");
