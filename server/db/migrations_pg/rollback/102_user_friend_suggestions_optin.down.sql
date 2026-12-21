-- Drops only the opt-in flag: every account goes back to never being suggested (the feature's default).
ALTER TABLE users DROP COLUMN IF EXISTS "friendSuggestions";
