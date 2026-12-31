// server/db/repositories/GameCourseRepository.ts — Mini Golf courses a community draws (migration 147, D10-20-02).
// Raw parameterized SQL only. What is kept was read by `parseCourse` (lib/social-world/games/golf.ts); what is read is
// read again by it, so that a row changed by hand never reaches a round as it is.
import { v4 as uuidv4 } from 'uuid';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';
import { parseCourse, type Course, type Hole } from '../../lib/social-world/games/golf';

/** How many courses a community keeps, and how many earlier versions a course. */
export const COURSES_MAX = 25;
export const COURSE_VERSIONS_KEPT = 20;

export interface KeptCourse { id: string; serverId: string; name: string; holes: readonly Hole[]; version: number; createdAt: number; updatedAt: number }
/** A course in a list: what a host needs to choose it. */
export interface CourseRow { id: string; name: string; holes: number; pars: number; version: number; updatedAt: number }
export type Saved = { ok: true; value: KeptCourse } | { ok: false; why: 'not_found' | 'full' | 'name_taken' } | { ok: false; why: 'changed'; value: KeptCourse };

type Row = Record<string, unknown>;
const read = (row: Row): Course | null => parseCourse({ name: row.name, holes: row.holes });
const keptOf = (row: Row, course: Course): KeptCourse => ({
  id: String(row._id), serverId: String(row.serverId), name: course.name, holes: course.holes,
  version: Number(row.version), createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt),
});
const isTaken = (err: unknown): boolean => (err as { code?: string }).code === '23505';
/** One at a time for a community, so that the limit holds for managers who make one at once. */
const LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 147))';

class GameCourseRepository {
  /** The courses of a community by name; one that no longer holds is left out. */
  async list(serverId: string): Promise<CourseRow[]> {
    const { rows } = await pool.query(
      'SELECT _id, name, holes, version, "updatedAt" FROM game_courses WHERE "serverId" = $1 ORDER BY lower(name), _id', [serverId]);
    return rows.flatMap((row: Row) => {
      const course = read(row);
      return course ? [{
        id: String(row._id), name: course.name, holes: course.holes.length,
        pars: course.holes.reduce((sum, h) => sum + h.par, 0), version: Number(row.version), updatedAt: Number(row.updatedAt),
      }] : [];
    });
  }

  async find(serverId: string, id: string): Promise<KeptCourse | null> {
    const { rows: [row] } = await pool.query('SELECT * FROM game_courses WHERE _id = $1 AND "serverId" = $2', [id, serverId]);
    const course = row ? read(row) : null;
    return row && course ? keptOf(row, course) : null;
  }

  async create(serverId: string, course: Course, by: string, now = Date.now()): Promise<Saved> {
    try {
      return await withTransaction(async (client) => {
        await client.query(LOCK, [serverId]);
        const { rows: [count] } = await client.query('SELECT count(*)::int AS n FROM game_courses WHERE "serverId" = $1', [serverId]);
        if (Number(count?.n) >= COURSES_MAX) return { ok: false, why: 'full' };
        const { rows: [row] } = await client.query(
          `INSERT INTO game_courses (_id, "serverId", name, holes, version, "updatedBy", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4::jsonb, 1, $5, $6, $6) RETURNING *`, [uuidv4(), serverId, course.name, JSON.stringify(course.holes), by, now]);
        return { ok: true, value: keptOf(row!, course) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'name_taken' };
      throw err;
    }
  }

  /** Made from version `from`; the course as it was is kept among its earlier versions. */
  async change(serverId: string, id: string, from: number, course: Course, by: string, now = Date.now()): Promise<Saved> {
    try {
      return await withTransaction(async (client) => {
        const { rows: [row] } = await client.query('SELECT * FROM game_courses WHERE _id = $1 AND "serverId" = $2 FOR UPDATE', [id, serverId]);
        if (!row) return { ok: false, why: 'not_found' };
        const before = read(row);
        // A row that no longer holds can only be written over: whatever is sent is checked anew.
        if (before && Number(row.version) !== from) return { ok: false, why: 'changed', value: keptOf(row, before) };
        if (before && before.name === course.name && JSON.stringify(before.holes) === JSON.stringify(course.holes)) return { ok: true, value: keptOf(row, before) };
        await client.query(
          `INSERT INTO game_course_versions ("courseId", version, name, holes, "savedBy", "savedAt") VALUES ($1, $2, $3, $4::jsonb, $5, $6)
           ON CONFLICT ("courseId", version) DO NOTHING`,
          [id, Number(row.version), row.name, JSON.stringify(row.holes), row.updatedBy ?? null, Number(row.updatedAt)]);
        const { rows: [next] } = await client.query(
          `UPDATE game_courses SET name = $3, holes = $4::jsonb, version = version + 1, "updatedBy" = $5, "updatedAt" = $6
           WHERE _id = $1 AND "serverId" = $2 RETURNING *`, [id, serverId, course.name, JSON.stringify(course.holes), by, now]);
        await client.query('DELETE FROM game_course_versions WHERE "courseId" = $1 AND version <= $2',
          [id, Number(next!.version) - 1 - COURSE_VERSIONS_KEPT]);
        return { ok: true, value: keptOf(next!, course) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'name_taken' };
      throw err;
    }
  }

  async remove(serverId: string, id: string): Promise<string | null> {
    const { rows: [row] } = await pool.query('DELETE FROM game_courses WHERE _id = $1 AND "serverId" = $2 RETURNING name', [id, serverId]);
    return row ? String(row.name) : null;
  }

  /** The earlier versions of a course, the newest first; one no longer readable is left out. */
  async versions(serverId: string, id: string): Promise<Array<{ version: number; name: string; holes: number; savedAt: number }> | null> {
    if (!await this.find(serverId, id)) return null;
    const { rows } = await pool.query(
      'SELECT version, name, holes, "savedAt" FROM game_course_versions WHERE "courseId" = $1 ORDER BY version DESC LIMIT $2',
      [id, COURSE_VERSIONS_KEPT]);
    return rows.flatMap((row: Row) => {
      const course = read(row);
      return course ? [{ version: Number(row.version), name: course.name, holes: course.holes.length, savedAt: Number(row.savedAt) }] : [];
    });
  }

  /** One earlier version, as it was; null when there is none or it no longer holds. */
  async version(serverId: string, id: string, version: number): Promise<(Course & { version: number; savedAt: number }) | null> {
    const { rows: [row] } = await pool.query(
      `SELECT v.name, v.holes, v."savedAt" FROM game_course_versions v JOIN game_courses c ON c._id = v."courseId"
       WHERE v."courseId" = $1 AND c."serverId" = $2 AND v.version = $3`, [id, serverId, version]);
    const course = row ? read(row) : null;
    return course ? { ...course, version, savedAt: Number(row!.savedAt) } : null;
  }
}

export const GameCourses = new GameCourseRepository();
export default GameCourses;
