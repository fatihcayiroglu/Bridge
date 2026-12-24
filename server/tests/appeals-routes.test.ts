// What the appeal routes take and refuse. The database is pretended here; pg-integration/moderation-appeals.pgtest.ts
// runs them against a real one.
import express from 'express';
import request from 'supertest';

const mockUser = { id: 'ada' };
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { ...mockUser }; next(); },
}));
const mockPass = () => (_q: unknown, _s: unknown, next: () => void) => next();
jest.mock('../middleware/rateLimit', () => ({ limits: new Proxy({}, { get: () => mockPass }) }));
const mockPerms = jest.fn();
jest.mock('../lib/permissions', () => ({
  PERMS: { ADMIN: 1, BAN_MEMBERS: 2, TIMEOUT_MEMBERS: 4, KICK_MEMBERS: 8 },
  hasPermission: (held: number, one: number) => (held & one) !== 0,
  resolvePermissions: (...all: unknown[]) => mockPerms(...all),
}));
const mockInvalidate = jest.fn();
jest.mock('../lib/permCache', () => ({ invalidatePerms: (...all: unknown[]) => mockInvalidate(...all) }));
const mockAppeals = {
  decisionsAbout: jest.fn(), findDecision: jest.fn(), isSuperseded: jest.fn(), listMine: jest.fn(), listOpen: jest.fn(),
  listAgainstOwners: jest.fn(), insert: jest.fn(), change: jest.fn(),
};
const mockMembers = { unbanMember: jest.fn(), setTimeout: jest.fn() };
const mockAuth = { insertAuditLog: jest.fn() };
const mockUsers = { findById: jest.fn() };
jest.mock('../db/repositories', () => ({ Appeals: mockAppeals, Members: mockMembers, Auth: mockAuth, Users: mockUsers }));

import { APPEAL_WINDOW_MS, appealsRouter, MAX_ANSWER, MAX_STATEMENT, serverAppealsRouter } from '../routes/appeals';

const app = express();
app.use(express.json());
app.use('/appeals', appealsRouter);
app.use('/servers/:serverId/appeals', serverAppealsRouter);

const stored = (more: object = {}) => ({
  id: 'ap1', serverId: 's1', serverName: 'Bahçe', decisionId: 'd1', action: 'ban', appellantId: 'cem', originalActorId: 'bob', state: 'submitted',
  statement: 'neden?', reason: 'spam', appellantName: 'Cem', decidedAt: 5, submittedAt: 10, reviewerId: null, resolvedAt: null, reasonCode: null,
  answer: null, ...more,
});
let kept: unknown;
const holding = (appeal: object | null) => mockAppeals.change.mockImplementation(async (_id: string, next: (a: unknown) => Promise<{ store: unknown; answer: unknown }>) => {
  const { store, answer } = await next(appeal);
  kept = store;
  return answer;
});
const decide = (body: object, server = 's1') => request(app).post(`/servers/${server}/appeals/ap1/decision`).send(body);
const YES = { outcome: 'overturned', reasonCode: 'mistaken' };
const NO = { outcome: 'upheld', reasonCode: 'decision_correct' };

beforeEach(() => {
  jest.resetAllMocks();
  kept = undefined;
  mockUser.id = 'ada';
  mockPerms.mockResolvedValue(2);
  mockUsers.findById.mockResolvedValue({ isAdmin: false });
  mockAppeals.isSuperseded.mockResolvedValue(false);
  mockAppeals.insert.mockResolvedValue(true);
  mockMembers.unbanMember.mockResolvedValue({ deleted: 1 });
  mockMembers.setTimeout.mockResolvedValue({ updated: 1 });
  holding(stored());
});

describe('the person concerned', () => {
  it('sees decisions, appeals under way and the end of older ones, but not who decided', async () => {
    const at = Date.now() - 1000;
    mockAppeals.decisionsAbout.mockResolvedValue([
      { id: 'd1', serverId: 's1', serverName: 'Bahçe', action: 'ban', actorId: 'bob', reason: 'spam', at },
      { id: 'd2', serverId: 's1', serverName: 'Bahçe', action: 'kick', actorId: 'bob', reason: '', at },
    ]);
    mockAppeals.listMine.mockResolvedValue([stored({ state: 'under_review', reviewerId: 'eve' }), stored({ id: 'ap0', decisionId: 'd0', state: 'upheld', answer: 'Hayır.' })]);
    const { body } = await request(app).get('/appeals');
    expect(body.decisions.map((d: { id: string; appeal: { state: string } | null }) => [d.id, d.appeal?.state ?? null]))
      .toEqual([['d1', 'submitted'], ['d2', null], ['d0', 'upheld']]);
    expect(body.decisions[0].until).toBe(at + APPEAL_WINDOW_MS);
    expect(JSON.stringify(body)).not.toMatch(/bob|eve/);
  });

  it.each([
    [{}], [{ decisionId: 'd1' }], [{ decisionId: 'd1', statement: '   ' }], [{ decisionId: 7, statement: 'x' }],
    [{ decisionId: 'd'.repeat(65), statement: 'x' }], [{ decisionId: 'd1', statement: 'x'.repeat(MAX_STATEMENT + 1) }], [['d1', 'x']],
  ])('%j is no appeal', async (body) => {
    expect((await request(app).post('/appeals').send(body)).status).toBe(400);
    expect(mockAppeals.insert).not.toHaveBeenCalled();
  });

  it('a decision that is dated in the future or has no usable id is refused', async () => {
    mockAppeals.findDecision.mockResolvedValue({ id: 'd1', serverId: 's1', action: 'ban', actorId: 'bob', reason: '', at: Date.now() + 60_000 });
    expect((await request(app).post('/appeals').send({ decisionId: 'd1', statement: 'x' })).body.code).toBe('APPEAL_WINDOW_CLOSED');
    mockAppeals.findDecision.mockResolvedValue({ id: 'd 1', serverId: 's1', action: 'ban', actorId: 'bob', reason: '', at: Date.now() });
    expect((await request(app).post('/appeals').send({ decisionId: 'd 1', statement: 'x' })).body.code).toBe('INVALID_APPEAL');
  });

  it('nobody takes back what is not theirs or does not exist', async () => {
    expect((await request(app).post('/appeals/ap1/withdraw')).body.code).toBe('APPEAL_NOT_FOUND');
    holding(null);
    expect((await request(app).post('/appeals/ap1/withdraw')).status).toBe(404);
    expect(kept).toBeNull();
    expect(mockAuth.insertAuditLog).not.toHaveBeenCalled();
  });
});

describe('those who review', () => {
  it('see the measures they may take themselves, and how many wait for somebody else', async () => {
    mockAppeals.listOpen.mockResolvedValue([stored(), stored({ id: 'ap2', originalActorId: 'ada' }), stored({ id: 'ap3', action: 'kick' })]);
    const { body } = await request(app).get('/servers/s1/appeals');
    expect(body.forOthers).toBe(1);
    expect(body.appeals.map((a: { id: string }) => a.id)).toEqual(['ap1']);
    mockPerms.mockResolvedValue(1);
    expect((await request(app).get('/servers/s1/appeals')).body.appeals).toHaveLength(2);
    mockPerms.mockResolvedValue(0);
    expect((await request(app).get('/servers/s1/appeals')).status).toBe(403);
  });

  it.each([
    [{}], [{ outcome: 'partially_overturned', reasonCode: 'mistaken' }], [{ outcome: 'upheld', reasonCode: 'mistaken' }], [{ outcome: 'upheld' }],
    [{ ...NO, answer: 5 }], [{ ...NO, answer: 'x'.repeat(MAX_ANSWER + 1) }],
  ])('%j is no decision', async (body) => {
    expect((await decide(body)).body.code).toBe('INVALID_DECISION');
    expect(mockAppeals.change).not.toHaveBeenCalled();
  });

  it('not without the permission of the measure, not across servers, not about oneself or ones own decision', async () => {
    mockPerms.mockResolvedValue(8);
    expect((await decide(YES)).body.code).toBe('MISSING_PERMISSION');
    mockPerms.mockResolvedValue(2);
    expect((await decide(YES, 's2')).body.code).toBe('APPEAL_NOT_FOUND');
    for (const id of ['bob', 'cem']) {
      mockUser.id = id;
      expect((await decide(YES)).body.code).toBe('NOT_THIS_REVIEWER');
    }
    expect(kept).toBeNull();
    expect(mockMembers.unbanMember).not.toHaveBeenCalled();
    expect(mockAuth.insertAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    ['ban', true], ['timeout', true], ['kick', false],
  ])('overturning a %s undoes it: %s', async (action, undone) => {
    mockPerms.mockResolvedValue(1);
    holding(stored({ action }));
    expect((await decide({ ...YES, answer: ' Haklısın. ' })).body).toEqual({ ok: true, undone });
    expect(kept).toMatchObject({ state: 'overturned', reviewerId: 'ada', answer: 'Haklısın.' });
    expect(mockInvalidate).toHaveBeenCalledTimes(undone ? 1 : 0);
  });

  it('what is gone already is not undone again, and what was decided anew stays', async () => {
    mockMembers.unbanMember.mockResolvedValue({ deleted: 0 });
    expect((await decide({ ...YES, answer: '' })).body.undone).toBe(false);
    mockAppeals.isSuperseded.mockResolvedValue(true);
    expect((await decide(YES)).body.undone).toBe(false);
    expect(mockMembers.unbanMember).toHaveBeenCalledTimes(1);
  });

  it('upholding leaves it, and nothing is decided if the database fails', async () => {
    expect((await decide(NO)).body).toEqual({ ok: true, undone: false });
    expect(mockMembers.unbanMember).not.toHaveBeenCalled();
    expect(mockAuth.insertAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'APPEAL_UPHELD', detail: 'decision_correct' }));
    mockAppeals.change.mockRejectedValue(new Error('down'));
    expect((await decide(NO)).status).toBe(500);
  });

  it('operators see what owners decided, unless it is their own', async () => {
    mockUsers.findById.mockResolvedValue({ isAdmin: true });
    mockAppeals.listAgainstOwners.mockResolvedValue([stored(), stored({ id: 'ap2', originalActorId: 'ada' })]);
    expect((await request(app).get('/appeals/against-owners')).body.appeals.map((a: { id: string }) => a.id)).toEqual(['ap1']);
    mockPerms.mockResolvedValue(0);
    expect((await decide(NO)).status).toBe(200);
  });
});
