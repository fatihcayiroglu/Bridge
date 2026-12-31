// server/routes/gameCourses.ts — Mini Golf courses a community draws (D10-10-20, D10-20-02, migration 147).
//
// GET    /api/servers/:sid/game-courses                        { courses, may: { change } }
// GET    /api/servers/:sid/game-courses/:id                    one course with its holes
// POST   /api/servers/:sid/game-courses                        { name, holes }
// PUT    /api/servers/:sid/game-courses/:id                    { name, holes, version }
// DELETE /api/servers/:sid/game-courses/:id
// GET    /api/servers/:sid/game-courses/:id/versions           its earlier versions, the newest first
// GET    /api/servers/:sid/game-courses/:id/versions/:version  one of them, to be brought back by keeping it again
//
// Every member sees the courses, so that whoever hosts a round can choose one; whoever may manage the community draws
// them, and each change is in its audit log. A course is read by `parseCourse` (games/golf.ts) before it is kept: a cup
// that cannot be reached from its tee is refused. Off with the world (SOCIAL_WORLD_ENABLED), as the games are.

/**
 * @openapi
 * /servers/{sid}/game-courses:
 *   get:
 *     tags: [Activity]
 *     summary: The Mini Golf courses of a community, by name
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: 'Each course with its number of holes and its par, and whether the caller may change them' }
 *       403: { description: 'Not a member' }
 *       404: { description: 'The games are switched off' }
 *   post:
 *     tags: [Activity]
 *     summary: Draw a course (MANAGE_SERVER)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: sid, in: path, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: 'The course as kept' }
 *       400: { description: 'INVALID: one to nine holes, each of them one whose cup can be reached from its tee' }
 *       403: { description: 'Not a member, or without MANAGE_SERVER' }
 *       409: { description: 'FULL, or NAME_TAKEN' }
 * /servers/{sid}/game-courses/{id}:
 *   get:
 *     tags: [Activity]
 *     summary: One course with its holes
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
 *       200: { description: 'Each version, its name, how many holes it had and when it was made' }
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
import { GameCourses, type Saved } from '../db/repositories/GameCourseRepository';
import { safeCastAuthed as castAuthed } from '../lib/authSafe';
import { PERMS, hasPermission, resolvePermissions } from '../lib/permissions';
import { parseCourse } from '../lib/social-world/games/golf';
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

async function managerOf(req: Request, res: Response): Promise<Place | null> {
  const at = await placeOf(req, res);
  if (at && !at.manage) { res.status(403).json({ error: 'Missing permission: MANAGE_SERVER', code: 'FORBIDDEN' }); return null; }
  return at;
}

const bodyOf = (req: Request): Record<string, unknown> =>
  (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});
/** The course of a body holding exactly `keys`, read as strictly as a round reads it. */
const courseOf = (body: Record<string, unknown>, keys: readonly string[]) =>
  (Object.keys(body).length === keys.length && keys.every((k) => k in body) ? parseCourse({ name: body.name, holes: body.holes }) : null);

function answer(res: Response, saved: Saved, status = 200) {
  if (saved.ok) return res.status(status).json(saved.value);
  if (saved.why === 'changed') return res.status(409).json({ error: 'Changed meanwhile', code: 'CHANGED', current: saved.value });
  if (saved.why === 'full') return res.status(409).json({ error: 'There is no room for more', code: 'FULL' });
  if (saved.why === 'name_taken') return res.status(409).json({ error: 'There is a course with this name', code: 'NAME_TAKEN' });
  return res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
}

const notFound = (res: Response) => res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
const invalid = (res: Response) =>
  res.status(400).json({ error: 'One to nine holes, each with a cup that can be reached from its tee', code: 'INVALID' });

router.get('/:sid/game-courses', authMiddleware, gamesSwitchedOn, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  res.json({ courses: await GameCourses.list(at.serverId), may: { change: at.manage } });
});

router.get('/:sid/game-courses/:id', authMiddleware, gamesSwitchedOn, async (req, res) => {
  const at = await placeOf(req, res);
  if (!at) return;
  const course = await GameCourses.find(at.serverId, String(req.params.id));
  return course ? res.json(course) : notFound(res);
});

router.post('/:sid/game-courses', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await managerOf(req, res);
  if (!at) return;
  const course = courseOf(bodyOf(req), ['name', 'holes']);
  if (!course) return invalid(res);
  const saved = await GameCourses.create(at.serverId, course, at.userId);
  if (saved.ok) {
    await Auth.insertAuditLog({
      serverId: at.serverId, actorId: at.userId, actorName: at.name, action: 'GAME_COURSE_CREATED',
      targetId: saved.value.id, extra: { name: course.name, holes: course.holes.length },
    });
  }
  return answer(res, saved, 201);
});

router.put('/:sid/game-courses/:id', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await managerOf(req, res);
  if (!at) return;
  const body = bodyOf(req);
  const course = courseOf(body, ['name', 'holes', 'version']);
  const from = typeof body.version === 'number' && Number.isSafeInteger(body.version) && body.version >= 1 ? body.version : null;
  if (!course || from === null) return invalid(res);
  const saved = await GameCourses.change(at.serverId, String(req.params.id), from, course, at.userId);
  if (saved.ok && saved.value.version !== from) {
    await Auth.insertAuditLog({
      serverId: at.serverId, actorId: at.userId, actorName: at.name, action: 'GAME_COURSE_CHANGED',
      targetId: saved.value.id, extra: { name: course.name, holes: course.holes.length, version: saved.value.version },
    });
  }
  return answer(res, saved);
});

router.delete('/:sid/game-courses/:id', authMiddleware, gamesSwitchedOn, limits.write(), async (req, res) => {
  const at = await managerOf(req, res);
  if (!at) return;
  const id = String(req.params.id);
  const name = await GameCourses.remove(at.serverId, id);
  if (name === null) return notFound(res);
  await Auth.insertAuditLog({
    serverId: at.serverId, actorId: at.userId, actorName: at.name, action: 'GAME_COURSE_REMOVED', targetId: id, extra: { name },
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
