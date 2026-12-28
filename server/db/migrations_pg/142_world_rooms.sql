-- Migration 142: the room of a voice channel's world (D10-09-03, D10-09-09, D10-20-04, lib/social-world/room-decor.ts).
-- One row a channel at most: the look of the central square and the things put in it, checked by the server before it
-- is kept. Read and written only in SQL by db/repositories/WorldRoomRepository.ts.
CREATE TABLE IF NOT EXISTS world_rooms (
  "channelId" TEXT PRIMARY KEY REFERENCES channels(_id) ON DELETE CASCADE,
  theme TEXT NOT NULL CHECK (theme IN ('classic', 'night', 'garden', 'festival', 'winter')),
  decor JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(decor) = 'array' AND jsonb_array_length(decor) <= 24),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  "updatedBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_world_rooms_updated_by ON world_rooms("updatedBy");
