import { randomUUID } from 'node:crypto';
import { Stats } from '../../db/repositories/StatsRepository';
import { pool } from '../../db/postgres/pool';

it('counts distinct participants in unrestricted channels only, without crossing tenant or week boundaries', async () => {
  const prefix = `pgt-participation-${randomUUID()}`;
  const owner = `${prefix}-owner`;
  const target = `${prefix}-discoverable`;
  const other = `${prefix}-other`;
  const memberIds = Array.from({ length: 8 }, (_, i) => `${prefix}-member-${i}`);
  const channels = { open: `${prefix}-open`, restricted: `${prefix}-restricted`, mod: `${prefix}-mod`, other: `${prefix}-other-ch` };
  const start = Date.UTC(2026, 10, 16);
  const day = 86_400_000;
  const now = start + 8 * day;
  let number = 0;
  const message = (serverId: string, channelId: string, actor: string, at: number) => pool.query(
    `INSERT INTO messages (_id, "serverId", "channelId", "userId", username, "displayName", content, "createdAt")
     VALUES ($1, $2, $3, $4, 'fixture', 'Fixture', 'hello', $5)`,
    [`${prefix}-msg-${++number}`, serverId, channelId, actor, at],
  );

  try {
    for (const id of [owner, ...memberIds]) {
      await pool.query(`INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, 'Fixture', 'x', 1)`, [id]);
    }
    await pool.query(`INSERT INTO servers (_id, name, "ownerId", discoverable, "createdAt")
      VALUES ($1, 'Target', $3, TRUE, 1), ($2, 'Other', $3, FALSE, 1)`, [target, other, owner]);
    await pool.query(`INSERT INTO channels (_id, "serverId", name, "modOnly", "createdAt")
      VALUES ($1, $5, 'Open', FALSE, 1), ($2, $5, 'Restricted', FALSE, 1),
             ($3, $5, 'Mod', TRUE, 1), ($4, $6, 'Other', FALSE, 1)`, [...Object.values(channels), target, other]);
    await pool.query(`INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", allow, deny)
      VALUES ($1, $2, '__everyone__', 'everyone', 0, 1)`, [`${prefix}-override`, channels.restricted]);
    for (const [i, id] of memberIds.entries()) {
      await pool.query(`INSERT INTO members ("userId", "serverId", "joinedAt", banned) VALUES ($1, $2, 1, $3), ($1, $4, 1, FALSE)`,
        [id, target, i >= 7, other]);
      await message(target, channels.open, id, start + day);
      await message(target, channels.open, id, start + 7 * day);
      await message(other, channels.other, id, start);
      await message(target, channels.restricted, id, start);
      await message(target, channels.mod, id, start);
      if (i < 4) await message(target, channels.open, id, start);
    }
    await message(target, channels.open, memberIds[0]!, start);
    await message(target, channels.open, owner, start); // the server owner has no member row
    await message(target, channels.open, memberIds[7]!, start); // banned member

    const result = await Stats.getCommunityParticipation(target, now);
    expect(result).toHaveLength(7);
    expect(result[0]).toEqual({ day: '2026-11-16', minimumPeople: null });
    expect(result[1]).toEqual({ day: '2026-11-17', minimumPeople: 5 });
    expect(result.at(-1)).toEqual({ day: '2026-11-22', minimumPeople: null });
    expect(await Stats.getCommunityParticipation(other, now)).toEqual(result.map(row => ({ ...row, minimumPeople: null })));
  } finally {
    await pool.query('DELETE FROM messages WHERE "serverId" IN ($1, $2)', [target, other]);
    await pool.query('DELETE FROM channel_overrides WHERE "channelId" = $1', [channels.restricted]);
    await pool.query('DELETE FROM channels WHERE "serverId" IN ($1, $2)', [target, other]);
    await pool.query('DELETE FROM members WHERE "serverId" IN ($1, $2)', [target, other]);
    await pool.query('DELETE FROM servers WHERE _id IN ($1, $2)', [target, other]);
    await pool.query('DELETE FROM users WHERE _id = ANY($1)', [[owner, ...memberIds]]);
  }
});
