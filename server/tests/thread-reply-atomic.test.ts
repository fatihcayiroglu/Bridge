// SQL/error ownership controls; real locks/durability are covered by PG16.
process.env.NODE_ENV = 'test';
import db from '../db/loader';
import Threads, { ThreadLockedError } from '../db/repositories/ThreadRepository';
const input = { threadId: 'thread', channelId: 'channel', serverId: 'server', userId: 'user', content: ' Reply ', clientNonce: 'nonce-0001', createdAt: 10 };
const oldEnv = process.env.NODE_ENV;
beforeEach(() => { process.env.NODE_ENV = 'test'; db._reset?.(); db._pool = undefined; });
afterEach(() => { jest.restoreAllMocks(); db._pool = undefined; process.env.NODE_ENV = oldEnv; });
type Row = Record<string, unknown>;
function attach(options: { missing?: string; locked?: boolean; parent?: string | null; existing?: boolean; conflict?: boolean; winner?: boolean; fail?: string; rollbackFail?: Error; zero?: string } = {}) {
  const failure = new Error('original SQL failure'); let inserted = false;
  const stored = { _id: 'canonical-id', threadId: 'thread', channelId: 'channel', serverId: 'server', userId: 'user', content: 'Reply', createdAt: 10 };
  const client = { query: jest.fn(async (sql: string, _values?: unknown[]): Promise<{ rows: Row[]; rowCount: number }> => {
    if (sql === 'ROLLBACK' && options.rollbackFail) throw options.rollbackFail;
    if (options.fail && sql.startsWith(options.fail)) throw failure;
    if (sql.startsWith('SELECT _id FROM public.channels')) return { rows: options.missing === 'channel' ? [] : [{ _id: 'channel' }], rowCount: 1 };
    if (sql.startsWith('SELECT "parentMessageId"')) return { rows: options.missing === 'thread' ? [] : [{ parentMessageId: options.parent === undefined ? 'parent' : options.parent }], rowCount: 1 };
    if (sql.startsWith('SELECT _id FROM public.messages')) return { rows: options.missing === 'parent' ? [] : [{ _id: 'parent' }], rowCount: 1 };
    if (sql.startsWith('SELECT locked')) return { rows: options.missing === 'locked-thread' ? [] : [{ locked: options.locked ?? false }], rowCount: 1 };
    if (sql.startsWith('SELECT * FROM public.thread_messages')) return { rows: options.existing || (inserted && options.winner) ? [stored] : [], rowCount: 1 };
    if (sql.startsWith('INSERT')) { inserted = true; return { rows: options.conflict ? [] : [stored], rowCount: 1 }; }
    if (sql.startsWith('UPDATE')) return { rows: [], rowCount: options.zero && sql.includes(options.zero) ? 0 : 1 };
    return { rows: [], rowCount: 0 };
  }), release: jest.fn() };
  const connect = jest.fn(async () => client); db._pool = { connect } as unknown as import('pg').Pool;
  return { client, connect, stored, failure };
}

it('orders locks channel->parent->thread, couples both counters and returns the database row after COMMIT', async () => {
  const { client, stored, connect } = attach();
  await expect(Threads.appendReplyAtomic(input)).resolves.toEqual({ message: stored, created: true });
  const sql = client.query.mock.calls.map(call => call[0]);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(sql.slice(0, 5)).toEqual(['BEGIN', expect.stringContaining('channels'), expect.stringContaining('"parentMessageId"'), expect.stringContaining('messages'), expect.stringContaining('SELECT locked')]);
  expect(sql[1]).toContain('FOR SHARE'); expect(sql[3]).toContain('FOR UPDATE'); expect(sql[4]).toContain('IS NOT DISTINCT FROM');
  expect(sql.filter(text => text.startsWith('UPDATE'))).toHaveLength(2);
  expect(sql.at(-1)).toBe('COMMIT'); expect(client.release).toHaveBeenCalledWith(undefined);
  const insert = client.query.mock.calls.find(call => call[0].startsWith('INSERT'))!;
  expect(insert[0]).toContain('ON CONFLICT');
  expect(insert[1]).toEqual([expect.any(String), 'thread', 'channel', 'server', 'user', 'nonce-0001', 'user', 'user', '#2d9cdb', 'Reply', 10]);
});
it('forum replies without a parent have no parent row lock or counter update', async () => {
  const { client } = attach({ parent: null }); await Threads.appendReplyAtomic({ ...input, clientNonce: null, createdAt: undefined, username: 'Author', displayName: 'Display', avatarColor: '#123456' });
  expect(client.query.mock.calls.some(call => /(?:FROM|UPDATE) public.messages/.test(call[0]))).toBe(false);
  expect(client.query.mock.calls.some(call => call[0].startsWith('SELECT * FROM public.thread_messages'))).toBe(false);
});
it.each([{ existing: true }, { conflict: true, winner: true }])('canonical replay counts neither message nor parent twice: %j', async options => {
  const { client, stored } = attach(options);
  await expect(Threads.appendReplyAtomic(input)).resolves.toEqual({ message: stored, created: false });
  expect(client.query.mock.calls.some(call => call[0].startsWith('UPDATE'))).toBe(false);
  expect(client.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');
});
it.each([null, 'nonce-0001'])('refuses a suppressed/conflicting INSERT without a canonical winner (%s)', async clientNonce => {
  const { client } = attach({ conflict: true });
  await expect(Threads.appendReplyAtomic({ ...input, clientNonce })).rejects.toMatchObject({ code: 'BR001' });
  expect(client.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
});
it.each(['channel', 'thread', 'parent', 'locked-thread'])('missing or changed canonical %s fails before INSERT', async missing => {
  const { client } = attach({ missing }); await expect(Threads.appendReplyAtomic(input)).rejects.toMatchObject({ code: 'BR001' });
  expect(client.query.mock.calls.some(call => call[0].startsWith('INSERT'))).toBe(false);
});
it('locked thread is a bounded domain refusal before persistence', async () => {
  const { client } = attach({ locked: true }); await expect(Threads.appendReplyAtomic(input)).rejects.toBeInstanceOf(ThreadLockedError);
  expect(client.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
});
it.each(['BEGIN', 'SELECT locked', 'INSERT', 'UPDATE public.threads', 'UPDATE public.messages', 'COMMIT'])('preserves an original %s failure and rolls back once', async fail => {
  const { client, failure } = attach({ fail }); await expect(Threads.appendReplyAtomic(input)).rejects.toBe(failure);
  expect(client.query.mock.calls.filter(call => call[0] === 'ROLLBACK')).toHaveLength(1);
  expect(client.release).toHaveBeenCalledWith(undefined);
});
it.each(['public.threads', 'public.messages'])('a suppressed %s counter update rolls back the full unit', async zero => {
  const { client } = attach({ zero }); await expect(Threads.appendReplyAtomic(input)).rejects.toMatchObject({ code: 'BR001' });
  expect(client.query.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
});
it('discards a failed rollback connection while preserving the write exception', async () => {
  const rollback = new Error('rollback failed'); const { client, failure } = attach({ fail: 'UPDATE public.messages', rollbackFail: rollback });
  await expect(Threads.appendReplyAtomic(input)).rejects.toBe(failure); expect(client.release).toHaveBeenCalledWith(rollback);
});
it('never treats a missing production pool as durable memory persistence', async () => {
  process.env.NODE_ENV = 'production'; await expect(Threads.appendReplyAtomic(input)).rejects.toThrow('PostgreSQL pool unavailable');
});
it.each([{ threadId: '' }, { channelId: '' }, { serverId: '' }, { userId: '' }, { content: '' }, { content: 1 }, { content: 'x'.repeat(2001) }, { clientNonce: '' }, { clientNonce: 1 }, { createdAt: -1 }, { createdAt: NaN }])('invalid reply input fails before connection: %j', async patch => {
  const { connect } = attach(); await expect(Threads.appendReplyAtomic({ ...input, ...patch })).rejects.toThrow('invalid atomic thread reply');
  expect(connect).not.toHaveBeenCalled();
});
it('test adapter serializes same-nonce callers, without claiming real SQL locking', async () => {
  await db.channels.insert({ _id: 'channel', serverId: 'server' });
  await db.threads.insert({ _id: 'thread', channelId: 'channel', serverId: 'server', createdAt: 1, lastMessageAt: 1, messageCount: 0 });
  const results = await Promise.all(Array.from({ length: 6 }, () => Threads.appendReplyAtomic(input)));
  expect(results.filter(result => result.created)).toHaveLength(1);
  expect(new Set(results.map(result => result.message._id)).size).toBe(1);
  expect((await db.threads.findOne({ _id: 'thread' }))?.messageCount).toBe(1);
});
