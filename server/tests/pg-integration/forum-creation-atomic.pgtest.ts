// Disposable PG16 only. Real SQL faults and advisory/row locks; no mocked auth,
// transport or SQL success is used as database atomicity evidence.
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { expectedPostgresMajor } from './expectedPostgresMajor';
if (!process.env.PG_TEST_URL || !process.env.REDIS_TEST_URL) throw new Error('Explicit disposable PG_TEST_URL and REDIS_TEST_URL required');
process.env.REDIS_URL = process.env.REDIS_TEST_URL;
const db = require('../../db/loader').default as typeof import('../../db/postgres').default;
const adapter = require('../../lib/redisAdapter') as typeof import('../../lib/redisAdapter');
const { Threads } = require('../../db/repositories') as typeof import('../../db/repositories');
const { makeToken } = require('../../middleware/auth') as typeof import('../../middleware/auth');
const router = require('../../routes/threads');
const q = (sql: string, values: unknown[] = []) => db._pool.query(sql, values);
const barrier = 7240261102;
const fixtures: Array<{ user: string; server: string; channel: string; token: string }> = [];
const events: unknown[] = [];
const app = express(); app.use(express.json()); app.set('io', { to: () => ({ emit: (...args: unknown[]) => events.push(args) }) });
app.use('/api/threads', router);
app.use((_error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(500).json({ error: 'Fixture write failed' }));
async function seed() {
  const f = { user: randomUUID(), server: randomUUID(), channel: randomUUID(), token: '' }; fixtures.push(f);
  await q('INSERT INTO users (_id,username,"displayName",password,"createdAt") VALUES ($1,$1,$1,$2,1)', [f.user, 'disposable-fixture-not-used-for-login']);
  await q('INSERT INTO servers (_id,name,"ownerId","createdAt") VALUES ($1,$1,$2,1)', [f.server, f.user]);
  await q('INSERT INTO members ("userId","serverId",roles,"joinedAt") VALUES ($1,$2,$3::jsonb,1)', [f.user, f.server, '[]']);
  await q('INSERT INTO channels (_id,"serverId",name,type,"createdAt") VALUES ($1,$2,$1,$3,1)', [f.channel, f.server, 'forum']);
  f.token = makeToken({ _id: f.user, username: f.user, tokenVersion: 0 });
  return f;
}
const input = (f: Awaited<ReturnType<typeof seed>>, firstMessage = 'Preview') => ({ channelId: f.channel, serverId: f.server, createdBy: f.user, name: 'Atomic topic', firstMessage, tags: '["tag"]' });
const post = (content = 'First post') => ({ username: 'fixture-author', displayName: 'Author', content });
async function counts(f: Awaited<ReturnType<typeof seed>>) {
  return (await q(`SELECT (SELECT COUNT(*)::integer FROM threads WHERE "channelId"=$1) AS topics,
    (SELECT COUNT(*)::integer FROM thread_messages WHERE "channelId"=$1) AS posts`, [f.channel])).rows[0];
}
async function blocked(waiter: number, blocker: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await q('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [waiter, blocker])).rows[0].blocked) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Expected real PostgreSQL lock not observed');
}

beforeAll(async () => {
  expect(Math.floor(Number((await q('SHOW server_version_num')).rows[0].server_version_num) / 10000)).toBe(expectedPostgresMajor(process.env.PG_TEST_EXPECTED_MAJOR));
  expect(await adapter.applyAdapter({})).toBe(true);
  expect(await adapter.redisClient()!.ping()).toBe('PONG');
  // Fixture-only triggers; original migrations/functions are not changed.
  await q('CREATE SEQUENCE p7_forum_clock_reached');
  await q(`CREATE FUNCTION p7_forum_first_post_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.content='atomic-forum-reject' THEN RAISE EXCEPTION 'fixture post refused' USING ERRCODE='23514'; END IF;
    RETURN NEW; END $$`);
  await q('CREATE TRIGGER p7_forum_first_post_fault BEFORE INSERT ON thread_messages FOR EACH ROW EXECUTE FUNCTION p7_forum_first_post_fault()');
  await q(`CREATE FUNCTION p7_forum_metadata_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW."firstMessage"='atomic-forum-clock' THEN
      PERFORM nextval('p7_forum_clock_reached');
      PERFORM pg_sleep(GREATEST(0,("expiresAt"-FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint)/1000.0)+0.02) FROM channels WHERE _id=NEW."channelId";
    ELSIF NEW."firstMessage"='atomic-forum-block' THEN PERFORM pg_advisory_xact_lock(${barrier}::bigint);
    END IF; RETURN NEW; END $$`);
  await q('CREATE TRIGGER p7_forum_metadata_barrier AFTER INSERT ON threads FOR EACH ROW EXECUTE FUNCTION p7_forum_metadata_barrier()');
});
beforeEach(() => { events.length = 0; });
afterEach(async () => {
  jest.restoreAllMocks();
  for (const f of fixtures.splice(0)) {
    await q('DELETE FROM thread_messages WHERE "channelId"=$1', [f.channel]);
    await q('DELETE FROM threads WHERE "channelId"=$1', [f.channel]);
    await q('DELETE FROM channel_expiry_tombstones WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM channels WHERE _id=$1', [f.channel]);
    await q('DELETE FROM members WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM servers WHERE _id=$1', [f.server]);
    await q('DELETE FROM users WHERE _id=$1', [f.user]);
  }
});
afterAll(async () => {
  await q('DROP TRIGGER IF EXISTS p7_forum_metadata_barrier ON threads');
  await q('DROP TRIGGER IF EXISTS p7_forum_first_post_fault ON thread_messages');
  await q('DROP FUNCTION IF EXISTS p7_forum_metadata_barrier()');
  await q('DROP FUNCTION IF EXISTS p7_forum_first_post_fault()');
  await q('DROP SEQUENCE IF EXISTS p7_forum_clock_reached');
  await adapter.disconnect();
  await db._pool.end();
});

it('persists the first post with the matching canonical creator, scope and count', async () => {
  const f = await seed(); const topic = await Threads.createForumAtomic(input(f), post());
  const rows = (await q('SELECT * FROM thread_messages WHERE "threadId"=$1', [topic._id])).rows;
  expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ userId: f.user, channelId: f.channel, serverId: f.server, content: 'First post' });
  expect((await q('SELECT "messageCount",tags FROM threads WHERE _id=$1', [topic._id])).rows[0]).toEqual({ messageCount: 1, tags: ['tag'] });
});
it('preserves legitimate empty forum topics', async () => {
  const f = await seed(); const topic = await Threads.createForumAtomic(input(f), null);
  expect(topic.messageCount).toBe(0); expect(await counts(f)).toEqual({ topics: 1, posts: 0 });
});
it.each(['wrong-tenant', 'non-forum', 'expired', 'missing', 'tombstoned'])('refuses %s without partial rows', async state => {
  const f = await seed(); const data = input(f);
  if (state === 'wrong-tenant') data.serverId = randomUUID();
  if (state === 'non-forum') await q('UPDATE channels SET type=$2 WHERE _id=$1', [f.channel, 'text']);
  if (state === 'expired') await q('UPDATE channels SET "expiresAt"=1,"expiryVersion"=1 WHERE _id=$1', [f.channel]);
  if (state === 'missing') data.channelId = randomUUID();
  if (state === 'tombstoned') await q('INSERT INTO channel_expiry_tombstones ("channelId","serverId","expiredAt","expiryVersion","recordedAt") VALUES ($1,$2,1,1,1)', [f.channel, f.server]);
  await expect(Threads.createForumAtomic(data, post())).rejects.toMatchObject({ code: 'BR001' });
  expect(await counts(f)).toEqual({ topics: 0, posts: 0 });
});
it('rolls back metadata/count after an actual first-post SQL constraint error', async () => {
  const f = await seed();
  await expect(Threads.createForumAtomic(input(f), post('atomic-forum-reject'))).rejects.toMatchObject({ code: '23514' });
  expect(await counts(f)).toEqual({ topics: 0, posts: 0 });
  await expect(Threads.createForumAtomic(input(f), post())).resolves.toMatchObject({ messageCount: 1 });
});
it('rolls back admitted metadata if the SQL clock expires before the first-post INSERT', async () => {
  const f = await seed();
  await q('UPDATE channels SET "expiresAt"=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint+2000,"expiryVersion"=1 WHERE _id=$1', [f.channel]);
  const before = (await q('SELECT last_value,is_called FROM p7_forum_clock_reached')).rows[0];
  await expect(Threads.createForumAtomic(input(f, 'atomic-forum-clock'), post())).rejects.toMatchObject({ code: 'BR001' });
  const after = (await q('SELECT last_value,is_called FROM p7_forum_clock_reached')).rows[0];
  expect(Number(after.last_value)).toBe(Number(before.last_value) + (before.is_called ? 1 : 0)); expect(after.is_called).toBe(true);
  expect(await counts(f)).toEqual({ topics: 0, posts: 0 });
});
it('hides both uncommitted rows and orders a concurrent channel expiry after the complete unit', async () => {
  const f = await seed(); const holder = await db._pool.connect(); const lifecycle = await db._pool.connect();
  let writing: Promise<unknown> | undefined; let expiring: Promise<unknown> | undefined;
  try {
    const holderPid = Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    const lifecyclePid = Number((await lifecycle.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    await holder.query('SELECT pg_advisory_lock($1::bigint)', [barrier]);
    writing = Threads.createForumAtomic(input(f, 'atomic-forum-block'), post());
    let writerPid = 0; const deadline = Date.now() + 5000;
    while (!writerPid && Date.now() < deadline) {
      const rows = (await q('SELECT pid FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid)) AND query LIKE $2', [holderPid, 'INSERT INTO public.threads%'])).rows;
      writerPid = Number(rows[0]?.pid ?? 0); if (!writerPid) await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(writerPid).toBeGreaterThan(0); await blocked(writerPid, holderPid);
    expect(await counts(f)).toEqual({ topics: 0, posts: 0 });
    expiring = lifecycle.query('UPDATE channels SET "expiresAt"=1,"expiryVersion"=1 WHERE _id=$1', [f.channel]);
    await blocked(lifecyclePid, writerPid);
    await holder.query('SELECT pg_advisory_unlock($1::bigint)', [barrier]);
    await writing; await expiring;
    expect(await counts(f)).toEqual({ topics: 1, posts: 1 });
    expect(Number((await q('SELECT "expiresAt" FROM channels WHERE _id=$1', [f.channel])).rows[0].expiresAt)).toBe(1);
  } finally {
    await holder.query('SELECT pg_advisory_unlock_all()');
    await Promise.allSettled([writing, expiring]); holder.release(); lifecycle.release();
  }
});
it('keeps independent simultaneous forum creations complete', async () => {
  const f = await seed(); const topics = await Promise.all(Array.from({ length: 6 }, () => Threads.createForumAtomic(input(f), post())));
  expect(new Set(topics.map(topic => topic._id)).size).toBe(6); expect(await counts(f)).toEqual({ topics: 6, posts: 6 });
});
it.each([false, true])('real bearer HTTP first-post fault=%s publishes only committed complete topics', async fault => {
  const f = await seed();
  const response = await request(app).post('/api/threads').set('Authorization', `Bearer ${f.token}`).send({ channelId: f.channel, name: 'Atomic topic', tags: ['help', 'bug'], firstMessage: fault ? 'atomic-forum-reject' : 'First post' });
  expect(response.status).toBe(fault ? 500 : 201);
  expect(await counts(f)).toEqual(fault ? { topics: 0, posts: 0 } : { topics: 1, posts: 1 });
  expect(events).toHaveLength(fault ? 0 : 1);
  if (!fault) {
    expect(response.body.thread.tags).toEqual(['help', 'bug']);
    const listed = await request(app).get(`/api/threads/channel/${f.channel}?tag=help`).set('Authorization', `Bearer ${f.token}`);
    expect(listed.status).toBe(200); expect(listed.body).toHaveLength(1);
    expect(listed.body[0]).toMatchObject({ _id: response.body.thread._id, tags: ['help', 'bug'], messageCount: 1 });
  }
});
