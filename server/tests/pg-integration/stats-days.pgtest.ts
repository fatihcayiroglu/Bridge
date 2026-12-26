import { randomUUID } from 'node:crypto';
import { Stats } from '../../db/repositories/StatsRepository';
import { pool } from '../../db/postgres/pool';

it('counts days and hours in the zone asked for, and rates only among people who are still members', async () => {
  const id = `pgt-stats-${randomUUID()}`;
  const [server, channel, stays, left] = [`${id}-s`, `${id}-c`, `${id}-stays`, `${id}-left`];
  const at = Date.UTC(2026, 7, 29, 22, 30); // 30 August, 01:30 in Istanbul: a Sunday there, still Saturday in UTC
  try {
    for (const one of [stays, left]) await pool.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, 'Fixture', 'x', 1)`, [one]);
    await pool.query(`INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, 'Target', $2, 1)`, [server, stays]);
    await pool.query(`INSERT INTO channels (_id, "serverId", name, "createdAt") VALUES ($1, $2, 'Open', 1)`, [channel, server]);
    await pool.query(`INSERT INTO members ("userId", "serverId", "joinedAt", banned) VALUES ($1, $2, $3, FALSE)`, [stays, server, at]);
    const now = Date.now();
    for (const [n, who, when] of [[1, stays, at], [2, stays, now], [3, left, now]] as const) {
      await pool.query(`INSERT INTO messages (_id, "serverId", "channelId", "userId", username, "displayName", content, "createdAt")
        VALUES ($1, $2, $3, $4, 'fixture', 'Fixture', 'hello', $5)`, [`${id}-m${n}`, server, channel, who, when]);
    }
    const first = async (zone: string) => (await Stats.getGrowthSeries(server, at, zone)).joinSeries;
    expect(await first('UTC')).toEqual([{ day: '2026-08-29', newMembers: 1 }]);
    expect(await first('Europe/Istanbul')).toEqual([{ day: '2026-08-30', newMembers: 1 }]);
    await pool.query(`DELETE FROM messages WHERE _id = $1`, [`${id}-m2`]);
    await pool.query(`DELETE FROM messages WHERE _id = $1`, [`${id}-m3`]);
    expect(await Stats.getActivityDistribution(server, at, 'Europe/Istanbul')).toEqual({ hours: [{ hour: 1, msgCount: 1 }], dows: [{ dow: 0, msgCount: 1 }] });
    expect(await Stats.getActivityDistribution(server, at)).toEqual({ hours: [{ hour: 22, msgCount: 1 }], dows: [{ dow: 6, msgCount: 1 }] });
    expect((await Stats.getCsvData(server, at, 'Asia/Tokyo')).msgRows).toEqual([{ day: '2026-08-30', msgCount: 1 }]);
    await pool.query(`INSERT INTO messages (_id, "serverId", "channelId", "userId", username, "displayName", content, "createdAt")
      VALUES ($1, $3, $4, $5, 'fixture', 'Fixture', 'hello', $7), ($2, $3, $4, $6, 'fixture', 'Fixture', 'hello', $7)`,
    [`${id}-m4`, `${id}-m5`, server, channel, stays, left, now]);
    expect(await Stats.getRetention(server)).toEqual({ dau: 1, wau: 1, mau: 1, memberTotal: 1 });
    // The code the route waits for to count in UTC instead.
    await expect(Stats.getActivityDistribution(server, at, 'Nowhere/Land')).rejects.toMatchObject({ code: '22023' });
  } finally {
    await pool.query('DELETE FROM messages WHERE "serverId" = $1', [server]);
    await pool.query('DELETE FROM channels WHERE "serverId" = $1', [server]);
    await pool.query('DELETE FROM members WHERE "serverId" = $1', [server]);
    await pool.query('DELETE FROM servers WHERE _id = $1', [server]);
    await pool.query('DELETE FROM users WHERE _id = ANY($1)', [[stays, left]]);
  }
});
