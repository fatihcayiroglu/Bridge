-- Drops only the kept look: each device goes back to the avatar in its own file.
ALTER TABLE users DROP COLUMN IF EXISTS "worldAppearance";
