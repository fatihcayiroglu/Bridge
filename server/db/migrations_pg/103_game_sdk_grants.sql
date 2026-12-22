-- 103: game SDK grants (P8-06 / X-P8-D / X-P10-I).
--
-- A grant is a credential the USER creates for one game or app: scoped, at most 30 days, revocable by deleting the
-- row, and bound to the account's token version (log out everywhere invalidates it). Only the SHA-256 of the token
-- is stored. The user, not the game, chooses who may see presence the game writes. Every column is NOT NULL except
-- lastUsedAt, so no CHECK can pass by evaluating to NULL; a NULL array element is refused explicitly.
CREATE TABLE IF NOT EXISTS game_sdk_grants (
  _id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  "gameId" TEXT NOT NULL,
  scopes TEXT[] NOT NULL
    CONSTRAINT game_sdk_grants_scopes_valid CHECK (
      cardinality(scopes) BETWEEN 1 AND 2
      AND array_position(scopes, NULL) IS NULL
      AND scopes <@ ARRAY['presence:write', 'voice:party']::text[]
    ),
  visibility TEXT NOT NULL CONSTRAINT game_sdk_grants_visibility_valid CHECK (visibility IN ('everyone', 'friends', 'hidden')),
  "tokenHash" TEXT NOT NULL UNIQUE,
  "tokenVersion" INTEGER NOT NULL,
  "createdAt" BIGINT NOT NULL,
  "expiresAt" BIGINT NOT NULL,
  "lastUsedAt" BIGINT,
  CONSTRAINT game_sdk_grants_lifetime_valid CHECK ("expiresAt" > "createdAt" AND "expiresAt" - "createdAt" <= 2592000000)
);
CREATE INDEX IF NOT EXISTS idx_game_sdk_grants_user ON game_sdk_grants("userId");
