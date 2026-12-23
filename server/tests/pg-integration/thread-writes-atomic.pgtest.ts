// Real PostgreSQL: a thread's rows and counters change together or not at all.
//
// The faults are database triggers made for the test and removed after it, so
// the statement that fails is the real one, inside the real transaction.
jest.mock('../../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: 'pgt-thratom-owner' }; next(); },
}));

import express from 'express';
import request from 'supertest';
import { Threads } from '../../db/repositories';

const db = require('../../db/loader').default;
const threadsRouter = require('../../routes/threads');

if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the thread atomicity tests');

const P = 'pgt-thratom';
const OWNER = `${P}-owner`;
const SERVER = `${P}-server`;
const FORUM = `${P}-forum`;
const PARENT = `${P}-parent`;
const THREAD = `${P}-thread`;
const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> =>
  (await db._pool.query(sql, params)).rows;

const reply = (clientNonce: string | null, content = 'hello') => ({
  threadId: THREAD, channelId: FORUM, serverId: SERVER, userId: OWNER, username: OWNER, displayName: OWNER,
  avatarColor: '#2d9cdb', content, clientNonce, type: 'normal', reactions: {}, createdAt: Date.now(),
});
const state = async () => ({
  thread: Number((await q('SELECT "messageCount" FROM threads WHERE _id=$1', [THREAD]))[0]?.messageCount),
  parent: Number((await q('SELECT "threadCount" FROM messages WHERE _id=$1', [PARENT]))[0]?.threadCount),
  stored: (await q('SELECT 1 FROM thread_messages WHERE "threadId"=$1', [THREAD])).length,
});

/** The next writes of this kind fail in the database while `work` runs. */
async function withFault<T>(table: string, when: string, condition: string, work: () => Promise<T>): Promise<T> {
  await q(`CREATE OR REPLACE FUNCTION pgt_thratom_fault() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'injected fault' USING ERRCODE = 'XX777'; END $$`);
  await q(`CREATE TRIGGER pgt_thratom_fault BEFORE ${when} ON ${table} FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION pgt_thratom_fault()`);
  try { return await work(); } finally {
    await q(`DROP TRIGGER pgt_thratom_fault ON ${table}`);
    await q('DROP FUNCTION pgt_thratom_fault()');
  }
}

async function clean(): Promise<void> {
  await q('DELETE FROM thread_messages WHERE "serverId"=$1', [SERVER]);
  await q('DELETE FROM threads WHERE "serverId"=$1', [SERVER]);
  await q('DELETE FROM messages WHERE "serverId"=$1', [SERVER]);
  await q('DELETE FROM members WHERE "serverId"=$1', [SERVER]);
  await q('DELETE FROM channels WHERE "serverId"=$1', [SERVER]);
  await q('DELETE FROM servers WHERE _id=$1', [SERVER]);
  await q('DELETE FROM users WHERE _id=$1', [OWNER]);
}

function app(): express.Express {
  const a = express();
  a.use(express.json());
  a.use('/api/threads', threadsRouter);
  return a;
}

describe('real PostgreSQL: thread writes are all or nothing', () => {
  beforeEach(async () => {
    await clean();
    await q('INSERT INTO users (_id,username,"displayName",password,"createdAt") VALUES ($1,$1,$1,$1,1)', [OWNER]);
    await q('INSERT INTO servers (_id,name,"ownerId","createdAt") VALUES ($1,$1,$2,1)', [SERVER, OWNER]);
    await q('INSERT INTO members ("serverId","userId","joinedAt") VALUES ($1,$2,1)', [SERVER, OWNER]);
    await q(`INSERT INTO channels (_id,"serverId",name,type,"createdAt") VALUES ($1,$2,$1,'forum',1)`, [FORUM, SERVER]);
    await q(`INSERT INTO messages (_id,"channelId","serverId","userId",username,"displayName",content,"createdAt","threadId")
      VALUES ($1,$2,$3,$4,$4,$4,'parent',1,$5)`, [PARENT, FORUM, SERVER, OWNER, THREAD]);
    await q(`INSERT INTO threads (_id,"channelId","serverId","parentMessageId",name,"createdBy","createdAt","lastMessageAt")
      VALUES ($1,$2,$3,$4,'topic',$5,1,1)`, [THREAD, FORUM, SERVER, PARENT, OWNER]);
  });
  afterAll(clean);

  it.each([
    ['thread', 'threads', 'UPDATE OF "messageCount"', `NEW._id = '${THREAD}'`],
    ['parent message', 'messages', 'UPDATE OF "threadCount"', `NEW._id = '${PARENT}'`],
  ])('a reply whose %s counter fails is not stored, and its retry counts once', async (_name, table, when, condition) => {
    await withFault(table, when, condition, async () => {
      await expect(Threads.appendReplyAtomic(reply('atomic-nonce-1'))).rejects.toMatchObject({ code: 'XX777' });
    });
    expect(await state()).toEqual({ thread: 0, parent: 0, stored: 0 });
    expect((await Threads.appendReplyAtomic(reply('atomic-nonce-1'))).created).toBe(true);
    expect((await Threads.appendReplyAtomic(reply('atomic-nonce-1', 'again'))).created).toBe(false);
    expect(await state()).toEqual({ thread: 1, parent: 1, stored: 1 });
  });

  it('twelve replies at once are all counted, and one nonce among them once', async () => {
    const results = await Promise.all([
      ...Array.from({ length: 8 }, (_, i) => Threads.appendReplyAtomic(reply(`atomic-many-${i}`))),
      ...Array.from({ length: 4 }, () => Threads.appendReplyAtomic(reply('atomic-same-1'))),
    ]);
    expect(results.filter(r => r.created)).toHaveLength(9);
    expect(await state()).toEqual({ thread: 9, parent: 9, stored: 9 });
  });

  it('a reply waits for a moderator who is locking the thread, and is then refused', async () => {
    const moderator = await db._pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await moderator.query('BEGIN');
      await moderator.query('UPDATE threads SET locked=TRUE WHERE _id=$1', [THREAD]);
      const pid = (await moderator.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      pending = Threads.appendReplyAtomic(reply('atomic-locked-1')).then(() => 'stored', (e: Error) => e.name);
      const deadline = Date.now() + 5_000;
      let waiting = false;
      while (!waiting && Date.now() < deadline) {
        waiting = (await q('SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [pid])).length > 0;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await moderator.query('COMMIT');
      expect(await pending).toBe('ThreadLockedError');
    } finally {
      await moderator.query('ROLLBACK');
      await pending;
      moderator.release();
    }
    expect((await state()).stored).toBe(0);
  });

  it('a forum topic whose first post fails is not created', async () => {
    const post = async (firstMessage: string): Promise<request.Response> => request(app()).post('/api/threads')
      .send({ channelId: FORUM, name: 'New topic', firstMessage, tags: ['help', 'linux'] });
    const failed = await withFault<request.Response>('thread_messages', 'INSERT', `NEW."serverId" = '${SERVER}'`, () => post('first'));
    expect(failed.status).toBe(500);
    expect(await q('SELECT 1 FROM threads WHERE "channelId"=$1 AND name=$2', [FORUM, 'New topic'])).toHaveLength(0);

    const made = await post('first');
    expect(made.status).toBe(201);
    const id = made.body.thread._id;
    expect(await q('SELECT "messageCount" FROM threads WHERE _id=$1', [id])).toEqual([{ messageCount: 1 }]);
    expect(await q('SELECT content FROM thread_messages WHERE "threadId"=$1', [id])).toEqual([{ content: 'first' }]);
  });

  it('forum tags stored by PostgreSQL are listed and can be filtered', async () => {
    const made = await request(app()).post('/api/threads').send({ channelId: FORUM, name: 'Tagged', tags: ['help', 'linux'] });
    expect(made.status).toBe(201);
    const list = async (tag: string) => (await request(app()).get(`/api/threads/channel/${FORUM}`)
      .query({ tag })).body as Array<{ name: string; tags: string[] }>;
    expect((await list('linux')).map(t => [t.name, t.tags])).toEqual([['Tagged', ['help', 'linux']]]);
    expect(await list('windows')).toEqual([]);
  });

  it('a thread whose deletion fails half way keeps its replies', async () => {
    await Threads.appendReplyAtomic(reply('atomic-delete-1'));
    await withFault('messages', 'UPDATE OF "threadId"', `NEW._id = '${PARENT}'`, async () => {
      await expect(Threads.deleteThread(THREAD)).rejects.toMatchObject({ code: 'XX777' });
    });
    expect(await state()).toEqual({ thread: 1, parent: 1, stored: 1 });
    await Threads.deleteThread(THREAD);
    expect(await q('SELECT 1 FROM threads WHERE _id=$1', [THREAD])).toHaveLength(0);
    expect(await q('SELECT "threadId","threadCount" FROM messages WHERE _id=$1', [PARENT])).toEqual([{ threadId: null, threadCount: 0 }]);
    await expect(Threads.appendReplyAtomic(reply('atomic-gone-1'))).rejects.toMatchObject({ name: 'ThreadGoneError' });
  });
});
