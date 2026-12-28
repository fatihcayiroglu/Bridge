-- 132: one account, several faces (directive D10-22-05…10, lib/profileFacets.ts). The professional, gaming, creator and
-- pseudonymous profiles beside the main one, and who may see each field of the main profile. NULL: none, and everyone
-- sees what is there, as before. The facet put forward in a community is kept with the member's community profile.
ALTER TABLE users ADD COLUMN IF NOT EXISTS facets JSONB;
ALTER TABLE users ADD COLUMN IF NOT EXISTS "profileAudience" JSONB;
