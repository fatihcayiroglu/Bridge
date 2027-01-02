// server/routes/gameCourses.ts — courses a community builds for Mini Golf, Parkour Party, Mini Kart Racing, Last One
// Standing, Hide & Seek, Mini Football and Dodgeball Arena
// (D10-10-20, D10-20-02, migration 147).
//
// GET    /api/servers/:sid/game-courses[?game=parkour-party]   { courses, may: { change } }, Mini Golf's when no game
// GET    /api/servers/:sid/game-courses/:id                    one course with its holes, platforms, corners, rows, pieces or measures, and its game
// POST   /api/servers/:sid/game-courses                        { name, holes }, { game: 'parkour-party', name, platforms }
//                                                              { game: 'mini-kart-racing', name, points }
//                                                              { game: 'last-one-standing', name, rows }
//                                                              { game: 'hide-and-seek', name, pieces }
//                                                              { game: 'mini-football', name, pitch: [length, width, goal] }
//                                                              or { game: 'dodgeball-arena', name, court: [length, width, balls] }
// PUT    /api/servers/:sid/game-courses/:id                    the same with { version }; a course keeps its game
// DELETE /api/servers/:sid/game-courses/:id
// GET    /api/servers/:sid/game-courses/:id/versions           its earlier versions, the newest first
// GET    /api/servers/:sid/game-courses/:id/versions/:version  one of them, to be brought back by keeping it again
//
// Every member sees the courses, so that whoever hosts a round can choose one; whoever may manage the community builds
// them, and each change is in its audit log. A course is read by its game's reader before it is kept (`parseCourse` in
// games/golf.ts, `parseParkourCourse` in games/parkour.ts, `parseKartTrack` in games/kart.ts, `parseLastOneFloor` in
// games/lastone.ts, `parseHideSeekMaze` in games/hideseek.ts, `parseFootballPitch` in games/football.ts, `parseDodgeCourt` in games/dodgeball.ts): a cup that cannot be reached from its tee, a finish from
// the start, a track whose stretches come too near or turn too sharply, a floor with a tile that cannot be run to, or a
// maze whose hiders cannot be walked to, or a pitch or a court out of its measures, is refused. Off with the world (SOCIAL_WORLD_ENABLED), as the games are.

/**
 * @openapi
 * /servers/{sid}/game-courses:
 *   get:
 *     tags: [Activity]
 *     summary: The courses of a community for one game, by name (Mini Golf unless the game is given)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: game, in: query, required: false, schema: { type: string, enum: [mini-golf, parkour-party, mini-kart-racing, last-one-standing, hide-and-seek, mini-football, dodgeball-arena] } }
 *     responses:
 *       200: { description: 'Each course with its holes and par, its platforms and checkpoints, its corners and the length of a lap, the side and tiles of its floor, the walls of its maze, the measures of its pitch, or the measures and balls of its court, and whether the caller may change them' }
 *       400: { description: 'INVALID: a game without courses' }
 *       403: { description: 'Not a member' }
 *       404: { description: 'The games are switched off' }
 *   post:
 *     tags: [Activity]
 *     summary: Build a course for Mini Golf, Parkour Party or Mini Kart Racing (MANAGE_SERVER)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: 'The course as kept' }
 *       400: { description: 'INVALID: one to nine holes whose cups can be reached from their tees, two to forty platforms whose checkpoints and finishes can be reached from the start, four to twenty-four corners of a track that can be raced, ten to twenty rows of at least fifty tiles that can all be run to, a maze of up to twenty-four walls whose hiders can be walked to from the seeker, a pitch 20 to 50 long, 12 to 30 wide, with goals 3 to 10 wide and at least 4 narrower than the pitch, or a court 16 to 40 long and 12 to 24 wide with 1 to 9 balls that lie along its centre line' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *       409: { description: 'FULL, or NAME_TAKEN' }
 * /servers/{sid}/game-courses/{id}:
 *   get:
 *     tags: [Activity]
 *     summary: One course with its holes, platforms, corners, rows, pieces or measures
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'The course' }
 *       403: { description: 'Not a member' }
 *       404: { description: 'No such course' }
 *   put:
 *     tags: [Activity]
 *     summary: Change a course made from a known version (MANAGE_SERVER); the course as it was is kept
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'The course as kept' }
 *       400: { description: 'INVALID' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *       404: { description: 'No such course' }
 *       409: { description: 'CHANGED (with what is there now), or NAME_TAKEN' }
 *   delete:
 *     tags: [Activity]
 *     summary: Remove a course (MANAGE_SERVER)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'Removed' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *       404: { description: 'No such course' }
 * /servers/{sid}/game-courses/{id}/versions:
 *   get:
 *     tags: [Activity]
 *     summary: The earlier versions of a course, the newest first (at most 20)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'Each version, its name, how many holes, platforms, corners, rows, pieces or measures it had and when it was made' }
 *       403: { description: 'Not a member' }
 *       404: { description: 'No such course' }
 * /servers/{sid}/game-courses/{id}/versions/{version}:
 *   get:
 *     tags: [Activity]
 *     summary: One earlier version of a course, to be brought back by keeping it again
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *       - { name: version, in: path, required: true, schema: { type: integer } }
 *     responses:
 *       200: { description: 'The course as it was' }
 *       403: { description: 'Not a member' }
 *       404: { description: 'No such version' }
 */

import express, { type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { limits } from '../middleware/rateLimit';
import { Auth, Members } from '../db/repositories';
import { GameCourses, builtOf, isCourseGame, partsKey, type CourseGame, type Saved } from '../db/repositories/GameCourseRepository';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { PERMS, hasPermission, resolvePermissions } from '../lib/permissions';
import { gamesSwitchedOn } from './games';

const router = express.Router();

interface Place { userId: string; name: string; serverId: string; manage: boolean }

/** The caller in the community, or the refusal is sent already. */
async function placeOf(req: Request, res: Response): Promise<Place | null> {
  const { id: userId, username } = castAuthed(req).user;
  const serverId = String(req.params.sid ?? '');
  if (!await Members.findOne(userId, serverId)) { res.status(403).json({ error: 'Not a member', code: 'FORBIDDEN' }); return null; }
  const perms = await resolvePermissions(userId, serverId, null).catch(() => 0);
  return { userId, name: String(username ?? ''), serverId, manage: hasPermission(perms, PERMS.MANAGE_SERVER) };
}

async function requireServerManager(req: Request, res: Response): Promise<Place | null> {
  const at = await placeOf(req, res);
  if (at && !at.manage) { res.status(403).json({ error: 'Missing permission: MANAGE_SERVER', code: 'FORBIDDEN' }); return null; }
  return at;
}

const bodyOf = (req: Request): Record<string, unknown> =>
  (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});
/**
 * The course of a body holding exactly its name, its parts and `more`, read as strictly as a round reads it. A body
 * without `game` is a Mini Golf course, as it was before Parkour Party had any.
 */
function courseOf(body: Record<string, unknown>, more: readonly string[]) {
  const game: unknown = 'game' in body ? body.game : 'mini-golf';
  if (!isCourseGame(game)) return null;
  const keys = [...('game' in body ? ['game'] : []), 'name', partsKey(game), ...more];
  if (Object.keys(body).length !== keys.length || !keys.every((k) => k in body)) return null;
  return builtOf(game, body.name, body[partsKey(game)]);
}

function answer(res: Response, saved: Saved, status = 200) {
  if (saved.ok) return res.status(status).json(saved.value);
  if (saved.why === 'changed') return res.status(409).json({ error: 'Changed meanwhile', code: 'CHANGED', current: saved.value });
  if (saved.why === 'full') return res.status(409).json({ error: 'There is no room for more', code: 'FULL' });
  if (saved.why === 'name_taken') return res.status(409).json({ error: 'There is a course with this name', code: 'NAME_TAKEN' });
  return res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
}

const notFound = (res: Response) => res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
const invalid = (res: Response) => res.status(400).json({
  error: 'One to nine holes whose cups can be reached from their tees, two to forty platforms whose checkpoints and finishes can be reached from the start, four to twenty-four corners of a track that can be raced, ten to twenty rows of at least fifty tiles that can all be run to, a maze of up to twenty-four walls whose hiders can be walked to from the seeker, a pitch 20 to 50 long, 12 to 30 wide, with goals 3 to 10 wide and at least 4 narrower than the pitch, or a court 16 to 40 long and 12 to 24 wide with 1 to 9 balls that lie along its centre line',
  code: 'INVALID',
});

router.get('/:sid/game-courses', authMiddleware, gamesSwitchedOn, async (req, res) => {
  const asked: unknown = req.query.game ?? 'mini-golf';
  if (!isCourseGame(asked)) return invalid(res);
  const at = await placeOf(req, res);
  if (!at) return;
  const game: CourseGame = asked;
  return res.json({ game, courses: await GameCourses.list(at.serverId, game), may: { change: at.manage } });
});

router.get('/:sid/game-courses/:id', authMiddleware, gamesSwitchedOn, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const course = await GameCourses.find(at.serverId, String(req.params.id));
  return course ? res.json(course) : notFound(res);
});

router.post('/:sid/game-courses', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await requireServerManager(req, res);
  if (!at) return;
  const course = courseOf(bodyOf(req), []);
  if (!course) return invalid(res);
  const saved = await GameCourses.create(at.serverId, course, at.userId);
  if (saved.ok) {
    await Auth.insertAuditLog({
      serverId: at.serverId, actorId: at.userId, actorName: at.name, action: 'GAME_COURSE_CREATED',
      targetId: saved.value.id, extra: { game: course.game, name: course.name, parts: course.layout.length },
    });
  }
  return answer(res, saved, 201);
});

router.put('/:sid/game-courses/:id', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await requireServerManager(req, res);
  if (!at) return;
  const body = bodyOf(req);
  const course = courseOf(body, ['version']);
  const from = typeof body.version === 'number' && Number.isSafeInteger(body.version) && body.version >= 1 ? body.version : null;
  if (!course || from === null) return invalid(res);
  const saved = await GameCourses.change(at.serverId, String(req.params.id), from, course, at.userId);
  if (saved.ok && saved.value.version !== from) {
    await Auth.insertAuditLog({
      serverId: at.serverId, actorId: at.userId, actorName: at.name, action: 'GAME_COURSE_CHANGED',
      targetId: saved.value.id, extra: { game: course.game, name: course.name, parts: course.layout.length, version: saved.value.version },
    });
  }
  return answer(res, saved);
});

router.delete('/:sid/game-courses/:id', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await requireServerManager(req, res);
  if (!at) return;
  const id = String(req.params.id);
  const gone = await GameCourses.remove(at.serverId, id);
  if (gone === null) return notFound(res);
  await Auth.insertAuditLog({
    serverId: at.serverId, actorId: at.userId, actorName: at.name, action: 'GAME_COURSE_REMOVED', targetId: id, extra: gone,
  });
  return res.json({ ok: true });
});

router.get('/:sid/game-courses/:id/versions', authMiddleware, gamesSwitchedOn, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const versions = await GameCourses.versions(at.serverId, String(req.params.id));
  return versions ? res.json({ versions }) : notFound(res);
});

router.get('/:sid/game-courses/:id/versions/:version', authMiddleware, gamesSwitchedOn, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const version = Number(req.params.version);
  if (!Number.isSafeInteger(version) || version < 1) return notFound(res);
  const earlier = await GameCourses.version(at.serverId, String(req.params.id), version);
  return earlier ? res.json(earlier) : notFound(res);
});

export default router;
