// The routes for the other faces of a profile, who may see what, how others see it, the face put forward in a community
// and verified links (D10-22-05…12): what is refused before anything is written and what is kept. That the database keeps
// to them is shown by tests/pg-integration/profile-facets.pgtest.ts and verified-links.pgtest.ts.
import express from 'express';
import request from 'supertest';

const mockUsers = { findById: jest.fn(), update: jest.fn() };
const mockMembers = { findByUser: jest.fn(), findOne: jest.fn(), update: jest.fn() };
const mockVerify = jest.fn();

jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: 'u1', username: 'ada' }; next(); },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_q: unknown, _s: unknown, next: () => void) => next() }),
}));
jest.mock('../db/repositories', () => ({ get Users() { return mockUsers; }, get Members() { return mockMembers; } }));
jest.mock('../lib/linkVerification', () => ({
  ...jest.requireActual('../lib/linkVerification'),
  verifyLink: (...a: unknown[]) => mockVerify(...a),
}));

import profile from '../routes/accountProfile';
import { putMemberFacet } from '../routes/memberFacet';
import { LinkVerificationError, VERIFIED_MAX, verificationCode } from '../lib/linkVerification';

const app = express();
app.use(express.json());
app.use('/profile', profile);
app.put('/servers/:serverId/members/me/facet', (req, _res, next) => { (req as unknown as { user: unknown }).user = { id: 'u1' }; next(); }, putMemberFacet);

const ME = {
  _id: 'u1', username: 'ada', displayName: 'Ada', bio: 'main bio', website: 'https://ada.example', pronouns: 'she/her',
  facets: { gaming: { name: 'AdaGames', audience: 'communities' }, pseudonym: { name: 'Fox' } },
  profileAudience: { bio: 'friends' },
};

beforeEach(() => {
  jest.resetAllMocks();
  mockUsers.findById.mockResolvedValue(ME);
  mockMembers.findByUser.mockResolvedValue([]);
});

describe('the faces of a profile', () => {
  it('shows the facets, where each is put forward, the audiences and the limits', async () => {
    mockMembers.findByUser.mockResolvedValue([
      { serverId: 's1', serverProfile: { facet: 'gaming' } }, { serverId: 's2', serverProfile: { facet: 'creator' } },
      { serverId: 's3', serverProfile: {} }, { serverId: 's4' },
    ]);
    const { body } = await request(app).get('/profile');
    expect(Object.keys(body.facets).sort()).toEqual(['gaming', 'pseudonym']);
    expect(body.forward).toEqual({ s1: 'gaming' });
    expect(body.profileAudience).toEqual(expect.objectContaining({ bio: 'friends' }));
    expect(body.kinds).toContain('professional');
    expect(body.limits).toEqual(expect.objectContaining({ name: 32 }));
    mockUsers.findById.mockResolvedValue(null);
    expect((await request(app).get('/profile')).status).toBe(404);
  });

  it('keeps all the facets at once; one removed is no longer put forward anywhere', async () => {
    expect((await request(app).put('/profile/facets').send({ facets: { secret: {} } })).body).toEqual(expect.objectContaining({ code: 'INVALID_FACET', field: 'secret' }));
    expect((await request(app).put('/profile/facets').send({})).body).toEqual(expect.objectContaining({ code: 'INVALID_FACET', field: null }));
    expect(mockUsers.update).not.toHaveBeenCalled();
    mockMembers.findByUser.mockResolvedValue([
      { serverId: 's1', serverProfile: { facet: 'pseudonym', nickname: 'x' } }, { serverId: 's2', serverProfile: { facet: 'gaming' } }, { serverId: 's3' },
    ]);
    const res = await request(app).put('/profile/facets').send({ facets: { gaming: { name: 'G' } } });
    expect(res.body.facets).toEqual({ gaming: expect.objectContaining({ name: 'G' }) });
    expect(mockUsers.update).toHaveBeenCalledWith('u1', { facets: { gaming: expect.any(Object) } });
    expect(mockMembers.update).toHaveBeenCalledTimes(1);
    expect(mockMembers.update).toHaveBeenCalledWith('u1', 's1', { serverProfile: { facet: null, nickname: 'x' } });
    await request(app).put('/profile/facets').send({ facets: {} });
    expect(mockUsers.update).toHaveBeenLastCalledWith('u1', { facets: null });
  });

  it('a facet removed in a community with no profile there is cleared with nothing else', async () => {
    mockMembers.findByUser.mockResolvedValue([{ serverId: 's1', serverProfile: undefined }]);
    await request(app).put('/profile/facets').send({ facets: {} });
    expect(mockMembers.update).not.toHaveBeenCalled();
  });

  it('keeps who may see each main field', async () => {
    expect((await request(app).put('/profile/audience').send({ profileAudience: { bio: 'aliens' } })).status).toBe(400);
    const res = await request(app).put('/profile/audience').send({ profileAudience: { bio: 'friends', website: 'nobody' } });
    expect(res.body.profileAudience).toEqual(expect.objectContaining({ bio: 'friends', website: 'nobody' }));
    expect(mockUsers.update).toHaveBeenCalledWith('u1', { profileAudience: res.body.profileAudience });
  });

  it('previews the profile as a stranger, someone of a shared community or a friend sees it', async () => {
    expect((await request(app).get('/profile/preview?as=boss')).body.code).toBe('INVALID_AUDIENCE');
    const stranger = (await request(app).get('/profile/preview?as=stranger')).body;
    const friend = (await request(app).get('/profile/preview?as=friend')).body;
    expect(stranger.profile.bio).toBe('');
    expect(stranger.facets).toEqual([]);
    expect(friend.profile.bio).toBe('main bio');
    expect(friend.facets.map((f: { kind: string }) => f.kind)).toEqual(['gaming']);
    mockUsers.findById.mockResolvedValueOnce(null);
    expect((await request(app).get('/profile/preview?as=friend')).status).toBe(404);
  });

  it('in a community, the preview shows the face put forward there to those inside it only', async () => {
    mockMembers.findOne.mockResolvedValueOnce(null);
    expect((await request(app).get('/profile/preview?as=community&server=s9')).body.code).toBe('NOT_MEMBER');
    mockMembers.findOne.mockResolvedValue({ serverProfile: { facet: 'gaming' } });
    const inside = (await request(app).get('/profile/preview?as=community&server=s1')).body;
    const outside = (await request(app).get('/profile/preview?as=stranger&server=s1')).body;
    expect(JSON.stringify(inside)).toContain('AdaGames');
    expect(JSON.stringify(outside)).not.toContain('AdaGames');
    mockMembers.findOne.mockResolvedValue({ serverProfile: { facet: 'pseudonym' } });
    const hidden = (await request(app).get('/profile/preview?as=community&server=s1')).body;
    expect(hidden.pseudonym).toBe(true);
    expect(hidden.profile.displayName).toBe('Fox');
    expect(JSON.stringify(hidden)).not.toContain('AdaGames');
    mockMembers.findOne.mockResolvedValue({});
    expect((await request(app).get('/profile/preview?as=community&server=s1')).body.pseudonym).toBe(false);
  });
});

describe('the face put forward in a community', () => {
  const put = (facet: unknown) => request(app).put('/servers/s1/members/me/facet').send({ facet });

  it('is a facet the person has, or none, in a community they are in', async () => {
    mockMembers.findOne.mockResolvedValueOnce(null);
    expect((await put('gaming')).body.code).toBe('NOT_MEMBER');
    mockMembers.findOne.mockResolvedValue({ serverProfile: { nickname: 'n' } });
    expect((await put('chef')).body.code).toBe('INVALID_FACET');
    expect((await put(undefined)).body.code).toBe('INVALID_FACET');
    expect((await put('professional')).body.code).toBe('NO_SUCH_FACET');
    mockUsers.findById.mockResolvedValueOnce(null);
    expect((await put('gaming')).body.code).toBe('NO_SUCH_FACET');
    expect(mockMembers.update).not.toHaveBeenCalled();
    expect((await put('gaming')).body).toEqual({ serverId: 's1', facet: 'gaming' });
    expect(mockMembers.update).toHaveBeenCalledWith('u1', 's1', { serverProfile: { nickname: 'n', facet: 'gaming' } });
    mockMembers.findOne.mockResolvedValue({});
    expect((await put(null)).body).toEqual({ serverId: 's1', facet: null });
    expect(mockMembers.update).toHaveBeenLastCalledWith('u1', 's1', { serverProfile: { facet: null } });
  });

  it('works when the request names no community', async () => {
    const bare = express();
    bare.use(express.json());
    bare.put('/facet', (req, _res, next) => { (req as unknown as { user: unknown }).user = { id: 'u1' }; next(); }, putMemberFacet);
    mockMembers.findOne.mockResolvedValue(null);
    expect((await request(bare).put('/facet').send({ facet: null })).status).toBe(403);
    expect(mockMembers.findOne).toHaveBeenCalledWith('u1', '');
  });
});

describe('verified links', () => {
  const LINK = 'https://ada.example/about';

  it('lists them with the code to put on a page and the profile address', async () => {
    mockUsers.findById.mockResolvedValue({ ...ME, verifiedLinks: [{ url: LINK, verifiedAt: 1 }] });
    const { body } = await request(app).get('/profile/links');
    expect(body.links).toEqual([{ url: LINK, verifiedAt: 1 }]);
    expect(body.code).toBe(verificationCode('u1'));
    expect(body.profile).toContain('ada');
    mockUsers.findById.mockResolvedValue({ verifiedLinks: null });
    expect((await request(app).get('/profile/links')).body.profile).toContain('ada');
    mockUsers.findById.mockResolvedValue(null);
    expect((await request(app).get('/profile/links')).status).toBe(404);
  });

  it('keeps a link only once its page vouches for the profile, replacing the same link and keeping to the limit', async () => {
    mockUsers.findById.mockResolvedValue({ ...ME, verifiedLinks: [{ url: LINK, verifiedAt: 1 }] });
    mockVerify.mockResolvedValue(undefined);
    const res = await request(app).post('/profile/links').send({ url: LINK });
    expect(res.status).toBe(200);
    expect(res.body.links).toEqual([{ url: LINK, verifiedAt: expect.any(Number) }]);
    expect(mockVerify).toHaveBeenCalledWith(LINK, 'ada', 'u1');

    mockVerify.mockRejectedValueOnce(new LinkVerificationError('NOT_VOUCHED', 422));
    expect((await request(app).post('/profile/links').send({ url: 'https://other.example/' })).body.code).toBe('NOT_VOUCHED');
    expect((await request(app).post('/profile/links').send({ url: 'javascript:x' })).status).toBe(400);
    const full = Array.from({ length: VERIFIED_MAX }, (_, i) => ({ url: `https://s${i}.example/`, verifiedAt: 1 }));
    mockUsers.findById.mockResolvedValue({ verifiedLinks: full });
    expect((await request(app).post('/profile/links').send({ url: 'https://new.example/' })).body.code).toBe('TOO_MANY_LINKS');
    mockVerify.mockRejectedValueOnce(new Error('boom'));
    mockUsers.findById.mockResolvedValue({ username: 'ada', verifiedLinks: [] });
    expect((await request(app).post('/profile/links').send({ url: 'https://new.example/' })).status).toBe(500);
    mockUsers.findById.mockResolvedValue({ verifiedLinks: [] });
    mockVerify.mockResolvedValue(undefined);
    await request(app).post('/profile/links').send({ url: 'https://new.example/' });
    expect(mockVerify).toHaveBeenLastCalledWith('https://new.example/', '', 'u1');
    mockUsers.findById.mockResolvedValue(null);
    expect((await request(app).post('/profile/links').send({ url: LINK })).status).toBe(404);
  });

  it('removes one, and none left clears them', async () => {
    mockUsers.findById.mockResolvedValue({ verifiedLinks: [{ url: LINK, verifiedAt: 1 }, { url: 'https://b.example/', verifiedAt: 2 }] });
    expect((await request(app).delete('/profile/links').send({ url: LINK })).body.links).toEqual([{ url: 'https://b.example/', verifiedAt: 2 }]);
    mockUsers.findById.mockResolvedValue({ verifiedLinks: [{ url: LINK, verifiedAt: 1 }] });
    await request(app).delete('/profile/links').send({ url: LINK });
    expect(mockUsers.update).toHaveBeenLastCalledWith('u1', { verifiedLinks: null });
    mockUsers.findById.mockResolvedValue(null);
    expect((await request(app).delete('/profile/links')).body.links).toEqual([]);
  });
});
