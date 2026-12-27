-- 121: tournaments of the games in a community (lib/social-world/bracket.ts). Only the rounds the server ran decide
-- (game_results, migration 120); nobody reports a result.
CREATE TABLE IF NOT EXISTS game_tournaments (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  "createdBy" TEXT REFERENCES users(_id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  game TEXT NOT NULL,
  places INTEGER NOT NULL CHECK (places BETWEEN 2 AND 32),
  bracket INTEGER,
  "createdAt" BIGINT NOT NULL,
  "startedAt" BIGINT,
  "endedAt" BIGINT,
  "winnerId" TEXT REFERENCES users(_id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_game_tournaments_server ON game_tournaments("serverId", "createdAt");
CREATE INDEX IF NOT EXISTS idx_game_tournaments_created_by ON game_tournaments("createdBy");
CREATE INDEX IF NOT EXISTS idx_game_tournaments_winner ON game_tournaments("winnerId");
CREATE TABLE IF NOT EXISTS game_tournament_players (
  "tournamentId" TEXT NOT NULL REFERENCES game_tournaments(_id) ON DELETE CASCADE,
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  "joinedAt" BIGINT NOT NULL,
  seed INTEGER,
  "outAt" BIGINT,
  PRIMARY KEY ("tournamentId", "userId")
);
CREATE INDEX IF NOT EXISTS idx_game_tournament_players_user ON game_tournament_players("userId");
CREATE TABLE IF NOT EXISTS game_tournament_wins (
  "tournamentId" TEXT NOT NULL REFERENCES game_tournaments(_id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  slot INTEGER NOT NULL,
  "winnerId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  "resultId" TEXT REFERENCES game_results(_id) ON DELETE SET NULL,
  PRIMARY KEY ("tournamentId", round, slot)
);
CREATE INDEX IF NOT EXISTS idx_game_tournament_wins_winner ON game_tournament_wins("winnerId");
CREATE INDEX IF NOT EXISTS idx_game_tournament_wins_result ON game_tournament_wins("resultId");
