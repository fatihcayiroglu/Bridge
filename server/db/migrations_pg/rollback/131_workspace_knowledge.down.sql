-- Drops personal notes (with their versions), and the tags, links and board columns of pages and tasks. The pages and
-- tasks themselves stay; a task's done stays as it was.
DROP TABLE IF EXISTS personal_note_versions;
DROP TABLE IF EXISTS personal_notes;
DROP INDEX IF EXISTS idx_channel_pages_tags;
DROP INDEX IF EXISTS idx_channel_pages_links;
ALTER TABLE channel_pages DROP COLUMN IF EXISTS links;
ALTER TABLE channel_pages DROP COLUMN IF EXISTS tags;
ALTER TABLE channel_tasks DROP CONSTRAINT IF EXISTS channel_tasks_status_check;
ALTER TABLE channel_tasks DROP COLUMN IF EXISTS status;
