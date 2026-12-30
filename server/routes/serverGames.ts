// server/routes/serverGames.ts
//
// GET /api/servers/:sid/games[?game=]   who won how often, counted over the channels the caller may see

import express from 'express';
import { authMiddleware } from '../middleware/auth';
import { GameResults, Members } from '../db/repositories';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { viewableChannelIds } from '../lib/permissions';
import { isGame } from '../lib/social-world/game-host';
import { gamesSwitchedOn } from './games';

const SHOWN = 50;
const router = express.Router();

/**
 * @openapi
 * /servers/{sid}/games:
 *   get:
 *     tags: [Activity]
 *     summary: Ranking of the games of a community
 *     responses:
 *       200: { description: Who played and won how often }
 *       400: { description: No such game }
 *       403: { description: Not a member }
 *       404: { description: The games are switched off }
 */
router.get('/:sid/games', authMiddleware, gamesSwitchedOn, async (req, res) => {
  const me = castAuthed(req).user.id;
  const serverId = String(req.params.sid);
  const { game } = req.query;
  if (game !== undefined && !isGame(game)) return res.status(400).json({ error: 'No such game' });
  if (!await Members.findOne(me, serverId)) return res.status(403).json({ error: 'Not a member' });
  const seen = [...await viewableChannelIds(me, serverId, await GameResults.channelsOf(serverId))];
  return res.json({ standings: await GameResults.standings(serverId, seen, game ?? null, SHOWN) });
});

export default router;
