// server/tests/helpers/platformRoles.ts
// PlatformRoleRepository for tests without PostgreSQL: the real rules (lib/platformRoles.ts) over the in-memory users,
// where nobody has a role. The repository itself is tested in pg-integration/platform-roles.pgtest.ts.
import { refuseOwnerChange, type Authority } from '../../lib/platformRoles';

interface Users {
  findOne(query: object): Promise<Record<string, unknown> | null>;
  update(query: object, change: object): Promise<unknown>;
  count(query: object): Promise<number>;
}

export function rolesOver(users: Users) {
  const authority = async (userId: string): Promise<Authority | null> => {
    const user = await users.findOne({ _id: userId });
    return user && { userId, owner: user.isAdmin === true, capabilities: new Set(), roles: [] };
  };
  return {
    authority,
    async setOwner(actorId: string, userId: string, owner: boolean) {
      const [actor, target] = [await authority(actorId), await authority(userId)];
      if (!actor) return { ok: false, refusal: 'missing_capability' };
      if (!target) return { ok: false, refusal: 'user_not_found' };
      const refusal = refuseOwnerChange(actor, target, owner, await users.count({ isAdmin: true }));
      if (refusal) return { ok: false, refusal };
      await users.update({ _id: userId }, { $set: { isAdmin: owner } });
      return { ok: true };
    },
  };
}
