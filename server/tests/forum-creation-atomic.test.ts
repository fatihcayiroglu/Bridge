// Transaction ownership tests; actual durability/concurrency is tested on PG16.
process.env.NODE_ENV = 'test';
import db from '../db/loader';
import Threads from '../db/repositories/ThreadRepository';

const input = { channelId: 'forum', serverId: 'server', createdBy: 'author', name: 'Topic', createdAt: 10, tags: '["tag"]', firstMessage: 'Preview' };
const post = { username: 'author', displayName: 'Author', content: ' First post ' };
const oldEnv = process.env.NODE_ENV;
beforeEach(async () => {
  process.env.NODE_ENV = 'test'; db._reset?.(); db._pool = undefined;
  await db.channels.insert({ _id: 'forum', serverId: 'server', type: 'forum' });
});
afterEach(() => { jest.restoreAllMocks(); db._pool = undefined; process.env.NODE_ENV = oldEnv; });

function rowsFor(sql: string, values: unknown[] = []): Array<Record<string, unknown>> {
  if (sql.startsWith('SELECT')) return [{ _id: 'forum' }];
  if (sql.startsWith('INSERT INTO public.threads')) return [{ _id: values[0], channelId: values[1], serverId: values[2], name: values[3],
    parentMessageId: null, createdBy: values[4], createdAt: values[5], lastMessageAt: values[5],
    messageCount: values[6], firstMessage: values[7], tags: JSON.parse(String(values[8])), participantCount: 1, pinned: false, locked: false }];
  return [];
}
function attachClient() {
  const client = { query: jest.fn(async (sql: string, values?: unknown[]) => ({ rows: rowsFor(sql, values) })), release: jest.fn() };
  const connect = jest.fn(async () => client);
  db._pool = { connect } as unknown as import('pg').Pool;
  return { client, connect };
}

it('owns both SQL INSERTs on one connection and returns only after COMMIT', async () => {
  const { client, connect } = attachClient();
  const topic = await Threads.createForumAtomic(input, { ...post, threadId: 'untrusted', userId: 'other' });
  expect(connect).toHaveBeenCalledTimes(1);
  expect(client.query.mock.calls.map(call => call[0].split('\n')[0])).toEqual([
    'BEGIN', expect.stringContaining('public.channels'), expect.stringContaining('public.threads'), expect.stringContaining('public.thread_messages'), 'COMMIT',
  ]);
  expect(client.query.mock.calls[1]?.[0]).toContain('FOR SHARE');
  expect(client.query.mock.calls[2]?.[1]).toEqual([topic._id, 'forum', 'server', 'Topic', 'author', 10, 1, 'Preview', '["tag"]']);
  expect(client.query.mock.calls[3]?.[1]).toEqual([expect.any(String), topic._id, 'forum', 'server', 'author', 'author', 'Author', '#2d9cdb', 'First post', 10]);
  expect(topic).toMatchObject({ messageCount: 1, parentMessageId: null, tags: ['tag'] });
  expect(client.release).toHaveBeenCalledWith(undefined);
});

it('creates a zero-count forum without a first post in the same transaction', async () => {
  const { client } = attachClient();
  const topic = await Threads.createForumAtomic({ ...input, tags: undefined, firstMessage: undefined, createdAt: undefined }, null);
  expect(topic).toMatchObject({ messageCount: 0, tags: [], firstMessage: '' });
  expect(client.query.mock.calls.some(call => call[0].includes('public.thread_messages'))).toBe(false);
  expect(client.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
});

it.each(['BEGIN', 'SELECT', 'INSERT INTO public.threads', 'INSERT INTO public.thread_messages', 'COMMIT'])('rolls back and preserves an actual %s failure', async phase => {
  const { client } = attachClient(); const failure = new Error('original failure');
  client.query.mockImplementation(async (sql, values) => {
    if (sql.startsWith(phase)) throw failure;
    return { rows: rowsFor(sql, values) };
  });
  await expect(Threads.createForumAtomic(input, post)).rejects.toBe(failure);
  expect(client.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  expect(client.release).toHaveBeenCalledWith(undefined);
});

it('discards a connection when ROLLBACK fails, preserving the original write error', async () => {
  const { client } = attachClient(); const failure = new Error('write'); const rollback = new Error('rollback');
  client.query.mockImplementation(async (sql, values) => {
    if (sql === 'ROLLBACK') throw rollback;
    if (sql.startsWith('INSERT INTO public.thread_messages')) throw failure;
    return { rows: rowsFor(sql, values) };
  });
  await expect(Threads.createForumAtomic(input, post)).rejects.toBe(failure);
  expect(client.release).toHaveBeenCalledWith(rollback);
});

it('denies an absent/wrong-tenant/non-forum locked channel before either INSERT', async () => {
  const { client } = attachClient(); client.query.mockResolvedValue({ rows: [] });
  await expect(Threads.createForumAtomic(input, post)).rejects.toMatchObject({ code: 'BR001' });
  expect(client.query.mock.calls.some(call => call[0].startsWith('INSERT'))).toBe(false);
});

it('rolls back a suppressed metadata INSERT instead of returning the caller input', async () => {
  const { client } = attachClient();
  client.query.mockImplementation(async sql => ({ rows: sql.startsWith('SELECT') ? [{ _id: 'forum' }] : [] }));
  await expect(Threads.createForumAtomic(input, post)).rejects.toThrow('no persisted row');
  expect(client.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
  expect(client.query.mock.calls.some(call => call[0].includes('public.thread_messages'))).toBe(false);
});

it('never falls back to the test store in production without a pool', async () => {
  process.env.NODE_ENV = 'production';
  await expect(Threads.createForumAtomic(input, post)).rejects.toThrow('PostgreSQL pool unavailable');
  expect(await db.threads.find({})).toEqual([]);
});

it.each([{ channelId: '' }, { serverId: '' }, { createdBy: '' }, { name: '' }, { name: 'x'.repeat(101) }, { createdAt: NaN }, { createdAt: -1 }, { parentMessageId: 'message' }, { tags: {} }, { tags: [1] }])('rejects invalid metadata before starting a transaction: %j', async change => {
  const { connect } = attachClient();
  await expect(Threads.createForumAtomic({ ...input, ...change }, post)).rejects.toThrow('invalid forum');
  expect(connect).not.toHaveBeenCalled();
});

it.each([{ ...post, content: '' }, { ...post, content: 1 }, { ...post, content: 'x'.repeat(2001) }, { content: 'message' }])('rejects an invalid first post: %j', async message => {
  await expect(Threads.createForumAtomic(input, message)).rejects.toThrow('invalid forum first message');
});

it('test-only adapter rolls back even if the first insert writes and then rejects', async () => {
  const original = Threads.insertMessage.bind(Threads);
  jest.spyOn(Threads, 'insertMessage').mockImplementationOnce(async message => { await original(message); throw new Error('partial mock insert'); });
  await expect(Threads.createForumAtomic(input, post)).rejects.toThrow('partial mock insert');
  expect(await db.threads.find({})).toEqual([]); expect(await db.threadMessages.find({})).toEqual([]);
});

it.each([{ type: 'text' as const }, { expiresAt: 1, expiryVersion: 1 }])('test-only adapter also denies unavailable forum state: %j', async patch => {
  await db.channels.update({ _id: 'forum' }, { $set: patch });
  await expect(Threads.createForumAtomic(input, post)).rejects.toMatchObject({ code: 'BR001' });
  expect(await db.threads.find({})).toEqual([]);
});

it('test-only adapter preserves the canonical creator, message count and optional empty topic', async () => {
  const topic = await Threads.createForumAtomic({ ...input, tags: ['tag'] }, { ...post, avatarColor: '#123456', displayName: undefined });
  expect(await db.threadMessages.findOne({ threadId: topic._id })).toMatchObject({ userId: 'author', displayName: 'author', avatarColor: '#123456' });
  expect(await Threads.createForumAtomic(input, null)).toMatchObject({ messageCount: 0 });
});
