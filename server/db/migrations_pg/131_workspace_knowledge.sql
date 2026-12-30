-- 131: Bridge Workspace and Knowledge (directives D10-11, D10-12). Tasks get a column on a board, pages their tags and
-- the titles they link to with [[a title]] (lib/pageLinks.ts), and every person a space of notes of their own.
ALTER TABLE channel_tasks ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'todo';
UPDATE channel_tasks SET status = 'done' WHERE done AND status <> 'done';
ALTER TABLE channel_tasks DROP CONSTRAINT IF EXISTS channel_tasks_status_check;
ALTER TABLE channel_tasks ADD CONSTRAINT channel_tasks_status_check CHECK (status IN ('todo', 'doing', 'done'));
ALTER TABLE channel_pages ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]';
ALTER TABLE channel_pages ADD COLUMN IF NOT EXISTS links JSONB NOT NULL DEFAULT '[]';
-- The pages written before: their links, as lib/pageLinks.ts reads them (lower case, trimmed, at most 120 characters).
UPDATE channel_pages p SET links = COALESCE((
  SELECT jsonb_agg(DISTINCT lower(btrim(m[1]))) FROM regexp_matches(p.body, '\[\[([^\[\]\n|]{1,120})\]\]', 'g') AS m
  WHERE btrim(m[1]) <> ''), '[]'::jsonb)
WHERE p.links = '[]'::jsonb AND p.body LIKE '%[[%';
CREATE INDEX IF NOT EXISTS idx_channel_pages_links ON channel_pages USING GIN (links);
CREATE INDEX IF NOT EXISTS idx_channel_pages_tags ON channel_pages USING GIN (tags);

CREATE TABLE IF NOT EXISTS personal_notes (
  _id TEXT PRIMARY KEY,
  "ownerId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags JSONB NOT NULL DEFAULT '[]',
  links JSONB NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_personal_notes_title ON personal_notes("ownerId", lower(title));
CREATE INDEX IF NOT EXISTS idx_personal_notes_owner ON personal_notes("ownerId", "updatedAt" DESC);
CREATE INDEX IF NOT EXISTS idx_personal_notes_links ON personal_notes USING GIN (links);
CREATE TABLE IF NOT EXISTS personal_note_versions (
  "noteId" TEXT NOT NULL REFERENCES personal_notes(_id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  "savedAt" BIGINT NOT NULL,
  PRIMARY KEY ("noteId", version)
);
