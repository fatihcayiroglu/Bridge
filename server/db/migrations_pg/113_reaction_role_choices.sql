-- 113: reaction roles of which a person has only one, and rules made by the staff of the installation (lib/reactionRoles.ts).
-- schema.ts has no reaction_roles; migrations.ts carries the same statements.
ALTER TABLE reaction_roles ADD COLUMN IF NOT EXISTS exclusive BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE reaction_roles ADD COLUMN IF NOT EXISTS "byPlatform" BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_rr_server ON reaction_roles("serverId");
-- Rules whose role is gone can never do anything again.
DELETE FROM reaction_roles rr WHERE NOT EXISTS (SELECT 1 FROM roles r WHERE r._id = rr."roleId" AND r."serverId" = rr."serverId");
