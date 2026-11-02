/** Genuine PostgreSQL/Redis and production HTTP bearer authentication.
 * Socket handlers use typed transport recorders: this is not a native app or
 * full Socket.IO authentication/network-interruption acceptance test. */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import type { HandlerServer, HandlerSocket } from '../../socket/handler-contracts';
import type { PoolClient } from 'pg';
if (!process.env.PG_TEST_URL || !process.env.REDIS_TEST_URL) throw new Error('Explicit disposable PG_TEST_URL and REDIS_TEST_URL required');
process.env.REDIS_URL = process.env.REDIS_TEST_URL;
const db = require('../../db/loader').default as typeof import('../../db/postgres').default;
const { Messages, Users, ScheduledMessages, Threads, Members } = require('../../db/repositories') as typeof import('../../db/repositories');
const readAuthority = require('../../lib/channelReadExpiryGuard') as typeof import('../../lib/channelReadExpiryGuard');
const adapter = require('../../lib/redisAdapter') as typeof import('../../lib/redisAdapter');
const { makeToken } = require('../../middleware/auth') as typeof import('../../middleware/auth');
const { preflightChannelWrite } = require('../../lib/channelWriteExpiryGuard') as typeof import('../../lib/channelWriteExpiryGuard');
const { sendChannelMessage } = require('../../socket/handlers/messages-send') as typeof import('../../socket/handlers/messages-send');
const { ackPayloadFingerprint } = require('../../lib/ackPayloadBinding') as typeof import('../../lib/ackPayloadBinding');
const { getAckRecord } = require('../../lib/deliveryAck') as typeof import('../../lib/deliveryAck');
const policy = require('../../lib/messageContentPolicy') as typeof import('../../lib/messageContentPolicy');
const messageCache = require('../../lib/messageCache') as typeof import('../../lib/messageCache');
const { _dispatchDueForTest } = require('../../jobs/scheduledMessages') as typeof import('../../jobs/scheduledMessages');
const messagesRouter = require('../../routes/messages');
const threadsRouter = require('../../routes/threads');
const q = (sql: string, values: unknown[] = []) => db._pool.query(sql, values);
const insertFixtureMessage = (client: Pick<PoolClient, 'query'>, f: Fixture, id: string) => client.query(
  'INSERT INTO messages (_id,"channelId","serverId","userId",username,"displayName",content,"createdAt") VALUES ($1,$2,$3,$4,$5,$5,$6,$7)',
  [id, f.channel, f.server, f.user, `write-${f.user}`, 'Boundary fixture', Date.now()],
);
async function backendPid(client: PoolClient): Promise<number> {
  return Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
}
async function requireBlockedBy(waiter: number, blocker: number): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await q('SELECT $2::integer = ANY(pg_blocking_pids($1::integer)) AS blocked', [waiter, blocker])).rows[0].blocked) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('EXPECTED_CHANNEL_ROW_LOCK_NOT_OBSERVED');
}
const events: Array<{ event: string; data: unknown }> = [];
const replies: Array<{ event: string; data: unknown }> = [];
const io: HandlerServer = { to: () => ({ emit: (event, ...args) => events.push({ event, data: args[0] }) }) };
const socket: HandlerSocket = { id: 'pg-expiry-recorder', rooms: new Set(), on: () => undefined,
  join: () => undefined, leave: () => undefined, to: io.to,
  emit: (event, ...args) => replies.push({ event, data: args[0] }) };
const app = express(); app.use(express.json()); app.set('io', io); app.use('/api/messages', messagesRouter);
app.use('/api/threads', threadsRouter);
app.use((_error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(500).json({ error: 'Fixture request failed' }));
interface Fixture { user: string; server: string; channel: string; message: string; token: string }
const fixtures: Fixture[] = [];
async function seed(): Promise<Fixture> {
  const f = { user: randomUUID(), server: randomUUID(), channel: randomUUID(), message: randomUUID(), token: '' };
  fixtures.push(f);
  await q('INSERT INTO users (_id,username,"displayName",password,"createdAt") VALUES ($1,$2,$2,$3,$4)',
    [f.user, `write-${f.user}`, 'fixture-password-not-used-for-login', Date.now()]);
  await q('INSERT INTO servers (_id,name,"ownerId","createdAt") VALUES ($1,$2,$3,$4)', [f.server, 'Write expiry fixture', f.user, Date.now()]);
  await q('INSERT INTO members ("userId","serverId",roles,"joinedAt") VALUES ($1,$2,$3::jsonb,$4)', [f.user, f.server, '[]', Date.now()]);
  await q('INSERT INTO channels (_id,"serverId",name,"createdAt") VALUES ($1,$2,$3,$4)', [f.channel, f.server, 'Write expiry fixture', Date.now()]);
  await Messages.create({ _id: f.message, channelId: f.channel, serverId: f.server, userId: f.user,
    username: `write-${f.user}`, displayName: `write-${f.user}`, content: 'Original fixture message', type: 'normal', reactions: {}, createdAt: Date.now() });
  f.token = makeToken({ _id: f.user, username: `write-${f.user}`, tokenVersion: 0 });
  return f;
}
const expire = (f: Fixture) => q('UPDATE channels SET "expiresAt"=1,"expiryVersion"=1 WHERE _id=$1', [f.channel]);
async function send(f: Fixture, ackId: string, serverId = f.server) {
  const user = await Users.findById(f.user); if (!user) throw new Error('DISPOSABLE_USER_REQUIRED');
  await sendChannelMessage({ channelId: f.channel, serverId, content: 'Fixture send', ackId }, socket, io, user, new Map());
}
async function siblingChannel(f: Fixture): Promise<Fixture> {
  const channel = randomUUID();
  await q('INSERT INTO channels (_id,"serverId",name,"createdAt") VALUES ($1,$2,$3,$4)', [channel, f.server, 'Sibling fixture channel', Date.now()]);
  return { ...f, channel };
}
const edit = (f: Fixture, token = f.token) => request(app).patch(`/api/messages/${f.message}`)
  .set('Authorization', `Bearer ${token}`).send({ content: 'Edited fixture message' });
beforeAll(async () => {
  expect(Number((await q('SHOW server_version_num')).rows[0].server_version_num)).toBeGreaterThanOrEqual(160000);
  expect(await adapter.applyAdapter({})).toBe(true); expect(adapter.isRedisAvailable()).toBe(true);
  expect(await adapter.redisClient()!.ping()).toBe('PONG');
});
beforeEach(() => { events.length = 0; replies.length = 0; });
afterEach(async () => {
  jest.restoreAllMocks();
  for (const f of fixtures.splice(0)) {
    await db.scheduledMsgs.remove({ serverId: f.server });
    await q('DELETE FROM thread_messages WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM threads WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM messages WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM channel_expiry_tombstones WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM channels WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM members WHERE "serverId"=$1', [f.server]);
    await q('DELETE FROM servers WHERE _id=$1', [f.server]);
    await q('DELETE FROM users WHERE _id=$1', [f.user]);
  }
});
afterAll(async () => { await adapter.disconnect(); await db._pool.end(); });

describe('thread HTTP read availability against real PostgreSQL and Redis', () => {
  const surfaces = ['topic', 'history', 'list'] as const;
  type Surface = typeof surfaces[number];
  async function seedTopic() {
    const f = await seed();
    const thread = await Threads.insert({ channelId: f.channel, serverId: f.server, parentMessageId: f.message,
      createdBy: f.user, name: 'Private read fixture', createdAt: Date.now(), lastMessageAt: Date.now() });
    const replyId = randomUUID();
    await q('INSERT INTO thread_messages (_id,"threadId","channelId","serverId","userId",username,"displayName",content,"createdAt") VALUES ($1,$2,$3,$4,$5,$5,$5,$6,$7)',
      [replyId, thread._id, f.channel, f.server, f.user, 'Private read reply', Date.now()]);
    return { f, thread, replyId };
  }
  function read(f: Fixture, threadId: string, surface: Surface) {
    return request(app).get(surface === 'topic' ? `/api/threads/${threadId}`
      : surface === 'history' ? `/api/threads/${threadId}/messages` : `/api/threads/channel/${f.channel}`)
      .set('Authorization', `Bearer ${f.token}`);
  }
  function assertDenied(response: request.Response, surface: Surface) {
    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: surface === 'list' ? 'Channel not found' : 'Thread not found' });
  }
  it.each(surfaces)('preserves live %s content for permanent and active channels', async surface => {
    const { f, thread, replyId } = await seedTopic();
    for (const active of [false, true]) {
      if (active) await q('UPDATE channels SET "expiresAt"=$2,"expiryVersion"=1 WHERE _id=$1', [f.channel, Date.now() + 60000]);
      const response = await read(f, thread._id, surface);
      expect(response.status).toBe(200);
      if (surface === 'topic') expect(response.body).toMatchObject({ _id: thread._id, name: 'Private read fixture' });
      else if (surface === 'history') expect(response.body).toEqual([expect.objectContaining({ _id: replyId, content: 'Private read reply' })]);
      else expect(response.body).toEqual([expect.objectContaining({ _id: thread._id, name: 'Private read fixture' })]);
    }
  });
  it.each(surfaces)('refuses expired %s content even for the owner', async surface => {
    const { f, thread } = await seedTopic(); await expire(f);
    assertDenied(await read(f, thread._id, surface), surface);
  });
  it.each(surfaces)('refuses tombstoned %s content while its channel row remains permanent', async surface => {
    const { f, thread } = await seedTopic();
    await q('INSERT INTO channel_expiry_tombstones ("channelId","serverId","expiredAt","expiryVersion","recordedAt") VALUES ($1,$2,1,1,1)', [f.channel, f.server]);
    assertDenied(await read(f, thread._id, surface), surface);
  });
  it.each(surfaces)('refuses orphaned %s content after canonical channel deletion', async surface => {
    const { f, thread } = await seedTopic(); await q('DELETE FROM channels WHERE _id=$1', [f.channel]);
    assertDenied(await read(f, thread._id, surface), surface);
  });
  it.each(surfaces)('rechecks %s after expiry during real membership lookup', async surface => {
    const { f, thread } = await seedTopic();
    const original = Members.findOne.bind(Members);
    jest.spyOn(Members, 'findOne').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(f); return result; });
    assertDenied(await read(f, thread._id, surface), surface);
  });
  it('suppresses history that expires during its real SQL lookup', async () => {
    const { f, thread } = await seedTopic(); const original = Threads.findMessages.bind(Threads);
    jest.spyOn(Threads, 'findMessages').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(f); return result; });
    assertDenied(await read(f, thread._id, 'history'), 'history');
  });
  it('suppresses the list that expires during its real SQL lookup', async () => {
    const { f, thread } = await seedTopic(); const original = Threads.findByChannel.bind(Threads);
    jest.spyOn(Threads, 'findByChannel').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(f); return result; });
    assertDenied(await read(f, thread._id, 'list'), 'list');
  });
  for (const final of [false, true]) {
    it.each(surfaces)(`returns 503 when the ${final ? 'final' : 'initial'} %s authority fails`, async surface => {
      const { f, thread } = await seedTopic(); const original = readAuthority.channelLiveForMessageRead;
      const fault = jest.spyOn(readAuthority, 'channelLiveForMessageRead');
      if (final) fault.mockImplementationOnce(original);
      fault.mockRejectedValueOnce(new Error('Controlled read-authority failure'));
      const response = await read(f, thread._id, surface);
      expect(response.status).toBe(503); expect(response.body).toEqual({ error: 'Channel availability could not be verified' });
      expect(events).toEqual([]);
    });
  }
});

// Disposable, non-owner SQL caller. Role/grants/temp tables and any attempted
// writes are rolled back together, including when an assertion fails.
async function asUnprivilegedWriter(run: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await db._pool.connect();
  const role = `p7_fence_${randomUUID().replace(/-/g, '')}`;
  try {
    await client.query('BEGIN');
    await client.query(`CREATE ROLE "${role}" NOLOGIN`);
    await client.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON public.channels, public.messages, public.threads, public.thread_messages, public.channel_expiry_tombstones TO "${role}"`);
    const database = String((await client.query('SELECT current_database() AS name')).rows[0].name).replace(/"/g, '""');
    await client.query(`GRANT TEMP ON DATABASE "${database}" TO "${role}"`);
    await client.query(`SET LOCAL ROLE "${role}"`);
    const privilege = (await client.query("SELECT current_user AS name, has_table_privilege(current_user,'public.messages','TRIGGER') AS trigger_privilege, rolsuper FROM pg_roles WHERE rolname=current_user")).rows[0];
    expect(privilege).toMatchObject({ name: role, trigger_privilege: false, rolsuper: false });
    await run(client);
  } finally { await client.query('ROLLBACK'); client.release(); }
}

describe('canonical fence relation lookup under an unprivileged caller search path', () => {
  const shadowChannels = (client: PoolClient) => client.query('CREATE TEMP TABLE channels (_id TEXT,"serverId" TEXT,"expiresAt" BIGINT,"expiryVersion" BIGINT)');

  it('refuses an expired public channel even when a temporary channels row claims it is permanent', async () => {
    const f = await seed(); await expire(f);
    await asUnprivilegedWriter(async client => {
      await shadowChannels(client);
      await client.query('INSERT INTO pg_temp.channels VALUES ($1,$2,NULL,0)', [f.channel, f.server]);
      await expect(insertFixtureMessage(client, f, randomUUID())).rejects.toMatchObject({ code: 'BR001' });
    });
  });

  it('refuses a canonical tombstone hidden by an empty temporary tombstone table', async () => {
    const f = await seed();
    await q('INSERT INTO channel_expiry_tombstones ("channelId","serverId","expiredAt","expiryVersion","recordedAt") VALUES ($1,$2,1,1,1)', [f.channel, f.server]);
    await asUnprivilegedWriter(async client => {
      await client.query('CREATE TEMP TABLE channel_expiry_tombstones ("channelId" TEXT)');
      await expect(insertFixtureMessage(client, f, randomUUID())).rejects.toMatchObject({ code: 'BR001' });
    });
  });

  it('refuses a wrong-scope parent message despite its forged temporary messages counterpart', async () => {
    const f = await seed(), sibling = await siblingChannel(f);
    await asUnprivilegedWriter(async client => {
      await client.query('CREATE TEMP TABLE messages (_id TEXT,"channelId" TEXT,"serverId" TEXT)');
      await client.query('INSERT INTO pg_temp.messages VALUES ($1,$2,$3)', [f.message, sibling.channel, f.server]);
      await expect(client.query('INSERT INTO public.threads (_id,"channelId","serverId","parentMessageId","createdBy","createdAt","lastMessageAt") VALUES ($1,$2,$3,$4,$5,1,1)', [randomUUID(), sibling.channel, f.server, f.message, f.user]))
        .rejects.toMatchObject({ code: 'BR001' });
    });
  });

  it('refuses a wrong-scope reply despite a forged temporary thread', async () => {
    const f = await seed(), sibling = await siblingChannel(f);
    const thread = await Threads.insert({ channelId: f.channel, serverId: f.server, parentMessageId: f.message, createdBy: f.user, lastMessageAt: Date.now() });
    await asUnprivilegedWriter(async client => {
      await client.query('CREATE TEMP TABLE threads (_id TEXT,"channelId" TEXT,"serverId" TEXT)');
      await client.query('INSERT INTO pg_temp.threads VALUES ($1,$2,$3)', [thread._id, sibling.channel, f.server]);
      await expect(client.query('INSERT INTO public.thread_messages (_id,"threadId","channelId","serverId","userId",username,"displayName",content,"createdAt") VALUES ($1,$2,$3,$4,$5,$5,$5,$6,1)', [randomUUID(), thread._id, sibling.channel, f.server, f.user, 'Must refuse']))
        .rejects.toMatchObject({ code: 'BR001' });
    });
  });

  it('validates tombstone ownership against the actual channel instead of a temporary impostor', async () => {
    const f = await seed(), other = await seed();
    await asUnprivilegedWriter(async client => {
      await shadowChannels(client);
      await client.query('INSERT INTO pg_temp.channels VALUES ($1,$2,NULL,0)', [f.channel, other.server]);
      await expect(client.query('INSERT INTO public.channel_expiry_tombstones ("channelId","serverId","expiredAt","expiryVersion","recordedAt") VALUES ($1,$2,1,1,1)', [f.channel, other.server]))
        .rejects.toMatchObject({ code: 'BR002' });
    });
  });

  it('admits valid public content when empty temporary names shadow every lookup table', async () => {
    const f = await seed(), id = randomUUID();
    await asUnprivilegedWriter(async client => {
      await shadowChannels(client);
      await client.query('CREATE TEMP TABLE channel_expiry_tombstones ("channelId" TEXT)');
      await client.query('SET LOCAL search_path = pg_temp, public');
      const before = (await client.query('SHOW search_path')).rows;
      await insertFixtureMessage(client, f, id);
      expect((await client.query('SHOW search_path')).rows).toEqual(before);
      expect((await client.query('SELECT count(*)::integer AS n FROM public.messages WHERE _id=$1', [id])).rows[0].n).toBe(1);
    });
    expect((await q('SELECT count(*)::integer AS n FROM public.messages WHERE _id=$1', [id])).rows[0].n).toBe(0);
  });

  it('pins all three guards locally without SECURITY DEFINER privilege elevation', async () => {
    const names = ['messages_channel_write_fence', 'channel_tombstone_write_interlock', 'thread_channel_write_fence'];
    const rows = (await q('SELECT proname,prosecdef,proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 AND p.proname=ANY($2::text[])', ['public', names])).rows;
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatchObject({ prosecdef: false, proconfig: ['search_path=pg_catalog, public, pg_temp'] });
  });

  it('refuses a populated lookup-hardening downgrade without losing data or function settings', async () => {
    const f = await seed(), client = await db._pool.connect();
    const down = readFileSync(path.join(__dirname, '../../db/migrations_pg/rollback/089_channel_fence_canonical_search_path.down.sql'), 'utf8');
    try {
      await client.query('BEGIN'); await client.query('SAVEPOINT protected_down');
      await expect(client.query(down)).rejects.toThrow('refusing canonical fence lookup downgrade');
      await client.query('ROLLBACK TO SAVEPOINT protected_down');
      expect((await client.query('SELECT count(*)::integer AS n FROM public.messages WHERE _id=$1', [f.message])).rows[0].n).toBe(1);
      expect((await client.query("SELECT proconfig FROM pg_proc WHERE oid='public.messages_channel_write_fence()'::regprocedure")).rows[0].proconfig)
        .toEqual(['search_path=pg_catalog, public, pg_temp']);
    } finally { await client.query('ROLLBACK'); client.release(); }
  });
});

it('proves permanent and active parent availability using the actual SQL clock', async () => {
  const f = await seed(); expect(await preflightChannelWrite(f.channel, f.server)).toBe('live');
  await q('UPDATE channels SET "expiresAt"=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT+120000,"expiryVersion"=1 WHERE _id=$1', [f.channel]);
  expect(await preflightChannelWrite(f.channel, f.server)).toBe('live');
});

it.each(['expired', 'tombstoned', 'wrong-tenant'])('refuses %s SQL authority and does not write or acknowledge', async state => {
  const f = await seed();
  if (state === 'expired') await expire(f);
  if (state === 'tombstoned') await q('INSERT INTO channel_expiry_tombstones ("channelId","serverId","expiredAt","expiryVersion","recordedAt") VALUES ($1,$2,1,1,2)', [f.channel, f.server]);
  const tenant = state === 'wrong-tenant' ? randomUUID() : f.server;
  expect(await preflightChannelWrite(f.channel, tenant)).toBe('denied');
  await send(f, randomUUID(), tenant);
  expect(replies).toEqual([expect.objectContaining({ event: 'error:message', data: expect.objectContaining({ code: state === 'wrong-tenant' ? 'NOT_A_MEMBER' : 'CHANNEL_NOT_FOUND' }) })]);
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "channelId"=$1', [f.channel])).rows[0].count).toBe(1);
  expect(events).toEqual([]);
});

it('authenticates a live HTTP edit, then refuses an expired parent without another edit', async () => {
  const f = await seed(); expect((await edit(f)).status).toBe(200); await expire(f); events.length = 0;
  expect((await edit(f)).status).toBe(404); expect(events).toEqual([]);
  expect((await q('SELECT content FROM messages WHERE _id=$1', [f.message])).rows[0].content).toBe('Edited fixture message');
});

it('enforces actual bearer revocation and other-account visibility', async () => {
  const a = await seed(), b = await seed(); expect((await edit(a, b.token)).status).toBe(403);
  await q('UPDATE users SET "tokenVersion"=1 WHERE _id=$1', [a.user]); expect((await edit(a)).status).toBe(401);
  expect((await q('SELECT content FROM messages WHERE _id=$1', [a.message])).rows[0].content).toBe('Original fixture message');
});

it('deduplicates same-ID replay through real Redis/PG, then refuses replay after expiry', async () => {
  const f = await seed(), ackId = randomUUID(); await send(f, ackId);
  expect(replies.filter(r => r.event === 'message:ack')).toHaveLength(1);
  const originalAck = replies.filter(r => r.event === 'message:ack')[0]!.data;
  expect(originalAck).toMatchObject({ ackId, channelId: f.channel });
  // Discard that recorder acknowledgement; the second handler invocation retries the same ID.
  replies.length = 0; events.length = 0; await send(f, ackId);
  expect(replies.filter(r => r.event === 'message:ack')).toHaveLength(1); expect(events).toEqual([]);
  expect(replies.filter(r => r.event === 'message:ack')[0]!.data).toEqual(originalAck);
  await adapter.cache.del(`msg:ack:${f.user}:${ackId}`);
  replies.length = 0; await send(f, ackId);
  expect(replies).toEqual([expect.objectContaining({ event: 'message:ack', data: originalAck })]);
  expect(events).toEqual([]);
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "userId"=$1 AND "ackId"=$2', [f.user, ackId])).rows[0].count).toBe(1);
  await expire(f); replies.length = 0; await send(f, ackId);
  expect(replies).toEqual([expect.objectContaining({ data: expect.objectContaining({ code: 'CHANNEL_NOT_FOUND' }) })]);
});

it('isolates identical acknowledgement IDs across accounts in actual persisted rows', async () => {
  const a = await seed(), b = await seed(), ackId = randomUUID(); await Promise.all([send(a, ackId), send(b, ackId)]);
  const rows = (await q('SELECT "userId","channelId" FROM messages WHERE "ackId"=$1', [ackId])).rows;
  expect(rows).toEqual(expect.arrayContaining([{ userId: a.user, channelId: a.channel }, { userId: b.user, channelId: b.channel }]));
  expect(rows).toHaveLength(2);
});

it.each(['cache-hit', 'cache-miss'])('refuses the same account replaying an ACK into another channel (%s)', async mode => {
  const f = await seed(), other = await siblingChannel(f), ackId = randomUUID();
  await send(f, ackId);
  const canonical = (await q('SELECT _id FROM messages WHERE "userId"=$1 AND "ackId"=$2', [f.user, ackId])).rows[0]._id;
  expect(replies).toEqual([expect.objectContaining({ event: 'message:ack', data: expect.objectContaining({ ackId, messageId: canonical, channelId: f.channel }) })]);
  if (mode === 'cache-miss') {
    await adapter.cache.del(`msg:ack:${f.user}:${ackId}`);
    expect(await getAckRecord(ackId, f.user)).toBeNull();
  }
  replies.length = 0; events.length = 0;
  await send(other, ackId);
  expect(replies).toEqual([expect.objectContaining({ event: 'error:message', data: expect.objectContaining({ code: 'NONCE_CONFLICT', ackId }) })]);
  expect(JSON.stringify(replies)).not.toContain(canonical);
  expect(events).toEqual([]);
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "userId"=$1 AND "ackId"=$2', [f.user, ackId])).rows[0].count).toBe(1);
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "channelId"=$1', [other.channel])).rows[0].count).toBe(0);
  expect(await getAckRecord(ackId, f.user)).toEqual(mode === 'cache-hit'
    ? expect.objectContaining({ messageId: canonical, channelId: f.channel, userId: f.user }) : null);
  replies.length = 0;
  await send(f, ackId);
  expect(replies).toEqual([expect.objectContaining({ event: 'message:ack', data: expect.objectContaining({ ackId, messageId: canonical, channelId: f.channel }) })]);
  expect(events).toEqual([]);
});

it.each(['same-channel', 'different-channel'])('binds concurrent same-ID INSERTs to one canonical row (%s)', async scope => {
  const f = await seed(), other = scope === 'same-channel' ? f : await siblingChannel(f), ackId = randomUUID();
  const create = Messages.create.bind(Messages);
  let arrivals = 0;
  let release: () => void = () => { throw new Error('INSERT barrier not initialized'); };
  const bothAtInsert = new Promise<void>(resolve => { release = resolve; });
  jest.spyOn(Messages, 'create').mockImplementation(async data => {
    arrivals += 1;
    if (arrivals === 2) release();
    await bothAtInsert;
    return create(data);
  });
  await Promise.all([send(f, ackId), send(other, ackId)]);
  expect(arrivals).toBe(2);
  const rows = (await q('SELECT _id,"channelId" FROM messages WHERE "userId"=$1 AND "ackId"=$2', [f.user, ackId])).rows;
  expect(rows).toHaveLength(1);
  const acknowledgements = replies.filter(r => r.event === 'message:ack');
  expect(acknowledgements).toHaveLength(scope === 'same-channel' ? 2 : 1);
  for (const ack of acknowledgements) expect(ack.data).toMatchObject({ ackId, messageId: rows[0]._id, channelId: rows[0].channelId });
  expect(replies.filter(r => r.event === 'error:message')).toEqual(scope === 'same-channel' ? []
    : [expect.objectContaining({ data: expect.objectContaining({ code: 'NONCE_CONFLICT', ackId }) })]);
  expect(events.filter(e => e.event === 'message:new')).toHaveLength(1);
  expect(events.filter(e => e.event === 'message:new')[0]).toMatchObject({ data: { _id: rows[0]._id, channelId: rows[0].channelId } });
});

it.each(['missing-message', 'object-message', 'invalid-time', 'foreign-owner', 'object-tmp'])('recovers the canonical persisted ACK from corrupt real Redis data (%s)', async corruption => {
  const f = await seed(), ackId = randomUUID(); await send(f, ackId);
  const original = replies.filter(r => r.event === 'message:ack')[0]!.data;
  const canonical = await getAckRecord(ackId, f.user);
  expect(canonical).not.toBeNull();
  const damaged: Record<string, unknown> = { ...canonical };
  if (corruption === 'missing-message') delete damaged.messageId;
  if (corruption === 'object-message') damaged.messageId = { notAnId: true };
  if (corruption === 'invalid-time') damaged.ts = 'invalid';
  if (corruption === 'foreign-owner') damaged.userId = randomUUID();
  if (corruption === 'object-tmp') damaged.tmpId = { notAnId: true };
  await adapter.cache.set(`msg:ack:${f.user}:${ackId}`, damaged, 300);
  expect(await getAckRecord(ackId, f.user)).toBeNull();
  replies.length = 0; events.length = 0; await send(f, ackId);
  expect(replies).toEqual([expect.objectContaining({ event: 'message:ack', data: original })]);
  expect(events).toEqual([]);
  expect(await getAckRecord(ackId, f.user)).toEqual(canonical);
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "userId"=$1 AND "ackId"=$2', [f.user, ackId])).rows[0].count).toBe(1);
});

it.each(['forged-id', 'forged-timestamp', 'foreign-row-id'])(
  'reconciles a structurally valid but untrusted Redis ACK with the real PostgreSQL row (%s)',
  async corruption => {
    const f = await seed(), ackId = randomUUID();
    await send(f, ackId);
    const initial = replies.filter(r => r.event === 'message:ack')[0]!.data;
    const canonical = await getAckRecord(ackId, f.user);
    expect(canonical).not.toBeNull();
    const forged: Record<string, unknown> = { ...canonical };
    if (corruption === 'forged-id') forged.messageId = randomUUID();
    if (corruption === 'forged-timestamp') forged.ts = Number(canonical!.ts) + 10000;
    if (corruption === 'foreign-row-id') {
      const other = await seed();
      forged.messageId = other.message;
    }
    await adapter.cache.set(`msg:ack:${f.user}:${ackId}`, forged, 300);
    // Structural validation alone accepts these fields; only the persisted
    // per-user unique ACK row can prove their actual identity and timestamp.
    expect(await getAckRecord(ackId, f.user)).toMatchObject(forged);
    replies.length = 0; events.length = 0;
    await send(f, ackId);
    expect(replies).toEqual([expect.objectContaining({ event: 'message:ack', data: initial })]);
    expect(events).toEqual([]);
    expect(await getAckRecord(ackId, f.user)).toEqual(canonical);
    expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "userId"=$1 AND "ackId"=$2',
      [f.user, ackId])).rows[0].count).toBe(1);
  },
);

it.each(['wrong-channel', 'wrong-user'])(
  'restores a canonical real PostgreSQL ACK despite forged Redis scope (%s)',
  async corruption => {
    const f = await seed(), ackId = randomUUID();
    await send(f, ackId);
    const initial = replies.filter(r => r.event === 'message:ack')[0]!.data;
    const canonical = await getAckRecord(ackId, f.user);
    expect(canonical).not.toBeNull();
    const forged = {
      ...canonical,
      ...(corruption === 'wrong-channel' ? { channelId: randomUUID() } : { userId: randomUUID() }),
    };
    await adapter.cache.set(`msg:ack:${f.user}:${ackId}`, forged, 300);
    replies.length = 0; events.length = 0;
    await send(f, ackId);
    expect(replies).toEqual([expect.objectContaining({ event: 'message:ack', data: initial })]);
    expect(events).toEqual([]);
    expect(await getAckRecord(ackId, f.user)).toEqual(canonical);
    expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "userId"=$1 AND "ackId"=$2',
      [f.user, ackId])).rows[0].count).toBe(1);
  },
);

it('persists a payload fingerprint with the real row and binds replay content to it', async () => {
  const f = await seed(), ackId = randomUUID();
  const user = await Users.findById(f.user); if (!user) throw new Error('DISPOSABLE_USER_REQUIRED');
  const sendAs = (content: string) => sendChannelMessage(
    { channelId: f.channel, serverId: f.server, content, ackId }, socket, io, user, new Map());

  await sendAs('binding original');
  const row = (await q('SELECT _id,"ackFingerprint" FROM messages WHERE "userId"=$1 AND "ackId"=$2',
    [f.user, ackId])).rows[0];
  expect(row.ackFingerprint).toMatch(/^[0-9a-f]{64}$/);
  expect(row.ackFingerprint).toBe(ackPayloadFingerprint({ type: 'normal', content: 'binding original' }));

  // Faithful replay still acknowledges the canonical row.
  replies.length = 0; events.length = 0;
  await sendAs('binding original');
  expect(replies.filter(r => r.event === 'message:ack')).toHaveLength(1);
  expect(replies.filter(r => r.event === 'message:ack')[0]!.data).toMatchObject({ ackId, messageId: row._id });
  expect(events).toEqual([]);

  // Different content under the same id is a DIFFERENT message: terminal
  // refusal, no second row, no publication, no cache rewrite.
  replies.length = 0; events.length = 0;
  await sendAs('binding different');
  expect(replies).toEqual([expect.objectContaining({
    event: 'error:message', data: expect.objectContaining({ code: 'ACK_PAYLOAD_MISMATCH', ackId }),
  })]);
  expect(events).toEqual([]);
  expect(await getAckRecord(ackId, f.user)).toMatchObject({ messageId: row._id, channelId: f.channel });
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "userId"=$1 AND "ackId"=$2',
    [f.user, ackId])).rows[0].count).toBe(1);

  // The durable row, not Redis, is the binding authority: a cache-miss
  // replay with yet other content is refused the same way.
  await adapter.cache.del(`msg:ack:${f.user}:${ackId}`);
  replies.length = 0;
  await sendAs('binding different again');
  expect(replies).toEqual([expect.objectContaining({
    event: 'error:message', data: expect.objectContaining({ code: 'ACK_PAYLOAD_MISMATCH', ackId }),
  })]);
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "userId"=$1 AND "ackId"=$2',
    [f.user, ackId])).rows[0].count).toBe(1);
});

it('keeps acknowledging real legacy rows that predate the fingerprint binding', async () => {
  const f = await seed(), ackId = randomUUID(), legacyId = randomUUID();
  await q('INSERT INTO messages (_id,"channelId","serverId","userId",username,"displayName",content,"createdAt","ackId") VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8)',
    [legacyId, f.channel, f.server, f.user, `write-${f.user}`, 'legacy binding row', Date.now(), ackId]);
  const user = await Users.findById(f.user); if (!user) throw new Error('DISPOSABLE_USER_REQUIRED');
  replies.length = 0; events.length = 0;
  await sendChannelMessage({ channelId: f.channel, serverId: f.server, content: 'different replay content', ackId },
    socket, io, user, new Map());
  expect(replies.filter(r => r.event === 'message:ack')).toHaveLength(1);
  expect(replies.filter(r => r.event === 'message:ack')[0]!.data).toMatchObject({ ackId, messageId: legacyId });
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "userId"=$1 AND "ackId"=$2',
    [f.user, ackId])).rows[0].count).toBe(1);
});

it('refuses a real message edit if the parent expires across moderation', async () => {
  const f = await seed(), original = policy.checkEditedContent;
  jest.spyOn(policy, 'checkEditedContent').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(f); return result; });
  expect((await edit(f)).status).toBe(404); expect(events).toEqual([]);
  expect((await q('SELECT content FROM messages WHERE _id=$1', [f.message])).rows[0].content).toBe('Original fixture message');
});

it('refuses a real authenticated HTTP delete response/broadcast after a committed cascade races expiry', async () => {
  const f = await seed();
  const original = messageCache.invalidateChannelMessages;
  jest.spyOn(messageCache, 'invalidateChannelMessages').mockImplementationOnce(async channelId => {
    await original(channelId);
    await expire(f);
  });
  const response = await request(app).delete(`/api/messages/${f.message}`)
    .set('Authorization', `Bearer ${f.token}`);
  expect(response.status).toBe(404);
  expect(events).toEqual([]);
  // Refusal is NOT evidence of rollback: the real SQL transaction already
  // scrubbed the row before the channel became expired.
  const row = (await q('SELECT content,"deletedAt" FROM messages WHERE _id=$1', [f.message])).rows[0];
  expect(row.content).toBe('[Mesaj silindi]');
  expect(row.deletedAt).not.toBeNull();
});

it('retains a committed row but suppresses publication if expiry follows its insert', async () => {
  const f = await seed(), original = Messages.create.bind(Messages), ackId = randomUUID();
  jest.spyOn(Messages, 'create').mockImplementationOnce(async data => { const result = await original(data); await expire(f); return result; });
  await send(f, ackId); expect(events).toEqual([]);
  expect(replies).toEqual([expect.objectContaining({ data: expect.objectContaining({ code: 'CHANNEL_NOT_FOUND' }) })]);
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "ackId"=$1', [ackId])).rows[0].count).toBe(1);
});

it('terminates a real scheduled claim when expiry occurs during content enforcement', async () => {
  const f = await seed();
  const scheduled = await ScheduledMessages.insert({ userId: f.user, channelId: f.channel, serverId: f.server,
    username: `write-${f.user}`, displayName: `write-${f.user}`, avatarColor: '#2d9cdb', content: 'Scheduled fixture', sendAt: Date.now() - 1000 });
  const original = policy.checkMessageContent;
  jest.spyOn(policy, 'checkMessageContent').mockImplementationOnce(async (...args) => { const result = await original(...args); await expire(f); return result; });
  await _dispatchDueForTest();
  const row = await ScheduledMessages.findById(scheduled._id, f.user);
  expect(row).toMatchObject({ sent: false, failureReason: 'channel_not_live' });
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "scheduledId"=$1', [scheduled._id])).rows[0].count).toBe(0);
});

// ════════════════════════════════════════════════════════════════════════
// migrations_pg/086: the statement-time channel write fence. The preflight
// proves liveness BEFORE a write; these cases prove the database itself
// still refuses the INSERT when the channel dies between that proof and
// the statement — the residual race this migration closes.
// ════════════════════════════════════════════════════════════════════════
const fenceConstants = require('../../lib/channelWriteFenceError') as typeof import('../../lib/channelWriteFenceError');
const guardModule = require('../../lib/channelWriteExpiryGuard') as typeof import('../../lib/channelWriteExpiryGuard');

it('refuses the INSERT itself when the channel expires after preflight but before INSERT', async () => {
  const f = await seed(), ackId = randomUUID();
  await expire(f);
  // Simulate the race the fence exists for: the preflight ran while the
  // channel was still live; the expiry committed before the INSERT. Only
  // the migration 086 trigger can still refuse this write now.
  const spy = jest.spyOn(guardModule, 'preflightChannelWrite').mockResolvedValue('live');
  try {
    await send(f, ackId);
  } finally {
    spy.mockRestore();
  }
  expect(replies).toEqual([expect.objectContaining({
    event: 'error:message', data: expect.objectContaining({ code: 'CHANNEL_NOT_FOUND', ackId }),
  })]);
  expect(events).toEqual([]);
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "ackId"=$1', [ackId])).rows[0].count).toBe(0);
});

it('refuses the INSERT itself when a tombstone appears after preflight but before INSERT', async () => {
  const f = await seed(), ackId = randomUUID();
  await q('INSERT INTO channel_expiry_tombstones' +
    ' ("channelId","serverId","expiredAt","expiryVersion","recordedAt","cleanupState")' +
    ' VALUES ($1,$2,$3,1,$4,$5)', [f.channel, f.server, Date.now(), Date.now(), 'pending']);
  const spy = jest.spyOn(guardModule, 'preflightChannelWrite').mockResolvedValue('live');
  try {
    await send(f, ackId);
  } finally {
    spy.mockRestore();
  }
  expect(replies).toEqual([expect.objectContaining({
    event: 'error:message', data: expect.objectContaining({ code: 'CHANNEL_NOT_FOUND', ackId }),
  })]);
  expect(events).toEqual([]);
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "ackId"=$1', [ackId])).rows[0].count).toBe(0);
});

it('refuses a message INSERT from any writer when the channel row is missing', async () => {
  const f = await seed();
  await expect(Messages.create({
    _id: randomUUID(), channelId: randomUUID(), serverId: f.server, userId: f.user,
    username: `write-${f.user}`, displayName: `write-${f.user}`, content: 'orphan', createdAt: Date.now(),
  })).rejects.toMatchObject({ code: fenceConstants.CHANNEL_WRITE_FENCE_SQLSTATE });
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "serverId"=$1', [f.server])).rows[0].count).toBe(1);
});

it('refuses a cross-tenant message INSERT even with a valid channel row', async () => {
  const f = await seed();
  await expect(Messages.create({
    _id: randomUUID(), channelId: f.channel, serverId: randomUUID(), userId: f.user,
    username: `write-${f.user}`, displayName: `write-${f.user}`, content: 'cross-tenant', createdAt: Date.now(),
  })).rejects.toMatchObject({ code: fenceConstants.CHANNEL_WRITE_FENCE_SQLSTATE });
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "channelId"=$1', [f.channel])).rows[0].count).toBe(1);
});

it('closes the preflight-to-commit race: an expiry committed while the INSERT waits is still refused', async () => {
  const f = await seed(), id = randomUUID();
  const client = await db._pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE channels SET "expiresAt"=1,"expiryVersion"=1 WHERE _id=$1', [f.channel]);
    // The fence takes FOR SHARE on the channels row inside the INSERT, so
    // this insert must wait for the uncommitted expiry above; once that
    // commits, the re-read row is expired and the INSERT is refused.
    const insert = Messages.create({
      _id: id, channelId: f.channel, serverId: f.server, userId: f.user,
      username: `write-${f.user}`, displayName: `write-${f.user}`, content: 'raced insert', createdAt: Date.now(),
    });
    await new Promise(resolve => setTimeout(resolve, 300));
    await client.query('COMMIT');
    await expect(insert).rejects.toMatchObject({ code: fenceConstants.CHANNEL_WRITE_FENCE_SQLSTATE });
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE _id=$1', [id])).rows[0].count).toBe(0);
});

it('refuses an INSERT blocked behind a channel DELETE after that DELETE commits', async () => {
  const f = await seed(), id = randomUUID();
  const writer = await db._pool.connect(), deleter = await db._pool.connect();
  let pending: Promise<unknown> | undefined;
  try {
    const writerPid = await backendPid(writer), deleterPid = await backendPid(deleter);
    await deleter.query('BEGIN');
    await deleter.query('DELETE FROM channels WHERE _id=$1', [f.channel]);
    await writer.query('BEGIN');
    pending = insertFixtureMessage(writer, f, id).then(() => ({ inserted: true }), error => ({ inserted: false, code: error.code }));
    await requireBlockedBy(writerPid, deleterPid);
    await deleter.query('COMMIT');
    expect(await pending).toEqual({ inserted: false, code: fenceConstants.CHANNEL_WRITE_FENCE_SQLSTATE });
  } finally {
    await deleter.query('ROLLBACK');
    await pending;
    await writer.query('ROLLBACK');
    writer.release(); deleter.release();
  }
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE _id=$1', [id])).rows[0].count).toBe(0);
});

it('rolls back an entire multi-row INSERT when one parent is expired', async () => {
  const f = await seed(), other = await siblingChannel(f), first = randomUUID(), second = randomUUID();
  await expire(other);
  await expect(q('INSERT INTO messages (_id,"channelId","serverId","userId",username,"displayName",content,"createdAt") VALUES ($1,$3,$5,$6,$6,$6,$7,$8),($2,$4,$5,$6,$6,$6,$7,$8)',
    [first, second, f.channel, other.channel, f.server, f.user, 'Mixed batch', Date.now()]))
    .rejects.toMatchObject({ code: fenceConstants.CHANNEL_WRITE_FENCE_SQLSTATE });
  expect((await q('SELECT count(*)::integer AS count FROM messages WHERE _id=ANY($1::text[])', [[first, second]])).rows[0].count).toBe(0);
});

it.each(['live', 'expired'])('runs the fence before ON CONFLICT DO NOTHING (%s parent)', async state => {
  const f = await seed();
  if (state === 'expired') await expire(f);
  const duplicate = q('INSERT INTO messages (_id,"channelId","serverId","userId",username,"displayName",content,"createdAt") VALUES ($1,$2,$3,$4,$4,$4,$5,$6) ON CONFLICT (_id) DO NOTHING',
    [f.message, f.channel, f.server, f.user, 'Must not replace original', Date.now()]);
  if (state === 'expired') await expect(duplicate).rejects.toMatchObject({ code: fenceConstants.CHANNEL_WRITE_FENCE_SQLSTATE });
  else expect((await duplicate).rowCount).toBe(0);
  expect((await q('SELECT content FROM messages WHERE _id=$1', [f.message])).rows[0].content).toBe('Original fixture message');
});

it('keeps moderation and retention UPDATEs available after parent expiry', async () => {
  const f = await seed(); await expire(f);
  expect((await q('UPDATE messages SET content=$2,"deletedAt"=$3,"deletedBy"=$4 WHERE _id=$1',
    [f.message, '[Mesaj silindi]', Date.now(), f.user])).rowCount).toBe(1);
  expect((await q('SELECT content,"deletedAt" IS NOT NULL AS deleted FROM messages WHERE _id=$1', [f.message])).rows[0])
    .toEqual({ content: '[Mesaj silindi]', deleted: true });
});

describe('086 known limitations — characterization, not full commit-time acceptance', () => {
  it('still commits a row if only the database clock passes expiry after its INSERT', async () => {
    const f = await seed(), id = randomUUID(), writer = await db._pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('UPDATE channels SET "expiresAt"=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT+2000,"expiryVersion"=1 WHERE _id=$1', [f.channel]);
      await insertFixtureMessage(writer, f, id);
      expect((await writer.query('SELECT "expiresAt">FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT AS live FROM channels WHERE _id=$1', [f.channel])).rows[0].live).toBe(true);
      await writer.query('SELECT pg_sleep(GREATEST(0,("expiresAt"-FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT)/1000.0)+0.02) FROM channels WHERE _id=$1', [f.channel]);
      expect((await writer.query('SELECT "expiresAt"<=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT AS expired FROM channels WHERE _id=$1', [f.channel])).rows[0].expired).toBe(true);
      // Current BEFORE INSERT trigger has already run. COMMIT does not repeat it.
      await writer.query('COMMIT');
    } finally {
      await writer.query('ROLLBACK'); writer.release();
    }
    expect((await q('SELECT count(*)::integer AS count FROM messages WHERE _id=$1', [id])).rows[0].count).toBe(1);
    expect(await preflightChannelWrite(f.channel, f.server)).toBe('denied');
  });

});

const insertTombstone = (client: Pick<PoolClient, 'query'>, f: Pick<Fixture, 'channel' | 'server'>) => client.query(
  'INSERT INTO channel_expiry_tombstones ("channelId","serverId","expiredAt","expiryVersion","recordedAt") VALUES ($1,$2,1,1,2)',
  [f.channel, f.server],
);

type ThreadFixture = Fixture & { thread: string };
type ThreadWrite = 'thread' | 'reply';
const insertThread = (client: Pick<PoolClient, 'query'>, f: Fixture, id: string, parent: string | null = null) => client.query(
  'INSERT INTO threads (_id,"channelId","serverId","parentMessageId",name,"createdBy","createdAt","lastMessageAt") VALUES ($1,$2,$3,$4,$5,$6,1,1)',
  [id, f.channel, f.server, parent, 'Boundary topic', f.user],
);
const insertReply = (client: Pick<PoolClient, 'query'>, f: ThreadFixture, id: string) => client.query(
  'INSERT INTO thread_messages (_id,"threadId","channelId","serverId","userId",username,"displayName",content,"createdAt") VALUES ($1,$2,$3,$4,$5,$5,$5,$6,1)',
  [id, f.thread, f.channel, f.server, f.user, 'Boundary reply'],
);
async function seedThread(): Promise<ThreadFixture> {
  const f = { ...await seed(), thread: randomUUID() };
  await insertThread(db._pool, f, f.thread);
  return f;
}
const threadWrite = (kind: ThreadWrite, client: Pick<PoolClient, 'query'>, f: ThreadFixture, id: string) =>
  kind === 'thread' ? insertThread(client, f, id) : insertReply(client, f, id);
async function blockedOperation(
  hold: (client: PoolClient) => Promise<unknown>,
  write: (client: PoolClient) => Promise<unknown>,
  end: 'COMMIT' | 'ROLLBACK',
  code?: string,
  beforeRelease?: () => Promise<unknown>,
) {
  const holder = await db._pool.connect(), waiter = await db._pool.connect();
  let pending: Promise<unknown> | undefined, checked: Promise<unknown> | undefined;
  try {
    await holder.query('BEGIN'); await hold(holder);
    const holderPid = await backendPid(holder), waiterPid = await backendPid(waiter);
    pending = write(waiter);
    checked = code ? expect(pending).rejects.toMatchObject({ code }) : expect(pending).resolves.toMatchObject({ rowCount: 1 });
    await requireBlockedBy(waiterPid, holderPid);
    await beforeRelease?.();
    await holder.query(end); await checked;
  } finally {
    await holder.query('ROLLBACK'); await pending?.catch(() => undefined);
    await checked?.catch(() => undefined);
    holder.release(); waiter.release();
  }
}

describe('088 real thread/channel ownership and expiry admission', () => {
  it.each(['thread', 'reply'] as const)('admits a %s in permanent and active channels', async kind => {
    const f = await seedThread();
    await expect(threadWrite(kind, db._pool, f, randomUUID())).resolves.toMatchObject({ rowCount: 1 });
    await q('UPDATE channels SET "expiresAt"=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT+120000 WHERE _id=$1', [f.channel]);
    await expect(threadWrite(kind, db._pool, f, randomUUID())).resolves.toMatchObject({ rowCount: 1 });
  });

  it.each(['thread', 'reply'] as const)('refuses %s INSERTs with expired, tombstoned or missing parents', async kind => {
    for (const state of ['expired', 'tombstoned', 'missing'] as const) {
      const f = await seedThread();
      if (state === 'expired') await expire(f);
      if (state === 'tombstoned') await insertTombstone(db._pool, f);
      if (state === 'missing') await q('DELETE FROM channels WHERE _id=$1', [f.channel]);
      await expect(threadWrite(kind, db._pool, f, randomUUID())).rejects.toMatchObject({ code: 'BR001' });
    }
  });

  it.each(['thread', 'reply'] as const)('rejects cross-tenant %s INSERTs independently of application preflight', async kind => {
    const f = await seedThread(), other = await seedThread();
    await expect(threadWrite(kind, db._pool, { ...f, server: other.server }, randomUUID()))
      .rejects.toMatchObject({ code: 'BR001', detail: 'channel_tenant_mismatch' });
  });

  it('requires the referenced thread and its canonical channel/server scope', async () => {
    const f = await seedThread(), other = await seedThread(), alternate = randomUUID();
    await q('INSERT INTO channels (_id,"serverId",name,"createdAt") VALUES ($1,$2,$1,1)', [alternate, f.server]);
    for (const invalid of [{ ...f, thread: randomUUID() }, { ...f, channel: alternate }, { ...f, thread: other.thread }]) {
      await expect(insertReply(db._pool, invalid, randomUUID())).rejects.toMatchObject({ code: 'BR001' });
    }
  });

  it('allows forum NULL parents and valid message-rooted creation, refusing missing/wrong-scope parents', async () => {
    const f = await seedThread(), other = await seedThread();
    await expect(insertThread(db._pool, f, randomUUID(), f.message)).resolves.toMatchObject({ rowCount: 1 });
    for (const parent of [randomUUID(), other.message]) {
      await expect(insertThread(db._pool, f, randomUUID(), parent)).rejects.toMatchObject({ code: 'BR001' });
    }
    // Real repository transaction preserves parent tagging and duplicate result.
    const result = await Threads.createForParentAtomic({ channelId: f.channel, serverId: f.server, parentMessageId: f.message, createdBy: f.user });
    expect(result.created).toBe(false); // valid thread above already owns this parent
    const fresh = await seedThread();
    const created = await Threads.createForParentAtomic({ channelId: fresh.channel, serverId: fresh.server, parentMessageId: fresh.message, createdBy: fresh.user });
    expect(created.created).toBe(true);
    expect((await q('SELECT "threadId" FROM messages WHERE _id=$1', [fresh.message])).rows[0].threadId).toBe(created.thread._id);
  });

  it.each(['thread', 'reply'] as const)('waits for expiry UPDATE then refuses %s on commit, admits after rollback', async kind => {
    for (const end of ['COMMIT', 'ROLLBACK'] as const) {
      const f = await seedThread();
      await blockedOperation(
        client => client.query('UPDATE channels SET "expiresAt"=1 WHERE _id=$1', [f.channel]),
        client => threadWrite(kind, client, f, randomUUID()), end, end === 'COMMIT' ? 'BR001' : undefined,
      );
    }
  });

  it.each(['thread', 'reply'] as const)('waits for tombstone COMMIT/ROLLBACK before deciding a %s INSERT', async kind => {
    for (const end of ['COMMIT', 'ROLLBACK'] as const) {
      const f = await seedThread();
      await blockedOperation(client => insertTombstone(client, f), client => threadWrite(kind, client, f, randomUUID()), end, end === 'COMMIT' ? 'BR001' : undefined);
    }
  });

  it.each(['thread', 'reply'] as const)('holds the channel lock for a %s so an unlocked tombstoner cannot commit first', async kind => {
    const f = await seedThread();
    await blockedOperation(client => threadWrite(kind, client, f, randomUUID()), client => insertTombstone(client, f), 'COMMIT');
    expect(await preflightChannelWrite(f.channel, f.server)).toBe('denied');
  });

  it.each(['REPEATABLE READ', 'SERIALIZABLE'] as const)('refuses stale %s snapshots for both metadata and replies after tombstone commit', async isolation => {
    for (const kind of ['thread', 'reply'] as const) {
      const f = await seedThread(), writer = await db._pool.connect();
      try {
        await writer.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await writer.query('SELECT _id FROM channels WHERE _id=$1', [f.channel]);
        await insertTombstone(db._pool, f);
        await expect(threadWrite(kind, writer, f, randomUUID())).rejects.toMatchObject({ code: '40001' });
      } finally { await writer.query('ROLLBACK'); writer.release(); }
    }
  });

  it('observes a locked thread changing scope before admitting a waiting reply', async () => {
    const f = await seedThread(), other = await seedThread();
    await blockedOperation(client => client.query('UPDATE threads SET "channelId"=$2,"serverId"=$3 WHERE _id=$1', [f.thread, other.channel, other.server]),
      client => insertReply(client, f, randomUUID()), 'COMMIT', 'BR001');
    // Restore only this fixture for server-scoped cleanup (UPDATE remains allowed).
    await q('UPDATE threads SET "channelId"=$2,"serverId"=$3 WHERE _id=$1', [f.thread, f.channel, f.server]);
  });

  it.each(['thread', 'reply'] as const)('rechecks SQL time after waiting for the %s reference lock', async kind => {
    const f = await seedThread();
    await q('UPDATE channels SET "expiresAt"=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT+2000 WHERE _id=$1', [f.channel]);
    await blockedOperation(
      client => client.query(kind === 'thread' ? 'SELECT _id FROM messages WHERE _id=$1 FOR UPDATE' : 'SELECT _id FROM threads WHERE _id=$1 FOR UPDATE', [kind === 'thread' ? f.message : f.thread]),
      client => kind === 'thread' ? insertThread(client, f, randomUUID(), f.message) : insertReply(client, f, randomUUID()),
      'COMMIT', 'BR001',
      () => q('SELECT pg_sleep(GREATEST(0,("expiresAt"-FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT)/1000.0)+0.02) FROM channels WHERE _id=$1', [f.channel]),
    );
  });

  it('rolls back an entire mixed-validity reply batch and checks ON CONFLICT before no-op', async () => {
    const f = await seedThread(), a = randomUUID(), b = randomUUID();
    await expect(q('INSERT INTO thread_messages (_id,"threadId","channelId","serverId","userId",username,"displayName","createdAt") VALUES ($1,$3,$4,$5,$6,$6,$6,1),($2,$7,$4,$5,$6,$6,$6,1)', [a, b, f.thread, f.channel, f.server, f.user, randomUUID()]))
      .rejects.toMatchObject({ code: 'BR001' });
    expect((await q('SELECT count(*)::integer AS n FROM thread_messages WHERE _id=ANY($1::text[])', [[a, b]])).rows[0].n).toBe(0);
    await insertReply(db._pool, f, a); await expire(f);
    await expect(q('INSERT INTO thread_messages (_id,"threadId","channelId","serverId","userId",username,"displayName","createdAt") VALUES ($1,$2,$3,$4,$5,$5,$5,1) ON CONFLICT DO NOTHING', [a, f.thread, f.channel, f.server, f.user]))
      .rejects.toMatchObject({ code: 'BR001' });
    expect((await q('UPDATE thread_messages SET content=$2 WHERE _id=$1', [a, 'retention scrub'])).rowCount).toBe(1);
    expect((await q('DELETE FROM thread_messages WHERE _id=$1', [a])).rowCount).toBe(1);
  });

  it('returns bounded HTTP refusal, no stored reply/count/event, when the real DB defeats a stale live preflight', async () => {
    const f = await seedThread(); await expire(f);
    jest.spyOn(guardModule, 'preflightChannelWrite').mockResolvedValue('live');
    const response = await request(app).post(`/api/threads/${f.thread}/messages`).set('Authorization', `Bearer ${f.token}`).send({ content: 'Must not publish', clientNonce: randomUUID() });
    expect(response.status).toBe(404); expect(response.body).toEqual({ error: 'Channel not found' });
    expect(events).toEqual([]);
    expect((await q('SELECT count(*)::integer AS n FROM thread_messages WHERE "threadId"=$1', [f.thread])).rows[0].n).toBe(0);
    expect((await q('SELECT "messageCount" FROM threads WHERE _id=$1', [f.thread])).rows[0].messageCount).toBe(0);
  });

  it('preserves real authenticated forum creation and its first reply', async () => {
    const f = await seedThread(); await q('UPDATE channels SET type=$2 WHERE _id=$1', [f.channel, 'forum']);
    const response = await request(app).post('/api/threads').set('Authorization', `Bearer ${f.token}`)
      .send({ channelId: f.channel, name: 'Valid forum topic', firstMessage: 'Valid first reply' });
    expect(response.status).toBe(201);
    expect(response.body.thread).toMatchObject({ channelId: f.channel, serverId: f.server, parentMessageId: null });
    expect((await q('SELECT content FROM thread_messages WHERE "threadId"=$1', [response.body.thread._id])).rows)
      .toEqual([{ content: 'Valid first reply' }]);
    expect(events.some(e => e.event === 'forum:thread:created')).toBe(true);
  });

  it('atomically refuses a metadata batch with a dead channel', async () => {
    const a = await seedThread(), b = await seedThread(), ids = [randomUUID(), randomUUID()]; await expire(b);
    await expect(q('INSERT INTO threads (_id,"channelId","serverId","createdBy","createdAt","lastMessageAt") VALUES ($1,$3,$4,$7,1,1),($2,$5,$6,$7,1,1)', [ids[0], ids[1], a.channel, a.server, b.channel, b.server, a.user]))
      .rejects.toMatchObject({ code: 'BR001' });
    expect((await q('SELECT count(*)::integer AS n FROM threads WHERE _id=ANY($1::text[])', [ids])).rows[0].n).toBe(0);
  });

  it('preserves legacy rows, refuses populated rollback, and recovers an interrupted migration transaction', async () => {
    const client = await db._pool.connect(), schema = `pgt_088_${randomUUID().replace(/-/g, '')}`;
    const up = readFileSync(path.join(__dirname, '../../db/migrations_pg/088_thread_channel_write_fence.sql'), 'utf8');
    const down = readFileSync(path.join(__dirname, '../../db/migrations_pg/rollback/088_thread_channel_write_fence.down.sql'), 'utf8');
    try {
      await client.query('BEGIN'); await client.query(`CREATE SCHEMA "${schema}"`); await client.query(`SET LOCAL search_path TO "${schema}"`);
      await client.query('CREATE TABLE channels (_id TEXT PRIMARY KEY,"serverId" TEXT,"expiresAt" BIGINT); CREATE TABLE messages (_id TEXT PRIMARY KEY,"channelId" TEXT,"serverId" TEXT); CREATE TABLE channel_expiry_tombstones ("channelId" TEXT); CREATE TABLE threads (_id TEXT PRIMARY KEY,"channelId" TEXT,"serverId" TEXT,"parentMessageId" TEXT); CREATE TABLE thread_messages (_id TEXT PRIMARY KEY,"threadId" TEXT,"channelId" TEXT,"serverId" TEXT)');
      await client.query("INSERT INTO threads VALUES ('historic-orphan','absent','owner',NULL)");
      await client.query(up); await client.query(up);
      expect((await client.query('SELECT count(*)::integer AS n FROM threads')).rows[0].n).toBe(1);
      await client.query('SAVEPOINT invalid_insert');
      await expect(client.query("INSERT INTO threads VALUES ('new-orphan','absent','owner',NULL)")).rejects.toMatchObject({ code: 'BR001' });
      await client.query('ROLLBACK TO SAVEPOINT invalid_insert');
      await client.query('SAVEPOINT populated_down');
      await expect(client.query(down)).rejects.toThrow('refusing write-fence rollback');
      await client.query('ROLLBACK TO SAVEPOINT populated_down');
      expect((await client.query('SELECT count(*)::integer AS n FROM threads')).rows[0].n).toBe(1);
      expect((await client.query("SELECT count(*)::integer AS n FROM pg_trigger WHERE tgrelid IN ('threads'::regclass,'thread_messages'::regclass) AND NOT tgisinternal")).rows[0].n).toBe(2);
      await client.query('DELETE FROM threads'); await client.query(down);
      expect((await client.query("SELECT to_regprocedure('thread_channel_write_fence()') AS fn")).rows[0].fn).toBeNull();
      await client.query('ALTER TABLE thread_messages RENAME TO replies_not_yet_available');
      await client.query('SAVEPOINT interrupted_up');
      await expect(client.query(up)).rejects.toMatchObject({ code: '42P01' });
      await client.query('ROLLBACK TO SAVEPOINT interrupted_up');
      expect((await client.query("SELECT to_regprocedure('thread_channel_write_fence()') AS fn")).rows[0].fn).toBeNull();
      await client.query('ALTER TABLE replies_not_yet_available RENAME TO thread_messages');
      await client.query(up);
      expect((await client.query("SELECT count(*)::integer AS n FROM pg_trigger WHERE tgrelid IN ('threads'::regclass,'thread_messages'::regclass) AND NOT tgisinternal")).rows[0].n).toBe(2);
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  it.each(['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE'] as const)('retains UNSATISFIED clock-only COMMIT evidence for replies at %s', async isolation => {
    const f = await seedThread(), id = randomUUID(), writer = await db._pool.connect();
    try {
      await writer.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      const deadline = (await writer.query('UPDATE channels SET "expiresAt"=FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT+2000 WHERE _id=$1 RETURNING "expiresAt"', [f.channel])).rows[0].expiresAt;
      await insertReply(writer, f, id);
      await writer.query('SELECT pg_sleep(GREATEST(0,($1::bigint-FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT)/1000.0)+0.02)', [deadline]);
      // A distinct backend observes the SQL deadline crossed before COMMIT.
      expect((await q('SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT >= $1::bigint AS expired', [deadline])).rows[0].expired).toBe(true);
      await writer.query('COMMIT');
    } finally { await writer.query('ROLLBACK'); writer.release(); }
    expect((await q('SELECT count(*)::integer AS n FROM thread_messages WHERE _id=$1', [id])).rows[0].n).toBe(1);
    expect(await preflightChannelWrite(f.channel, f.server)).toBe('denied');
  });
});

describe('087 database-enforced tombstone interlock', () => {
  it('makes even an unlocked tombstone writer wait for the admitted message transaction', async () => {
    const f = await seed(), id = randomUUID();
    const writer = await db._pool.connect(), tombstoner = await db._pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await writer.query('BEGIN');
      await insertFixtureMessage(writer, f, id);
      const writerPid = await backendPid(writer), tombstonerPid = await backendPid(tombstoner);
      // No explicit channel lock: the new tombstone trigger must supply it.
      pending = insertTombstone(tombstoner, f);
      await requireBlockedBy(tombstonerPid, writerPid);
      expect((await q('SELECT count(*)::integer AS n FROM channel_expiry_tombstones WHERE "channelId"=$1', [f.channel])).rows[0].n).toBe(0);
      await writer.query('COMMIT');
      await pending;
    } finally {
      await writer.query('ROLLBACK');
      await pending?.catch(() => undefined);
      writer.release(); tombstoner.release();
    }
    // Linearized BEFORE the tombstone, not a message admitted after it.
    expect((await q('SELECT count(*)::integer AS n FROM messages WHERE _id=$1', [id])).rows[0].n).toBe(1);
    expect(await preflightChannelWrite(f.channel, f.server)).toBe('denied');
  });

  it.each(['COMMIT', 'ROLLBACK'] as const)('a waiting message observes tombstone %s correctly', async end => {
    const f = await seed(), id = randomUUID();
    const tombstoner = await db._pool.connect(), writer = await db._pool.connect();
    let pending: ReturnType<typeof insertFixtureMessage> | undefined;
    let outcome: Promise<unknown> | undefined;
    try {
      await tombstoner.query('BEGIN'); await insertTombstone(tombstoner, f);
      const tombstonerPid = await backendPid(tombstoner), writerPid = await backendPid(writer);
      pending = insertFixtureMessage(writer, f, id);
      outcome = end === 'COMMIT'
        ? expect(pending).rejects.toMatchObject({ code: 'BR001', detail: 'channel_tombstoned' })
        : expect(pending).resolves.toMatchObject({ rowCount: 1 });
      await requireBlockedBy(writerPid, tombstonerPid);
      await tombstoner.query(end); await outcome;
    } finally {
      await tombstoner.query('ROLLBACK');
      await pending?.catch(() => undefined);
      await outcome;
      tombstoner.release(); writer.release();
    }
    expect((await q('SELECT count(*)::integer AS n FROM messages WHERE _id=$1', [id])).rows[0].n).toBe(end === 'COMMIT' ? 0 : 1);
  });

  it.each(['REPEATABLE READ', 'SERIALIZABLE'] as const)('rejects a stale %s message snapshot after tombstone commit', async isolation => {
    const f = await seed(), writer = await db._pool.connect();
    try {
      await writer.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      // Establish the snapshot while the channel is live, before the other commit.
      await writer.query('SELECT _id FROM channels WHERE _id=$1', [f.channel]);
      await insertTombstone(db._pool, f);
      await expect(insertFixtureMessage(writer, f, randomUUID())).rejects.toMatchObject({ code: '40001' });
    } finally { await writer.query('ROLLBACK'); writer.release(); }
  });

  it('serializes concurrent duplicate workers without a second tombstone', async () => {
    const f = await seed(), first = await db._pool.connect(), second = await db._pool.connect();
    let pending: ReturnType<typeof insertTombstone> | undefined;
    try {
      await first.query('BEGIN'); await insertTombstone(first, f);
      const firstPid = await backendPid(first), secondPid = await backendPid(second);
      pending = second.query('INSERT INTO channel_expiry_tombstones ("channelId","serverId","expiredAt","expiryVersion","recordedAt") VALUES ($1,$2,1,1,2) ON CONFLICT ("channelId") DO NOTHING', [f.channel, f.server]);
      await requireBlockedBy(secondPid, firstPid);
      await first.query('COMMIT');
      expect((await pending).rowCount).toBe(0);
    } finally {
      await first.query('ROLLBACK'); await pending?.catch(() => undefined);
      first.release(); second.release();
    }
    expect((await q('SELECT count(*)::integer AS n FROM channel_expiry_tombstones WHERE "channelId"=$1', [f.channel])).rows[0].n).toBe(1);
    expect((await q('SELECT "expiryVersion","expiresAt" FROM channels WHERE _id=$1', [f.channel])).rows[0]).toEqual({ expiryVersion: 0, expiresAt: null });
  });

  it('rolls back a mixed-tenant bulk tombstone INSERT atomically', async () => {
    const a = await seed(), b = await seed();
    await expect(q('INSERT INTO channel_expiry_tombstones ("channelId","serverId","expiredAt","expiryVersion","recordedAt") VALUES ($1,$2,1,1,2),($3,$2,1,1,2)', [a.channel, a.server, b.channel]))
      .rejects.toMatchObject({ code: 'BR002' });
    expect((await q('SELECT count(*)::integer AS n FROM channel_expiry_tombstones WHERE "channelId"=ANY($1::text[])', [[a.channel, b.channel]])).rows[0].n).toBe(0);
    expect(await preflightChannelWrite(a.channel, a.server)).toBe('live');
    expect(await preflightChannelWrite(b.channel, b.server)).toBe('live');
  });

  it('does not let ON CONFLICT hide a wrong-tenant tombstone attempt', async () => {
    const f = await seed(); await insertTombstone(db._pool, f);
    await expect(q('INSERT INTO channel_expiry_tombstones ("channelId","serverId","expiredAt","expiryVersion","recordedAt") VALUES ($1,$2,1,1,2) ON CONFLICT DO NOTHING', [f.channel, randomUUID()]))
      .rejects.toMatchObject({ code: 'BR002' });
  });

  it.each(['channelId', 'serverId'] as const)('refuses changing durable tombstone %s identity', async field => {
    const f = await seed(); await insertTombstone(db._pool, f);
    await expect(q(`UPDATE channel_expiry_tombstones SET "${field}"=$2 WHERE "channelId"=$1`, [f.channel, randomUUID()]))
      .rejects.toMatchObject({ code: 'BR002' });
    expect(await preflightChannelWrite(f.channel, f.server)).toBe('denied');
  });

  it('retains parentless tombstones and permits legitimate cleanup progress updates', async () => {
    const f = await seed();
    await q('DELETE FROM messages WHERE "channelId"=$1', [f.channel]);
    await q('DELETE FROM channels WHERE _id=$1', [f.channel]);
    await insertTombstone(db._pool, f);
    expect((await q('UPDATE channel_expiry_tombstones SET "cleanupState"=$2 WHERE "channelId"=$1', [f.channel, 'converged'])).rowCount).toBe(1);
    expect(await preflightChannelWrite(f.channel, f.server)).toBe('denied');
  });

  it('refuses a populated rollback without losing protection, then supports an empty down/up cycle', async () => {
    // Isolate migration DDL from the shared production-schema integration fixture.
    const client = await db._pool.connect(), schema = `pgt_087_${randomUUID().replace(/-/g, '')}`;
    const sql = (file: string) => readFileSync(path.join(__dirname, '../../db/migrations_pg', file), 'utf8');
    try {
      await client.query('BEGIN');
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET LOCAL search_path TO "${schema}"`);
      await client.query('CREATE TABLE channels (_id TEXT PRIMARY KEY,"serverId" TEXT,"expiryVersion" BIGINT NOT NULL DEFAULT 0); CREATE TABLE channel_expiry_tombstones ("channelId" TEXT PRIMARY KEY,"serverId" TEXT,"expiredAt" BIGINT,"expiryVersion" BIGINT,"recordedAt" BIGINT)');
      await client.query(sql('087_channel_tombstone_write_interlock.sql'));
      await insertTombstone(client, { channel: 'retained', server: 'owner' });
      await client.query('SAVEPOINT before_down');
      await expect(client.query(sql('rollback/087_channel_tombstone_write_interlock.down.sql'))).rejects.toThrow('refusing interlock rollback');
      await client.query('ROLLBACK TO SAVEPOINT before_down');
      expect((await client.query("SELECT count(*)::integer AS n FROM pg_trigger WHERE tgrelid='channel_expiry_tombstones'::regclass AND NOT tgisinternal")).rows[0].n).toBe(1);
      expect((await client.query('SELECT count(*)::integer AS n FROM channel_expiry_tombstones')).rows[0].n).toBe(1);
      await client.query('DELETE FROM channel_expiry_tombstones');
      await client.query(sql('rollback/087_channel_tombstone_write_interlock.down.sql'));
      expect((await client.query("SELECT to_regprocedure('channel_tombstone_write_interlock()') AS fn")).rows[0].fn).toBeNull();
      await client.query(sql('087_channel_tombstone_write_interlock.sql'));
      await insertTombstone(client, { channel: 'retained', server: 'owner' });
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  it('serializes rollback emptiness verification with an in-flight tombstone commit', async () => {
    const f = await seed(), writer = await db._pool.connect(), rollback = await db._pool.connect();
    let pending: Promise<unknown> | undefined;
    let refusal: Promise<unknown> | undefined;
    try {
      await writer.query('BEGIN'); await insertTombstone(writer, f);
      await rollback.query('BEGIN');
      const writerPid = await backendPid(writer), rollbackPid = await backendPid(rollback);
      pending = rollback.query(readFileSync(path.join(__dirname, '../../db/migrations_pg/rollback/087_channel_tombstone_write_interlock.down.sql'), 'utf8'));
      refusal = expect(pending).rejects.toThrow('refusing interlock rollback');
      await requireBlockedBy(rollbackPid, writerPid);
      await writer.query('COMMIT'); await refusal;
    } finally {
      await writer.query('ROLLBACK');
      await pending?.catch(() => undefined); await refusal;
      await rollback.query('ROLLBACK');
      writer.release(); rollback.release();
    }
    expect(await preflightChannelWrite(f.channel, f.server)).toBe('denied');
    expect((await q("SELECT count(*)::integer AS n FROM pg_trigger WHERE tgrelid='channel_expiry_tombstones'::regclass AND tgname='channel_tombstone_write_interlock'")).rows[0].n).toBe(1);
  });
});

it('holds the channel row until the insert commits, so an expiry update waits instead of interleaving', async () => {
  const f = await seed();
  const writer = await db._pool.connect();
  const expirer = await db._pool.connect();
  try {
    const writerPid = await backendPid(writer), expirerPid = await backendPid(expirer);
    await writer.query('BEGIN');
    await writer.query('INSERT INTO messages (_id,"channelId","serverId","userId",username,"displayName",content,"createdAt") VALUES ($1,$2,$3,$4,$5,$5,$6,$7)',
      [randomUUID(), f.channel, f.server, f.user, `write-${f.user}`, 'live insert', Date.now()]);
    // The fence's FOR SHARE is held until this transaction commits: the
    // write that started while the channel was live may finish.
    let expiryCommitted = false;
    const expiry = expirer.query('UPDATE channels SET "expiresAt"=1,"expiryVersion"=1 WHERE _id=$1', [f.channel])
      .then(() => { expiryCommitted = true; });
    await requireBlockedBy(expirerPid, writerPid);
    expect(expiryCommitted).toBe(false);
    await writer.query('COMMIT');
    await expiry;
    expect(expiryCommitted).toBe(true);
    expect((await q('SELECT count(*)::integer AS count FROM messages WHERE "channelId"=$1 AND content=$2',
      [f.channel, 'live insert'])).rows[0].count).toBe(1);
  } finally {
    await writer.query('ROLLBACK').catch(() => undefined);
    await expirer.query('ROLLBACK').catch(() => undefined);
    writer.release(); expirer.release();
  }
});
