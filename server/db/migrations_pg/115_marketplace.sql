-- 115: packages for the marketplace (docs/MARKETPLACE.md): themes, plugins, games and templates of communities, each version signed
-- by its publisher and looked at by staff before anybody can install it. Bots stay in bot_marketplace.
-- Additive only; schema.ts and migrations.ts carry the same statements.
CREATE TABLE IF NOT EXISTS marketplace_publishers (
  _id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  "publicKey" TEXT NOT NULL,
  domain TEXT,
  "verifiedAt" BIGINT,
  "suspendedAt" BIGINT,
  reason TEXT,
  "createdAt" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_marketplace_publishers_user ON marketplace_publishers("userId") WHERE "userId" <> 'deleted-user';
CREATE TABLE IF NOT EXISTS marketplace_packages (
  _id TEXT PRIMARY KEY,
  "publisherId" TEXT NOT NULL REFERENCES marketplace_publishers(_id),
  kind TEXT NOT NULL CONSTRAINT marketplace_packages_kind_valid CHECK (kind IN ('theme', 'plugin', 'game', 'template')),
  state TEXT NOT NULL DEFAULT 'listed' CONSTRAINT marketplace_packages_state_valid CHECK (state IN ('listed', 'withdrawn', 'revoked')),
  featured BOOLEAN NOT NULL DEFAULT FALSE,
  "latestVersionId" TEXT,
  uses INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_marketplace_packages_kind ON marketplace_packages(kind, state);
CREATE TABLE IF NOT EXISTS marketplace_versions (
  _id TEXT PRIMARY KEY,
  "packageId" TEXT NOT NULL REFERENCES marketplace_packages(_id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CONSTRAINT marketplace_versions_state_valid CHECK (state IN ('pending', 'approved', 'rejected', 'revoked')),
  digest TEXT NOT NULL,
  signature TEXT NOT NULL,
  "publicKey" TEXT NOT NULL,
  manifest JSONB NOT NULL,
  package TEXT NOT NULL,
  "reviewedBy" TEXT,
  "reviewedAt" BIGINT,
  reason TEXT,
  "createdAt" BIGINT NOT NULL,
  UNIQUE ("packageId", version)
);
CREATE INDEX IF NOT EXISTS idx_marketplace_versions_state ON marketplace_versions(state, "createdAt");
CREATE TABLE IF NOT EXISTS marketplace_installs (
  _id TEXT PRIMARY KEY,
  "packageId" TEXT NOT NULL REFERENCES marketplace_packages(_id) ON DELETE CASCADE,
  "versionId" TEXT NOT NULL REFERENCES marketplace_versions(_id) ON DELETE CASCADE,
  "userId" TEXT REFERENCES users(_id) ON DELETE CASCADE,
  "serverId" TEXT REFERENCES servers(_id) ON DELETE CASCADE,
  permissions JSONB NOT NULL DEFAULT '[]',
  "publicKey" TEXT NOT NULL,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL,
  CONSTRAINT marketplace_installs_one_holder CHECK (("userId" IS NULL) <> ("serverId" IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_marketplace_installs_user ON marketplace_installs("userId", "packageId") WHERE "userId" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_marketplace_installs_server ON marketplace_installs("serverId", "packageId") WHERE "serverId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_marketplace_installs_package ON marketplace_installs("packageId");
CREATE TABLE IF NOT EXISTS marketplace_reports (
  _id TEXT PRIMARY KEY,
  "packageId" TEXT NOT NULL REFERENCES marketplace_packages(_id) ON DELETE CASCADE,
  version TEXT,
  "reporterId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  "closedAt" BIGINT,
  outcome TEXT,
  "createdAt" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_marketplace_reports_open ON marketplace_reports("packageId", "reporterId") WHERE "closedAt" IS NULL;
