// server/db/repositories/WorldRoomRepository.ts — the room of a voice channel's world (migration 142). Raw parameterized
// SQL only. What is kept was checked by lib/social-world/room-decor.ts; what is read is checked again, so that a row
// changed by hand never reaches the world as it is.
import { pool } from '../postgres/pool';
import { PLAIN_ROOM, parseRoom, type Room } from '../../lib/social-world/room-decor';

export interface KeptRoom extends Room { version: number; updatedAt: number | null }
/** An earlier version: the room as it was before a change, and who had made it when. */
export interface EarlierRoom extends Room { version: number; savedAt: number }
/** How many earlier versions a channel keeps (migration 146). */
export const ROOM_VERSIONS_KEPT = 20;

export const WorldRooms = {
  /** The room of a channel; the plain square, at version 0, when none was made or a kept one no longer holds. */
  async of(channelId: string): Promise<KeptRoom> {
    const { rows } = await pool.query('SELECT theme, decor, version, "updatedAt" FROM world_rooms WHERE "channelId" = $1', [channelId]);
    const r = rows[0];
    if (!r) return { ...PLAIN_ROOM, items: [], version: 0, updatedAt: null };
    const room = parseRoom({ theme: r.theme, items: r.decor });
    if (typeof room === 'string') return { ...PLAIN_ROOM, items: [], version: Number(r.version), updatedAt: Number(r.updatedAt) };
    return { ...room, version: Number(r.version), updatedAt: Number(r.updatedAt) };
  },

  /** Keeps `room` when the kept one is still at `version` (0: none yet). Null when somebody changed it meanwhile. */
  async keep(channelId: string, room: Room, version: number, by: string, now = Date.now()): Promise<number | null> {
    const decor = JSON.stringify(room.items);
    const { rows } = version === 0
      ? await pool.query(
        `INSERT INTO world_rooms ("channelId", theme, decor, version, "updatedBy", "updatedAt") VALUES ($1, $2, $3::jsonb, 1, $4, $5)
         ON CONFLICT ("channelId") DO NOTHING RETURNING version`, [channelId, room.theme, decor, by, now])
      : await pool.query(
        // The room as it was goes to its earlier versions in the same statement, only when the change is made.
        `WITH before AS (
           SELECT "channelId", version, theme, decor, "updatedBy", "updatedAt" FROM world_rooms WHERE "channelId" = $1 AND version = $6
         ), changed AS (
           UPDATE world_rooms SET theme = $2, decor = $3::jsonb, version = version + 1, "updatedBy" = $4, "updatedAt" = $5
           WHERE "channelId" = $1 AND version = $6 RETURNING version
         ), kept AS (
           INSERT INTO world_room_versions ("channelId", version, theme, decor, "savedBy", "savedAt")
           SELECT b."channelId", b.version, b.theme, b.decor, b."updatedBy", b."updatedAt" FROM before b WHERE EXISTS (SELECT 1 FROM changed)
           ON CONFLICT ("channelId", version) DO NOTHING
         )
         SELECT version FROM changed`, [channelId, room.theme, decor, by, now, version]);
    if (!rows[0]) return null;
    const kept = Number(rows[0].version);
    await pool.query('DELETE FROM world_room_versions WHERE "channelId" = $1 AND version <= $2', [channelId, kept - 1 - ROOM_VERSIONS_KEPT]);
    return kept;
  },

  /** The earlier versions of a channel's room, the newest first; one no longer readable is left out. */
  async versions(channelId: string): Promise<Array<{ version: number; theme: Room['theme']; items: number; savedAt: number }>> {
    const { rows } = await pool.query(
      'SELECT version, theme, decor, "savedAt" FROM world_room_versions WHERE "channelId" = $1 ORDER BY version DESC LIMIT $2',
      [channelId, ROOM_VERSIONS_KEPT]);
    const out: Array<{ version: number; theme: Room['theme']; items: number; savedAt: number }> = [];
    for (const r of rows) {
      const room = parseRoom({ theme: r.theme, items: r.decor });
      if (typeof room !== 'string') out.push({ version: Number(r.version), theme: room.theme, items: room.items.length, savedAt: Number(r.savedAt) });
    }
    return out;
  },

  /** One earlier version, as it was; null when there is none or it no longer holds. */
  async version(channelId: string, version: number): Promise<EarlierRoom | null> {
    const { rows } = await pool.query(
      'SELECT theme, decor, "savedAt" FROM world_room_versions WHERE "channelId" = $1 AND version = $2', [channelId, version]);
    const r = rows[0];
    if (!r) return null;
    const room = parseRoom({ theme: r.theme, items: r.decor });
    return typeof room === 'string' ? null : { ...room, version, savedAt: Number(r.savedAt) };
  },
};
