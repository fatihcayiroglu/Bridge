import type { NextFunction, Request, Response } from 'express';
import { PlatformRoles, Users } from '../db/repositories';
import { safeCastAuthed } from './authSafe';
import { may, type Authority, type Capability } from './platformRoles';

/**
 * What an account may do on the whole installation, read from the database every time.
 *
 * JWT claims are deliberately not authoritative here: a previously-issued token may still contain stale
 * `isAdmin` / `role` / `flags` values after the account has been demoted.
 */
export async function authorityOf(userId: unknown): Promise<Authority | null> {
  if (typeof userId !== 'string' || !userId.trim()) return null;
  const id = userId.trim();
  const user = await Users.findById(id);
  if (!user) return null;
  if (user.isAdmin === true) return { userId: id, owner: true, capabilities: new Set(), roles: [] };
  return PlatformRoles.authority(id);
}

export async function hasCapability(userId: unknown, capability: Capability): Promise<boolean> {
  const authority = await authorityOf(userId);
  return authority !== null && may(authority, capability);
}

/** The same for a decision that also has another way to be allowed: what cannot be read is no permission. */
export const hasCapabilitySafe = (userId: unknown, capability: Capability): Promise<boolean> =>
  hasCapability(userId, capability).catch(() => false);

/** Express guard, after authMiddleware. */
export const capabilityOnly = (capability: Capability) => async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  let id: string | undefined;
  try {
    id = safeCastAuthed(req).user.id;
  } catch {
    id = undefined;
  }
  if (typeof id !== 'string' || !id.trim()) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  // Authorization state that cannot be read must never become an allow.
  if (!(await hasCapabilitySafe(id, capability))) {
    res.status(403).json({ error: 'Admin only', capability });
    return;
  }
  next();
};
