-- 112: roles on the whole installation instead of one flag (lib/platformRoles.ts).
--
-- users."isAdmin" stays and means owner, so nobody loses anything. The roles that come with Bridge are in the code; here are
-- those made on the installation, and who has which. schema.ts and migrations.ts carry the same statements.
CREATE TABLE IF NOT EXISTS platform_roles (
  _id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  capabilities JSONB NOT NULL,
  "createdBy" TEXT,
  "createdAt" BIGINT NOT NULL,
  "updatedAt" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_roles_name ON platform_roles(LOWER(name));
CREATE TABLE IF NOT EXISTS platform_role_grants (
  "userId" TEXT NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
  "roleId" TEXT NOT NULL,
  "grantedBy" TEXT,
  "grantedAt" BIGINT NOT NULL,
  "expiresAt" BIGINT,
  PRIMARY KEY ("userId", "roleId")
);
CREATE INDEX IF NOT EXISTS idx_platform_role_grants_role ON platform_role_grants("roleId");
