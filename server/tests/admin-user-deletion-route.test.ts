// server/tests/admin-user-deletion-route.test.ts
//
// Final21 Faz 19 — routes/admin/users.ts yönetici hesap silme ucunun orkestrasyon sözleşmesi.
// Gerçek PostgreSQL üzerindeki uçtan uca davranış `tests/pg-integration/admin-account-deletion.pgtest.ts`
// içindedir. Burada her dal ölçülür: kök yok (503), sahiplik engeli (409, HİÇBİR silme yok),
// başarı (yönetici temizliği bayrağı, oturum iptali, canlı soket kesme, dosya bırakma hatası
// günlüğü, denetim kaydı) ve uygulayıcı hatası (500, denetim kaydı yok). Aynı yönlendiricideki
// liste/güncelleme/sunucu uçları da dal düzeyinde doğrulanır.

process.env.NODE_ENV = 'test';

const logAction = jest.fn(async () => undefined);
const disconnectLiveUserSessions = jest.fn(async () => undefined);
const ownershipBlockers = jest.fn();
const eraseAccountData = jest.fn();
const releaseAfterErasure = jest.fn();
const logError = jest.fn();
const repos = {
  Users: { findById: jest.fn(), update: jest.fn(async () => undefined), count: jest.fn(), searchPaginated: jest.fn() },
  Servers: { findRecentSorted: jest.fn(), findById: jest.fn(), deleteGraphAtomic: jest.fn() },
  Members: { findByServerIds: jest.fn() },
  Channels: { findIdsByServer: jest.fn() },
  PlatformRoles: { setOwner: jest.fn(), authority: jest.fn(async (userId: string) => ({ userId, owner: false, capabilities: new Set(), roles: [] })) },
  Auth: { revokeAllForUser: jest.fn(async () => undefined) },
};
const fakeDb: { _pool?: unknown; _transaction: jest.Mock } = { _pool: undefined, _transaction: jest.fn() };

const invalidateTokenCache = jest.fn();
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => { req.user = { id: 'admin1', isAdmin: true }; next(); },
  _invalidateTokenCache: (id: string) => invalidateTokenCache(id),
}));
jest.mock('../lib/authSafe', () => ({ safeCastAuthed: (req: any) => ({ user: req.user }) }));
jest.mock('../middleware/rateLimit', () => ({ limits: { moderation: () => (_req: any, _res: any, next: any) => next() } }));
jest.mock('../routes/admin/middleware', () => ({ 
  requireCapability: () => (req: any, _res: any, next: any) => {
    req.authority = { userId: 'admin1', owner: true, capabilities: new Set(), roles: [] };
    next();
  },
  logAction,
 }));
jest.mock('../lib/sessionRevocation', () => ({ tellLiveSessions: jest.fn(async () => undefined), disconnectLiveUserSessions }));
jest.mock('../lib/accountDeletion', () => ({ ownershipBlockers, eraseAccountData, releaseAfterErasure }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { error: logError, warn: jest.fn(), info: jest.fn() } }));
jest.mock('../db/repositories', () => repos);
jest.mock('../db/loader', () => ({ __esModule: true, default: fakeDb }));

import express from 'express';
import request from 'supertest';
import { usersRouter } from '../routes/admin/users';
import { stepUpHeader } from './helpers/stepUp';
import { registerLiveAccessRecheck } from '../lib/liveAccessRecheck';

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/admin', usersRouter);
  return a;
}
const pool = { query: jest.fn() };
const plan = { assetUrls: ['/uploads/avatars/a.png'], channelIds: ['c1'], repliesScrubbed: 0 };

beforeEach(() => {
  jest.clearAllMocks();
  fakeDb._pool = pool;
  repos.Users.findById.mockImplementation(async (id: string) => (id === 'missing' ? null : { _id: id, username: `name-${id}` }));
  ownershipBlockers.mockResolvedValue([]);
  eraseAccountData.mockResolvedValue({ applied: [{ table: 'messages', disposition: 'PURGE_BY_ADMIN', rows: 2 }], plan });
  releaseAfterErasure.mockResolvedValue({ removed: 1, alreadyAbsent: 0, stillReferenced: 0, failed: 0 });
});

describe('DELETE /api/admin/users/:id', () => {
  it('404 for an unknown user and 400 for self-deletion — nothing touched', async () => {
    expect((await request(app()).delete('/api/admin/users/missing').set(stepUpHeader('admin1', 'destructive-admin'))).status).toBe(404);
    const self = await request(app()).delete('/api/admin/users/admin1').set(stepUpHeader('admin1', 'destructive-admin'));
    expect(self.status).toBe(400);
    expect(self.body.error).toBe('Cannot delete yourself');
    expect(ownershipBlockers).not.toHaveBeenCalled();
  });

  it('FAIL-CLOSED 503 without PostgreSQL (no pool, or a pool without query)', async () => {
    for (const p of [undefined, {}]) {
      fakeDb._pool = p;
      const res = await request(app()).delete('/api/admin/users/u1').set(stepUpHeader('admin1', 'destructive-admin'));
      expect(res.status).toBe(503);
    }
    expect(eraseAccountData).not.toHaveBeenCalled();
    expect(logAction).not.toHaveBeenCalled();
  });

  it('409 with blockers when the person still owns a shared server — no erasure, no revoke, no audit', async () => {
    const blockers = [{ kind: 'server', id: 's1', name: 'Team', memberCount: 4 }];
    ownershipBlockers.mockResolvedValue(blockers);
    const res = await request(app()).delete('/api/admin/users/u1').set(stepUpHeader('admin1', 'destructive-admin'));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: 'Ownership transfer required before deletion', blockers });
    expect(res.body.remedy).toMatch(/DELETE \/api\/admin\/servers/);
    expect(eraseAccountData).not.toHaveBeenCalled();
    expect(repos.Auth.revokeAllForUser).not.toHaveBeenCalled();
    expect(invalidateTokenCache).not.toHaveBeenCalled();
    expect(disconnectLiveUserSessions).not.toHaveBeenCalled();
    expect(logAction).not.toHaveBeenCalled();
  });

  it('success: canonical erasure with admin purge, then revoke → disconnect → release → audit', async () => {
    repos.Auth.revokeAllForUser.mockRejectedValueOnce(new Error('rows already gone'));   // tolerated
    releaseAfterErasure.mockImplementation(async (_p: unknown, _plan: unknown, onError: (url: string, err: unknown) => void) => {
      onError('/uploads/avatars/a.png', new Error('EACCES'));
      return { removed: 0, alreadyAbsent: 0, stillReferenced: 0, failed: 1 };
    });
    const res = await request(app()).delete('/api/admin/users/u1').set(stepUpHeader('admin1', 'destructive-admin'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      applied: [{ table: 'messages', disposition: 'PURGE_BY_ADMIN', rows: 2 }],
      profileAssets: { removed: 0, alreadyAbsent: 0, stillReferenced: 0, failed: 1 },
    });
    expect(eraseAccountData).toHaveBeenCalledWith(pool, fakeDb._transaction, 'u1', { purgeChannelMessages: true });
    expect(disconnectLiveUserSessions).toHaveBeenCalledWith('u1', 'account_deleted_by_admin');
    // The deleted account's access token must not survive in the token-version cache.
    expect(invalidateTokenCache).toHaveBeenCalledWith('u1');
    expect(releaseAfterErasure).toHaveBeenCalledWith(pool, plan, expect.any(Function));
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({ event: 'admin.user_delete.asset_release_failed', url: '/uploads/avatars/a.png' }), expect.any(String));
    expect(logAction).toHaveBeenCalledWith('admin1', 'delete_user', 'u1', { username: 'name-u1' });
    // Order: the account is gone before sessions are cut and files released.
    const order = [eraseAccountData, invalidateTokenCache, repos.Auth.revokeAllForUser, disconnectLiveUserSessions, releaseAfterErasure, logAction]
      .map((m) => m.mock.invocationCallOrder[0]);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('500 when the erasure transaction fails — no session cut, no file release, no audit entry', async () => {
    eraseAccountData.mockRejectedValue(new Error('deadlock'));
    const res = await request(app()).delete('/api/admin/users/u1').set(stepUpHeader('admin1', 'destructive-admin'));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Deletion failed' });
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({ event: 'admin.user_delete.failed', userId: 'u1' }), expect.any(String));
    expect(disconnectLiveUserSessions).not.toHaveBeenCalled();
    expect(invalidateTokenCache).not.toHaveBeenCalled();
    expect(releaseAfterErasure).not.toHaveBeenCalled();
    expect(logAction).not.toHaveBeenCalled();
  });
});

describe('the rest of the admin users router', () => {
  it('GET /users searches with a regex filter, maps defaults and paginates; bad paging is 400', async () => {
    repos.Users.count.mockResolvedValue(3);
    repos.Users.searchPaginated.mockResolvedValue([
      { _id: 'u1', username: 'a', displayName: 'A', status: 'online', createdAt: 1 },
      { _id: 'u2', username: 'b', displayName: 'B', email: 'b@x', emailVerified: true, isAdmin: true, twoFactorEnabled: true, status: 'idle', createdAt: 2 },
    ]);
    const res = await request(app()).get('/api/admin/users?q=%20a%20&page=2&limit=2');
    expect(res.status).toBe(200);
    expect(repos.Users.count).toHaveBeenCalledWith({ $or: [{ username: { $regex: 'a' } }, { displayName: { $regex: 'a' } }, { email: { $regex: 'a' } }] });
    expect(repos.Users.searchPaginated).toHaveBeenCalledWith(expect.any(Object), { skip: 2, limit: 2 });
    expect(res.body).toMatchObject({ total: 3, page: 2, pages: 2 });
    expect(res.body.users[0]).toEqual({ _id: 'u1', username: 'a', displayName: 'A', email: null, emailVerified: false, isAdmin: false, twoFactorEnabled: false, status: 'online', createdAt: 1 });
    expect(res.body.users[1].isAdmin).toBe(true);

    repos.Users.count.mockClear();
    await request(app()).get('/api/admin/users');
    expect(repos.Users.count).toHaveBeenCalledWith({});
    expect((await request(app()).get('/api/admin/users?page=0')).status).toBe(400);
    expect((await request(app()).get('/api/admin/users?limit=abc')).status).toBe(400);
  });

  it('PATCH /users/:id: fresh proof first, malformed 400, a refusal keeps its status and is not logged, success audited', async () => {
    const patch = (id: string, body: object) =>
      request(app()).patch(`/api/admin/users/${id}`).set(stepUpHeader('admin1', 'destructive-admin')).send(body);
    expect((await request(app()).patch('/api/admin/users/u1').send({ isAdmin: true })).status).toBe(403);
    expect((await patch('u1', { isAdmin: 'yes' })).status).toBe(400);
    expect((await request(app()).patch('/api/admin/users/u1').set(stepUpHeader('admin1', 'destructive-admin')).set('content-type', 'text/plain').send('x')).status).toBe(400);
    expect(repos.PlatformRoles.setOwner).not.toHaveBeenCalled();

    for (const [refusal, status] of [['user_not_found', 404], ['yourself', 403], ['only_an_owner', 403], ['last_owner', 409]] as const) {
      repos.PlatformRoles.setOwner.mockResolvedValueOnce({ ok: false, refusal });
      const refused = await patch('u1', { isAdmin: true });
      expect([refused.status, refused.body.error]).toEqual([status, refusal]);
    }
    expect(logAction).not.toHaveBeenCalled();

    repos.PlatformRoles.setOwner.mockResolvedValueOnce({ ok: true });
    expect((await patch('u1', { isAdmin: false })).status).toBe(200);
    expect(repos.PlatformRoles.setOwner).toHaveBeenLastCalledWith('admin1', 'u1', false);
    expect(logAction).toHaveBeenCalledWith('admin1', 'update_user', 'u1', { updates: { isAdmin: false } });
  });

  it('GET /servers sorts by member count; DELETE /servers/:id uses the atomic graph delete', async () => {
    repos.Servers.findRecentSorted.mockResolvedValue([
      { _id: 's1', name: 'Small', icon: null, discoverable: false, createdAt: 1 },
      { _id: 's2', name: 'Big', icon: 'i', discoverable: true, createdAt: 2 },
    ]);
    repos.Members.findByServerIds.mockResolvedValue([{ serverId: 's2' }, { serverId: 's2' }]);
    const list = await request(app()).get('/api/admin/servers');
    expect(list.body.map((s: { _id: string; memberCount: number }) => [s._id, s.memberCount])).toEqual([['s2', 2], ['s1', 0]]);

    repos.Servers.findById.mockImplementation(async (id: string) => (id === 'none' ? null : { _id: id, name: 'S' }));
    expect((await request(app()).delete('/api/admin/servers/none').set(stepUpHeader('admin1', 'destructive-admin'))).status).toBe(404);
    const recheck = jest.fn(async () => 0);
    registerLiveAccessRecheck(recheck);
    repos.Channels.findIdsByServer.mockResolvedValue(['c1']);
    repos.Servers.deleteGraphAtomic.mockResolvedValueOnce('not_found');
    expect((await request(app()).delete('/api/admin/servers/raced').set(stepUpHeader('admin1', 'destructive-admin'))).status).toBe(404);
    repos.Servers.deleteGraphAtomic.mockResolvedValueOnce('deleted');
    const del = await request(app()).delete('/api/admin/servers/s1').set(stepUpHeader('admin1', 'destructive-admin'));
    registerLiveAccessRecheck(null);
    expect(del.status).toBe(200);
    expect(recheck.mock.calls).toEqual([['s1', { deletedChannelIds: ['c1'] }]]);
    expect(logAction).toHaveBeenCalledWith('admin1', 'delete_server', 's1', { name: 'S' });
  });
});

describe('P7 B2 — instance-admin deletions need a destructive-admin step-up proof', () => {
  it.each([
    ['/api/admin/users/u1', 'admin.user.delete'],
    ['/api/admin/servers/s1', 'admin.server.delete'],
  ])('DELETE %s without a proof is refused before anything is read or erased', async (path, action) => {
    const res = await request(app()).delete(path);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'STEP_UP_REQUIRED', action, scope: 'destructive-admin', reasons: ['step_up_missing'] });
    expect(ownershipBlockers).not.toHaveBeenCalled();
    expect(eraseAccountData).not.toHaveBeenCalled();
    expect(repos.Servers.deleteGraphAtomic).not.toHaveBeenCalled();
    expect(logAction).not.toHaveBeenCalled();
    // A proof for another scope, or one minted for another account, is not enough either.
    const wrongScope = await request(app()).delete(path).set(stepUpHeader('admin1', 'account-security'));
    expect(wrongScope.body.reasons).toEqual(['step_up_scope_mismatch']);
    const otherAccount = await request(app()).delete(path).set(stepUpHeader('someone-else', 'destructive-admin'));
    expect(otherAccount.body.reasons).toEqual(['step_up_other_account']);
  });
});
