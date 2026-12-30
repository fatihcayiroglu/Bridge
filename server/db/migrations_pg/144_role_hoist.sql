-- Migration 144 — members of a role shown apart in the member list (D11-07-07). A PRESENTATION setting, not a right:
-- like "displayOnProfile" (migration 022) it grants nothing, takes nothing away, changes no hierarchy and no channel's
-- authorisation (lib/permissions.ts reads only roles.permissions and the overrides). Only MANAGE_ROLES changes it
-- (routes/roles.ts). FALSE by default, so no member list changes until a community chooses it.

ALTER TABLE roles
  ADD COLUMN IF NOT EXISTS hoist BOOLEAN NOT NULL DEFAULT FALSE;
