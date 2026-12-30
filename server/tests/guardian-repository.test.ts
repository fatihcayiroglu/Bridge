// server/tests/guardian-repository.test.ts — the SQL of parental controls (mocked pool; migration 124).
const query = jest.fn();
const clientQuery = jest.fn();
jest.mock('../db/postgres/pool', () => ({ pool: { query } }));
jest.mock('../db/postgres/transaction', () => ({
  withTransaction: async (fn: (c: { query: typeof clientQuery }) => Promise<unknown>) => fn({ query: clientQuery }),
}));

import { Guardians, MAX_GUARDIANS } from '../db/repositories/GuardianRepository';

const flat = (sql: unknown): string => String(sql).replace(/\s+/g, ' ').trim();
const raw = { _id: 'L1', teenId: 't', guardianId: 'g', linkState: 'active', lockDmFriends: true, lockSuggestionsOff: false, createdAt: '1', activeAt: '2', endedAt: null };

beforeEach(() => { query.mockReset(); clientQuery.mockReset(); });

describe('GuardianRepository', () => {
  it('asks at most MAX_GUARDIANS adults, once each, counting under a lock of the teen', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [{ _id: 't' }] }).mockResolvedValueOnce({ rows: [{ ...raw, linkState: 'invited', activeAt: null }] })
      .mockResolvedValueOnce({ rows: [{ _id: 't' }] }).mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(Guardians.invite('t', 'g', 5)).resolves.toMatchObject({ linkState: 'invited', activeAt: null, createdAt: 1 });
    await expect(Guardians.invite('t', 'g', 5)).resolves.toBeNull();
    await expect(Guardians.invite('gone', 'g', 5)).resolves.toBeNull();
    expect(clientQuery.mock.calls[0]).toEqual(['SELECT _id FROM users WHERE _id = $1 FOR UPDATE', ['t']]);
    expect(clientQuery).toHaveBeenCalledTimes(5);
    const [sql, params] = clientQuery.mock.calls[1];
    expect(flat(sql)).toContain(`WHERE (SELECT count(*) FROM guardian_links WHERE "teenId" = $2 AND "linkState" <> 'ended') < $5`);
    expect(flat(sql)).toContain('ON CONFLICT ("teenId", "guardianId") DO NOTHING');
    expect(params.slice(1)).toEqual(['t', 'g', 5, MAX_GUARDIANS]);
    expect(MAX_GUARDIANS).toBe(2);
  });

  it('an accepted link brings the teen under its locks and raises a self-declared age to guardian_confirmed, in one transaction', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [raw] }).mockResolvedValueOnce({ rowCount: 1 });
    await expect(Guardians.accept('L1', 'g', 9)).resolves.toMatchObject({ _id: 'L1', lockDmFriends: true, lockSuggestionsOff: false });
    const [first, firstParams] = clientQuery.mock.calls[0];
    expect(flat(first)).toContain(`WHERE _id = $1 AND "guardianId" = $2 AND "linkState" = 'invited'`);
    expect(firstParams).toEqual(['L1', 'g', 9]);
    const [second, secondParams] = clientQuery.mock.calls[1];
    expect(flat(second)).toContain(`"dmPrivacy" = CASE WHEN $2 AND "dmPrivacy" = 'everyone' THEN 'friends' ELSE "dmPrivacy" END`);
    expect(flat(second)).toContain(`"ageAssurance" = CASE WHEN "ageAssurance" = 'self_declared' THEN 'guardian_confirmed' ELSE "ageAssurance" END`);
    expect(flat(second)).not.toContain("'verified'");
    expect(secondParams).toEqual(['t', true, false]);
  });

  it('accepts nothing that is not an ask of this guardian, and then changes no settings', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [] });
    await expect(Guardians.accept('L1', 'someone-else')).resolves.toBeNull();
    expect(clientQuery).toHaveBeenCalledTimes(1);
  });

  it('new locks apply to the teen at once; only a working link of this guardian changes', async () => {
    clientQuery.mockResolvedValueOnce({ rows: [{ ...raw, lockSuggestionsOff: true }] }).mockResolvedValueOnce({ rowCount: 1 });
    await Guardians.setLocks('L1', 'g', { dmFriends: true, suggestionsOff: true });
    expect(flat(clientQuery.mock.calls[0][0])).toContain(`"guardianId" = $2 AND "linkState" = 'active'`);
    expect(clientQuery.mock.calls[1][1]).toEqual(['t', true, true]);
  });

  it('a teen withdraws an ask, or ends a working link, which stays as ended for the guardian', async () => {
    query.mockResolvedValueOnce({ rowCount: 1 });
    await expect(Guardians.endByTeen('L1', 't', 7)).resolves.toBe('withdrawn');
    query.mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rowCount: 1 });
    await expect(Guardians.endByTeen('L1', 't', 7)).resolves.toBe('ended');
    expect(flat(query.mock.calls[2][0])).toBe(`UPDATE guardian_links SET "linkState" = 'ended', "endedAt" = $3 WHERE _id = $1 AND "teenId" = $2 AND "linkState" = 'active'`);
    query.mockResolvedValueOnce({ rowCount: 0 }).mockResolvedValueOnce({ rowCount: 0 });
    await expect(Guardians.endByTeen('L1', 'not-the-teen')).resolves.toBeNull();
  });

  it('the locks that hold come from working links only', async () => {
    query.mockResolvedValueOnce({ rows: [{ dmFriends: true, suggestionsOff: false }] });
    await expect(Guardians.locksFor('t')).resolves.toEqual({ dmFriends: true, suggestionsOff: false });
    expect(flat(query.mock.calls[0][0])).toContain(`WHERE "teenId" = $1 AND "linkState" = 'active'`);
    query.mockResolvedValueOnce({ rows: [{ dmFriends: null, suggestionsOff: null }] });
    await expect(Guardians.locksFor('t')).resolves.toEqual({ dmFriends: false, suggestionsOff: false });
  });

  it('a guardian removes only their own link', async () => {
    query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 0 });
    await expect(Guardians.removeByGuardian('L1', 'g')).resolves.toBe(true);
    await expect(Guardians.removeByGuardian('L1', 'x')).resolves.toBe(false);
    expect(query.mock.calls[0]).toEqual(['DELETE FROM guardian_links WHERE _id = $1 AND "guardianId" = $2', ['L1', 'g']]);
  });
});
