// server/routes/serverTournaments.ts
//
// Tournaments of the games in a community. Members see them and take part; whoever may manage the community makes, starts and
// removes them, and takes out somebody who does not come. Nobody can send a result: rounds the server ran decide.
//
// GET/POST  /api/servers/:sid/tournaments
// DELETE    /api/servers/:sid/tournaments/:id
// POST      /api/servers/:sid/tournaments/:id/start
// POST      /api/servers/:sid/tournaments/:id/players            the caller takes part
// DELETE    /api/servers/:sid/tournaments/:id/players/:userId    the caller, or somebody else with MANAGE_SERVER

import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Members, Tournaments } from '../db/repositories';
import type { Refused, Tournament } from '../db/repositories/TournamentRepository';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { PERMS, hasPermission, resolvePermissions } from '../lib/permissions';
import { DUELS, tournamentsChanged } from '../lib/social-world/game-host';
import { gamesSwitchedOn } from './games';

const router = express.Router();
export const NAME_MAX = 60;
export const PLACES = [4, 8, 16, 32];

/** The caller and what they may do, or the refusal is sent already. */
async function memberOf(req: Request, res: Response, manage: boolean): Promise<{ userId: string; serverId: string; manages: boolean } | null> {
  const userId = castAuthed(req).user.id;
  const serverId = String(req.params.sid);
  const manages = Boolean(await Members.findOne(userId, serverId)) && { is: hasPermission(await resolvePermissions(userId, serverId, null), PERMS.MANAGE_SERVER) };
  if (!manages) { res.status(403).json({ error: 'Not a member' }); return null; }
  if (manage && !manages.is) { res.status(403).json({ error: 'No permission' }); return null; }
  return { userId, serverId, manages: manages.is };
}
const SAID: Record<Refused, [number, string, string]> = {
  not_found: [404, 'NOT_FOUND', 'Not found'],
  full: [409, 'FULL', 'There is no room for more'],
  started: [409, 'STARTED', 'It has started already'],
  not_started: [409, 'NOT_STARTED', 'It has not started'],
  too_few: [409, 'TOO_FEW', 'At least two players are needed'],
};
function answer(req: Request, res: Response, serverId: string, result: Tournament | Refused, status = 200): Response {
  if (typeof result === 'string') {
    const [refused, code, error] = SAID[result];
    return res.status(refused).json({ error, code });
  }
  tournamentsChanged(req.app.get('io'), serverId);
  return res.status(status).json(result);
}

/**
 * @openapi
 * /servers/{sid}/tournaments:
 *   get:
 *     tags: [Activity]
 *     summary: Tournaments of the games of a community, with who meets whom
 *     responses:
 *       200: { description: Tournaments and whether the caller manages them }
 *       403: { description: Not a member }
 *       404: { description: The games are switched off }
 *   post:
 *     tags: [Activity]
 *     summary: Make a tournament (MANAGE_SERVER)
 *     responses:
 *       201: { description: The tournament }
 *       400: { description: 'The name, the game or the number of places cannot be used' }
 *       403: { description: Not a member or without the permission }
 *       409: { description: There are too many already }
 * /servers/{sid}/tournaments/{id}:
 *   delete:
 *     tags: [Activity]
 *     summary: Remove a tournament (MANAGE_SERVER)
 *     responses:
 *       200: { description: Removed }
 *       403: { description: Not a member or without the permission }
 *       404: { description: Not found }
 * /servers/{sid}/tournaments/{id}/start:
 *   post:
 *     tags: [Activity]
 *     summary: Draw the places by lot and begin (MANAGE_SERVER)
 *     responses:
 *       200: { description: The tournament }
 *       403: { description: Not a member or without the permission }
 *       404: { description: Not found }
 *       409: { description: It has started or has too few players }
 * /servers/{sid}/tournaments/{id}/players:
 *   post:
 *     tags: [Activity]
 *     summary: Take part
 *     responses:
 *       200: { description: The tournament }
 *       403: { description: Not a member }
 *       404: { description: Not found }
 *       409: { description: It has started or is full }
 * /servers/{sid}/tournaments/{id}/players/{userId}:
 *   delete:
 *     tags: [Activity]
 *     summary: Leave, or take somebody out (MANAGE_SERVER)
 *     responses:
 *       200: { description: The tournament }
 *       403: { description: Not a member or without the permission }
 *       404: { description: Not found }
 *       409: { description: It is over }
 */
router.get('/:sid/tournaments', authMiddleware, gamesSwitchedOn, async (req, res) => {
  const at = await memberOf(req, res, false);
  if (at) res.json({ tournaments: await Tournaments.listOf(at.serverId), manages: at.manages });
});

router.post('/:sid/tournaments', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await memberOf(req, res, true);
  if (!at) return;
  const { name: written, game, places } = (req.body ?? {}) as Record<string, unknown>;
  const name = typeof written === 'string' ? written.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim() : '';
  if (!name || name.length > NAME_MAX || !DUELS.includes(game as string) || !PLACES.includes(places as number)) {
    return res.status(400).json({ error: `A name of up to ${NAME_MAX} characters, a game for two, and ${PLACES.join(', ')} places` });
  }
  return answer(req, res, at.serverId, await Tournaments.create(at.serverId, at.userId, { name, game: game as string, places: places as number }), 201);
});

router.delete('/:sid/tournaments/:id', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await memberOf(req, res, true);
  if (!at) return;
  if (!await Tournaments.remove(at.serverId, String(req.params.id))) return res.status(404).json({ error: 'Not found' });
  tournamentsChanged(req.app.get('io'), at.serverId);
  return res.json({ ok: true });
});

router.post('/:sid/tournaments/:id/start', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await memberOf(req, res, true);
  if (at) answer(req, res, at.serverId, await Tournaments.start(at.serverId, String(req.params.id)));
});

router.post('/:sid/tournaments/:id/players', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await memberOf(req, res, false);
  if (at) answer(req, res, at.serverId, await Tournaments.join(at.serverId, String(req.params.id), at.userId));
});

router.delete('/:sid/tournaments/:id/players/:userId', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const who = String(req.params.userId);
  const at = await memberOf(req, res, who !== castAuthed(req).user.id);
  if (at) answer(req, res, at.serverId, await Tournaments.leave(at.serverId, String(req.params.id), who));
});

export default router;
