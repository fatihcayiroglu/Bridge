-- Drops the age of every account: they are asked to declare it again.
ALTER TABLE users DROP CONSTRAINT IF EXISTS "users_ageAssurance_check";
ALTER TABLE users DROP COLUMN IF EXISTS "ageDeclaredAt";
ALTER TABLE users DROP COLUMN IF EXISTS "ageAssurance";
ALTER TABLE users DROP COLUMN IF EXISTS "adultOn";
