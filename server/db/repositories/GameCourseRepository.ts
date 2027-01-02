// server/db/repositories/GameCourseRepository.ts — courses a community builds for Mini Golf, Parkour Party, Mini Kart
// Racing, Last One Standing, Hide & Seek, Mini Football and Dodgeball Arena (migration 147, D10-20-02). Raw parameterized SQL only. What is kept was read by the game's
// own reader (`parseCourse` in lib/social-world/games/golf.ts, `parseParkourCourse` in parkour.ts, `parseKartTrack` in
// kart.ts, `parseLastOneFloor` in lastone.ts, `parseHideSeekMaze` in hideseek.ts, `parseFootballPitch` in football.ts, `parseDodgeCourt` in dodgeball.ts); what
// is read is read again by it, so that a row changed by hand never reaches a round as it is.
import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';
import { parseCourse } from '../../lib/social-world/games/golf';
import { parseParkourCourse, wirePlatform } from '../../lib/social-world/games/parkour';
import { parseKartTrack } from '../../lib/social-world/games/kart';
import { parseLastOneFloor } from '../../lib/social-world/games/lastone';
import { parseHideSeekMaze } from '../../lib/social-world/games/hideseek';
import { parseFootballPitch } from '../../lib/social-world/games/football';
import { parseDodgeCourt } from '../../lib/social-world/games/dodgeball';

/** How many courses a community keeps of each game, and how many earlier versions a course. */
export const COURSES_MAX = 25;
export const COURSE_VERSIONS_KEPT = 20;

/** The games a community builds courses for. */
export const COURSE_GAMES = ['mini-golf', 'parkour-party', 'mini-kart-racing', 'last-one-standing', 'hide-and-seek', 'mini-football', 'dodgeball-arena'] as const;
export type CourseGame = (typeof COURSE_GAMES)[number];
export const isCourseGame = (v: unknown): v is CourseGame => (COURSE_GAMES as readonly unknown[]).includes(v);

/** A course as it is built and sent: its name, and its holes or its platforms as they were built. */
export interface Built { game: CourseGame; name: string; layout: readonly unknown[] }

interface Kind {
  /** What the parts are called in a body and a reply. */
  key: 'holes' | 'platforms' | 'points' | 'rows' | 'pieces' | 'pitch' | 'court';
  /** The course as a round reads it, its parts as they are built, and what a list says of it; null where it does not hold. */
  read(name: unknown, layout: unknown): { name: string; layout: unknown[]; about: Record<string, number> } | null;
}

const KINDS: Record<CourseGame, Kind> = {
  'mini-golf': {
    key: 'holes',
    read(name, layout) {
      const course = parseCourse({ name, holes: layout });
      return course && {
        name: course.name, layout: [...course.holes],
        about: { holes: course.holes.length, pars: course.holes.reduce((sum, h) => sum + h.par, 0) },
      };
    },
  },
  'parkour-party': {
    key: 'platforms',
    read(name, layout) {
      const course = parseParkourCourse({ name, platforms: layout });
      return course && {
        name: course.name, layout: course.platforms.map(wirePlatform),
        about: { platforms: course.platforms.length, checkpoints: course.platforms.filter(p => p.checkpoint).length },
      };
    },
  },
  'mini-kart-racing': {
    key: 'points',
    read(name, layout) {
      const track = parseKartTrack({ name, points: layout });
      if (!track) return null;
      const points = track.points.map(p => ({ x: p.x, z: p.z }));
      // How long a lap is, to the nearest unit.
      const lap = Math.round(points.reduce((sum, p, i) => {
        const q = points[(i + 1) % points.length]!;
        return sum + Math.hypot(q.x - p.x, q.z - p.z);
      }, 0));
      return { name: track.name, layout: points, about: { points: points.length, lap } };
    },
  },
  'last-one-standing': {
    key: 'rows',
    read(name, layout) {
      const floor = parseLastOneFloor({ name, rows: layout });
      if (!floor) return null;
      const rows = [...floor.rows];
      return { name: floor.name, layout: rows, about: { side: rows.length, tiles: rows.join('').split('#').length - 1 } };
    },
  },
  'hide-and-seek': {
    key: 'pieces',
    read(name, layout) {
      const maze = parseHideSeekMaze({ name, pieces: layout });
      if (!maze) return null;
      const { pieces } = maze.toJSON() as { pieces: unknown[] };
      return { name: maze.name, layout: pieces, about: { walls: maze.walls.length } };
    },
  },
  'mini-football': {
    key: 'pitch',
    read(name, layout) {
      const pitch = parseFootballPitch({ name, pitch: layout });
      if (!pitch) return null;
      const [length, width, goal] = pitch.pitch;
      return { name: pitch.name, layout: [length, width, goal], about: { length, width, goal } };
    },
  },
  'dodgeball-arena': {
    key: 'court',
    read(name, layout) {
      const court = parseDodgeCourt({ name, court: layout });
      if (!court) return null;
      const [length, width, balls] = court.court;
      return { name: court.name, layout: [length, width, balls], about: { length, width, balls } };
    },
  },
};

/** The parts of a course as a body or a row has them, under the game's own name for them. */
export const partsKey = (game: CourseGame): 'holes' | 'platforms' | 'points' | 'rows' | 'pieces' | 'pitch' | 'court' => KINDS[game].key;

/** A body's course for `game`, read as strictly as a round reads it; null where it does not hold. */
export function builtOf(game: CourseGame, name: unknown, layout: unknown): Built | null {
  const read = KINDS[game].read(name, layout);
  return read && { game, name: read.name, layout: read.layout };
}

export interface KeptCourse { id: string; serverId: string; game: CourseGame; name: string; version: number; createdAt: number; updatedAt: number;
  holes?: readonly unknown[]; platforms?: readonly unknown[]; points?: readonly unknown[]; rows?: readonly unknown[]; pieces?: readonly unknown[]; pitch?: readonly unknown[]; court?: readonly unknown[] }
/**
 * A course in a list: what a host needs to choose it (Mini Golf: holes and pars; Parkour Party: platforms and checkpoints;
 * Mini Kart Racing: corners and the length of a lap; Last One Standing: the side of the floor and its tiles; Hide & Seek:
 * its walls; Mini Football: its length, width and goal; Dodgeball Arena: its length, width and balls).
 */
export type CourseRow = { id: string; name: string; version: number; updatedAt: number } & Record<string, number | string>;
export type Saved = { ok: true; value: KeptCourse } | { ok: false; why: 'not_found' | 'full' | 'name_taken' } | { ok: false; why: 'changed'; value: KeptCourse };

type Row = Record<string, unknown>;
const gameOf = (row: Row): CourseGame | null => (isCourseGame(row.game) ? row.game : null);
const read = (row: Row, game: CourseGame) => KINDS[game].read(row.name, row.layout);
const keptOf = (row: Row, game: CourseGame, course: { name: string; layout: readonly unknown[] }): KeptCourse => ({
  id: String(row._id), serverId: String(row.serverId), game, name: course.name, [partsKey(game)]: course.layout,
  version: Number(row.version), createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
});
const isTaken = (err: unknown): boolean => (err as { code?: string }).code === '23505';
/** One at a time for a community, so that the limit holds for managers who make one at once. */
const LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 147))';

class GameCourseRepository {
  /** The courses of a game of a community by name; one that no longer holds is left out. */
  async list(serverId: string, game: CourseGame = 'mini-golf'): Promise<CourseRow[]> {
    const { rows } = await pool.query(
      'SELECT _id, name, layout, version, "updatedAt" FROM game_courses WHERE "serverId" = $1 AND game = $2 ORDER BY lower(name), _id',
      [serverId, game]);
    return rows.flatMap((row: Row) => {
      const course = read(row, game);
      return course ? [{ id: String(row._id), name: course.name, ...course.about, version: Number(row.version), updatedAt: Number(row.updatedAt) }] : [];
    });
  }

  async find(serverId: string, id: string): Promise<KeptCourse | null> {
    const { rows: [row] } = await pool.query('SELECT * FROM game_courses WHERE _id = $1 AND "serverId" = $2', [id, serverId]);
    const game = row ? gameOf(row) : null;
    const course = row && game ? read(row, game) : null;
    return row && game && course ? keptOf(row, game, course) : null;
  }

  async create(serverId: string, course: Built, by: string, now = Date.now()): Promise<Saved> {
    try {
      return await withTransaction(async (client) => {
        await client.query(LOCK, [serverId]);
        const { rows: [count] } = await client.query(
          'SELECT count(*)::int AS n FROM game_courses WHERE "serverId" = $1 AND game = $2', [serverId, course.game]);
        if (Number(count?.n) >= COURSES_MAX) return { ok: false, why: 'full' };
        const { rows: [row] } = await client.query(
          `INSERT INTO game_courses (_id, "serverId", game, name, layout, version, "updatedBy", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5::jsonb, 1, $6, $7, $7) RETURNING *`,
          [uuidv4(), serverId, course.game, course.name, JSON.stringify(course.layout), by, now]);
        return { ok: true, value: keptOf(row!, course.game, course) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'name_taken' };
      throw err;
    }
  }

  /** Made from version `from`; the course as it was is kept among its earlier versions. Its game stays its own. */
  async change(serverId: string, id: string, from: number, course: Built, by: string, now = Date.now()): Promise<Saved> {
    try {
      return await withTransaction(async (client) => {
        const { rows: [row] } = await client.query(
          'SELECT * FROM game_courses WHERE _id = $1 AND "serverId" = $2 AND game = $3 FOR UPDATE', [id, serverId, course.game]);
        if (!row) return { ok: false, why: 'not_found' };
        const before = read(row, course.game);
        // A row that no longer holds can only be written over: whatever is sent is checked anew.
        if (before && Number(row.version) !== from) return { ok: false, why: 'changed', value: keptOf(row, course.game, before) };
        if (before && before.name === course.name && JSON.stringify(before.layout) === JSON.stringify(course.layout)) {
          return { ok: true, value: keptOf(row, course.game, before) };
        }
        await client.query(
          `INSERT INTO game_course_versions ("courseId", version, name, layout, "savedBy", "savedAt") VALUES ($1, $2, $3, $4::jsonb, $5, $6)
           ON CONFLICT ("courseId", version) DO NOTHING`,
          [id, Number(row.version), row.name, JSON.stringify(row.layout), row.updatedBy ?? null, Number(row.updatedAt)]);
        const { rows: [next] } = await client.query(
          `UPDATE game_courses SET name = $3, layout = $4::jsonb, version = version + 1, "updatedBy" = $5, "updatedAt" = $6
           WHERE _id = $1 AND "serverId" = $2 RETURNING *`, [id, serverId, course.name, JSON.stringify(course.layout), by, now]);
        await client.query('DELETE FROM game_course_versions WHERE "courseId" = $1 AND version <= $2',
          [id, Number(next!.version) - 1 - COURSE_VERSIONS_KEPT]);
        return { ok: true, value: keptOf(next!, course.game, course) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'name_taken' };
      throw err;
    }
  }

  async remove(serverId: string, id: string): Promise<{ name: string; game: string } | null> {
    const { rows: [row] } = await pool.query('DELETE FROM game_courses WHERE _id = $1 AND "serverId" = $2 RETURNING name, game', [id, serverId]);
    return row ? { name: String(row.name), game: String(row.game) } : null;
  }

  /** The earlier versions of a course, the newest first; one no longer readable is left out. `parts`: its holes or platforms. */
  async versions(serverId: string, id: string): Promise<Array<Record<string, number | string>> | null> {
    const course = await this.find(serverId, id);
    if (!course) return null;
    const { rows } = await pool.query(
      'SELECT version, name, layout, "savedAt" FROM game_course_versions WHERE "courseId" = $1 ORDER BY version DESC LIMIT $2',
      [id, COURSE_VERSIONS_KEPT]);
    return rows.flatMap((row: Row) => {
      const earlier = read(row, course.game);
      const parts = earlier?.layout.length ?? 0;
      return earlier ? [{ version: Number(row.version), name: earlier.name, parts, [partsKey(course.game)]: parts, savedAt: Number(row.savedAt) }] : [];
    });
  }

  /** One earlier version, as it was; null when there is none or it no longer holds. */
  async version(serverId: string, id: string, version: number): Promise<Record<string, unknown> | null> {
    const { rows: [row] } = await pool.query(
      `SELECT v.name, v.layout, v."savedAt", c.game FROM game_course_versions v JOIN game_courses c ON c._id = v."courseId"
       WHERE v."courseId" = $1 AND c."serverId" = $2 AND v.version = $3`, [id, serverId, version]);
    const game = row ? gameOf(row) : null;
    const course = row && game ? read(row, game) : null;
    return game && course ? { game, name: course.name, [partsKey(game)]: course.layout, version, savedAt: Number(row!.savedAt) } : null;
  }
}

export const GameCourses = new GameCourseRepository();
export default GameCourses;
