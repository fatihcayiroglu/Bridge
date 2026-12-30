-- Drops the other faces of a profile and who may see its fields; every field is then shown to everyone again.
ALTER TABLE users DROP COLUMN IF EXISTS "profileAudience";
ALTER TABLE users DROP COLUMN IF EXISTS facets;
