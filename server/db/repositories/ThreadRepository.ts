// server/db/repositories/ThreadRepository.ts
// Thread ve thread mesajı sorgularını tek noktada toplar.

import { v4 as uuidv4 } from 'uuid';
import db from '../loader';
import { postgresPoolOrTestFallback } from './postgresInvariant';

type Row = Record<string, unknown>;
type Reply = Awaited<ReturnType<typeof db.threadMessages.insert>>;

/** The thread was locked before the reply could be stored. */
export class ThreadLockedError extends Error {
  constructor() { super('Thread is locked'); this.name = 'ThreadLockedError'; }
}

/** The thread was deleted before the reply could be stored. */
export class ThreadGoneError extends Error {
  constructor() { super('Thread not found'); this.name = 'ThreadGoneError'; }
}

const REPLY_COLUMNS = ['_id', 'threadId', 'channelId', 'serverId', 'userId', 'username', 'displayName',
  'avatarColor', 'content', 'clientNonce', 'type', 'reactions', 'createdAt'] as const;
const INSERT_REPLY = `INSERT INTO thread_messages (${REPLY_COLUMNS.map(c => `"${c}"`).join(',')})
  VALUES (${REPLY_COLUMNS.map((_, i) => `$${i + 1}`).join(',')})`;

function replyValues(row: Row): unknown[] {
  return REPLY_COLUMNS.map(c => (c === 'reactions' ? JSON.stringify(row[c] ?? {}) : row[c] ?? null));
}

class ThreadRepository {
  private parentCreateTail: Promise<void> = Promise.resolve();

  private pool(operation: string): import('pg').Pool | null {
    return postgresPoolOrTestFallback((db as unknown as { _pool?: import('pg').Pool })._pool, operation);
  }

  /**
   * One transaction on one connection. The channel row is locked first, as the
   * expiry worker and the write barrier (086) do. A connection whose ROLLBACK
   * failed is discarded, never handed to the next request with an open
   * transaction.
   */
  private async transaction<T>(
    pool: import('pg').Pool,
    channelId: unknown,
    work: (client: import('pg').PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    let discard: Error | undefined;
    try {
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM channels WHERE _id=$1 FOR KEY SHARE', [channelId]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (rollbackErr) {
        discard = rollbackErr instanceof Error ? rollbackErr : new Error('rollback failed');
      }
      throw err;
    } finally {
      client.release(discard);
    }
  }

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

  /**
   * A forum topic and its first post are stored together or not at all. Stored
   * apart, a failed post left a topic that counted one message and had none.
   */
  async createForumAtomic(data: Row, firstPost: Row | null): Promise<Row> {
    const thread: Row = { _id: uuidv4(), createdAt: Date.now(), ...data, messageCount: firstPost ? 1 : 0 };
    const post: Row | null = firstPost && {
      ...firstPost, _id: uuidv4(), threadId: thread._id, channelId: thread.channelId, serverId: thread.serverId,
    };
    const pool = this.pool('atomic forum topic creation');
    if (!pool?.connect) {
      await this.insert(thread);
      try {
        if (post) await this.insertMessage(post);
      } catch (err) {
        // The in-memory adapter has no transactions: take the new row back.
        await this.delete(String(thread._id));
        throw err;
      }
      return thread;
    }
    return this.transaction(pool, thread.channelId, async client => {
      await client.query(
        `INSERT INTO threads (_id,"channelId","serverId","parentMessageId",name,"createdBy","createdAt","lastMessageAt","messageCount","firstMessage",tags,"participantCount",pinned,locked)
         VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10::jsonb,1,FALSE,FALSE)`,
        [thread._id, thread.channelId, thread.serverId, thread.name, thread.createdBy, thread.createdAt,
          thread.lastMessageAt ?? thread.createdAt, thread.messageCount, thread.firstMessage ?? '',
          typeof thread.tags === 'string' ? thread.tags : JSON.stringify(thread.tags ?? [])],
      );
      if (post) await client.query(INSERT_REPLY, replyValues(post));
      return thread;
    });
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

    return this.transaction(pool, channelId, async client => {
      const locked = await client.query<Record<string, unknown>>(
        'SELECT _id,"channelId","serverId" FROM messages WHERE _id=$1 AND "channelId"=$2 AND "serverId"=$3 FOR UPDATE',
        [parentMessageId, channelId, serverId],
      );
      if (!locked.rows[0]) throw new Error('Parent message disappeared or changed scope');
      const existing = await client.query<Record<string, unknown>>(
        'SELECT * FROM threads WHERE "parentMessageId"=$1 ORDER BY "createdAt" ASC LIMIT 1',
        [parentMessageId],
      );
      if (existing.rows[0]) return { thread: existing.rows[0], created: false };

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
      return { thread, created: true };
    });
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

  /** One reply, only when it belongs to that thread. */
  async findMessageInThread(threadId: string, messageId: string) {
    if (!threadId || !messageId) return null;
    return db.threadMessages.findOne({ _id: messageId, threadId });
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

  /**
   * A reply, its thread's count and its parent message's count change together.
   * Stored apart, a failed count left a reply that its own retry then reported
   * as delivered without ever counting it. The thread row lock also makes a
   * lock set during the content checks refuse the reply (ThreadLockedError).
   */
  async appendReplyAtomic(data: Row): Promise<{ message: Reply; created: boolean }> {
    const threadId = String(data.threadId ?? '');
    const pool = this.pool('atomic thread reply');
    if (!pool?.connect) {
      const thread = await this.findById(threadId);
      if (!thread) throw new ThreadGoneError();
      if (thread.locked) throw new ThreadLockedError();
      const result = await this.insertMessageIdempotent(data);
      if (result.created) {
        try {
          await this.recordReply(threadId, thread.parentMessageId);
        } catch (err) {
          // The in-memory adapter has no transactions: take the new row back.
          await db.threadMessages.remove({ _id: String(result.message._id) });
          throw err;
        }
      }
      return result;
    }
    return this.transaction(pool, data.channelId, async client => {
      const thread = (await client.query<{ locked: unknown; parentMessageId: string | null }>(
        'SELECT locked,"parentMessageId" FROM threads WHERE _id=$1 AND "channelId"=$2 AND "serverId"=$3 FOR UPDATE',
        [threadId, data.channelId, data.serverId],
      )).rows[0];
      if (!thread) throw new ThreadGoneError();
      if (data.clientNonce) {
        // Replies to one thread wait for its row, so this sees a finished rival.
        const stored = (await client.query<Reply & Row>(
          'SELECT * FROM thread_messages WHERE "threadId"=$1 AND "userId"=$2 AND "clientNonce"=$3',
          [threadId, data.userId, data.clientNonce],
        )).rows[0];
        if (stored) return { message: stored, created: false };
      }
      if (thread.locked) throw new ThreadLockedError();
      const message: Row = { createdAt: Date.now(), ...data, _id: uuidv4() };
      await client.query(INSERT_REPLY, replyValues(message));
      await client.query(
        'UPDATE threads SET "messageCount"=COALESCE("messageCount",0)+1,"lastMessageAt"=GREATEST("lastMessageAt",$2::bigint) WHERE _id=$1',
        [threadId, message.createdAt],
      );
      if (thread.parentMessageId) {
        await client.query('UPDATE messages SET "threadCount"=COALESCE("threadCount",0)+1 WHERE _id=$1', [thread.parentMessageId]);
      }
      return { message: message as unknown as Reply, created: true };
    });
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

  /** Removes the thread, its replies and its parent message's link to it together. */
  async deleteThread(id: string) {
    const thread = await this.findById(id);
    const parentMessageId = thread?.parentMessageId ?? null;
    const pool = this.pool('atomic thread deletion');
    if (!pool?.connect) {
      await this.removeMessages(id);
      await this.delete(id);
      if (parentMessageId) {
        await db.messages.update({ _id: parentMessageId }, { $set: { threadId: null, threadCount: 0 } });
      }
      return;
    }
    await this.transaction(pool, thread?.channelId ?? null, async client => {
      // A reply being stored holds this row; later ones find the thread gone.
      await client.query('SELECT 1 FROM threads WHERE _id=$1 FOR UPDATE', [id]);
      await client.query('DELETE FROM thread_messages WHERE "threadId"=$1', [id]);
      await client.query('DELETE FROM threads WHERE _id=$1', [id]);
      if (parentMessageId) {
        await client.query('UPDATE messages SET "threadId"=NULL,"threadCount"=0 WHERE _id=$1', [parentMessageId]);
      }
    });
  }
}

export default new ThreadRepository();
