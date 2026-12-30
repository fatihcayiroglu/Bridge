// server/routes/memberFacet.ts — the face a person puts forward in one community (D10-22-05…08; lib/profileFacets.ts).
// Mounted with the community profile (serverMemberProfile.ts) as PUT /api/servers/:serverId/members/me/facet.
import type { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { Members, Users } from '../db/repositories';
import { facetKindOf, storedFacets } from '../lib/profileFacets';

/** PUT /api/servers/:serverId/members/me/facet — mounted with the community profile. */
export async function putMemberFacet(req: Request, res: Response) {
  const userId = castAuthed(req).user.id;
  const serverId = String(req.params.serverId ?? '');
  const member = await Members.findOne(userId, serverId);
  if (!member) return res.status(403).json({ error: 'Not a member', code: 'NOT_MEMBER' });
  const asked = (req.body as { facet?: unknown } | undefined)?.facet;
  const facet = asked === null ? null : facetKindOf(asked);
  if (asked !== null && !facet) return res.status(400).json({ error: 'INVALID_FACET', code: 'INVALID_FACET' });
  if (facet) {
    const me = await Users.findById(userId) as Record<string, unknown> | null;
    if (!storedFacets(me?.facets)[facet]) return res.status(409).json({ error: 'NO_SUCH_FACET', code: 'NO_SUCH_FACET' });
  }
  await Members.update(userId, serverId, { serverProfile: { ...(member.serverProfile ?? {}), facet } });
  res.json({ serverId, facet });
}
