// Actual disposable PG16/Redis, including real bearer HTTP response loss.
import { randomUUID } from 'crypto';
import express from 'express';
import request from 'supertest';
import { expectedPostgresMajor } from './expectedPostgresMajor';
if (!process.env.PG_TEST_URL || !process.env.REDIS_TEST_URL) throw new Error('Explicit disposable PG_TEST_URL and REDIS_TEST_URL required');
process.env.REDIS_URL = process.env.REDIS_TEST_URL;
const db = require('../../db/loader').default as typeof import('../../db/postgres').default;
const { Threads } = require('../../db/repositories') as typeof import('../../db/repositories');
const adapter = require('../../lib/redisAdapter') as typeof import('../../lib/redisAdapter');
const { makeToken } = require('../../middleware/auth') as typeof import('../../middleware/auth');
const router = require('../../routes/threads');
const q = (sql: string, values: unknown[] = []) => db._pool.query(sql, values);
const barrier = 7240261103;
const fixtures: Array<{ user: string; other: string; server: string; channel: string; parent: string | null; thread: string; token: string }> = [];
const events: Array<{ event: string; data: unknown }> = [];
const app = express(); app.use(express.json());
app.set('io', { to: () => ({ emit: (event: string, data: unknown) => events.push({ event, data }) }) });
app.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    if (req.get('x-fixture-drop-ack') === '1' && body && typeof body === 'object' && '_id' in body) {
      res.socket?.destroy(); return res; // Real TCP loss after production COMMIT/publication.
    }
    return json(body);
  };
  next();
});
app.use('/api/threads', router);
app.use((_error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(500).json({ error: 'Fixture write failed' }));
async function seed(forum = false) {
  const f = { user: randomUUID(), other: randomUUID(), server: randomUUID(), channel: randomUUID(), parent: forum ? null : randomUUID(), thread: randomUUID(), token: '' }; fixtures.push(f);
  for (const id of [f.user, f.other]) await q('INSERT INTO users (_id,username,"displayName",password,"createdAt") VALUES ($1,$1,$1,$2,1)', [id, 'disposable-fixture-not-used-for-login']);
  await q('INSERT INTO servers (_id,name,"ownerId","createdAt") VALUES ($1,$1,$2,1)', [f.server, f.user]);
  for (const id of [f.user, f.other]) await q('INSERT INTO members ("userId","serverId",roles,"joinedAt") VALUES ($1,$2,$3::jsonb,1)', [id, f.server, '[]']);
  await q('INSERT INTO channels (_id,"serverId",name,type,"createdAt") VALUES ($1,$2,$1,$3,1)', [f.channel, f.server, forum ? 'forum' : 'text']);
  if (f.parent) await q('INSERT INTO messages (_id,"channelId","serverId","userId",username,"displayName",content,"createdAt") VALUES ($1,$2,$3,$4,$4,$4,$5,1)', [f.parent, f.channel, f.server, f.user, 'Parent']);
  await q('INSERT INTO threads (_id,"channelId","serverId","parentMessageId",name,"createdBy","createdAt","lastMessageAt") VALUES ($1,$2,$3,$4,$5,$6,1,1)', [f.thread, f.channel, f.server, f.parent, 'Topic', f.user]);
  f.token = makeToken({ _id: f.user, username: f.user, tokenVersion: 0 }); return f;
}
const data = (f: Awaited<ReturnType<typeof seed>>, clientNonce: string | null = 'atomic-reply-nonce', content = 'Reply') => ({ threadId: f.thread, channelId: f.channel, serverId: f.server, userId: f.user, username: f.user, displayName: f.user, content, clientNonce });
async function counts(f: Awaited<ReturnType<typeof seed>>) {
  const topic = (await q('SELECT "messageCount","lastMessageAt" FROM threads WHERE _id=$1', [f.thread])).rows[0];
  return { stored: Number((await q('SELECT COUNT(*) FROM thread_messages WHERE "threadId"=$1', [f.thread])).rows[0].count),
    replies: Number(topic.messageCount), parent: f.parent ? Number((await q('SELECT "threadCount" FROM messages WHERE _id=$1', [f.parent])).rows[0].threadCount) : 0 };
}
async function blocked(waiter: number, blocker: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await q('SELECT $2::integer=ANY(pg_blocking_pids($1::integer)) AS blocked', [waiter, blocker])).rows[0].blocked) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Expected actual reply transaction lock not observed');
}
async function blockedWriter(blocker: number, sql: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const row = (await q('SELECT pid FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid)) AND query LIKE $2', [blocker, sql])).rows[0];
    if (row) return Number(row.pid);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Expected blocked production reply query not observed');
}
beforeAll(async () => {
  expect(Math.floor(Number((await q('SHOW server_version_num')).rows[0].server_version_num) / 10000)).toBe(expectedPostgresMajor(process.env.PG_TEST_EXPECTED_MAJOR));
  expect(await adapter.applyAdapter({})).toBe(true); expect(await adapter.redisClient()!.ping()).toBe('PONG');
  await q('CREATE SEQUENCE p7_reply_after_insert_clock');
  await q(`CREATE FUNCTION p7_reply_counter_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF TG_TABLE_NAME='threads' THEN
      IF NEW.name='atomic-fail-thread-count' AND NEW."messageCount">OLD."messageCount" THEN RAISE EXCEPTION 'fixture thread counter refusal' USING ERRCODE='23514'; END IF;
    ELSE
      IF NEW.content='atomic-fail-parent-count' AND NEW."threadCount">OLD."threadCount" THEN RAISE EXCEPTION 'fixture parent counter refusal' USING ERRCODE='23514'; END IF;
    END IF; RETURN NEW; END $$`);
  await q('CREATE TRIGGER p7_reply_thread_fault BEFORE UPDATE ON threads FOR EACH ROW EXECUTE FUNCTION p7_reply_counter_fault()');
  await q('CREATE TRIGGER p7_reply_parent_fault BEFORE UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION p7_reply_counter_fault()');
  await q(`CREATE FUNCTION p7_reply_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.content='atomic-reply-barrier' THEN PERFORM pg_advisory_xact_lock(${barrier}::bigint); END IF;
    IF NEW.content='atomic-reply-after-insert-expiry' THEN
      PERFORM nextval('p7_reply_after_insert_clock');
      PERFORM pg_sleep(GREATEST(0,("expiresAt"-FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint)/1000.0)+0.02) FROM channels WHERE _id=NEW."channelId";
    END IF;
    RETURN NEW; END $$`);
  await q('CREATE TRIGGER p7_reply_barrier AFTER INSERT ON thread_messages FOR EACH ROW EXECUTE FUNCTION p7_reply_barrier()');
});
beforeEach(() => { events.length = 0; });
afterEach(async () => {
  jest.restoreAllMocks();
  for (const f of fixtures.splice(0)) {
    await q('DELETE FROM thread_messages WHERE "threadId" IN (SELECT _id FROM threads WHERE "serverId"=$1)', [f.server]);
    await q('DELETE FROM threads WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM messages WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM channel_expiry_tombstones WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM channels WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM members WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM servers WHERE _id=$1', [f.server]);
    await q('DELETE FROM users WHERE _id=ANY($1::text[])', [[f.user, f.other]]);
  }
});
afterAll(async () => {
  await q('DROP TRIGGER IF EXISTS p7_reply_barrier ON thread_messages'); await q('DROP FUNCTION IF EXISTS p7_reply_barrier()');
  await q('DROP TRIGGER IF EXISTS p7_reply_thread_fault ON threads'); await q('DROP TRIGGER IF EXISTS p7_reply_parent_fault ON messages');
  await q('DROP FUNCTION IF EXISTS p7_reply_counter_fault()');
  await q('DROP SEQUENCE IF EXISTS p7_reply_after_insert_clock');
  await adapter.disconnect(); await db._pool.end();
});

it.each([false, true])('commits a complete reply/counter unit (forum=%s)', async forum => {
  const f = await seed(forum); const result = await Threads.appendReplyAtomic(data(f));
  expect(result.created).toBe(true); expect(result.message).toMatchObject({ userId: f.user, threadId: f.thread });
  expect(await counts(f)).toEqual({ stored: 1, replies: 1, parent: forum ? 0 : 1 });
});
it.each(['thread', 'parent'])('actual %s counter SQL refusal rolls back the message and both counters; same nonce can recover', async phase => {
  const f = await seed();
  if (phase === 'thread') await q('UPDATE threads SET name=$2 WHERE _id=$1', [f.thread, 'atomic-fail-thread-count']);
  else await q('UPDATE messages SET content=$2 WHERE _id=$1', [f.parent, 'atomic-fail-parent-count']);
  await expect(Threads.appendReplyAtomic(data(f))).rejects.toMatchObject({ code: '23514' });
  expect(await counts(f)).toEqual({ stored: 0, replies: 0, parent: 0 });
  await q('UPDATE threads SET name=$2 WHERE _id=$1', [f.thread, 'Topic']); await q('UPDATE messages SET content=$2 WHERE _id=$1', [f.parent, 'Parent']);
  await expect(Threads.appendReplyAtomic(data(f))).resolves.toMatchObject({ created: true });
  expect(await counts(f)).toEqual({ stored: 1, replies: 1, parent: 1 });
});
it('one real lost HTTP acknowledgement retries the same nonce/row without duplicate counters or events', async () => {
  const f = await seed(); const body = { content: 'Lost acknowledgement', clientNonce: 'lost-http-ack-nonce' };
  await expect(request(app).post(`/api/threads/${f.thread}/messages`).set('Authorization', `Bearer ${f.token}`).set('x-fixture-drop-ack', '1').send(body)).rejects.toThrow(/socket hang up|aborted|ECONNRESET/i);
  expect(await counts(f)).toEqual({ stored: 1, replies: 1, parent: 1 });
  const stored = (await q('SELECT _id FROM thread_messages WHERE "threadId"=$1', [f.thread])).rows[0];
  const retry = await request(app).post(`/api/threads/${f.thread}/messages`).set('Authorization', `Bearer ${f.token}`).send(body);
  expect(retry.status).toBe(200); expect(retry.body._id).toBe(stored._id);
  const history = await request(app).get(`/api/threads/${f.thread}/messages`).set('Authorization', `Bearer ${f.token}`);
  expect(history.status).toBe(200);
  expect(history.body).toEqual([expect.objectContaining({ _id: stored._id, clientNonce: body.clientNonce, content: body.content })]);
  expect(await counts(f)).toEqual({ stored: 1, replies: 1, parent: 1 });
  expect(events.filter(event => event.event === 'thread:message:new')).toHaveLength(1);
});
it('real HTTP counter SQL failure publishes no ACK/event and same-nonce recovery creates one complete history row', async () => {
  const f = await seed(); const body = { content: 'Recoverable reply', clientNonce: 'http-counter-fault-nonce' };
  await q('UPDATE messages SET content=$2 WHERE _id=$1', [f.parent, 'atomic-fail-parent-count']);
  const failed = await request(app).post(`/api/threads/${f.thread}/messages`).set('Authorization', `Bearer ${f.token}`).send(body);
  expect(failed.status).toBe(500); expect(await counts(f)).toEqual({ stored: 0, replies: 0, parent: 0 }); expect(events).toEqual([]);
  await q('UPDATE messages SET content=$2 WHERE _id=$1', [f.parent, 'Parent']);
  const retry = await request(app).post(`/api/threads/${f.thread}/messages`).set('Authorization', `Bearer ${f.token}`).send(body);
  expect(retry.status).toBe(200); expect(await counts(f)).toEqual({ stored: 1, replies: 1, parent: 1 });
  const history = await request(app).get(`/api/threads/${f.thread}/messages`).set('Authorization', `Bearer ${f.token}`);
  expect(history.status).toBe(200); expect(history.body).toEqual([expect.objectContaining({ _id: retry.body._id })]);
  expect(events.filter(event => event.event === 'thread:message:new')).toHaveLength(1);
});
it('characterizes UNSATISFIED post-INSERT clock expiry: a complete unit persists, while HTTP publication is denied', async () => {
  const f = await seed();
  await q('UPDATE channels SET "expiresAt"=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint+2000,"expiryVersion"=1 WHERE _id=$1', [f.channel]);
  const response = await request(app).post(`/api/threads/${f.thread}/messages`).set('Authorization', `Bearer ${f.token}`).send({ content: 'atomic-reply-after-insert-expiry', clientNonce: 'after-insert-clock-nonce' });
  expect((await q('SELECT is_called FROM p7_reply_after_insert_clock')).rows[0].is_called).toBe(true);
  expect((await q('SELECT "expiresAt"<=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint AS expired FROM channels WHERE _id=$1', [f.channel])).rows[0].expired).toBe(true);
  expect(response.status).toBe(404); expect(await counts(f)).toEqual({ stored: 1, replies: 1, parent: 1 });
  expect(events).toEqual([]); // This passing characterization is NOT expiry acceptance or rollback proof.
});
it('eight truly overlapping same-nonce transactions expose no partial rows and count exactly once', async () => {
  const f = await seed(); const holder = await db._pool.connect(); const writes: Array<ReturnType<typeof Threads.appendReplyAtomic>> = [];
  try {
    const holderPid = Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    await holder.query('SELECT pg_advisory_lock($1::bigint)', [barrier]);
    writes.push(Threads.appendReplyAtomic(data(f, 'parallel-same-nonce', 'atomic-reply-barrier')));
    const writer = await blockedWriter(holderPid, 'INSERT INTO public.thread_messages%'); await blocked(writer, holderPid);
    for (let i = 0; i < 7; i++) writes.push(Threads.appendReplyAtomic(data(f, 'parallel-same-nonce', `retry ${i}`)));
    const waiter = await blockedWriter(writer, 'SELECT _id FROM public.messages%'); await blocked(waiter, writer);
    expect(await counts(f)).toEqual({ stored: 0, replies: 0, parent: 0 });
    await holder.query('SELECT pg_advisory_unlock($1::bigint)', [barrier]);
    const results = await Promise.all(writes);
    expect(results.filter(result => result.created)).toHaveLength(1);
    expect(new Set(results.map(result => result.message._id)).size).toBe(1);
    expect(results.every(result => result.message.content === 'atomic-reply-barrier')).toBe(true);
    expect(await counts(f)).toEqual({ stored: 1, replies: 1, parent: 1 });
  } finally { await holder.query('SELECT pg_advisory_unlock_all()'); await Promise.allSettled(writes); holder.release(); }
});
it('identical nonce values are isolated per user and per thread', async () => {
  const f = await seed(true); const otherThread = randomUUID();
  await q('INSERT INTO threads (_id,"channelId","serverId",name,"createdBy","createdAt","lastMessageAt") VALUES ($1,$2,$3,$1,$4,1,1)', [otherThread, f.channel, f.server, f.user]);
  const results = await Promise.all([
    Threads.appendReplyAtomic(data(f, 'shared-actor-nonce')),
    Threads.appendReplyAtomic({ ...data(f, 'shared-actor-nonce'), userId: f.other, username: f.other, displayName: f.other }),
    Threads.appendReplyAtomic({ ...data(f, 'shared-actor-nonce'), threadId: otherThread }),
  ]);
  expect(new Set(results.map(result => result.message._id)).size).toBe(3);
  expect(await counts(f)).toEqual({ stored: 2, replies: 2, parent: 0 });
  expect(Number((await q('SELECT "messageCount" FROM threads WHERE _id=$1', [otherThread])).rows[0].messageCount)).toBe(1);
});
it('nonce-free messages remain independent and lastMessageAt never moves backwards', async () => {
  const f = await seed(); await q('UPDATE threads SET "lastMessageAt"=100 WHERE _id=$1', [f.thread]);
  await Promise.all(Array.from({ length: 3 }, () => Threads.appendReplyAtomic({ ...data(f, null), createdAt: 5 })));
  expect(await counts(f)).toEqual({ stored: 3, replies: 3, parent: 3 });
  expect(Number((await q('SELECT "lastMessageAt" FROM threads WHERE _id=$1', [f.thread])).rows[0].lastMessageAt)).toBe(100);
});
it('SQL-clock expiry while waiting for the canonical parent refuses the INSERT and all counters', async () => {
  const f = await seed(); const holder = await db._pool.connect(); let writing: ReturnType<typeof Threads.appendReplyAtomic> | undefined;
  try {
    await holder.query('BEGIN'); await holder.query('SELECT _id FROM messages WHERE _id=$1 FOR UPDATE', [f.parent]);
    const pid = Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    await q('UPDATE channels SET "expiresAt"=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint+2000,"expiryVersion"=1 WHERE _id=$1', [f.channel]);
    writing = Threads.appendReplyAtomic(data(f));
    const writer = await blockedWriter(pid, 'SELECT _id FROM public.messages%'); await blocked(writer, pid);
    await q('SELECT pg_sleep(GREATEST(0,("expiresAt"-FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint)/1000.0)+0.02) FROM channels WHERE _id=$1', [f.channel]);
    await holder.query('COMMIT'); await expect(writing).rejects.toMatchObject({ code: 'BR001' });
    expect(await counts(f)).toEqual({ stored: 0, replies: 0, parent: 0 });
  } finally { await holder.query('ROLLBACK'); await Promise.allSettled([writing]); holder.release(); }
});
it('rechecks a thread locked concurrently while the writer waits', async () => {
  const f = await seed(); const holder = await db._pool.connect(); let writing: ReturnType<typeof Threads.appendReplyAtomic> | undefined;
  try {
    await holder.query('BEGIN'); await holder.query('SELECT _id FROM threads WHERE _id=$1 FOR UPDATE', [f.thread]);
    const pid = Number((await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    writing = Threads.appendReplyAtomic(data(f));
    const writer = await blockedWriter(pid, 'SELECT locked FROM public.threads%'); await blocked(writer, pid);
    await holder.query('UPDATE threads SET locked=TRUE WHERE _id=$1', [f.thread]); await holder.query('COMMIT');
    await expect(writing).rejects.toThrow('Thread is locked'); expect(await counts(f)).toEqual({ stored: 0, replies: 0, parent: 0 });
  } finally { await holder.query('ROLLBACK'); await Promise.allSettled([writing]); holder.release(); }
});
it('real HTTP refuses an existing nonce row whose persisted tenant scope is corrupted', async () => {
  const f = await seed(); await Threads.appendReplyAtomic(data(f, 'corrupt-scope-nonce'));
  await q('UPDATE thread_messages SET "serverId"=$2 WHERE "threadId"=$1', [f.thread, 'not-the-canonical-server']);
  const response = await request(app).post(`/api/threads/${f.thread}/messages`).set('Authorization', `Bearer ${f.token}`).send({ content: 'Retry', clientNonce: 'corrupt-scope-nonce' });
  expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'Thread not found' }); expect(events).toEqual([]);
});
