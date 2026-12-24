// Real PostgreSQL: a ban, a timeout and a kick, the appeals against them and what becomes of each, over HTTP.
import express from 'express';
import request from 'supertest';
import { Appeals, Auth, Members } from '../../db/repositories';
import { makeRefreshToken, makeToken } from '../../middleware/auth';
import { errorHandler } from '../../middleware/errorHandler';
import { APPEAL_WINDOW_MS, appealsRouter, serverAppealsRouter } from '../../routes/appeals';

const db = require('../../db/loader').default;
if (!process.env.PG_TEST_URL) throw new Error('PG_TEST_URL is required for the appeal tests');

const [OWNER, MOD, OTHER, USER, ROOT] = ['pgt-ap-owner', 'pgt-ap-mod', 'pgt-ap-other', 'pgt-ap-user', 'pgt-ap-root'] as const;
const PEOPLE = [OWNER, MOD, OTHER, USER, ROOT];
const SERVER = 'pgt-ap-server';
const q = async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> => (await db._pool.query(sql, params)).rows;
const emitted: Array<{ room: string; event: string; data: unknown }> = [];
const app = express();
app.set('io', { to: (room: string) => ({ emit: (event: string, data: unknown) => emitted.push({ room, event, data }) }) });
app.use(express.json());
app.use('/appeals', appealsRouter);
app.use('/servers/:serverId/appeals', serverAppealsRouter);
app.use(errorHandler);

const ask = (who: string, method: 'get' | 'post', path: string, body?: object) =>
  request(app)[method](path).set('Authorization', `Bearer ${makeToken({ _id: who, username: who, tokenVersion: 0 }, `${who}-sid`)}`).send(body);
const decided = async (id: string, action: string, actorId: string, at = Date.now() - 1000) => {
  await Auth.insertAuditLog({ _id: id, serverId: SERVER, actorId, actorName: actorId, action, targetId: USER, targetName: USER, detail: 'spam', createdAt: at });
};
const appeal = (decisionId: string) => ask(USER, 'post', '/appeals', { decisionId, statement: 'Ben değildim.' });
const verdict = (who: string, id: string, outcome: string, reasonCode: string) =>
  ask(who, 'post', `/servers/${SERVER}/appeals/${id}/decision`, { outcome, reasonCode, answer: 'Baktık.' });

describe('real PostgreSQL: appeals against moderation', () => {
  const clear = async () => {
    await q('DELETE FROM audit_logs WHERE "serverId" = $1', [SERVER]);
    await q('DELETE FROM members WHERE "serverId" = $1', [SERVER]);
    await q('DELETE FROM servers WHERE _id = $1', [SERVER]);
    await q('DELETE FROM refresh_tokens WHERE "userId" = ANY($1)', [PEOPLE]);
    await q('DELETE FROM users WHERE _id = ANY($1)', [PEOPLE]);
  };
  beforeAll(() => db._initSchema());
  beforeEach(async () => {
    await clear();
    emitted.length = 0;
    for (const id of PEOPLE) {
      await q(`INSERT INTO users (_id, username, "displayName", password, "createdAt", "isAdmin") VALUES ($1, $1, $1, 'x', 1, $2)`, [id, id === ROOT]);
      await makeRefreshToken({ _id: id, username: id, tokenVersion: 0 }, { sid: `${id}-sid`, client: 'desktop/linux' });
    }
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $2, $3, 1)', [SERVER, 'Bahçe', OWNER]);
    for (const id of [OWNER, MOD, OTHER, USER]) await Members.insert(id, SERVER);
  });
  afterAll(clear);

  it('a wrong ban is lifted by somebody else than who decided it', async () => {
    await Members.banMember(SERVER, USER, 'spam');
    await decided('pgt-ap-1', 'ban', MOD);
    const before = await ask(USER, 'get', '/appeals');
    expect(before.body.decisions).toEqual([expect.objectContaining({ id: 'pgt-ap-1', action: 'ban', serverName: 'Bahçe', reason: 'spam', appeal: null })]);
    expect(JSON.stringify(before.body)).not.toContain(MOD);

    const made = await appeal('pgt-ap-1');
    expect(made.status).toBe(201);
    expect((await appeal('pgt-ap-1')).body.code).toBe('ALREADY_APPEALED');
    expect((await ask(OTHER, 'get', `/servers/${SERVER}/appeals`)).status).toBe(403);
    const waiting = await ask(OWNER, 'get', `/servers/${SERVER}/appeals`);
    expect(waiting.body).toMatchObject({ forOthers: 0, appeals: [{ statement: 'Ben değildim.', appellantName: USER, reason: 'spam' }] });

    expect((await verdict(OTHER, made.body.id, 'overturned', 'mistaken')).status).toBe(403);
    expect((await verdict(OWNER, made.body.id, 'overturned', 'mistaken')).body).toEqual({ ok: true, undone: true });
    expect(await q('SELECT 1 FROM members WHERE "userId" = $1 AND "serverId" = $2', [USER, SERVER])).toEqual([]);
    expect((await verdict(OWNER, made.body.id, 'upheld', 'decision_correct')).body.code).toBe('APPEAL_ENDED');
    expect(emitted).toEqual([{ room: `user:${USER}`, event: 'appeal:decided', data: { decisionId: 'pgt-ap-1' } }]);

    const after = await ask(USER, 'get', '/appeals');
    expect(after.body.decisions[0].appeal).toMatchObject({ state: 'overturned', reasonCode: 'mistaken', answer: 'Baktık.' });
    expect(JSON.stringify(after.body)).not.toContain(OWNER);
    const trail = await q(`SELECT action, detail FROM audit_logs WHERE "serverId" = $1 AND action LIKE 'APPEAL%' ORDER BY "createdAt", action DESC`, [SERVER]);
    expect(trail).toEqual([{ action: 'APPEAL_SUBMITTED', detail: '' }, { action: 'APPEAL_OVERTURNED', detail: 'mistaken' }]);
  });

  it('what an owner decided is for the operators, and an appeal that is rejected changes nothing', async () => {
    await Members.banMember(SERVER, USER, 'spam');
    await decided('pgt-ap-2', 'ban', OWNER);
    const { id } = (await appeal('pgt-ap-2')).body;
    expect((await ask(OWNER, 'get', `/servers/${SERVER}/appeals`)).body).toEqual({ appeals: [], forOthers: 1 });
    expect((await verdict(OWNER, id, 'upheld', 'decision_correct')).body.code).toBe('NOT_THIS_REVIEWER');
    expect((await ask(OWNER, 'get', '/appeals/against-owners')).status).toBe(403);
    expect((await ask(ROOT, 'get', '/appeals/against-owners')).body.appeals).toEqual([expect.objectContaining({ id, serverName: 'Bahçe' })]);
    expect((await verdict(ROOT, id, 'upheld', 'decision_correct')).body).toEqual({ ok: true, undone: false });
    expect(await Members.getBans(SERVER)).toHaveLength(1);
  });

  it('a newer decision stays, an old one cannot be appealed, one of somebody else is not found', async () => {
    await Members.setTimeout(SERVER, USER, Date.now() + 3_600_000);
    await decided('pgt-ap-3', 'timeout', MOD, Date.now() - 60_000);
    const { id } = (await appeal('pgt-ap-3')).body;
    await decided('pgt-ap-4', 'timeout', MOD);
    expect((await verdict(OWNER, id, 'overturned', 'disproportionate')).body.undone).toBe(false);
    expect((await Members.findOne(USER, SERVER))?.timeoutUntil).toBeTruthy();

    const second = (await appeal('pgt-ap-4')).body;
    expect((await verdict(OWNER, second.id, 'overturned', 'mistaken')).body.undone).toBe(true);
    expect((await Members.findOne(USER, SERVER))?.timeoutUntil ?? null).toBeNull();

    await decided('pgt-ap-5', 'kick', MOD, Date.now() - APPEAL_WINDOW_MS - 1000);
    expect((await appeal('pgt-ap-5')).body.code).toBe('APPEAL_WINDOW_CLOSED');
    expect((await ask(OTHER, 'post', '/appeals', { decisionId: 'pgt-ap-3', statement: 'x' })).status).toBe(404);
  });

  it('two reviewers at once: one verdict counts', async () => {
    await decided('pgt-ap-6', 'kick', MOD);
    const { id } = (await appeal('pgt-ap-6')).body;
    const both = await Promise.all([verdict(OWNER, id, 'upheld', 'decision_correct'), verdict(ROOT, id, 'overturned', 'mistaken')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('it can be taken back, and words are forgotten in time', async () => {
    await decided('pgt-ap-7', 'kick', MOD);
    const { id } = (await appeal('pgt-ap-7')).body;
    expect((await ask(OTHER, 'post', `/appeals/${id}/withdraw`)).status).toBe(404);
    expect((await ask(USER, 'post', `/appeals/${id}/withdraw`)).body.state).toBe('withdrawn');
    expect((await ask(USER, 'post', `/appeals/${id}/withdraw`)).status).toBe(409);
    expect(await Appeals.forgetWordsBefore(Date.now() - 1000)).toBe(0);
    expect(await Appeals.forgetWordsBefore(Date.now() + 1000)).toBe(1);
    expect(await q('SELECT statement, "appealState" FROM moderation_appeals WHERE _id = $1', [id])).toEqual([{ statement: '', appealState: 'withdrawn' }]);
  });
});
