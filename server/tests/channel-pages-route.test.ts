// The rules of the route for notes, tasks and the wiki of a channel: who may do what, and what is refused before anything
// is written. That the database keeps to them as well is shown by tests/pg-integration/channel-pages.pgtest.ts.
import express from 'express';
import request from 'supertest';

let mockTimeout: number | null = null;
let mockEncrypted = false;
let mockLive = true;
let mockRefusal: object | null = null;
const mockPerms = new Map<string, number>();
const mockPages = {
  listPages: jest.fn(), linkMap: jest.fn(), search: jest.fn(), backlinks: jest.fn(), createPage: jest.fn(), findPage: jest.fn(), changePage: jest.fn(), deletePage: jest.fn(), listVersions: jest.fn(),
  findVersion: jest.fn(), liveOf: jest.fn(), changesSince: jest.fn(), applyLive: jest.fn(), listTasks: jest.fn(), createTask: jest.fn(), findTask: jest.fn(), changeTask: jest.fn(), deleteTask: jest.fn(),
};
const mockCheck = jest.fn();

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => {
    req.user = { id: req.headers['x-as'] ?? 'anna', username: 'anna' };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_q: unknown, _s: unknown, next: () => void) => next(), search: () => (_q: unknown, _s: unknown, next: () => void) => next(), pageChanges: () => (_q: unknown, _s: unknown, next: () => void) => next(), pageCarets: () => (_q: unknown, _s: unknown, next: () => void) => next() } }));
jest.mock('../db/repositories', () => ({
  get ChannelPages() { return mockPages; },
  Channels: { findById: async (id: string) => (id === 'c' ? { _id: 'c', serverId: 's' } : null) },
  Members: { findOne: async (id: string) => (id === 'stranger' ? null : { userId: id, roles: ['r'], timeoutUntil: mockTimeout, nickname: id === 'nick' ? 'Nick' : null }) },
  Users: { findById: async (id: string) => { if (id === 'gone') throw new Error('down'); return id === 'plain' ? { username: 'plain-name' } : { displayName: 'Anna' }; } },
}));
jest.mock('../lib/channelE2EE', () => ({ getChannelKeyPackage: async () => (mockEncrypted ? {} : null) }));
jest.mock('../lib/requireLiveChannelContent', () => ({
  requireLiveChannelContent: async (_c: string, _s: string, res: { status(n: number): { json(b: object): void } }) => { if (!mockLive) res.status(410).json({}); return mockLive; },
}));
jest.mock('../lib/messageContentPolicy', () => ({
  checkMessageContent: async (said: unknown) => { mockCheck('new', said); return mockRefusal; },
  checkEditedContent: async (said: { displayName(): Promise<string> }) => { mockCheck('edit', { ...said, displayName: await said.displayName() }); return mockRefusal; },
  contentRefusalHttp: () => ({ status: 422, body: { code: 'AUTOMOD_BLOCKED' } }),
}));
jest.mock('../lib/permissions', () => {
  const real = jest.requireActual('../lib/permissions');
  return { ...real, resolvePermissions: async (id: string) => mockPerms.get(id) ?? mockAll, canViewChannel: async (id: string) => id !== 'blind' };
});

import channelPages, { BODY_MAX, TASK_MAX, TITLE_MAX } from '../routes/channelPages';
import { PERMS } from '../lib/permissions';

const mockAll = PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY | PERMS.SEND_MESSAGES;
const said = jest.fn();
const app = express();
app.use(express.json(), channelPages);
const call = (method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: unknown, as = 'anna') => {
  const r = request(app)[method](path).set('x-as', as);
  return body === undefined ? r : r.send(body as object);
};
const PAGE = { title: 'Rules', body: 'Be kind' };

beforeEach(() => {
  jest.resetAllMocks();
  mockTimeout = null; mockEncrypted = false; mockLive = true; mockRefusal = null;
  mockPerms.clear();
  app.set('io', { to: (room: string) => ({ emit: (event: string, payload: unknown) => said(room, event, payload) }) });
});

describe('who may', () => {
  const nothingWritten = () => { for (const f of [mockPages.createPage, mockPages.changePage, mockPages.deletePage, mockPages.createTask, mockPages.changeTask, mockPages.deleteTask]) expect(f).not.toHaveBeenCalled(); };
  const WRITES = [['post', '/c/pages', PAGE], ['put', '/c/pages/p', { ...PAGE, version: 1 }], ['delete', '/c/pages/p', undefined], ['post', '/c/tasks', { title: 'x' }], ['patch', '/c/tasks/t', { done: true, version: 1 }], ['delete', '/c/tasks/t', undefined]] as const;
  const READS = [['get', '/c/pages', undefined], ['get', '/c/pages/p', undefined], ['get', '/c/pages/p/versions', undefined], ['get', '/c/pages/p/versions/1', undefined], ['get', '/c/tasks', undefined]] as const;

  it.each([...READS, ...WRITES])('%s %s is refused to strangers, to those who cannot see or read back, and in a channel that ended', async (method, path, body: object | undefined) => {
    mockPerms.set('blind', PERMS.SEND_MESSAGES).set('new', PERMS.VIEW_CHANNELS | PERMS.SEND_MESSAGES);
    for (const who of ['stranger', 'blind', 'new']) expect((await call(method, path, body, who)).status).toBe(403);
    expect((await call(method, path.replace('/c/', '/other/'), body)).status).toBe(404);
    mockLive = false;
    expect((await call(method, path, body)).status).toBe(410);
    nothingWritten();
    for (const read of [mockPages.listPages, mockPages.findPage, mockPages.listVersions, mockPages.findVersion, mockPages.listTasks]) expect(read).not.toHaveBeenCalled();
  });

  it.each(WRITES)('%s %s needs the right to write and no time-out', async (method, path, body: object | undefined) => {
    mockPerms.set('reader', PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY);
    expect((await call(method, path, body, 'reader')).status).toBe(403);
    mockTimeout = Date.now() + 60_000;
    expect((await call(method, path, body)).body).toMatchObject({ error: 'You are timed out' });
    nothingWritten();
  });

  it('writes nothing new where messages are encrypted, but still removes', async () => {
    mockEncrypted = true;
    for (const [method, path, body] of WRITES.filter(([m]) => m !== 'delete')) expect((await call(method, path, body as object)).body.code).toBe('CHANNEL_ENCRYPTED');
    nothingWritten();
    mockPages.findPage.mockResolvedValue({ createdBy: 'anna' });
    expect((await call('delete', '/c/pages/p')).status).toBe(200);
  });

  it('says what the caller may do', async () => {
    mockPages.listPages.mockResolvedValue([]); mockPages.listTasks.mockResolvedValue([]);
    mockPerms.set('mod', mockAll | PERMS.MANAGE_MESSAGES).set('reader', PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY);
    expect((await call('get', '/c/pages', undefined, 'mod')).body).toEqual({ pages: [], may: { write: true, moderate: true } });
    expect((await call('get', '/c/tasks', undefined, 'reader')).body.may).toEqual({ write: false, moderate: false });
    mockEncrypted = true;
    expect((await call('get', '/c/tasks')).body.may.write).toBe(false);
  });

  it.each([['page', 'pages', mockPages.findPage, mockPages.deletePage], ['task', 'tasks', mockPages.findTask, mockPages.deleteTask]] as const)(
    'a %s of somebody else is removed by moderators only', async (kind, where, find, remove) => {
      find.mockResolvedValue(null);
      expect((await call('delete', `/c/${where}/x`)).status).toBe(404);
      find.mockResolvedValue({ createdBy: 'ben' });
      expect((await call('delete', `/c/${where}/x`)).status).toBe(403);
      expect(remove).not.toHaveBeenCalled();
      expect(said).not.toHaveBeenCalled();
      mockPerms.set('mod', mockAll | PERMS.MANAGE_MESSAGES);
      expect((await call('delete', `/c/${where}/x`, undefined, 'mod')).status).toBe(200);
      expect((await call('delete', `/c/${where}/x`, undefined, 'ben')).status).toBe(200);
      expect(remove).toHaveBeenCalledTimes(2);
      expect(said).toHaveBeenLastCalledWith('channel:c', 'channel:pages', { channelId: 'c', kind, id: 'x' });
    });
});

describe('pages', () => {
  it('refuses texts that cannot be kept, before any rule or the database sees them', async () => {
    const bad = [{}, [], { title: 'x' }, { title: ' \n ', body: '' }, { title: 7, body: '' }, { title: 'x'.repeat(TITLE_MAX + 1), body: '' }, { title: 'x', body: 'y'.repeat(BODY_MAX + 1) }, { title: 'x', body: 'a\u0000b' }];
    for (const body of bad) expect((await call('post', '/c/pages', body)).status).toBe(400);
    for (const version of [undefined, 0, -1, 1.5, '1']) expect((await call('put', '/c/pages/p', { ...PAGE, version })).status).toBe(400);
    expect(mockCheck).not.toHaveBeenCalled();
    expect(mockPages.createPage).not.toHaveBeenCalled();
  });

  it('checks the words like those of a message, under the name people see', async () => {
    mockPages.createPage.mockResolvedValue({ ok: true, value: { id: 'p' } });
    mockPages.changePage.mockResolvedValue({ ok: true, value: { id: 'p' } });
    expect((await call('post', '/c/pages', { title: ' Ru\nles ', body: 'x' }, 'nick')).status).toBe(201);
    expect(mockCheck).toHaveBeenLastCalledWith('new', expect.objectContaining({ content: 'Ru les\nx', displayName: 'Nick', memberRoles: ['r'], senderPerms: mockAll }));
    expect(said).toHaveBeenCalledWith('channel:c', 'channel:pages', { channelId: 'c', kind: 'page', id: 'p' });
    for (const [who, name] of [['anna', 'Anna'], ['plain', 'plain-name'], ['gone', 'gone']] as const) {
      expect((await call('put', '/c/pages/p', { ...PAGE, version: 3 }, who)).status).toBe(200);
      expect(mockCheck).toHaveBeenLastCalledWith('edit', expect.objectContaining({ displayName: name }));
    }
    expect(mockPages.changePage).toHaveBeenLastCalledWith('c', 'p', 'gone', 3, 'Rules', 'Be kind', undefined, []);
    mockRefusal = {};
    said.mockClear(); mockPages.createPage.mockClear(); mockPages.changePage.mockClear();
    for (const r of [await call('post', '/c/pages', PAGE), await call('put', '/c/pages/p', { ...PAGE, version: 1 })]) expect([r.status, r.body.code]).toEqual([422, 'AUTOMOD_BLOCKED']);
    for (const f of [said, mockPages.createPage, mockPages.changePage]) expect(f).not.toHaveBeenCalled();
  });

  it('tells apart why nothing was written, and announces nothing then', async () => {
    const now = { id: 'p', version: 4 };
    for (const [why, status, code] of [['changed', 409, 'CHANGED'], ['title_taken', 409, 'TITLE_TAKEN'], ['full', 409, 'FULL'], ['not_found', 404, undefined]] as const) {
      mockPages.changePage.mockResolvedValue({ ok: false, why, value: now });
      const r = await call('put', '/c/pages/p', { ...PAGE, version: 1 });
      expect([r.status, r.body.code, r.body.current]).toEqual([status, code, why === 'changed' ? now : undefined]);
      mockPages.createPage.mockResolvedValue({ ok: false, why });
      expect((await call('post', '/c/pages', PAGE)).status).toBe(status);
    }
    expect(said).not.toHaveBeenCalled();
  });

  it('reads a page and its versions; what is no version is not found', async () => {
    mockPages.findPage.mockResolvedValueOnce({ id: 'p' }).mockResolvedValue(null);
    expect((await call('get', '/c/pages/p')).body).toEqual({ id: 'p' });
    expect((await call('get', '/c/pages/p')).status).toBe(404);
    mockPages.listVersions.mockResolvedValue([{ version: 1 }]);
    expect((await call('get', '/c/pages/p/versions')).body).toEqual({ versions: [{ version: 1 }] });
    mockPages.findVersion.mockImplementation(async (_c, _p, version) => (version === 2 ? { title: 'old', body: '' } : null));
    expect((await call('get', '/c/pages/p/versions/2')).body.title).toBe('old');
    for (const v of ['3', 'x', '-2', '9999999999']) expect((await call('get', `/c/pages/p/versions/${v}`)).status).toBe(404);
  });

  it('writes also while nobody is connected', async () => {
    app.set('io', undefined);
    mockPages.createPage.mockResolvedValue({ ok: true, value: { id: 'p' } });
    expect((await call('post', '/c/pages', PAGE)).status).toBe(201);
  });
});

describe('tasks', () => {
  it('are given only to members who can see the channel, with a time and a title that can be', async () => {
    const bad = [{}, { title: '' }, { title: 'x'.repeat(TASK_MAX + 1) }, { title: 'x', done: 'yes' }, { title: 'x', dueAt: 'soon' }, { title: 'x', dueAt: -1 },
      { title: 'x', assigneeId: 5 }, { title: 'x', assigneeId: 'stranger' }, { title: 'x', assigneeId: 'blind' }];
    for (const body of bad) expect((await call('post', '/c/tasks', body)).status).toBe(400);
    for (const body of [{ version: 1 }, { done: true }, { done: true, version: 0 }, { done: 1, version: 1 }]) expect((await call('patch', '/c/tasks/t', body)).status).toBe(400);
    expect(mockPages.createTask).not.toHaveBeenCalled();
    expect(mockPages.changeTask).not.toHaveBeenCalled();
  });

  it('are made and changed as written, and only new words are checked', async () => {
    mockPages.createTask.mockResolvedValue({ ok: true, value: { id: 't' } });
    mockPages.changeTask.mockResolvedValue({ ok: true, value: { id: 't' } });
    expect((await call('post', '/c/tasks', { title: 'sweep' })).status).toBe(201);
    expect(mockPages.createTask.mock.calls[0].slice(1)).toEqual(['anna', { title: 'sweep', assigneeId: null, dueAt: null }]);
    await call('post', '/c/tasks', { title: 'mop', assigneeId: 'ben', dueAt: 9 });
    expect(mockPages.createTask.mock.calls[1][2]).toEqual({ title: 'mop', assigneeId: 'ben', dueAt: 9 });
    mockCheck.mockClear();
    expect((await call('patch', '/c/tasks/t', { done: true, dueAt: null, assigneeId: null, version: 2 })).status).toBe(200);
    expect(mockPages.changeTask).toHaveBeenLastCalledWith('c', 't', 2, { done: true, dueAt: null, assigneeId: null });
    expect(mockCheck).not.toHaveBeenCalled();
    expect(said).toHaveBeenLastCalledWith('channel:c', 'channel:pages', { channelId: 'c', kind: 'task', id: 't' });
    mockRefusal = {};
    mockPages.changeTask.mockClear(); mockPages.createTask.mockClear();
    expect((await call('patch', '/c/tasks/t', { title: 'bad', version: 2 })).status).toBe(422);
    expect((await call('post', '/c/tasks', { title: 'bad' })).status).toBe(422);
    expect(mockPages.changeTask).not.toHaveBeenCalled();
    expect(mockPages.createTask).not.toHaveBeenCalled();
  });

  it('a change made from an old version brings what is there now', async () => {
    mockPages.changeTask.mockResolvedValue({ ok: false, why: 'changed', value: { id: 't', version: 5 } });
    const r = await call('patch', '/c/tasks/t', { done: true, version: 2 });
    expect([r.status, r.body.current]).toEqual([409, { id: 't', version: 5 }]);
    mockPages.createTask.mockResolvedValue({ ok: false, why: 'full' });
    expect((await call('post', '/c/tasks', { title: 'x' })).body.code).toBe('FULL');
    expect(said).not.toHaveBeenCalled();
  });
});

describe('Workspace and Knowledge (D10-11-04, D10-11-15, D10-12-06…08)', () => {
  it('keeps tags made plain and the titles a page links to; refuses tags that cannot be', async () => {
    mockPages.createPage.mockResolvedValue({ ok: true, value: { id: 'p' } });
    mockPages.changePage.mockResolvedValue({ ok: true, value: { id: 'p' } });
    const body = 'See [[Rules]], [[ rules ]] and [[Code of conduct]]. Not [[a|b]] nor [[]].';
    expect((await call('post', '/c/pages', { title: 'Home', body, tags: ['#Wiki', 'wiki', 'how-to'] })).status).toBe(201);
    expect(mockPages.createPage).toHaveBeenLastCalledWith(expect.anything(), 'anna', 'Home', body, ['wiki', 'how-to'], ['rules', 'code of conduct']);
    for (const tags of ['x', [7], ['a b'], ['x'.repeat(33)], Array.from({ length: 11 }, (_, i) => `t${i}`)]) {
      expect((await call('post', '/c/pages', { title: 'T', body: '', tags })).status).toBe(400);
    }
    expect((await call('put', '/c/pages/p', { title: 'Home', body: 'x', tags: [], version: 2 })).status).toBe(200);
    expect(mockPages.changePage).toHaveBeenLastCalledWith('c', 'p', 'anna', 2, 'Home', 'x', [], []);
  });

  it('gives the graph, a search and the backlinks only to those who may read the channel', async () => {
    mockPages.linkMap.mockResolvedValue([{ id: 'a', title: 'Home', tags: [], links: ['rules', 'nowhere'] }, { id: 'b', title: 'Rules', tags: ['wiki'], links: ['home'] }]);
    const graph = await call('get', '/c/pages/graph');
    expect(graph.body).toEqual({
      nodes: [{ id: 'a', title: 'Home', tags: [] }, { id: 'b', title: 'Rules', tags: ['wiki'] }],
      edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }], missing: [{ from: 'a', title: 'nowhere' }],
    });
    mockPages.search.mockResolvedValue([{ id: 'b', title: 'Rules', snippet: 'kind' }]);
    expect((await call('get', '/c/pages/search?q=kind&tag=Wiki')).body.pages).toHaveLength(1);
    expect(mockPages.search).toHaveBeenLastCalledWith(['c'], 'kind', 'wiki', 50);
    for (const q of [`q=${'x'.repeat(101)}`, 'tag=a%20b', 'q=a&q=b']) expect((await call('get', `/c/pages/search?${q}`)).status).toBe(400);
    mockPages.findPage.mockResolvedValue({ id: 'b', title: 'Rules' });
    mockPages.backlinks.mockResolvedValue([{ id: 'a', title: 'Home' }, { id: 'b', title: 'Rules' }]);
    expect((await call('get', '/c/pages/b/backlinks')).body.pages).toEqual([{ id: 'a', title: 'Home' }]);
    expect(mockPages.backlinks).toHaveBeenLastCalledWith('c', 'Rules');
    mockPages.findPage.mockResolvedValue(null);
    expect((await call('get', '/c/pages/x/backlinks')).status).toBe(404);
    mockPerms.set('blind', PERMS.SEND_MESSAGES);
    for (const path of ['/c/pages/graph', '/c/pages/search?q=a', '/c/pages/b/backlinks']) expect((await call('get', path, undefined, 'blind')).status).toBe(403);
  });

  it('moves a task between the columns of the board, and refuses a column there is not', async () => {
    mockPages.changeTask.mockResolvedValue({ ok: true, value: { id: 't' } });
    expect((await call('patch', '/c/tasks/t', { status: 'doing', version: 1 })).status).toBe(200);
    expect(mockPages.changeTask).toHaveBeenLastCalledWith('c', 't', 1, { status: 'doing' });
    expect((await call('patch', '/c/tasks/t', { status: 'later', version: 1 })).status).toBe(400);
  });
});

describe('typing together (D10-11-11)', () => {
  const OPS = [{ t: 'ins', r: 'annann', c: 1, o: null, s: 'Hi' }];
  const SENT = { replica: 'annann', since: 0, ops: OPS };
  const LIVE_PAGE = { id: 'p', title: 'Rules', body: 'Hi', version: 2, tags: ['a'] };

  it('reads, asks for changes and sends them only with the right to, in a channel that is there and not ended', async () => {
    mockPerms.set('blind', PERMS.SEND_MESSAGES).set('reader', PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY);
    for (const who of ['stranger', 'blind']) {
      expect((await call('get', '/c/pages/p/live', undefined, who)).status).toBe(403);
      expect((await call('get', '/c/pages/p/changes?since=0', undefined, who)).status).toBe(403);
    }
    expect((await call('post', '/c/pages/p/changes', SENT, 'reader')).status).toBe(403);
    mockTimeout = Date.now() + 60_000;
    expect((await call('post', '/c/pages/p/changes', SENT)).body).toMatchObject({ error: 'You are timed out' });
    mockTimeout = null; mockEncrypted = true;
    expect((await call('post', '/c/pages/p/changes', SENT)).body.code).toBe('CHANNEL_ENCRYPTED');
    mockEncrypted = false; mockLive = false;
    expect((await call('get', '/c/pages/p/live')).status).toBe(410);
    for (const f of [mockPages.liveOf, mockPages.changesSince, mockPages.applyLive]) expect(f).not.toHaveBeenCalled();
  });

  it('gives the shared text with what one may do, and says when the page is gone', async () => {
    mockPages.liveOf.mockResolvedValueOnce({ seq: 3, compactedSeq: 0, state: '{}', version: 4, title: 'Rules', tags: ['a'] }).mockResolvedValueOnce(null);
    expect((await call('get', '/c/pages/p/live')).body).toEqual({ seq: 3, version: 4, title: 'Rules', tags: ['a'], state: '{}', may: { write: true, moderate: false } });
    expect(mockPages.liveOf).toHaveBeenCalledWith('c', 'p');
    expect((await call('get', '/c/pages/p/live')).status).toBe(404);
  });

  it('gives the changes after a number, or says to load the text again', async () => {
    mockPages.changesSince.mockResolvedValueOnce({ seq: 2, changes: [], version: 3, title: 'R', tags: [] }).mockResolvedValueOnce(null).mockResolvedValueOnce('not_found');
    expect((await call('get', '/c/pages/p/changes?since=1')).body).toEqual({ seq: 2, changes: [], version: 3, title: 'R', tags: [] });
    expect(mockPages.changesSince).toHaveBeenCalledWith('c', 'p', 1);
    expect((await call('get', '/c/pages/p/changes?since=1')).body.code).toBe('RESYNC');
    expect((await call('get', '/c/pages/p/changes?since=1')).status).toBe(404);
    for (const bad of ['', '?since=-1', '?since=x', '?since=1.5']) expect((await call('get', `/c/pages/p/changes${bad}`)).status).toBe(400);
  });

  it('refuses changes that are not of the session that sends them, or not changes at all, before anything is read', async () => {
    const bad = [
      {}, { ...SENT, replica: 'no' }, { ...SENT, replica: 'bridge-server', ops: [{ ...OPS[0], r: 'bridge-server' }] }, { ...SENT, since: -1 },
      { ...SENT, ops: [] }, { ...SENT, ops: [{ t: 'ins', r: 'someone', c: 1, o: null, s: 'x' }] }, { ...SENT, ops: [{ t: 'move' }] },
      { ...SENT, title: '' }, { ...SENT, tags: 'nope' }, { ...SENT, ops: Array.from({ length: 201 }, (_, i) => ({ ...OPS[0], c: i + 1 })) },
    ];
    for (const body of bad) expect((await call('post', '/c/pages/p/changes', body)).status).toBe(400);
    expect(mockPages.applyLive).not.toHaveBeenCalled();
  });

  it('takes changes in, says to the room only the number, and answers with what was missed', async () => {
    mockPages.applyLive.mockResolvedValue({ ok: true, page: LIVE_PAGE, seq: 5, missed: [{ seq: 4, replica: 'benben', ops: [] }] });
    const res = await call('post', '/c/pages/p/changes', { ...SENT, title: ' House ', tags: ['home'] });
    expect(res.body).toEqual({ seq: 5, version: 2, title: 'Rules', tags: ['a'], missed: [{ seq: 4, replica: 'benben', ops: [] }] });
    expect(mockPages.applyLive).toHaveBeenCalledWith('c', 'p', 'anna', 'annann', 0, OPS, BODY_MAX, expect.any(Function), 'House', ['home']);
    expect(said).toHaveBeenCalledWith('channel:c', 'channel:pages', { channelId: 'c', kind: 'page', id: 'p', seq: 5 });
    // A change of the title alone.
    await call('post', '/c/pages/p/changes', { ...SENT, ops: [], title: 'Only' });
    expect(mockPages.applyLive).toHaveBeenLastCalledWith('c', 'p', 'anna', 'annann', 0, [], BODY_MAX, expect.any(Function), 'Only', undefined);
    // The rules of the channel see the title and the text that would come out.
    const check = mockPages.applyLive.mock.calls[0][7] as (text: string, title: string) => Promise<boolean>;
    expect(await check('Hi there', 'House')).toBe(true);
    expect(mockCheck).toHaveBeenCalledWith('edit', expect.objectContaining({ content: 'House\nHi there', channelId: 'c', displayName: 'Anna' }));
  });

  it('says why a change was not kept', async () => {
    mockRefusal = { code: 'AUTOMOD_BLOCKED' };
    mockPages.applyLive.mockImplementationOnce(async (...args: unknown[]) => {
      const check = args[7] as (text: string, title: string) => Promise<boolean>;
      return (await check('bad', 'Rules')) ? { ok: true } : { ok: false, why: 'refused' };
    });
    expect((await call('post', '/c/pages/p/changes', SENT)).body.code).toBe('AUTOMOD_BLOCKED');
    mockRefusal = null;
    for (const [why, status, code] of [['resync', 409, 'RESYNC'], ['too_long', 413, 'TOO_LONG'], ['title_taken', 409, 'TITLE_TAKEN'], ['not_found', 404, undefined], ['refused', 404, undefined]] as const) {
      mockPages.applyLive.mockResolvedValueOnce({ ok: false, why });
      const res = await call('post', '/c/pages/p/changes', SENT);
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
    }
    expect(said).not.toHaveBeenCalled();
  });
});

describe('where the others are writing (D10-04-05)', () => {
  it('tells the room where a writer\'s caret is, with who it is, and keeps nothing', async () => {
    mockPages.findPage.mockResolvedValue({ id: 'p' });
    expect((await call('post', '/c/pages/p/caret', { replica: 'annann', at: ['bobbob', 7] })).status).toBe(204);
    expect(said).toHaveBeenLastCalledWith('channel:c', 'channel:page-caret', { channelId: 'c', id: 'p', userId: 'anna', name: 'Anna', replica: 'annann', at: ['bobbob', 7] });
    expect((await call('post', '/c/pages/p/caret', { replica: 'annann', at: null }, 'nick')).status).toBe(204);
    expect(said).toHaveBeenLastCalledWith('channel:c', 'channel:page-caret', expect.objectContaining({ userId: 'nick', name: 'Nick', at: null }));
    expect((await call('post', '/c/pages/p/caret', { replica: 'annann', at: ['bridge-server', 3] })).status).toBe(204);
    expect((await call('post', '/c/pages/p/caret', { replica: 'annann', gone: true })).status).toBe(204);
    expect(said).toHaveBeenLastCalledWith('channel:c', 'channel:page-caret', { channelId: 'c', id: 'p', userId: 'anna', name: 'Anna', replica: 'annann', gone: true });
    for (const f of [mockPages.applyLive, mockPages.changePage, mockPages.createPage]) expect(f).not.toHaveBeenCalled();
  });

  it('refuses what is not a caret, a page that is not there, and those who may not write', async () => {
    mockPages.findPage.mockResolvedValue(null);
    const bad = [{}, { replica: 'no', at: null }, { replica: 'bridge-server', at: null }, { replica: 'annann' }, { replica: 'annann', at: ['bobbob'] },
      { replica: 'annann', at: ['bobbob', 0] }, { replica: 'annann', at: ['b', 1] }, { replica: 'annann', at: ['bobbob', 1.5] }, { replica: 'annann', at: 'x' },
      { replica: 'annann', at: null, more: 1 }, { replica: 'annann', gone: 'yes' }, { replica: 'annann', gone: true, at: null }];
    for (const body of bad) expect([body, (await call('post', '/c/pages/p/caret', body)).status]).toEqual([body, 400]);
    expect((await call('post', '/c/pages/p/caret', { replica: 'annann', at: null })).status).toBe(404);
    mockPerms.set('reader', PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY);
    expect((await call('post', '/c/pages/p/caret', { replica: 'annann', at: null }, 'reader')).status).toBe(403);
    mockEncrypted = true;
    expect((await call('post', '/c/pages/p/caret', { replica: 'annann', at: null })).body.code).toBe('CHANNEL_ENCRYPTED');
    expect(said).not.toHaveBeenCalledWith('channel:c', 'channel:page-caret', expect.anything());
  });
});
