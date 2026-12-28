-- Drops the verified links; the pages can be verified again.
ALTER TABLE users DROP COLUMN IF EXISTS "verifiedLinks";
