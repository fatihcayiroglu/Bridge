-- 120: how the rounds of the ten games ended (lib/social-world/game-host.ts), and who played them.
CREATE TABLE IF NOT EXISTS game_results (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  "channelId" TEXT NOT NULL REFERENCES channels(_id) ON DELETE CASCADE,
  game TEXT NOT NULL,
  reason TEXT,
  "startedAt" BIGINT NOT NULL,
  "endedAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_game_results_server ON game_results("serverId", game, "endedAt");
CREATE INDEX IF NOT EXISTS idx_game_results_channel ON game_results("channelId");
CREATE TABLE IF NOT EXISTS game_result_players (
  "resultId" TEXT NOT NULL REFERENCES game_results(_id) ON DELETE CASCADE,
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  score INTEGER,
  won BOOLEAN NOT NULL,
  PRIMARY KEY ("resultId", "userId")
);
CREATE INDEX IF NOT EXISTS idx_game_result_players_user ON game_result_players("userId");
