-- Rules made by the staff would afterwards be taken for the community's own; the code before 113 checks their author and
-- does not run them. Exclusive rules become ordinary ones.
DROP INDEX IF EXISTS idx_rr_server;
ALTER TABLE reaction_roles DROP COLUMN IF EXISTS "byPlatform";
ALTER TABLE reaction_roles DROP COLUMN IF EXISTS exclusive;
