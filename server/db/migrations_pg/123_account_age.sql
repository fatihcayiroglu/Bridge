-- 123: the age policy of the owner (2026-12-27; server/lib/ageAssurance.ts).
--
-- Nothing of the birth date is kept: "adultOn" is the day the person becomes an adult, NULL once they are one;
-- "ageAssurance" says how the age is known ('self_declared' is never verified age); "ageDeclaredAt" when.
-- All NULL: an account made before the policy, which is asked to declare.
--
-- ADD COLUMN without a default is metadata-only. schema.ts and the ensure-list in migrations.ts carry the same.
ALTER TABLE users ADD COLUMN IF NOT EXISTS "adultOn" DATE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS "ageAssurance" TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS "ageDeclaredAt" BIGINT;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_ageAssurance_check') THEN
    ALTER TABLE users ADD CONSTRAINT "users_ageAssurance_check" CHECK (
      "ageAssurance" IS NULL OR "ageAssurance" IN ('self_declared', 'guardian_confirmed', 'verified')
    );
  END IF;
END $$;
