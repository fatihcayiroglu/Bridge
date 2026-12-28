// server/db/repositories/WorldRoomRepository.ts — the room of a voice channel's world (migration 142). Raw parameterized
// SQL only. What is kept was checked by lib/social-world/room-decor.ts; what is read is checked again, so that a row
// changed by hand never reaches the world as it is.
import { pool } from '../postgres/pool';
import { PLAIN_ROOM, parseRoom, type Room } from '../../lib/social-world/room-decor';

export interface KeptRoom extends Room { version: number; updatedAt: number | null }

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
        `UPDATE world_rooms SET theme = $2, decor = $3::jsonb, version = version + 1, "updatedBy" = $4, "updatedAt" = $5
         WHERE "channelId" = $1 AND version = $6 RETURNING version`, [channelId, room.theme, decor, by, now, version]);
    return rows[0] ? Number(rows[0].version) : null;
  },
};
