// P8-07 secure deletion: deleting a voice MESSAGE must also delete its voice_messages row — audio
// reference, waveform and the TRANSCRIPT of what the person said. Before this, the row survived and the
// transcript stayed readable through GET /api/voice-messages/:id/transcript.
'use strict';
process.env.NODE_ENV = 'test';

type Q = { sql: string; params?: unknown[] };

function txDb(queries: Q[]) {
  return {
    _transaction: async (fn: (c: { query: (sql: string, params?: unknown[]) => Promise<void> }) => Promise<void>) => {
      await fn({ query: async (sql: string, params?: unknown[]) => { queries.push({ sql, params }); } });
    },
  };
}

describe('deleteMessageWithCascade — voice messages', () => {
  beforeEach(() => { jest.resetModules(); });

  function load(opts: { row: unknown; tx: boolean; findThrows?: boolean }) {
    const queries: Q[] = [];
    const remove = jest.fn(async () => undefined);
    const softDelete = jest.fn(async () => undefined);
    const findById = jest.fn(async () => { if (opts.findThrows) throw new Error('read failed'); return opts.row; });
    jest.doMock('../db/loader', () => (opts.tx ? txDb(queries) : { _reset: () => undefined }));
    jest.doMock('../db/repositories', () => ({
      Messages: { softDelete, findById, deleteByChannel: jest.fn(), markRepliesDeleted: jest.fn() },
      ReactionRoles: { deleteByMessage: jest.fn(async () => undefined) }, VoiceMessages: { remove },
    }));
    jest.doMock('../db/repositories/ThreadRepository', () => ({ __esModule: true, default: { delete: jest.fn() } }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { deleteMessageWithCascade } = require('../lib/deleteMessageCascade');
    return { deleteMessageWithCascade, queries, remove, softDelete, findById };
  }
  const msg = { _id: 'm1', channelId: 'c1', serverId: 's1' };

  it('PostgreSQL path: deletes the voice row in the SAME transaction, before the message is scrubbed', async () => {
    const h = load({ tx: true, row: { type: 'voice_message', fileUrl: '/uploads/vm_1.webm' } });
    expect(await h.deleteMessageWithCascade('m1', 'c1', msg)).toBe(true);
    const voice = h.queries.findIndex((q) => q.sql.includes('DELETE FROM voice_messages'));
    const scrub = h.queries.findIndex((q) => q.sql.includes('UPDATE messages') && q.sql.includes('"deletedAt"'));
    expect(voice).toBeGreaterThanOrEqual(0);
    expect(scrub).toBeGreaterThan(voice);
    expect(h.queries[voice].params).toEqual(['c1', '/uploads/vm_1.webm']);
    expect(h.queries[voice].sql).not.toContain('/uploads/vm_1.webm');          // parameterised
  });

  it('in-memory path: removes the voice row through the repository', async () => {
    const h = load({ tx: false, row: { type: 'voice_message', fileUrl: '/uploads/vm_2.webm' } });
    expect(await h.deleteMessageWithCascade('m1', 'c1', msg)).toBe(true);
    expect(h.remove).toHaveBeenCalledWith({ channelId: 'c1', url: '/uploads/vm_2.webm' });
    expect(h.softDelete).toHaveBeenCalledTimes(1);
  });

  it('uses the type and url the caller already has instead of reading the row again', async () => {
    const h = load({ tx: false, row: null });
    await h.deleteMessageWithCascade('m1', 'c1', { ...msg, type: 'voice_message', fileUrl: '/uploads/vm_3.webm' });
    expect(h.findById).not.toHaveBeenCalled();
    expect(h.remove).toHaveBeenCalledWith({ channelId: 'c1', url: '/uploads/vm_3.webm' });
  });

  it.each([
    ['an ordinary message', { type: 'text', fileUrl: null }],
    ['a file attachment', { type: 'file', fileUrl: '/uploads/a.pdf' }],
    ['a voice message with no stored url', { type: 'voice_message', fileUrl: null }],
    ['a row that cannot be found', null],
  ])('does not touch voice_messages for %s', async (_label, row) => {
    for (const tx of [true, false]) {
      jest.resetModules();
      const h = load({ tx, row });
      expect(await h.deleteMessageWithCascade('m1', 'c1', msg)).toBe(true);
      expect(h.queries.some((q) => q.sql.includes('voice_messages'))).toBe(false);
      expect(h.remove).not.toHaveBeenCalled();
    }
  });

  it('a failed read of the message does not break deletion itself', async () => {
    const h = load({ tx: false, row: null, findThrows: true });
    expect(await h.deleteMessageWithCascade('m1', 'c1', msg)).toBe(true);
    expect(h.softDelete).toHaveBeenCalledTimes(1);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('if removing the voice row fails the deletion reports failure (nothing is half-deleted silently)', async () => {
    const h = load({ tx: false, row: { type: 'voice_message', fileUrl: '/uploads/vm_4.webm' } });
    h.remove.mockRejectedValueOnce(new Error('db down'));
    expect(await h.deleteMessageWithCascade('m1', 'c1', msg)).toBe(false);
    expect(h.softDelete).not.toHaveBeenCalled();
  });
});
