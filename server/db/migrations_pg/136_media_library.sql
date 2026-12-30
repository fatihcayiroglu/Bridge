-- 136: a person's own media library (directives D10-21-04/05/06/08, lib/mediaLibrary.ts). Playlists and albums are
-- lists of links the person keeps; a playlist may be shared to a channel, where whoever may read the channel sees it.
-- The history of what the person played is kept only when they turn it on, and they can clear it at any time. Every
-- row goes with the person.
CREATE TABLE IF NOT EXISTS media_collections (
  _id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('playlist', 'album')),
  name TEXT NOT NULL,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  "channelId" TEXT REFERENCES channels(_id) ON DELETE SET NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_collections_user ON media_collections("userId", "updatedAt" DESC);
CREATE INDEX IF NOT EXISTS idx_media_collections_channel ON media_collections("channelId") WHERE "channelId" IS NOT NULL;
CREATE TABLE IF NOT EXISTS media_settings (
  "userId" TEXT PRIMARY KEY REFERENCES users(_id) ON DELETE CASCADE,
  history BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS media_history (
  id BIGSERIAL PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  ref TEXT NOT NULL,
  title TEXT,
  at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_history_user ON media_history("userId", at DESC);
