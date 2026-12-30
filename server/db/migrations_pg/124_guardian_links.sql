-- 124: parental controls (the age policy of the owner, 2026-12-27; server/lib/guardians.ts).
--
-- A teen asks an adult to be their guardian; the link works once the adult accepts. While it works and the
-- teen is under 18, the guardian's locks hold: direct messages from friends only, no friend suggestions.
-- The guardian sees those settings, never messages. A teen who ends the link leaves the row as 'ended', so
-- the guardian learns of it; a guardian who ends it removes the row.
CREATE TABLE IF NOT EXISTS guardian_links (
  _id TEXT PRIMARY KEY,
  "teenId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  "guardianId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  "linkState" TEXT NOT NULL CHECK ("linkState" IN ('invited', 'active', 'ended')),
  "lockDmFriends" BOOLEAN NOT NULL DEFAULT TRUE,
  "lockSuggestionsOff" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" BIGINT NOT NULL,
  "activeAt" BIGINT,
  "endedAt" BIGINT,
  CHECK ("teenId" <> "guardianId")
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_guardian_links_pair ON guardian_links("teenId", "guardianId");
CREATE INDEX IF NOT EXISTS idx_guardian_links_guardian ON guardian_links("guardianId");
