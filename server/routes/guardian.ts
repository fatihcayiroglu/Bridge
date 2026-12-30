/**
 * @openapi
 * /guardian:
 *   get: { tags: [Account], summary: The caller's parental-control links, as teen and as guardian, responses: { '200': { description: The links; for a guardian also the teen's two settings that the locks cover } } }
 * /guardian/invite:
 *   post: { tags: [Account], summary: A teen asks an adult to be their guardian, responses: { '201': { description: Asked }, '400': { description: No username }, '403': { description: Not a teen, or the other is not an adult }, '404': { description: No such account }, '409': { description: Asked already, or two guardians already } } }
 * /guardian/{id}/accept:
 *   post: { tags: [Account], summary: The asked adult accepts; the locks hold from now on, parameters: [{ in: path, name: id, required: true, schema: { type: string } }], responses: { '200': { description: The link }, '404': { description: No such ask for the caller } } }
 * /guardian/{id}/locks:
 *   put: { tags: [Account], summary: The guardian sets the locks, parameters: [{ in: path, name: id, required: true, schema: { type: string } }], responses: { '200': { description: The link }, '400': { description: Not two booleans }, '404': { description: No working link of the caller } } }
 * /guardian/{id}:
 *   delete: { tags: [Account], summary: End a link; a teen who ends it leaves it visible to the guardian as ended, parameters: [{ in: path, name: id, required: true, schema: { type: string } }], responses: { '200': { description: Ended, withdrawn or removed }, '404': { description: No such link of the caller } } }
 */
// server/routes/guardian.ts — parental controls (lib/guardians.ts, migration 124).

import express from 'express';
import type { Request, Response } from 'express';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Users } from '../db/repositories';
import { Guardians, type GuardianLink } from '../db/repositories/GuardianRepository';
import { inviteRefusal, parseLocks } from '../lib/guardians';
import { ageBand, type AgeFields } from '../lib/ageAssurance';
import logger from '../lib/logger';

const router = express.Router();
// Reading is not writing: only the changes below count against the write limit (see accountLook.ts).
router.use(authMiddleware);

type Account = AgeFields & { _id: string; username?: string; displayName?: string; dmPrivacy?: unknown; friendSuggestions?: unknown };

function person(user: Account | undefined) {
  return user ? { id: user._id, username: user.username ?? null, displayName: user.displayName ?? null } : null;
}

/** What the caller may see of a link. A guardian sees the teen's two covered settings, never anything else. */
function view(link: GuardianLink, me: string, people: Map<string, Account>) {
  const asGuardian = link.guardianId === me;
  const teen = people.get(link.teenId);
  return {
    id: link._id,
    role: asGuardian ? 'guardian' : 'teen',
    state: link.linkState,
    teen: person(teen),
    guardian: person(people.get(link.guardianId)),
    locks: { dmFriends: link.lockDmFriends, suggestionsOff: link.lockSuggestionsOff },
    // At 18 the locks stop by themselves; both sides are told.
    teenIsAdult: teen ? ageBand(teen) === 'adult' : false,
    createdAt: link.createdAt,
    activeAt: link.activeAt,
    endedAt: link.endedAt,
    ...(asGuardian && link.linkState === 'active' && teen
      ? { settings: { dmPrivacy: teen.dmPrivacy ?? null, friendSuggestions: teen.friendSuggestions === true } }
      : {}),
  };
}

async function views(me: string, links: GuardianLink[]) {
  const ids = [...new Set(links.flatMap((l) => [l.teenId, l.guardianId]))];
  const people = new Map(((ids.length ? await Users.findByIds(ids) : []) as Account[]).map((u) => [String(u._id), u]));
  return links.map((l) => view(l, me, people));
}

function failed(res: Response, err: unknown, userId: string) {
  logger.error({ err, userId, event: 'guardian.failed' }, '[guardian] parental controls are unavailable');
  return res.status(503).json({ error: 'GUARDIAN_UNAVAILABLE' });
}

router.get('/', async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  try {
    return res.json({ links: await views(id, await Guardians.linksOf(id)) });
  } catch (err) { return failed(res, err, id); }
});

router.post('/invite', limits.write(), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  const username = (req.body as { username?: unknown } | undefined)?.username;
  if (typeof username !== 'string' || !username.trim()) return res.status(400).json({ error: 'USERNAME_REQUIRED' });
  try {
    const [teen, guardian] = await Promise.all([
      Users.findById(id) as Promise<Account | null>,
      Users.findByUsername(username.trim()) as Promise<Account | null>,
    ]);
    if (!guardian) return res.status(404).json({ error: 'USER_NOT_FOUND' });
    const refusal = inviteRefusal(teen, guardian);
    if (refusal === 'SELF') return res.status(400).json({ error: refusal });
    if (refusal) return res.status(403).json({ error: refusal });
    const link = await Guardians.invite(id, guardian._id);
    if (!link) return res.status(409).json({ error: 'GUARDIAN_ASKED_OR_FULL' });
    return res.status(201).json({ link: (await views(id, [link]))[0] });
  } catch (err) { return failed(res, err, id); }
});

router.post('/:id/accept', limits.write(), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  try {
    const me = await Users.findById(id) as Account | null;
    // The adult is checked again: their own age can have changed since they were asked (an undeclared account).
    if (!me || ageBand(me) !== 'adult') return res.status(403).json({ error: 'GUARDIAN_NOT_ADULT' });
    const link = await Guardians.accept(String(req.params.id), id);
    if (!link) return res.status(404).json({ error: 'GUARDIAN_LINK_NOT_FOUND' });
    return res.json({ link: (await views(id, [link]))[0] });
  } catch (err) { return failed(res, err, id); }
});

router.put('/:id/locks', limits.write(), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  const locks = parseLocks(req.body);
  if (!locks) return res.status(400).json({ error: 'LOCKS_INVALID' });
  try {
    const link = await Guardians.setLocks(String(req.params.id), id, locks);
    if (!link) return res.status(404).json({ error: 'GUARDIAN_LINK_NOT_FOUND' });
    return res.json({ link: (await views(id, [link]))[0] });
  } catch (err) { return failed(res, err, id); }
});

router.delete('/:id', limits.write(), async (req: Request, res: Response) => {
  const { id } = castAuthed(req).user;
  const linkId = String(req.params.id);
  try {
    const link = await Guardians.find(linkId);
    if (!link || (link.teenId !== id && link.guardianId !== id)) return res.status(404).json({ error: 'GUARDIAN_LINK_NOT_FOUND' });
    if (link.guardianId === id) {
      return (await Guardians.removeByGuardian(linkId, id))
        ? res.json({ ok: true, result: 'removed' })
        : res.status(404).json({ error: 'GUARDIAN_LINK_NOT_FOUND' });
    }
    // A teen dismisses nothing that is already ended: it stays for the guardian to see.
    const result = await Guardians.endByTeen(linkId, id);
    return result ? res.json({ ok: true, result }) : res.status(404).json({ error: 'GUARDIAN_LINK_NOT_FOUND' });
  } catch (err) { return failed(res, err, id); }
});

export default router;
