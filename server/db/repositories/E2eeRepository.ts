// server/db/repositories/E2eeRepository.ts
// Devices, key packages and the ordered log of end-to-end encrypted conversations (migration 109).
// Everything stored here is public or ciphertext.

import type { PoolClient } from 'pg';
import { withTransaction } from '../postgres/transaction';
import { pool } from '../postgres/pool';
import db from '../loader';

export interface E2eeDevice { id: string; userId: string; client: string | null; createdAt: number }
/** `since` is where the present group began: what came before belongs to one that was given up. */
export interface E2eeState { group: string; epoch: number; head: number; since: number }
export interface E2eeLine {
  position: number; senderUser: string | null; senderDevice: string; change: boolean; bytes: string; at: number;
}
export interface E2eeInvitation { conversationId: string; position: number; bytes: string; at: number }
export interface E2eeAppend {
  conversationId: string; group: string; epoch: number; messageId: string; bytes: string;
  senderUser: string; senderDevice: string;
  /** Set for a change of the members: the invitation and the devices it is for. */
  change: { welcome: string | null; devices: string[]; replaces: string | null } | null;
}
export type E2eeAppended =
  | { status: 'ok'; position: number; duplicate: boolean }
  | { status: 'stale'; state: E2eeState | null };

/** A session is open while its family has a refresh token that can be used (AuthRepository.sessionIsOpen). */
const OPEN = `EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.family = d."sessionId" AND r."userId" = d."userId"
  AND r.used = FALSE AND r."expiresAt" > $2)`;

interface StateRow { mlsGroup: string; epoch: string | number; head: string | number; since: string | number }
const stateOf = (row: StateRow): E2eeState => ({
  group: row.mlsGroup, epoch: Number(row.epoch), head: Number(row.head), since: Number(row.since),
});

/** Thrown where something readable was about to be written into an encrypted conversation. */
export class EncryptedConversationError extends Error {
  readonly status = 409;
  readonly code = 'ENCRYPTED_CONVERSATION';
  constructor() { super('This conversation is end-to-end encrypted'); }
}

export type E2eeFileKept = 'ok' | 'plain' | 'full';

class E2eeRepository {
  /**
   * Bind a device to the session it runs in. False when the id belongs to somebody else. A client signs in anew
   * at every start, so the last session of the account that asks has the device, and the one before has it no more.
   * That gives nobody the keys of the device: those never leave it, and the others compare them, not this id.
   */
  async registerDevice(input: {
    id: string; userId: string; sessionId: string; client: string | null; packages: string[]; lastResort: string | null;
    maxPackages: number;
  }): Promise<boolean> {
    return withTransaction(async (client) => {
      const now = Date.now();
      // Two requests for one id at once: the second waits here and then finds the row of the first.
      const written = await client.query(
        `INSERT INTO e2ee_devices (_id, "userId", "sessionId", client, "createdAt") VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (_id) DO UPDATE SET "sessionId" = $3, client = $4 WHERE e2ee_devices."userId" = $2`,
        [input.id, input.userId, input.sessionId, input.client, now],
      );
      if (!written.rowCount) return false;
      if (input.lastResort) {
        await client.query('DELETE FROM e2ee_key_packages WHERE "deviceId" = $1 AND "lastResort"', [input.id]);
        await client.query('INSERT INTO e2ee_key_packages ("deviceId", package, "lastResort") VALUES ($1, $2, TRUE)',
          [input.id, input.lastResort]);
      }
      if (input.packages.length) {
        await client.query(
          `INSERT INTO e2ee_key_packages ("deviceId", package) SELECT $1, unnest($2::text[])`, [input.id, input.packages]);
        // The oldest go first once there are too many: their keys may have expired.
        await client.query(
          `DELETE FROM e2ee_key_packages WHERE "deviceId" = $1 AND NOT "lastResort" AND id NOT IN (
             SELECT id FROM e2ee_key_packages WHERE "deviceId" = $1 AND NOT "lastResort" ORDER BY id DESC LIMIT $2)`,
          [input.id, input.maxPackages]);
      }
      return true;
    });
  }

  async countPackages(deviceId: string): Promise<number> {
    const { rows } = await pool.query<{ n: string }>(
      'SELECT count(*) AS n FROM e2ee_key_packages WHERE "deviceId" = $1 AND NOT "lastResort"', [deviceId]);
    return Number(rows[0]?.n ?? 0);
  }

  async isDeviceOf(deviceId: string, userId: string, sessionId: string): Promise<boolean> {
    const { rows } = await pool.query(
      'SELECT 1 FROM e2ee_devices WHERE _id = $1 AND "userId" = $2 AND "sessionId" = $3', [deviceId, userId, sessionId]);
    return rows.length === 1;
  }

  /** The devices of these people whose session is open. */
  async listDevices(userIds: string[]): Promise<E2eeDevice[]> {
    const { rows } = await pool.query<{ _id: string; userId: string; client: string | null; createdAt: string }>(
      `SELECT d._id, d."userId", d.client, d."createdAt" FROM e2ee_devices d
       WHERE d."userId" = ANY($1::text[]) AND ${OPEN} ORDER BY d."createdAt", d._id`, [userIds, Date.now()]);
    return rows.map((row) => ({ id: row._id, userId: row.userId, client: row.client, createdAt: Number(row.createdAt) }));
  }

  /** One key package of each device, used up by being handed out; the last resort stays. */
  async takePackages(deviceIds: string[]): Promise<Array<{ deviceId: string; package: string }>> {
    return withTransaction(async (client) => {
      const taken: Array<{ deviceId: string; package: string }> = [];
      for (const deviceId of [...deviceIds].sort()) {
        const once = await client.query<{ package: string }>(
          `DELETE FROM e2ee_key_packages WHERE id = (
             SELECT id FROM e2ee_key_packages WHERE "deviceId" = $1 AND NOT "lastResort"
             ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING package`, [deviceId]);
        const found = once.rows[0] ?? (await client.query<{ package: string }>(
          'SELECT package FROM e2ee_key_packages WHERE "deviceId" = $1 AND "lastResort"', [deviceId])).rows[0];
        if (found) taken.push({ deviceId, package: found.package });
      }
      return taken;
    });
  }

  async findState(conversationId: string): Promise<E2eeState | null> {
    const row = await db.e2eeConversations.findOne({ _id: conversationId });
    return row ? stateOf(row) : null;
  }

  /**
   * Put one message at the end, if it was made for the present epoch. A change of the members begins the next
   * one, so of two made at once the second is told that it is stale. The same message again gets its old place.
   */
  async append(input: E2eeAppend): Promise<E2eeAppended> {
    return withTransaction(async (client) => {
      const begins = Boolean(input.change) && input.epoch === 0;
      if (begins) {
        await client.query(
          `INSERT INTO e2ee_conversations (_id, "mlsGroup", epoch, head, since, "createdAt") VALUES ($1, $2, 0, 0, 1, $3)
           ON CONFLICT (_id) DO NOTHING`, [input.conversationId, input.group, Date.now()]);
      }
      const { rows } = await client.query<StateRow>(
        'SELECT "mlsGroup", epoch, head, since FROM e2ee_conversations WHERE _id = $1 FOR UPDATE', [input.conversationId]);
      if (!rows[0]) return { status: 'stale', state: null };
      const state = stateOf(rows[0]);
      const before = await client.query<{ position: string }>(
        `SELECT position FROM e2ee_log WHERE "conversationId" = $1 AND "senderDevice" = $2 AND "messageId" = $3`,
        [input.conversationId, input.senderDevice, input.messageId]);
      if (before.rows[0]) return { status: 'ok', position: Number(before.rows[0].position), duplicate: true };
      // Beginning anew names the group it gives up, so that it cannot happen by accident or twice.
      const anew = begins && state.group !== input.group && input.change?.replaces === state.group;
      if (!anew && (state.group !== input.group || state.epoch !== input.epoch)) return { status: 'stale', state };
      return { status: 'ok', position: await this.write(client, input, state, anew), duplicate: false };
    });
  }

  private async write(client: PoolClient, input: E2eeAppend, state: E2eeState, anew: boolean): Promise<number> {
    const now = Date.now();
    const position = state.head + 1;
    await client.query(
      `INSERT INTO e2ee_log ("conversationId", position, "senderUser", "senderDevice", "messageId", change, bytes, "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [input.conversationId, position, input.senderUser, input.senderDevice, input.messageId, Boolean(input.change),
        input.bytes, now]);
    const epoch = input.change ? input.epoch + 1 : input.epoch;
    await client.query('UPDATE e2ee_conversations SET head = $2, epoch = $3, "mlsGroup" = $4, since = $5 WHERE _id = $1',
      [input.conversationId, position, epoch, input.group, anew ? position : state.since]);
    if (anew) await client.query('DELETE FROM e2ee_welcomes WHERE "conversationId" = $1', [input.conversationId]);
    if (input.change?.welcome && input.change.devices.length) {
      await client.query(
        `INSERT INTO e2ee_welcomes ("conversationId", "deviceId", position, bytes, "createdAt")
         SELECT $1, unnest($2::text[]), $3, $4, $5
         ON CONFLICT ("conversationId", "deviceId") DO UPDATE SET position = $3, bytes = $4, "createdAt" = $5`,
        [input.conversationId, input.change.devices, position, input.change.welcome, now]);
    }
    return position;
  }

  async listLog(conversationId: string, after: number, limit: number): Promise<E2eeLine[]> {
    const { rows } = await pool.query<{
      position: string; senderUser: string | null; senderDevice: string; change: boolean; bytes: string; createdAt: string;
    }>(
      `SELECT position, "senderUser", "senderDevice", change, bytes, "createdAt" FROM e2ee_log
       WHERE "conversationId" = $1 AND position > $2 ORDER BY position LIMIT $3`, [conversationId, after, limit]);
    return rows.map((row) => ({
      position: Number(row.position), senderUser: row.senderUser, senderDevice: row.senderDevice,
      change: row.change, bytes: row.bytes, at: Number(row.createdAt),
    }));
  }

  async listInvitations(deviceId: string): Promise<E2eeInvitation[]> {
    const { rows } = await pool.query<{ conversationId: string; position: string; bytes: string; createdAt: string }>(
      `SELECT "conversationId", position, bytes, "createdAt" FROM e2ee_welcomes WHERE "deviceId" = $1
       ORDER BY "createdAt" LIMIT 200`, [deviceId]);
    return rows.map((row) => ({
      conversationId: row.conversationId, position: Number(row.position), bytes: row.bytes, at: Number(row.createdAt),
    }));
  }

  async removeInvitation(deviceId: string, conversationId: string): Promise<void> {
    await pool.query('DELETE FROM e2ee_welcomes WHERE "deviceId" = $1 AND "conversationId" = $2', [deviceId, conversationId]);
  }

  /** Keep a sealed file. Only for a conversation that is encrypted, and no more of one person than `quota` bytes. */
  async keepFile(input: {
    id: string; conversationId: string; userId: string; bytes: Buffer; quota: number;
  }): Promise<E2eeFileKept> {
    return withTransaction(async (client) => {
      // Two files of one person at once: the second counts the first.
      await client.query('SELECT 1 FROM users WHERE _id = $1 FOR UPDATE', [input.userId]);
      const room = await client.query('SELECT 1 FROM e2ee_conversations WHERE _id = $1', [input.conversationId]);
      if (!room.rowCount) return 'plain';
      const { rows } = await client.query<{ n: string }>(
        'SELECT coalesce(sum(octet_length(bytes)), 0) AS n FROM e2ee_files WHERE "senderUser" = $1', [input.userId]);
      if (Number(rows[0]?.n ?? 0) + input.bytes.length > input.quota) return 'full';
      await client.query(
        `INSERT INTO e2ee_files (_id, "conversationId", "senderUser", bytes, "createdAt")
         VALUES ($1, $2, $3, $4, $5)`,
        [input.id, input.conversationId, input.userId, input.bytes, Date.now()]);
      return 'ok';
    });
  }

  async findFile(id: string, conversationId: string): Promise<Buffer | null> {
    const { rows } = await pool.query<{ bytes: Buffer }>(
      'SELECT bytes FROM e2ee_files WHERE _id = $1 AND "conversationId" = $2', [id, conversationId]);
    return rows[0]?.bytes ?? null;
  }

  /** A person takes back a file of their own. */
  async removeFile(id: string, conversationId: string, userId: string): Promise<void> {
    await pool.query('DELETE FROM e2ee_files WHERE _id = $1 AND "conversationId" = $2 AND "senderUser" = $3',
      [id, conversationId, userId]);
  }

  /** Messages of others after `readAt`. Changes of the members are not something to read. */
  async countUnread(conversationId: string, userId: string, readAt = 0): Promise<number> {
    return db.e2eeLog.count({
      conversationId, change: false, senderUser: { $ne: userId }, createdAt: { $gt: readAt },
    });
  }

  /** What nobody will ask for any more: old messages and files, and devices whose session ended long ago. */
  async removeBefore(time: number): Promise<void> {
    await pool.query('DELETE FROM e2ee_log WHERE "createdAt" < $1', [time]);
    await pool.query('DELETE FROM e2ee_files WHERE "createdAt" < $1', [time]);
    await pool.query('DELETE FROM e2ee_welcomes WHERE "createdAt" < $1', [time]);
    await pool.query(
      `DELETE FROM e2ee_devices d WHERE d."createdAt" < $1 AND NOT EXISTS (
         SELECT 1 FROM refresh_tokens r WHERE r.family = d."sessionId")`, [time]);
  }
}

export default new E2eeRepository();
