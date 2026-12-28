// server/lib/profileRelation.ts — who a viewer is to the person whose profile they open (D10-22-09).
import { Members, Social } from '../db/repositories';
import type { Relation } from './profileFacets';

/** Who the viewer is to the person: themselves, a friend, someone in a community they share, or nobody to them. */
export async function relationOf(viewerId: string, userId: string): Promise<Relation> {
  if (viewerId === userId) return 'self';
  const friendship = await Social.findFriendship(viewerId, userId) as { status?: unknown } | null;
  if (friendship?.status === 'accepted') return 'friend';
  const [mine, theirs] = await Promise.all([Members.findByUser(viewerId), Members.findByUser(userId)]);
  const shared = new Set(mine.map((m) => m.serverId));
  return theirs.some((m) => shared.has(m.serverId)) ? 'community' : 'stranger';
}

