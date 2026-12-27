-- 118: the permission a community itself asks for before a command of a bot may be used (lib/botCommands.ts).
-- It only ever adds to what the bot asks for. schema.ts has no server_bots; migrations.ts carries the same statements.
CREATE TABLE IF NOT EXISTS bot_command_rules (
  _id TEXT PRIMARY KEY,
  "serverId" TEXT NOT NULL REFERENCES servers(_id) ON DELETE CASCADE,
  "botId" TEXT NOT NULL REFERENCES bots(_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('slash', 'context')),
  name TEXT NOT NULL,
  permission TEXT NOT NULL,
  "updatedAt" BIGINT NOT NULL,
  UNIQUE ("serverId", "botId", kind, name)
);
CREATE INDEX IF NOT EXISTS idx_bot_command_rules_bot ON bot_command_rules("botId");
