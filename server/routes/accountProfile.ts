/**
 * @openapi
 * /account/profile-faces:
 *   get: { tags: [Account], summary: "The caller's other faces and who may see each field of the main profile", responses: { '200': { description: 'Facets, audiences, kinds and limits' } } }
 * /account/profile-faces/facets:
 *   put: { tags: [Account], summary: Keep all facets at once, responses: { '200': { description: The facets kept }, '400': { description: A facet that cannot be } } }
 * /account/profile-faces/audience:
 *   put: { tags: [Account], summary: Who may see the bio, website, location and pronouns, responses: { '200': { description: The audiences kept }, '400': { description: An audience that cannot be } } }
 * /account/profile-faces/preview:
 *   get: { tags: [Account], summary: The profile as one audience sees it, responses: { '200': { description: What that audience sees }, '400': { description: Not an audience }, '404': { description: Not a member of that community } } }
 */
// server/routes/accountProfile.ts — the other faces of a profile, who may see what, and how others see it
// (D10-22-05…10; lib/profileFacets.ts).
//
//   GET  /api/account/profile-faces            the facets, the audience of each main field, the limits
//   PUT  /api/account/profile-faces/facets     all facets at once; a kind left out is removed
//   PUT  /api/account/profile-faces/audience   who may see the bio, website, location and pronouns
//   GET  /api/account/profile-faces/preview    the profile as a stranger, someone of a shared community or a friend
//                                              sees it, in a community of the caller's or outside one
//   PUT  /api/servers/:serverId/members/me/facet   the facet put forward in a community (mounted in serverMemberProfile)

import express from 'express';
import type { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Members, Users } from '../db/repositories';
import { sanitizeUser } from '../lib/userUtils';
import {
  AUDIENCES, FACET_KINDS, FacetError, LIMITS, facetKindOf, normalizeFacets, normalizeFieldAudience, shownTo, storedFacets,
  type Relation,
} from '../lib/profileFacets';
import logger from '../lib/logger';

const router = express.Router();

const refused = (res: Response, err: unknown) => {
  if (err instanceof FacetError) return res.status(400).json({ error: err.code, code: err.code, field: err.field ?? null });
  throw err;
};

router.get('/', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  const me = await Users.findById(userId) as Record<string, unknown> | null;
  if (!me) return res.status(404).json({ error: 'User not found' });
  const facets = storedFacets(me.facets);
  // The face put forward in each community of the caller's, where there is one that still exists.
  const forward: Record<string, string> = {};
  for (const m of await Members.findByUser(userId)) {
    const kind = facetKindOf((m.serverProfile as { facet?: unknown } | undefined)?.facet);
    if (kind && facets[kind]) forward[m.serverId] = kind;
  }
  res.json({
    facets, forward,
    profileAudience: normalizeFieldAudience(me.profileAudience, false),
    kinds: FACET_KINDS, audiences: AUDIENCES, limits: LIMITS,
  });
});

router.put('/facets', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  let facets;
  try { facets = normalizeFacets((req.body as { facets?: unknown } | undefined)?.facets); } catch (err) { return refused(res, err); }
  await Users.update(userId, { facets: Object.keys(facets).length ? facets : null });
  // A facet that is gone is not put forward anywhere any more.
  const memberships = await Members.findByUser(userId);
  for (const m of memberships) {
    const chosen = facetKindOf((m.serverProfile as { facet?: unknown } | undefined)?.facet);
    if (chosen && !facets[chosen]) await Members.update(userId, m.serverId, { serverProfile: { ...(m.serverProfile ?? {}), facet: null } });
  }
  logger.info({ userId, kinds: Object.keys(facets), event: 'profile.facets.saved' }, '[profile] facets saved');
  res.json({ facets });
});

router.put('/audience', authMiddleware, limits.write(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  let profileAudience;
  try { profileAudience = normalizeFieldAudience((req.body as { profileAudience?: unknown } | undefined)?.profileAudience); } catch (err) { return refused(res, err); }
  await Users.update(userId, { profileAudience });
  res.json({ profileAudience });
});

const AS: Record<string, Exclude<Relation, 'self'>> = { stranger: 'stranger', community: 'community', friend: 'friend' };

router.get('/preview', authMiddleware, limits.api(), async (req: Request, res: Response) => {
  const userId = castAuthed(req).user.id;
  const relation = AS[String(req.query.as ?? '')];
  if (!relation) return res.status(400).json({ error: 'INVALID_AUDIENCE', code: 'INVALID_AUDIENCE' });
  const me = await Users.findById(userId) as Record<string, unknown> | null;
  if (!me) return res.status(404).json({ error: 'User not found' });
  let chosen = null;
  const serverId = typeof req.query.server === 'string' ? req.query.server : '';
  if (serverId) {
    // Only a community of the caller's own; and someone outside it never sees what is put forward there.
    const member = await Members.findOne(userId, serverId);
    if (!member) return res.status(404).json({ error: 'Not a member', code: 'NOT_MEMBER' });
    if (relation !== 'stranger') chosen = facetKindOf((member.serverProfile as { facet?: unknown } | undefined)?.facet);
  }
  res.json(shownTo(sanitizeUser({ ...me, profileAudience: null }), me, relation, chosen));
});

export default router;
