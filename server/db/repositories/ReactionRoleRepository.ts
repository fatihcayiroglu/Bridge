// server/db/repositories/ReactionRoleRepository.ts
// Reaksiyon-rol eşleşmesi sorgularını tek noktada toplar.

import { v4 as uuidv4 } from 'uuid';
import db from '../loader';
import type { PoolClient } from 'pg';
import type { ReactionRole } from './types/entities';
import type { Reactions, Settled } from '../../lib/reactionRoles';
import { postgresPoolOrTestFallback } from './postgresInvariant';
import Members from './MemberRepository';
import { withTransaction } from '../postgres/transaction';

class ReactionRoleRepository {
  private createIfAbsentTail: Promise<void> = Promise.resolve();
  async findOne(query: Record<string, unknown>) { return db.reactionRoles.findOne(query); }
  async create(data: Record<string, unknown>) { return db.reactionRoles.insert(data); }
  async update(query: Record<string, unknown>, modifier: Record<string, unknown>) { return db.reactionRoles.update(query, modifier); }
  async findByServer(serverId: string) {
    return db.reactionRoles.find({ serverId });
  }

  async findByIdAndServer(id: string, serverId: string) {
    return db.reactionRoles.findOne({ _id: id, serverId });
  }

  async findByMessage(messageId: string): Promise<ReactionRole[]> {
    return await db.reactionRoles.find({ messageId }) as unknown as ReactionRole[];
  }

  /** The rules of the whole installation, newest first, with what a person needs to recognise them. */
  async findPage(search: string, limit: number, offset: number): Promise<{ rules: Array<ReactionRole & { serverName: string | null; roleName: string | null }>; total: number }> {
    const pool = postgresPoolOrTestFallback((db as unknown as { _pool?: import('pg').Pool })._pool, 'ReactionRoleRepository findPage');
    if (!pool) throw new Error('findPage needs PostgreSQL');
    const from = `FROM reaction_roles rr LEFT JOIN servers s ON s._id = rr."serverId" LEFT JOIN roles r ON r._id = rr."roleId"
      WHERE $1 = '' OR rr."serverId" = $1 OR rr."messageId" = $1 OR POSITION(LOWER($1) IN LOWER(s.name)) > 0`;
    const { rows } = await pool.query(
      `SELECT rr.*, s.name AS "serverName", r.name AS "roleName" ${from} ORDER BY rr."createdAt" DESC, rr._id LIMIT $2 OFFSET $3`, [search, limit, offset]);
    const total = Number((await pool.query<{ n: string }>(`SELECT COUNT(*) AS n ${from}`, [search])).rows[0]!.n);
    return { rules: rows, total };
  }

  async setExclusive(id: string, serverId: string, exclusive: boolean): Promise<boolean> {
    const pool = postgresPoolOrTestFallback((db as unknown as { _pool?: import('pg').Pool })._pool, 'ReactionRoleRepository setExclusive');
    if (pool) return (await pool.query('UPDATE reaction_roles SET exclusive = $3 WHERE _id = $1 AND "serverId" = $2', [id, serverId, exclusive])).rowCount === 1;
    if (!await this.findByIdAndServer(id, serverId)) return false;
    await db.reactionRoles.update({ _id: id }, { $set: { exclusive } });
    return true;
  }

  deleteByMessage(messageId: string) { return db.reactionRoles.remove({ messageId }); }

  countByServer(serverId: string): Promise<number> { return db.reactionRoles.count({ serverId }); }

  /**
   * Reads the reactions of the message and the person's roles under the lock of their membership, lets `decide` say what
   * follows, and writes it all or nothing. `record` writes the audit rows of the same transaction. Null: no such member or message.
   */
  async applyChoice(
    message: { _id: string; serverId: string }, userId: string,
    decide: (reactions: Reactions, roles: string[]) => Settled,
    record: (client: PoolClient | undefined, done: Settled) => Promise<unknown>,
  ): Promise<(Settled & { reactions: Reactions }) | null> {
    const pool = postgresPoolOrTestFallback((db as unknown as { _pool?: import('pg').Pool })._pool, 'ReactionRoleRepository applyChoice');
    if (!pool) {
      const [member, row] = await Promise.all([Members.findOne(userId, message.serverId), db.messages.findOne({ _id: message._id })]);
      if (!member || !row) return null;
      const reactions = structuredClone((typeof row.reactions === 'string' ? JSON.parse(row.reactions) : row.reactions ?? {}) as Reactions);
      const roles = Members.normalizeStoredRoles((member as { roles?: unknown }).roles);
      const done = decide(reactions, roles);
      if (done.add.length || done.remove.length) {
        await Members.setRoles(userId, message.serverId, [...roles.filter((id) => !done.remove.includes(id)), ...done.add]);
        await record(undefined, done);
      }
      for (const key of done.drop) {
        reactions[key] = reactions[key]!.filter((id) => id !== userId);
        if (!reactions[key]!.length) delete reactions[key];
      }
      if (done.drop.length) await db.messages.update({ _id: message._id }, { $set: { reactions: reactions as never } });
      return { ...done, reactions };
    }
    return withTransaction(async (client) => {
      const member = (await client.query<{ roles: unknown }>(
        'SELECT roles FROM members WHERE "userId" = $1 AND "serverId" = $2 AND banned = FALSE FOR UPDATE', [userId, message.serverId])).rows[0];
      if (!member) return null;
      const row = (await client.query<{ reactions: Reactions | null }>(
        'SELECT reactions FROM messages WHERE _id = $1 AND "deletedAt" IS NULL', [message._id])).rows[0];
      if (!row) return null;
      const done = decide(row.reactions ?? {}, Members.normalizeStoredRoles(member.roles));
      if (done.add.length || done.remove.length) {
        await client.query(
          `UPDATE members SET roles = (CASE WHEN jsonb_typeof(roles) = 'array' THEN roles ELSE '[]'::jsonb END - $3::text[]) || $4::jsonb
            WHERE "userId" = $1 AND "serverId" = $2`,
          [userId, message.serverId, done.remove, JSON.stringify(done.add)]);
      }
      let { reactions } = row;
      if (done.drop.length) {
        // Others react meanwhile: only this person is taken out, in the statement itself.
        reactions = (await client.query<{ reactions: Reactions }>(
          `UPDATE messages SET reactions = (
             SELECT COALESCE(jsonb_object_agg(key, left_over), '{}'::jsonb) FROM (
               SELECT key, CASE WHEN key = ANY($3::text[]) THEN value - $2::text ELSE value END AS left_over FROM jsonb_each(reactions)
             ) each WHERE jsonb_array_length(left_over) > 0)
           WHERE _id = $1 RETURNING reactions`, [message._id, userId, done.drop])).rows[0]!.reactions;
      }
      if (done.add.length || done.remove.length) await record(client, done);
      return { ...done, reactions: reactions ?? {} };
    });
  }

  async findDuplicate(messageId: string, emoji: string, roleId: string) {
    return db.reactionRoles.findOne({ messageId, emoji, roleId });
  }

  async insert(data: Record<string, unknown>) {
    return db.reactionRoles.insert({ _id: uuidv4(), createdAt: Date.now(), ...data });
  }

  async createIfAbsent(data: {
    serverId: string;
    channelId: string;
    messageId: string;
    emoji: string;
    roleId: string;
    createdBy: string;
    exclusive?: boolean;
    byPlatform?: boolean;
  }): Promise<{ created: boolean; rule: Record<string, unknown> }> {
    const { exclusive = false, byPlatform = false, ...named } = data;
    for (const [field, value] of Object.entries(named)) {
      if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} is required`);
    }
    const id = uuidv4();
    const createdAt = Date.now();
    const rawPool = (db as unknown as { _pool?: import('pg').Pool })._pool;
    const pool = postgresPoolOrTestFallback(rawPool?.query ? rawPool : null, 'ReactionRoleRepository createIfAbsent');
    if (pool) {
      const inserted = await pool.query<Record<string, unknown>>(
        `INSERT INTO reaction_roles
           (_id, "serverId", "channelId", "messageId", emoji, "roleId", "createdBy", "createdAt", exclusive, "byPlatform")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT ("messageId", emoji, "roleId") DO NOTHING
         RETURNING *`,
        [id, data.serverId, data.channelId, data.messageId, data.emoji, data.roleId, data.createdBy, createdAt, exclusive, byPlatform],
      );
      if (inserted.rows[0]) return { created: true, rule: inserted.rows[0] };
      const existing = await pool.query<Record<string, unknown>>(
        `SELECT * FROM reaction_roles
          WHERE "messageId"=$1 AND emoji=$2 AND "roleId"=$3
          LIMIT 1`,
        [data.messageId, data.emoji, data.roleId],
      );
      const rule = existing.rows[0];
      if (!rule) throw new Error('Reaction-role conflict winner could not be loaded');
      return { created: false, rule };
    }

    const previous = this.createIfAbsentTail;
    let release!: () => void;
    this.createIfAbsentTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const existing = await db.reactionRoles.findOne({
        messageId: data.messageId,
        emoji: data.emoji,
        roleId: data.roleId,
      });
      if (existing) return { created: false, rule: existing as unknown as Record<string, unknown> };
      const rule = await db.reactionRoles.insert({ _id: id, createdAt, ...named, exclusive, byPlatform });
      return { created: true, rule: rule as unknown as Record<string, unknown> };
    } finally {
      release();
    }
  }

  async delete(id: string) {
    return db.reactionRoles.remove({ _id: id });
  }
}

export default new ReactionRoleRepository();
