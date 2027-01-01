// The rules of the route for forms of a channel (D10-20-06): who may make, change, remove, answer and read what came of
// a form, and what is refused before anything is written. That the database keeps to them as well is shown by
// tests/pg-integration/channel-forms.pgtest.ts.
import express from 'express';
import request from 'supertest';

let mockTimeout: number | null = null;
let mockEncrypted = false;
let mockLive = true;
let mockRefusal: object | null = null;
const mockPerms = new Map<string, number>();
const mockForms = {
  list: jest.fn(), create: jest.fn(), get: jest.fn(), update: jest.fn(), remove: jest.fn(), answersOf: jest.fn(),
  answer: jest.fn(), withdraw: jest.fn(), responses: jest.fn(), versions: jest.fn(), version: jest.fn(),
};
const mockCheck = jest.fn();

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => {
    req.user = { id: req.headers['x-as'] ?? 'anna', username: 'anna' };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_q: unknown, _s: unknown, next: () => void) => next() }),
}));
jest.mock('../db/repositories/ChannelFormRepository', () => ({ get ChannelForms() { return mockForms; } }));
jest.mock('../db/repositories', () => ({
  ChannelPages: {},
  Channels: { findById: async (id: string) => (id === 'c' ? { _id: 'c', serverId: 's' } : null) },
  Members: { findOne: async (id: string) => (id === 'stranger' ? null : { userId: id, roles: ['r'], timeoutUntil: mockTimeout, nickname: null }) },
  Users: { findById: async () => ({ displayName: 'Anna' }) },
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
  return { ...real, resolvePermissions: async (id: string) => mockPerms.get(id) ?? mockAll, canViewChannel: async () => true };
});

import channelForms from '../routes/channelForms';
import { PERMS } from '../lib/permissions';

const mockAll = PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY | PERMS.SEND_MESSAGES;
const said = jest.fn();
const app = express();
app.use(express.json(), channelForms);
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, body?: unknown, as = 'anna') => {
  const r = request(app)[method](path).set('x-as', as);
  return body === undefined ? r : r.send(body as object);
};
const QUESTIONS = [
  { id: 'name', kind: 'short', label: 'Your name', required: true },
  { id: 'day', kind: 'choice', label: 'Which day', options: ['Mon', 'Tue'] },
];
const FORM = {
  id: 'f', serverId: 's', channelId: 'c', title: 'Picnic', description: 'Bring food', anonymous: false, closed: false,
  createdBy: 'anna', createdAt: 1, updatedAt: 2,
  questions: [
    { id: 'name', kind: 'short', label: 'Your name', required: true, options: [] },
    { id: 'day', kind: 'choice', label: 'Which day', required: false, options: ['Mon', 'Tue'] },
  ],
};

beforeEach(() => {
  jest.resetAllMocks();
  mockTimeout = null; mockEncrypted = false; mockLive = true; mockRefusal = null;
  mockPerms.clear();
  app.set('io', { to: (room: string) => ({ emit: (event: string, payload: unknown) => said(room, event, payload) }) });
});

const nothingWritten = () => {
  for (const f of [mockForms.create, mockForms.update, mockForms.remove, mockForms.answer, mockForms.withdraw]) expect(f).not.toHaveBeenCalled();
};

describe('who may', () => {
  const ALL = [
    ['get', '/c/forms', undefined], ['post', '/c/forms', { title: 'T', questions: QUESTIONS }], ['get', '/c/forms/f', undefined],
    ['put', '/c/forms/f', { title: 'T' }], ['delete', '/c/forms/f', undefined], ['put', '/c/forms/f/response', { answers: {} }],
    ['delete', '/c/forms/f/response', undefined], ['get', '/c/forms/f/results', undefined], ['get', '/c/forms/f/results.csv', undefined],
    ['get', '/c/forms/f/versions', undefined], ['get', '/c/forms/f/versions/1', undefined],
  ] as const;

  it.each(ALL)('%s %s is refused to strangers, to those who cannot read back, elsewhere and in a channel that ended', async (method, path, body: object | undefined) => {
    mockPerms.set('new', PERMS.VIEW_CHANNELS | PERMS.SEND_MESSAGES);
    for (const who of ['stranger', 'new']) expect((await call(method, path, body, who)).status).toBe(403);
    expect((await call(method, path.replace('/c/', '/other/'), body)).status).toBe(404);
    mockLive = false;
    expect((await call(method, path, body)).status).toBe(410);
    nothingWritten();
    expect(mockForms.get).not.toHaveBeenCalled();
  });

  it('making, changing and answering need the right to write and no time-out; new words are refused where messages are encrypted', async () => {
    mockPerms.set('reader', PERMS.VIEW_CHANNELS | PERMS.READ_HISTORY);
    for (const [method, path, body] of [['post', '/c/forms', { title: 'T', questions: QUESTIONS }], ['put', '/c/forms/f', { title: 'T' }], ['put', '/c/forms/f/response', { answers: {} }]] as const) {
      expect((await call(method, path, body, 'reader')).status).toBe(403);
    }
    mockTimeout = Date.now() + 60_000;
    expect((await call('post', '/c/forms', { title: 'T', questions: QUESTIONS })).body).toMatchObject({ error: 'You are timed out' });
    mockTimeout = null;
    mockEncrypted = true;
    expect((await call('post', '/c/forms', { title: 'T', questions: QUESTIONS })).body.code).toBe('CHANNEL_ENCRYPTED');
    expect((await call('put', '/c/forms/f/response', { answers: {} })).body.code).toBe('CHANNEL_ENCRYPTED');
    nothingWritten();
  });
});

describe('the forms of a channel', () => {
  it('lists them with how many answered and whether the caller runs each, without the questions', async () => {
    mockForms.list.mockResolvedValue([{ ...FORM, responses: 3, answered: true }, { ...FORM, id: 'g', createdBy: 'ben', responses: 0, answered: false }]);
    const { body } = await call('get', '/c/forms');
    expect(mockForms.list).toHaveBeenCalledWith('c', 'anna');
    expect(body.may).toEqual({ write: true, moderate: false });
    expect(body.forms.map((f: { id: string; runs: boolean; questionCount: number; questions?: unknown }) => [f.id, f.runs, f.questionCount, f.questions])).toEqual([['f', true, 2, undefined], ['g', false, 2, undefined]]);
    mockPerms.set('mod', mockAll | PERMS.MANAGE_MESSAGES);
    expect((await call('get', '/c/forms', undefined, 'mod')).body.forms.map((f: { runs: boolean }) => f.runs)).toEqual([true, true]);
  });

  it('a form made by nobody known is run by moderators only', async () => {
    mockForms.list.mockResolvedValue([{ ...FORM, createdBy: null, responses: 0, answered: false }]);
    expect((await call('get', '/c/forms')).body.forms[0].runs).toBe(false);
  });

  it('makes a form that passes the rules of the channel, and says so to the channel', async () => {
    mockForms.create.mockResolvedValue(FORM);
    const res = await call('post', '/c/forms', { title: ' Picnic ', description: 'Bring food', questions: QUESTIONS, anonymous: true });
    expect(res.status).toBe(201);
    expect(res.body).toEqual(expect.objectContaining({ id: 'f', title: 'Picnic' }));
    expect(mockForms.create).toHaveBeenCalledWith(expect.objectContaining({ serverId: 's', channelId: 'c', title: 'Picnic', anonymous: true, createdBy: 'anna' }));
    expect(mockCheck).toHaveBeenCalledWith('new', expect.objectContaining({ content: expect.stringContaining('Picnic'), displayName: 'Anna' }));
    expect(said).toHaveBeenCalledWith('channel:c', 'channel:pages', { channelId: 'c', kind: 'form', id: 'f' });
    await call('post', '/c/forms', { title: 'Picnic', questions: QUESTIONS, anonymous: 'yes' });
    expect(mockForms.create).toHaveBeenLastCalledWith(expect.objectContaining({ anonymous: false }));
  });

  it('refuses a form that cannot be, words the rules refuse, and one more than there is room for', async () => {
    expect((await call('post', '/c/forms', { title: ' ', questions: QUESTIONS })).body.code).toBe('FORM_TITLE_INVALID');
    const bad = await call('post', '/c/forms', { title: 'T', questions: [{ id: 'x', kind: 'date', label: 'L' }] });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual(expect.objectContaining({ code: 'QUESTION_KIND_INVALID', at: '1' }));
    expect((await call('post', '/c/forms', [1, 2])).status).toBe(400);
    mockRefusal = { kind: 'blocked' };
    expect((await call('post', '/c/forms', { title: 'T', questions: QUESTIONS })).status).toBe(422);
    expect(mockForms.create).not.toHaveBeenCalled();
    mockRefusal = null;
    mockForms.create.mockResolvedValue(null);
    expect((await call('post', '/c/forms', { title: 'T', questions: QUESTIONS })).body.code).toBe('FULL');
    expect(said).not.toHaveBeenCalled();
  });

  it('a form is read with the caller\'s own answer and what they may do', async () => {
    mockForms.get.mockResolvedValueOnce(null);
    expect((await call('get', '/c/forms/x')).status).toBe(404);
    mockForms.get.mockResolvedValue(FORM);
    mockForms.answersOf.mockResolvedValue({ name: 'Anna' });
    const { body } = await call('get', '/c/forms/f', undefined, 'ben');
    expect(mockForms.get).toHaveBeenLastCalledWith('f', 'c');
    expect(body).toEqual(expect.objectContaining({ id: 'f', mine: { name: 'Anna' }, runs: false, may: { write: true, moderate: false } }));
    expect(mockForms.answersOf).toHaveBeenCalledWith('f', 'ben');
  });
});

describe('changing and removing a form', () => {
  beforeEach(() => { mockForms.get.mockResolvedValue(FORM); });

  it('is for its maker or a moderator', async () => {
    expect((await call('put', '/c/forms/f', { title: 'T' }, 'ben')).body.code).toBe('NOT_YOURS');
    expect((await call('delete', '/c/forms/f', undefined, 'ben')).body.code).toBe('NOT_YOURS');
    mockForms.get.mockResolvedValue(null);
    expect((await call('put', '/c/forms/f', { title: 'T' })).status).toBe(404);
    expect((await call('delete', '/c/forms/f')).status).toBe(404);
    nothingWritten();
    mockForms.get.mockResolvedValue(FORM);
    mockPerms.set('mod', mockAll | PERMS.MANAGE_MESSAGES);
    expect((await call('delete', '/c/forms/f', undefined, 'mod')).status).toBe(204);
    expect(mockForms.remove).toHaveBeenCalledWith('f', 'c');
    expect(said).toHaveBeenCalledWith('channel:c', 'channel:pages', { channelId: 'c', kind: 'form', id: 'f' });
  });

  it('changes only what is sent, reads new words by the rules for an edit, and closes or opens it', async () => {
    mockForms.update.mockResolvedValue({ ...FORM, title: 'New' });
    const res = await call('put', '/c/forms/f', { title: 'New', description: 'More', questions: QUESTIONS, anonymous: true, closed: true });
    expect(res.status).toBe(200);
    expect(res.body.title).toBe('New');
    expect(mockForms.update).toHaveBeenCalledWith('f', 'c', expect.objectContaining({ title: 'New', description: 'More', anonymous: true, closed: true, questions: expect.any(Array) }));
    expect(mockCheck).toHaveBeenCalledWith('edit', expect.objectContaining({ displayName: 'Anna' }));
    mockCheck.mockClear();
    await call('put', '/c/forms/f', { closed: false, anonymous: 'x' });
    expect(mockForms.update).toHaveBeenLastCalledWith('f', 'c', { closed: false, anonymous: false });
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it('refuses what cannot be, words the rules refuse, new questions once answered, and a form gone meanwhile', async () => {
    for (const body of [{ title: '' }, { description: 5 }, { questions: [] }]) expect((await call('put', '/c/forms/f', body)).status).toBe(400);
    mockRefusal = { kind: 'blocked' };
    expect((await call('put', '/c/forms/f', { title: 'Bad' })).body.code).toBe('AUTOMOD_BLOCKED');
    expect(mockForms.update).not.toHaveBeenCalled();
    mockRefusal = null;
    mockForms.update.mockResolvedValueOnce('answered');
    expect((await call('put', '/c/forms/f', { questions: QUESTIONS })).body.code).toBe('HAS_RESPONSES');
    mockForms.update.mockResolvedValueOnce(null);
    expect((await call('put', '/c/forms/f', { title: 'T' })).status).toBe(404);
    expect(said).not.toHaveBeenCalled();
  });
});

describe('earlier versions of a form', () => {
  beforeEach(() => { mockForms.get.mockResolvedValue(FORM); });

  it('are for its maker or a moderator, not to be kept by anybody in between', async () => {
    for (const path of ['/c/forms/f/versions', '/c/forms/f/versions/1']) {
      expect((await call('get', path, undefined, 'ben')).body.code).toBe('NOT_YOURS');
    }
    expect(mockForms.versions).not.toHaveBeenCalled();
    expect(mockForms.version).not.toHaveBeenCalled();
    const LIST = [{ version: 2, title: 'Picnic', questions: 3, savedAt: 5 }];
    mockForms.versions.mockResolvedValue(LIST);
    const res = await call('get', '/c/forms/f/versions');
    expect(res.body).toEqual({ versions: LIST });
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(mockForms.versions).toHaveBeenCalledWith('f', 'c');
    mockPerms.set('mod', mockAll | PERMS.MANAGE_MESSAGES);
    const ONE = { version: 2, title: 'Picnic', description: '', questions: QUESTIONS, anonymous: false, savedAt: 5 };
    mockForms.version.mockResolvedValue(ONE);
    expect((await call('get', '/c/forms/f/versions/2', undefined, 'mod')).body).toEqual(ONE);
    expect(mockForms.version).toHaveBeenCalledWith('f', 'c', 2);
  });

  it('says when there is no such form or version, and asks nothing for a version that cannot be', async () => {
    mockForms.versions.mockResolvedValue(null);
    expect((await call('get', '/c/forms/f/versions')).status).toBe(404);
    mockForms.version.mockResolvedValue(null);
    expect((await call('get', '/c/forms/f/versions/3')).status).toBe(404);
    mockForms.version.mockClear();
    for (const bad of ['0', '-1', 'x', '1.5']) expect((await call('get', `/c/forms/f/versions/${bad}`)).status).toBe(404);
    expect(mockForms.version).not.toHaveBeenCalled();
    mockForms.get.mockResolvedValue(null);
    expect((await call('get', '/c/forms/f/versions')).status).toBe(404);
    expect((await call('get', '/c/forms/f/versions/1')).status).toBe(404);
    nothingWritten();
  });
});

describe('answering', () => {
  beforeEach(() => { mockForms.get.mockResolvedValue(FORM); });

  it('keeps an answer that fits the questions and passes the rules, while the form is open', async () => {
    mockForms.answer.mockResolvedValue(true);
    const res = await call('put', '/c/forms/f/response', { answers: { name: 'Ben', day: 'Tue' } }, 'ben');
    expect(res.status).toBe(200);
    expect(mockForms.answer).toHaveBeenCalledWith('f', 'ben', expect.objectContaining({ name: 'Ben', day: 'Tue' }));
    expect(mockCheck).toHaveBeenCalledWith('edit', expect.objectContaining({ content: expect.stringContaining('Ben') }));
  });

  it('refuses an answer to a form gone, closed, or closed meanwhile; one that does not fit; and words the rules refuse', async () => {
    mockForms.get.mockResolvedValueOnce(null);
    expect((await call('put', '/c/forms/f/response', { answers: { name: 'B' } })).status).toBe(404);
    mockForms.get.mockResolvedValueOnce({ ...FORM, closed: true });
    expect((await call('put', '/c/forms/f/response', { answers: { name: 'B' } })).body.code).toBe('FORM_CLOSED');
    expect((await call('put', '/c/forms/f/response', { answers: {} })).status).toBe(400);
    mockRefusal = { kind: 'blocked' };
    expect((await call('put', '/c/forms/f/response', { answers: { name: 'Bad' } })).body.code).toBe('AUTOMOD_BLOCKED');
    mockRefusal = null;
    mockForms.answer.mockResolvedValue(false);
    expect((await call('put', '/c/forms/f/response', { answers: { name: 'B' } })).body.code).toBe('FORM_CLOSED');
  });

  it('an answer with no words of its own is not read by the rules', async () => {
    mockForms.get.mockResolvedValue({ ...FORM, questions: [FORM.questions[1]] });
    mockForms.answer.mockResolvedValue(true);
    expect((await call('put', '/c/forms/f/response', { answers: {} })).status).toBe(200);
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it('withdraws the caller\'s own answer', async () => {
    expect((await call('delete', '/c/forms/f/response', undefined, 'ben')).status).toBe(204);
    expect(mockForms.withdraw).toHaveBeenCalledWith('f', 'ben');
    mockForms.get.mockResolvedValue(null);
    expect((await call('delete', '/c/forms/f/response')).status).toBe(404);
  });
});

describe('what came of a form', () => {
  const RESPONSES = [
    { userId: 'ben', name: 'Ben B', answers: { name: 'Ben', day: 'Tue' }, updatedAt: 5 },
    { userId: 'cem', name: 'Cem C', answers: { name: 'Cem', day: 'Mon' }, updatedAt: 6 },
  ];

  it('is for its maker or a moderator', async () => {
    mockForms.get.mockResolvedValue(FORM);
    for (const path of ['/c/forms/f/results', '/c/forms/f/results.csv']) expect((await call('get', path, undefined, 'ben')).body.code).toBe('NOT_YOURS');
    mockForms.get.mockResolvedValue(null);
    for (const path of ['/c/forms/f/results', '/c/forms/f/results.csv']) expect((await call('get', path)).status).toBe(404);
    expect(mockForms.responses).not.toHaveBeenCalled();
  });

  it('counts the choices and gives the written answers, named unless the form is anonymous', async () => {
    mockForms.get.mockResolvedValue(FORM);
    mockForms.responses.mockResolvedValue(RESPONSES);
    const { body } = await call('get', '/c/forms/f/results');
    expect(body.anonymous).toBe(false);
    expect(body.questions[0].texts).toEqual([{ text: 'Ben', by: 'Ben B' }, { text: 'Cem', by: 'Cem C' }]);
    expect(body.questions[1].counts).toEqual({ Mon: 1, Tue: 1 });
    mockForms.get.mockResolvedValue({ ...FORM, anonymous: true });
    const hidden = await call('get', '/c/forms/f/results');
    expect(hidden.body.anonymous).toBe(true);
    expect(hidden.body.questions[0].texts).toEqual([{ text: 'Ben' }, { text: 'Cem' }]);
    expect(JSON.stringify(hidden.body)).not.toContain('Cem C');
  });

  it('gives the answers as a table to download', async () => {
    mockForms.get.mockResolvedValue(FORM);
    mockForms.responses.mockResolvedValue(RESPONSES);
    const res = await call('get', '/c/forms/f/results.csv');
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe('attachment; filename="form.csv"');
    expect(res.text.startsWith('\uFEFF')).toBe(true);
    expect(res.text).toContain('Tue');
  });
});

it('works without a socket server to tell', async () => {
  app.set('io', undefined);
  mockForms.get.mockResolvedValue(FORM);
  expect((await call('delete', '/c/forms/f')).status).toBe(204);
});
