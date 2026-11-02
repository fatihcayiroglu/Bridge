// server/db/repositories/ThreadRepository.ts
// Thread ve thread mesajı sorgularını tek noktada toplar.

import { v4 as uuidv4 } from 'uuid';
import db from '../loader';
import { postgresPoolOrTestFallback } from './postgresInvariant';
import { classifyChannelExpiryWithTombstone } from '../../lib/channelExpiry';
import { CHANNEL_WRITE_FENCE_MESSAGE, CHANNEL_WRITE_FENCE_SQLSTATE } from '../../lib/channelWriteFenceError';
import type { ThreadMessage } from './types/entities';

export class ThreadLockedError extends Error {
  constructor() { super('Thread is locked'); }
}

class ThreadRepository {
  private parentCreateTail: Promise<void> = Promise.resolve();
  private replyWriteTail: Promise<void> = Promise.resolve();

  // ── Threads ────────────────────────────────────────────────

  async findById(id: string) {
    return db.threads.findOne({ _id: id });
  }

  async findByParentMessage(parentMessageId: string) {
    return db.threads.findOne({ parentMessageId });
  }

  async findByChannel(channelId: string) {
    return db.threads.find({ channelId });
  }

  async insert(data: Record<string, unknown>) {
    return db.threads.insert({ _id: uuidv4(), createdAt: Date.now(), messageCount: 0, ...data });
  }

  /** Persist forum metadata and its optional first post as one unit. SQL
   * fences still admit each INSERT; this is not a durable-COMMIT deadline. */
  async createForumAtomic(data: Record<string, unknown>, firstPost: Record<string, unknown> | null): Promise<Record<string, unknown>> {
    const channelId = typeof data.channelId === 'string' ? data.channelId.trim() : '';
    const serverId = typeof data.serverId === 'string' ? data.serverId.trim() : '';
    const createdBy = typeof data.createdBy === 'string' ? data.createdBy.trim() : '';
    const name = typeof data.name === 'string' ? data.name : '';
    const createdAt = Number(data.createdAt ?? Date.now());
    const tags: unknown = typeof data.tags === 'string' ? JSON.parse(data.tags) : (data.tags ?? []);
    if (!channelId || !serverId || !createdBy || !name.trim() || name.length > 100 ||
        !Number.isSafeInteger(createdAt) || createdAt < 0 || data.parentMessageId != null ||
        !Array.isArray(tags) || tags.some(tag => typeof tag !== 'string')) {
      throw new TypeError('invalid forum thread fields');
    }
    if (firstPost && (typeof firstPost.content !== 'string' || !firstPost.content.trim() ||
        firstPost.content.length > 2000 || typeof firstPost.username !== 'string' || !firstPost.username)) {
      throw new TypeError('invalid forum first message fields');
    }
    const thread = { _id: uuidv4(), channelId, serverId, parentMessageId: null,
      name, createdBy, createdAt, lastMessageAt: createdAt, messageCount: firstPost ? 1 : 0,
      firstMessage: typeof data.firstMessage === 'string' ? data.firstMessage : '',
      tags: typeof data.tags === 'string' ? data.tags : tags, participantCount: 1, pinned: false, locked: false };
    const message = firstPost ? { _id: uuidv4(), threadId: thread._id, channelId, serverId,
      userId: createdBy, username: firstPost.username,
      displayName: typeof firstPost.displayName === 'string' ? firstPost.displayName : firstPost.username,
      avatarColor: typeof firstPost.avatarColor === 'string' ? firstPost.avatarColor : '#2d9cdb',
      content: String(firstPost.content).trim(), type: 'normal', reactions: {}, createdAt } : null;
    const pool = postgresPoolOrTestFallback(db._pool, 'atomic forum creation');
    const refuse = () => Object.assign(new Error(CHANNEL_WRITE_FENCE_MESSAGE), { code: CHANNEL_WRITE_FENCE_SQLSTATE });
    if (!pool) {
      // Test adapter only: compensate our own new rows. This is not claimed
      // as PostgreSQL transaction/concurrency evidence or a production store.
      const requireLiveForum = async () => {
        const channel = await db.channels.findOne({ _id: channelId, serverId });
        if (!channel || channel.type !== 'forum' || !classifyChannelExpiryWithTombstone(channel, null, Date.now()).accessible) throw refuse();
      };
      await requireLiveForum();
      await this.insert(thread);
      try {
        if (message) { await requireLiveForum(); await this.insertMessage(message); }
        return thread;
      } catch (error) {
        await db.threadMessages.remove({ threadId: thread._id });
        await db.threads.remove({ _id: thread._id });
        throw error;
      }
    }
    const client = await pool.connect();
    let discard: Error | undefined;
    try {
      await client.query('BEGIN');
      // Follow the existing channel-before-thread lock order. Keep lifecycle
      // changes blocked until both INSERTs commit or roll back together.
      const channel = await client.query('SELECT _id FROM public.channels WHERE _id=$1 AND "serverId"=$2 AND type=$3 FOR SHARE', [channelId, serverId, 'forum']);
      if (!channel.rows.length) throw refuse();
      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO public.threads (_id,"channelId","serverId","parentMessageId",name,"createdBy","createdAt","lastMessageAt","messageCount","firstMessage",tags,"participantCount",pinned,locked)
         VALUES ($1,$2,$3,NULL,$4,$5,$6,$6,$7,$8,$9::jsonb,1,FALSE,FALSE) RETURNING *`,
        [thread._id, channelId, serverId, name, createdBy, createdAt, thread.messageCount, thread.firstMessage, JSON.stringify(tags)],
      );
      const persisted = inserted.rows[0];
      if (!persisted) throw new Error('Forum insert returned no persisted row');
      if (message) await client.query(
        `INSERT INTO public.thread_messages (_id,"threadId","channelId","serverId","userId",username,"displayName","avatarColor",content,type,reactions,"createdAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'normal','{}'::jsonb,$10)`,
        [message._id, thread._id, channelId, serverId, createdBy, message.username, message.displayName, message.avatarColor, message.content, createdAt],
      );
      await client.query('COMMIT');
      return persisted;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { discard = rollbackError as Error; }
      throw error;
    } finally { client.release(discard); }
  }

  /**
   * Create the single thread for a parent message and tag the parent in the
   * same PostgreSQL transaction. Locking the parent row serializes concurrent
   * creates without requiring callers to rely on a racy find-then-insert.
   */
  async createForParentAtomic(data: Record<string, unknown>): Promise<{ thread: Record<string, unknown>; created: boolean }> {
    const parentMessageId = typeof data.parentMessageId === 'string' ? data.parentMessageId.trim() : '';
    const channelId = typeof data.channelId === 'string' ? data.channelId.trim() : '';
    const serverId = typeof data.serverId === 'string' ? data.serverId.trim() : '';
    if (!parentMessageId || !channelId || !serverId) throw new TypeError('invalid parent thread scope');

    const pool = postgresPoolOrTestFallback(
      (db as unknown as { _pool?: import('pg').Pool })._pool,
      'atomic thread creation',
    );
    if (!pool?.connect) {
      let release!: () => void;
      const previous = this.parentCreateTail;
      this.parentCreateTail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        // Keep the compatibility path faithful to the PostgreSQL transaction:
        // a thread may only be created while its parent still exists in the
        // requested channel/server scope. Without this check, local/test
        // runtimes could durably create an orphan that production rejects.
        const parent = await db.messages.findOne({ _id: parentMessageId, channelId, serverId });
        if (!parent) throw new Error('Parent message disappeared or changed scope');
        const existing = await db.threads.findOne({ parentMessageId });
        if (existing) return { thread: existing as unknown as Record<string, unknown>, created: false };
        const thread = await this.insert(data) as unknown as Record<string, unknown>;
        const threadId = typeof thread._id === 'string' ? thread._id : '';
        if (!threadId) throw new TypeError('thread insert returned no id');
        try {
          const tagged = await db.messages.update(
            { _id: parentMessageId, channelId, serverId },
            { $set: { threadId } },
          );
          if (tagged.updated !== 1) throw new Error('Parent message disappeared or changed scope');
        } catch (err) {
          // The in-memory adapter has no transaction engine. Compensate the
          // just-created row so callers still observe all-or-nothing creation.
          await db.threads.remove({ _id: threadId }).catch(() => undefined);
          throw err;
        }
        return { thread, created: true };
      } finally {
        release();
      }
    }

    const client = await pool.connect();
    let discard: Error | undefined;
    try {
      await client.query('BEGIN');
      // Match the INSERT fence/lifecycle lock order before taking the parent
      // message lock; parent-first would invert channel deletion's ordering.
      await client.query('SELECT _id FROM channels WHERE _id=$1 FOR SHARE', [channelId]);
      const locked = await client.query<Record<string, unknown>>(
        'SELECT _id,"channelId","serverId" FROM messages WHERE _id=$1 AND "channelId"=$2 AND "serverId"=$3 FOR UPDATE',
        [parentMessageId, channelId, serverId],
      );
      if (!locked.rows[0]) {
        throw new Error('Parent message disappeared or changed scope');
      }
      const existing = await client.query<Record<string, unknown>>(
        'SELECT * FROM threads WHERE "parentMessageId"=$1 ORDER BY "createdAt" ASC LIMIT 1',
        [parentMessageId],
      );
      if (existing.rows[0]) {
        await client.query('COMMIT');
        return { thread: existing.rows[0], created: false };
      }

      const thread = {
        _id: uuidv4(),
        channelId,
        serverId,
        parentMessageId,
        name: typeof data.name === 'string' ? data.name : '',
        createdBy: String(data.createdBy ?? ''),
        createdAt: Number(data.createdAt ?? Date.now()),
        lastMessageAt: Number(data.lastMessageAt ?? Date.now()),
        messageCount: 0,
        firstMessage: typeof data.firstMessage === 'string' ? data.firstMessage : '',
        tags: Array.isArray(data.tags) ? data.tags : [],
        participantCount: 1,
        pinned: false,
        locked: false,
      };
      if (!thread.createdBy || !Number.isSafeInteger(thread.createdAt) || !Number.isSafeInteger(thread.lastMessageAt)) {
        throw new TypeError('invalid parent thread fields');
      }
      await client.query(
        `INSERT INTO threads (_id,"channelId","serverId","parentMessageId",name,"createdBy","createdAt","lastMessageAt","messageCount","firstMessage",tags,"participantCount",pinned,locked)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0,$9,$10::jsonb,1,FALSE,FALSE)`,
        [thread._id, channelId, serverId, parentMessageId, thread.name, thread.createdBy,
          thread.createdAt, thread.lastMessageAt, thread.firstMessage, JSON.stringify(thread.tags)],
      );
      await client.query(
        'UPDATE messages SET "threadId"=$2 WHERE _id=$1 AND "channelId"=$3 AND "serverId"=$4',
        [parentMessageId, thread._id, channelId, serverId],
      );
      await client.query('COMMIT');
      return { thread, created: true };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { discard = rollbackError as Error; }
      throw err;
    } finally {
      client.release(discard);
    }
  }

  async update(id: string, fields: Record<string, unknown>) {
    return db.threads.update({ _id: id }, { $set: fields });
  }

  async delete(id: string) {
    return db.threads.remove({ _id: id });
  }

  async setPinned(id: string, pinned: boolean) {
    return this.update(id, { pinned: pinned ? 1 : 0 });
  }

  async setLocked(id: string, locked: boolean) {
    return this.update(id, { locked: locked ? 1 : 0 });
  }

  // ── Thread Messages ────────────────────────────────────────

  async findMessages(threadId: string, { limit = 50, before }: { limit?: number; before?: number } = {}) {
    const query: Record<string, unknown> = { threadId };
    if (before) query.createdAt = { $lt: before };
    return db.threadMessages.find(query).sort({ createdAt: -1 }).limit(Math.min(limit, 100));
  }

  async insertMessage(data: Record<string, unknown>) {
    return db.threadMessages.insert({ _id: uuidv4(), createdAt: Date.now(), ...data });
  }

  async findMessageByClientNonce(threadId: string, userId: string, clientNonce: string) {
    if (!threadId || !userId || !clientNonce) return null;
    return db.threadMessages.findOne({ threadId, userId, clientNonce });
  }

  async insertMessageIdempotent(data: Record<string, unknown>) {
    const threadId = String(data.threadId ?? '');
    const userId = String(data.userId ?? '');
    const clientNonce = typeof data.clientNonce === 'string' ? data.clientNonce : '';
    if (!clientNonce) return { message: await this.insertMessage(data), created: true };

    const existing = await this.findMessageByClientNonce(threadId, userId, clientNonce);
    if (existing) return { message: existing, created: false };
    try {
      return { message: await this.insertMessage(data), created: true };
    } catch (error) {
      const code = String((error as { code?: unknown })?.code ?? '');
      const text = String((error as Error)?.message ?? '');
      if (code !== '23505' && !/duplicate|unique/i.test(text)) throw error;
      const raced = await this.findMessageByClientNonce(threadId, userId, clientNonce);
      if (!raced) throw error;
      return { message: raced, created: false };
    }
  }

  /** HTTP reply write boundary. The message and both counters commit together;
   * nonce replay returns the canonical row without a second counter update. */
  async appendReplyAtomic(data: Record<string, unknown>): Promise<{ message: ThreadMessage; created: boolean }> {
    const id = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 256 ? value.trim() : '';
    const threadId = id(data.threadId), channelId = id(data.channelId), serverId = id(data.serverId), userId = id(data.userId);
    const clientNonce = data.clientNonce == null ? null : data.clientNonce;
    const createdAt = Number(data.createdAt ?? Date.now());
    if (!threadId || !channelId || !serverId || !userId || typeof data.content !== 'string' ||
        !data.content.trim() || data.content.length > 2000 || !Number.isSafeInteger(createdAt) || createdAt < 0 ||
        (clientNonce !== null && (typeof clientNonce !== 'string' || clientNonce.length < 8 || clientNonce.length > 128))) {
      throw new TypeError('invalid atomic thread reply fields');
    }
    const message = { _id: uuidv4(), threadId, channelId, serverId, userId, clientNonce,
      username: typeof data.username === 'string' ? data.username : userId,
      displayName: typeof data.displayName === 'string' ? data.displayName : userId,
      avatarColor: typeof data.avatarColor === 'string' ? data.avatarColor : '#2d9cdb',
      content: data.content.trim(), createdAt, type: 'normal', reactions: {} };
    const refuse = () => Object.assign(new Error(CHANNEL_WRITE_FENCE_MESSAGE), { code: CHANNEL_WRITE_FENCE_SQLSTATE });
    const pool = postgresPoolOrTestFallback(db._pool, 'atomic thread reply');
    if (!pool) {
      // Test-only serialized compensation. Actual atomicity/locking requires PG.
      let release!: () => void; const previous = this.replyWriteTail;
      this.replyWriteTail = new Promise<void>(resolve => { release = resolve; }); await previous;
      try {
        const channel = await db.channels.findOne({ _id: channelId, serverId });
        const thread = await db.threads.findOne({ _id: threadId, channelId, serverId });
        if (!channel || !thread || !classifyChannelExpiryWithTombstone(channel, null, Date.now()).accessible) throw refuse();
        if (thread.locked) throw new ThreadLockedError();
        const parent = thread.parentMessageId ? await db.messages.findOne({ _id: thread.parentMessageId, channelId, serverId }) : null;
        if (thread.parentMessageId && !parent) throw refuse();
        const snapshot = { messageCount: thread.messageCount, lastMessageAt: thread.lastMessageAt, parentCount: parent?.threadCount ?? 0 };
        try {
          const existing = clientNonce ? await this.findMessageByClientNonce(threadId, userId, clientNonce) : null;
          if (existing) {
            if (existing.channelId !== channelId || existing.serverId !== serverId || existing.userId !== userId) throw refuse();
            return { message: existing, created: false };
          }
          const live = await db.channels.findOne({ _id: channelId, serverId });
          if (!live || !classifyChannelExpiryWithTombstone(live, null, Date.now()).accessible) throw refuse();
          const stored = await this.insertMessage(message);
          await this.recordReply(threadId, thread.parentMessageId);
          return { message: stored, created: true };
        } catch (error) {
          await db.threadMessages.remove({ _id: message._id });
          await db.threads.update({ _id: threadId }, { $set: { messageCount: snapshot.messageCount, lastMessageAt: snapshot.lastMessageAt } });
          if (parent) await db.messages.update({ _id: parent._id }, { $set: { threadCount: snapshot.parentCount } });
          throw error;
        }
      } finally { release(); }
    }
    const client = await pool.connect(); let discard: Error | undefined;
    try {
      await client.query('BEGIN');
      const channel = await client.query('SELECT _id FROM public.channels WHERE _id=$1 AND "serverId"=$2 FOR SHARE', [channelId, serverId]);
      if (!channel.rows.length) throw refuse();
      const found = (await client.query<{ parentMessageId: string | null }>('SELECT "parentMessageId" FROM public.threads WHERE _id=$1 AND "channelId"=$2 AND "serverId"=$3', [threadId, channelId, serverId])).rows[0];
      if (!found) throw refuse();
      // Match parent-thread creation and deletion: channel -> parent -> thread.
      // Recheck the parent reference under the thread lock after discovering it.
      if (found.parentMessageId) {
        const parent = await client.query('SELECT _id FROM public.messages WHERE _id=$1 AND "channelId"=$2 AND "serverId"=$3 FOR UPDATE', [found.parentMessageId, channelId, serverId]);
        if (!parent.rows.length) throw refuse();
      }
      const locked = await client.query<{ locked: boolean }>('SELECT locked FROM public.threads WHERE _id=$1 AND "channelId"=$2 AND "serverId"=$3 AND "parentMessageId" IS NOT DISTINCT FROM $4::text FOR UPDATE', [threadId, channelId, serverId, found.parentMessageId]);
      if (!locked.rows.length) throw refuse();
      if (locked.rows[0]!.locked) throw new ThreadLockedError();
      const canonical = async () => (await client.query<ThreadMessage>(
        'SELECT * FROM public.thread_messages WHERE "threadId"=$1 AND "userId"=$2 AND "clientNonce"=$3 AND "channelId"=$4 AND "serverId"=$5 LIMIT 1',
        [threadId, userId, clientNonce, channelId, serverId],
      )).rows[0];
      if (clientNonce) {
        const existing = await canonical();
        if (existing) { await client.query('COMMIT'); return { message: existing, created: false }; }
      }
      const result = await client.query<ThreadMessage>(
        `INSERT INTO public.thread_messages (_id,"threadId","channelId","serverId","userId","clientNonce",username,"displayName","avatarColor",content,type,reactions,"createdAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'normal','{}'::jsonb,$11)
         ON CONFLICT ("threadId","userId","clientNonce") WHERE "clientNonce" IS NOT NULL DO NOTHING RETURNING *`,
        [message._id, threadId, channelId, serverId, userId, clientNonce, message.username, message.displayName, message.avatarColor, message.content, createdAt],
      );
      const stored = result.rows[0];
      if (!stored) {
        const existing = clientNonce ? await canonical() : undefined;
        if (!existing) throw refuse();
        await client.query('COMMIT'); return { message: existing, created: false };
      }
      const updated = await client.query('UPDATE public.threads SET "messageCount"="messageCount"+1,"lastMessageAt"=GREATEST("lastMessageAt",$2::bigint) WHERE _id=$1 AND "channelId"=$3 AND "serverId"=$4', [threadId, createdAt, channelId, serverId]);
      if (updated.rowCount !== 1) throw refuse();
      if (found.parentMessageId) {
        const parent = await client.query('UPDATE public.messages SET "threadCount"="threadCount"+1 WHERE _id=$1 AND "channelId"=$2 AND "serverId"=$3', [found.parentMessageId, channelId, serverId]);
        if (parent.rowCount !== 1) throw refuse();
      }
      await client.query('COMMIT'); return { message: stored, created: true };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { discard = rollbackError as Error; }
      throw error;
    } finally { client.release(discard); }
  }

  async removeMessages(threadId: string) {
    return db.threadMessages.remove({ threadId });
  }

  /** Bildirim için thread içindeki tüm mesajları döndürür. */
  async listAllMessages(threadId: string) {
    return db.threadMessages.find({ threadId });
  }

  /** Yanıt sonrası thread ve isteğe bağlı ana mesaj sayaçlarını günceller. */
  async recordReply(threadId: string, parentMessageId?: string | null) {
    await db.threads.update(
      { _id: threadId },
      { $set: { lastMessageAt: Date.now() }, $inc: { messageCount: 1 } }
    );
    if (parentMessageId) {
      await db.messages.update({ _id: parentMessageId }, { $inc: { threadCount: 1 } });
    }
  }

  /** Thread ve tüm mesajlarını birlikte siler. */
  async deleteThread(id: string) {
    await this.removeMessages(id);
    await this.delete(id);
  }
}

export default new ThreadRepository();
