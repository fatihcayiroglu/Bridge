-- 109: delivery of end-to-end encrypted conversations (lib/e2eeDelivery.ts).
--
-- The server puts messages in one order and passes them on. It holds public key packages and ciphertext, never a
-- key or a text. What it does know: whose devices there are, who sent something to which conversation and when,
-- and its rounded length. Files are sealed by the client under a key that is only inside the encrypted message;
-- they are kept here and not with the other uploads, because nothing here is ever served as what it is. Messages
-- and files are kept for 90 days, so that a device that was away can catch up.
--
-- Additive only. schema.ts and the runtime ensure-list in migrations.ts carry the same statements.
CREATE TABLE IF NOT EXISTS e2ee_devices (
  _id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  "sessionId" TEXT NOT NULL,
  client TEXT,
  "createdAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_e2ee_devices_user ON e2ee_devices("userId");
CREATE TABLE IF NOT EXISTS e2ee_key_packages (
  id BIGSERIAL PRIMARY KEY,
  "deviceId" TEXT NOT NULL REFERENCES e2ee_devices(_id) ON DELETE CASCADE,
  package TEXT NOT NULL,
  "lastResort" BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS idx_e2ee_key_packages_device ON e2ee_key_packages("deviceId", "lastResort", id);
CREATE TABLE IF NOT EXISTS e2ee_conversations (
  _id TEXT PRIMARY KEY,
  "mlsGroup" TEXT NOT NULL,
  epoch BIGINT NOT NULL,
  head BIGINT NOT NULL,
  since BIGINT NOT NULL,
  "createdAt" BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS e2ee_log (
  "conversationId" TEXT NOT NULL REFERENCES e2ee_conversations(_id) ON DELETE CASCADE,
  position BIGINT NOT NULL,
  "senderUser" TEXT,
  "senderDevice" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  change BOOLEAN NOT NULL,
  bytes TEXT NOT NULL,
  "createdAt" BIGINT NOT NULL,
  PRIMARY KEY ("conversationId", position)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_e2ee_log_once ON e2ee_log("conversationId", "senderDevice", "messageId");
CREATE INDEX IF NOT EXISTS idx_e2ee_log_age ON e2ee_log("createdAt");
CREATE INDEX IF NOT EXISTS idx_e2ee_log_sender ON e2ee_log("senderUser");
CREATE TABLE IF NOT EXISTS e2ee_welcomes (
  "conversationId" TEXT NOT NULL REFERENCES e2ee_conversations(_id) ON DELETE CASCADE,
  "deviceId" TEXT NOT NULL REFERENCES e2ee_devices(_id) ON DELETE CASCADE,
  position BIGINT NOT NULL,
  bytes TEXT NOT NULL,
  "createdAt" BIGINT NOT NULL,
  PRIMARY KEY ("conversationId", "deviceId")
);
CREATE INDEX IF NOT EXISTS idx_e2ee_welcomes_device ON e2ee_welcomes("deviceId");
CREATE TABLE IF NOT EXISTS e2ee_files (
  _id TEXT PRIMARY KEY,
  "conversationId" TEXT NOT NULL REFERENCES e2ee_conversations(_id) ON DELETE CASCADE,
  "senderUser" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  bytes BYTEA NOT NULL,
  "createdAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_e2ee_files_conversation ON e2ee_files("conversationId");
CREATE INDEX IF NOT EXISTS idx_e2ee_files_sender ON e2ee_files("senderUser");
CREATE INDEX IF NOT EXISTS idx_e2ee_files_age ON e2ee_files("createdAt");
