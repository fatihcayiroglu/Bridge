// Forms of a channel over their real routes, rights and rules, on real PostgreSQL (migration 135): whoever reads the
// channel answers once and may change or withdraw the answer while it is open; only the maker or a moderator changes,
// closes or reads what came of it; an anonymous form shows no names; questions stay as they were once anyone answered;
// the rules of the channel read every word; encrypted channels take no new form; deletion follows the account rules.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));

import express from 'express';
import request from 'supertest';
import type { TransactionRunner } from '../../lib/accountDeletion';

const db = require('../../db/loader').default;
const { default: router } = require('../../routes/channelForms');
const { eraseAccountData } = require('../../lib/accountDeletion');
const { TOMBSTONE_USER_ID } = require('../../lib/accountLifecycle');
const { PERMS } = require('../../lib/permissions');
const { setChannelKeyPackage } = require('../../lib/channelE2EE');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-forms-';
const [OWNER, ANNA, BEN, MOD, OUTSIDE, S, OPEN, HIDDEN, SECRET] = ['owner', 'anna', 'ben', 'mod', 'outside', 's', 'open', 'hidden', 'secret'].map((n) => P + n) as
  [string, string, string, string, string, string, string, string, string];
const QUESTIONS = [
  { id: 'name', kind: 'short', label: 'Name', required: true },
  { id: 'day', kind: 'choice', label: 'Day', options: ['Sat', 'Sun'] },
  { id: 'fun', kind: 'scale', label: 'Fun' },
];

RUN('forms of a channel', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const told: Array<{ room: string; event: string; payload: unknown }> = [];
  const app = express();
  const clean = async () => {
    await q('DELETE FROM automod_rules WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channel_overrides WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM channel_forms WHERE "serverId" = $1', [S]);
    await q('DELETE FROM members WHERE "serverId" = $1', [S]);
    await q('DELETE FROM roles WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channels WHERE "serverId" = $1', [S]);
    await q('DELETE FROM servers WHERE _id = $1', [S]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const as = (who: string, method: 'get' | 'post' | 'put' | 'delete', path: string, body?: object) =>
    request(app)[method](`/channels${path}`).set('x-as', who).send(body);
  let n = 0;
  // Each form its own words: the same form made again and again is refused as spam, as the same message would be.
  const make = async (over: object = {}, who = ANNA, channel = OPEN) =>
    (await as(who, 'post', `/${channel}/forms`, { title: 'Picnic', description: `Who comes? (${++n})`, questions: QUESTIONS, ...over }).expect(201)).body;

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json());
    app.set('io', { to: (room: string) => ({ emit: (event: string, payload: unknown) => { told.push({ room, event, payload }); } }) });
    app.use('/channels', router);
    for (const id of [OWNER, ANNA, BEN, MOD, OUTSIDE]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [S, OWNER]);
    for (const c of [OPEN, HIDDEN, SECRET]) await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'c\', \'text\', 1)', [c, S]);
    await q('INSERT INTO roles (_id, "serverId", name, permissions, position, "createdAt") VALUES ($1, $2, \'mods\', $3, 1, 1)', [`${P}mods`, S, PERMS.VIEW_CHANNELS | PERMS.SEND_MESSAGES | PERMS.READ_HISTORY | PERMS.MANAGE_MESSAGES]);
    for (const who of [OWNER, ANNA, BEN]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, S]);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, $3::jsonb, 1)', [MOD, S, JSON.stringify([`${P}mods`])]);
    await q('INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", deny) VALUES ($1, $2, $3, \'user\', $4)', [`${P}o`, HIDDEN, BEN, PERMS.VIEW_CHANNELS]);
  });
  beforeEach(async () => { told.length = 0; await q('DELETE FROM channel_forms WHERE "serverId" = $1', [S]); });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('a form is made, listed, answered once, changed and withdrawn while it is open', async () => {
    const form = await make();
    expect(form).toMatchObject({ title: 'Picnic', description: expect.stringMatching(/^Who comes\?/), anonymous: false, closed: false, createdBy: ANNA });
    expect(told).toEqual([{ room: `channel:${OPEN}`, event: 'channel:pages', payload: { channelId: OPEN, kind: 'form', id: form.id } }]);
    expect((await as(BEN, 'get', `/${OPEN}/forms/${form.id}`).expect(200)).body).toMatchObject({ mine: null, runs: false });
    expect((await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { day: 'Sat' } }).expect(400)).body).toMatchObject({ code: 'ANSWER_REQUIRED', at: 'name' });
    expect((await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'Ben', day: 'Sat', fun: 4 } }).expect(200)).body.answers).toEqual({ name: 'Ben', day: 'Sat', fun: 4 });
    await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'Ben B.', day: 'Sun' } }).expect(200);
    expect(await q('SELECT answers FROM channel_form_responses WHERE "formId" = $1', [form.id])).toEqual([{ answers: { name: 'Ben B.', day: 'Sun' } }]);
    const { body: list } = await as(BEN, 'get', `/${OPEN}/forms`).expect(200);
    expect(list.forms).toEqual([expect.objectContaining({ id: form.id, questionCount: 3, responses: 1, answered: true, runs: false })]);
    expect(list.forms[0].questions).toBeUndefined();
    expect(list.may).toEqual({ write: true, moderate: false });
    expect((await as(BEN, 'get', `/${OPEN}/forms/${form.id}`)).body.mine.answers).toEqual({ name: 'Ben B.', day: 'Sun' });
    await as(BEN, 'delete', `/${OPEN}/forms/${form.id}/response`).expect(204);
    expect((await as(BEN, 'get', `/${OPEN}/forms`)).body.forms[0]).toMatchObject({ responses: 0, answered: false });
  });

  test('only the maker or a moderator changes, closes, removes or reads what came of it', async () => {
    const form = await make();
    await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'Ben', day: 'Sat', fun: 2 } }).expect(200);
    await as(OWNER, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'O', day: 'Sat', fun: 5 } }).expect(200);
    for (const [method, path] of [['put', ''], ['delete', ''], ['get', '/results'], ['get', '/results.csv']] as const) {
      expect((await as(BEN, method, `/${OPEN}/forms/${form.id}${path}`, { title: 'Mine now' })).status).toBe(403);
    }
    const results = (await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/results`).expect(200)).body;
    expect(results).toMatchObject({ anonymous: false, responses: 2 });
    expect(results.questions[1]).toEqual({ id: 'day', kind: 'choice', label: 'Day', counts: { Sat: 2, Sun: 0 } });
    expect(results.questions[2]).toMatchObject({ average: 3.5 });
    expect(results.questions[0].texts).toEqual([{ text: 'Ben', by: BEN }, { text: 'O', by: OWNER }]);
    const csv = await as(MOD, 'get', `/${OPEN}/forms/${form.id}/results.csv`).expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toContain('name,answered,Name,Day,Fun');
    expect((await as(MOD, 'get', `/${OPEN}/forms`)).body.forms[0].runs).toBe(true);

    // Questions stay as they were once anyone answered; the title and closing may change.
    expect((await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { questions: [{ id: 'x', kind: 'short', label: 'New' }] }).expect(409)).body.code).toBe('HAS_RESPONSES');
    expect((await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { title: 'Picnic, Saturday', closed: true }).expect(200)).body).toMatchObject({ title: 'Picnic, Saturday', closed: true });
    expect((await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'late' } }).expect(409)).body.code).toBe('FORM_CLOSED');
    await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { closed: false }).expect(200);
    await as(MOD, 'delete', `/${OPEN}/forms/${form.id}`).expect(204);
    expect(await q('SELECT 1 FROM channel_form_responses WHERE "formId" = $1', [form.id])).toEqual([]);
    await as(ANNA, 'get', `/${OPEN}/forms/${form.id}`).expect(404);
    for (const [method, path] of [['put', ''], ['delete', ''], ['put', '/response'], ['delete', '/response'], ['get', '/results'], ['get', '/results.csv']] as const) {
      expect((await as(ANNA, method, `/${OPEN}/forms/${form.id}${path}`, {})).status).toBe(404);
    }
  });

  test('an anonymous form shows no names, and stays anonymous once anyone answered', async () => {
    const form = await make({ anonymous: true });
    await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'Ben' } }).expect(200);
    const results = (await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/results`).expect(200)).body;
    expect(results.questions[0].texts).toEqual([{ text: 'Ben' }]);
    const csv = (await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/results.csv`).expect(200)).text;
    expect(csv).not.toContain(BEN);
    expect(csv).not.toMatch(/answered|20\d\d-/);
    expect((await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { anonymous: false }).expect(409)).body.code).toBe('HAS_RESPONSES');
    const fresh = await make({ anonymous: true });
    expect((await as(ANNA, 'put', `/${OPEN}/forms/${fresh.id}`, { anonymous: false, questions: [{ id: 'x', kind: 'long', label: 'New' }] }).expect(200)).body)
      .toMatchObject({ anonymous: false, questions: [{ id: 'x', kind: 'long', label: 'New', required: false, options: [] }] });
  });

  test('each change of what a form asks keeps it as it was, the newest twenty, for its maker or a moderator alone', async () => {
    const form = await make();
    expect((await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/versions`).expect(200)).body.versions).toEqual([]);
    // Opening or closing it keeps nothing; nor does the same title again.
    await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { closed: true }).expect(200);
    await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { title: 'Picnic', closed: false }).expect(200);
    expect((await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/versions`).expect(200)).body.versions).toEqual([]);
    const before = (await as(ANNA, 'get', `/${OPEN}/forms/${form.id}`).expect(200)).body;
    const changed = (await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { title: 'Party', questions: [{ id: 'x', kind: 'long', label: 'New' }] }).expect(200)).body;
    expect((await as(MOD, 'get', `/${OPEN}/forms/${form.id}/versions`).expect(200)).body.versions)
      .toEqual([{ version: 1, title: 'Picnic', questions: 3, savedAt: before.updatedAt }]);
    const one = (await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/versions/1`).expect(200)).body;
    expect(one).toEqual({ version: 1, title: 'Picnic', description: before.description, questions: before.questions, anonymous: false, savedAt: before.updatedAt });
    await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/versions/2`).expect(404);
    await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/versions/nope`).expect(404);
    for (const path of ['/versions', '/versions/1']) {
      expect((await as(BEN, 'get', `/${OPEN}/forms/${form.id}${path}`)).body.code).toBe('NOT_YOURS');
      await as(OUTSIDE, 'get', `/${OPEN}/forms/${form.id}${path}`).expect(403);
      await as(ANNA, 'get', `/${HIDDEN}/forms/${form.id}${path}`).expect(404);
    }
    // Brought back by saving it again, as any change; once anyone answered, what was asked stays and nothing is kept.
    const back = (await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { title: one.title, description: one.description, questions: one.questions, anonymous: one.anonymous }).expect(200)).body;
    expect(back).toMatchObject({ title: 'Picnic', questions: before.questions });
    expect((await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/versions`)).body.versions.map((v: { version: number; title: string }) => [v.version, v.title]))
      .toEqual([[2, 'Party'], [1, 'Picnic']]);
    expect(changed.title).toBe('Party');
    await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'Ben' } }).expect(200);
    await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { title: 'Gone', questions: [{ id: 'y', kind: 'short', label: 'No' }] }).expect(409);
    expect((await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/versions`)).body.versions).toHaveLength(2);
    for (let i = 0; i < 25; i += 1) await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { title: `Picnic ${i}` }).expect(200);
    const kept = (await as(ANNA, 'get', `/${OPEN}/forms/${form.id}/versions`)).body.versions as Array<{ version: number; title: string }>;
    expect(kept).toHaveLength(20);
    expect(kept[0]).toMatchObject({ version: 27, title: 'Picnic 23' });
    expect(kept.at(-1)!.version).toBe(8);
    await as(ANNA, 'delete', `/${OPEN}/forms/${form.id}`).expect(204);
    expect(await q('SELECT 1 FROM channel_form_versions WHERE "formId" = $1', [form.id])).toEqual([]);
  });

  test('the rights and rules of the channel hold: who sees it, the words, encryption, time-outs and limits', async () => {
    await as(BEN, 'get', `/${HIDDEN}/forms`).expect(403);
    await as(OUTSIDE, 'get', `/${OPEN}/forms`).expect(403);
    await as(ANNA, 'get', `/${P}nowhere/forms`).expect(404);
    expect((await as(ANNA, 'post', `/${OPEN}/forms`, { title: ' ', questions: QUESTIONS }).expect(400)).body.code).toBe('FORM_TITLE_INVALID');
    expect((await as(ANNA, 'post', `/${OPEN}/forms`, { title: 'T', description: 5, questions: QUESTIONS }).expect(400)).body.code).toBe('FORM_DESCRIPTION_INVALID');
    expect((await as(ANNA, 'post', `/${OPEN}/forms`, { title: 'T', questions: [] }).expect(400)).body.code).toBe('QUESTIONS_REQUIRED');
    await as(ANNA, 'post', `/${OPEN}/forms`, []).expect(400);
    await db.automodRules.insert({ _id: `${P}r`, serverId: S, type: 'blocked_words', enabled: true, config: { words: ['forbidden'], action: 'delete' }, createdBy: OWNER, createdAt: 1 });
    await as(ANNA, 'post', `/${OPEN}/forms`, { title: 'T', questions: [{ id: 'a', kind: 'choice', label: 'L', options: ['ok', 'forbidden'] }] }).expect(422);
    const form = await make();
    await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'forbidden' } }).expect(422);
    await as(ANNA, 'put', `/${OPEN}/forms/${form.id}`, { title: 'forbidden' }).expect(422);
    await q('DELETE FROM automod_rules WHERE "serverId" = $1', [S]);
    expect((await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'x'.repeat(301) } }).expect(400)).body.code).toBe('ANSWER_TOO_LONG');
    await q('UPDATE members SET "timeoutUntil" = $1 WHERE "userId" = $2', [Date.now() + 60_000, BEN]);
    await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'Ben' } }).expect(403);
    await q('UPDATE members SET "timeoutUntil" = NULL WHERE "userId" = $1', [BEN]);

    const before = await make({}, ANNA, SECRET);
    await setChannelKeyPackage(SECRET, { [ANNA]: 'wrapped' });
    expect((await as(ANNA, 'post', `/${SECRET}/forms`, { title: 'T', questions: QUESTIONS }).expect(409)).body.code).toBe('CHANNEL_ENCRYPTED');
    await as(BEN, 'put', `/${SECRET}/forms/${before.id}/response`, { answers: { name: 'Ben' } }).expect(409);
    expect((await as(ANNA, 'get', `/${SECRET}/forms`)).body.may.write).toBe(false);
    await as(ANNA, 'delete', `/${SECRET}/forms/${before.id}`).expect(204);

    await q('DELETE FROM channel_forms WHERE "serverId" = $1', [S]);
    for (let i = 0; i < 50; i += 1) await q(`INSERT INTO channel_forms (_id, "serverId", "channelId", title, questions, "createdBy", "createdAt", "updatedAt") VALUES ($1, $2, $3, 't', '[]', $4, 1, 1)`, [`${P}f${i}`, S, OPEN, ANNA]);
    expect((await as(ANNA, 'post', `/${OPEN}/forms`, { title: 'one more', questions: QUESTIONS }).expect(409)).body.code).toBe('FULL');
  });

  test('a form stays without its maker\'s name when they leave for good; their answers go with them; a channel takes its forms', async () => {
    const form = await make({}, BEN);
    await as(BEN, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'Ben' } }).expect(200);
    await as(ANNA, 'put', `/${OPEN}/forms/${form.id}/response`, { answers: { name: 'Anna' } }).expect(200);
    // Its earlier versions go with the channel too.
    await as(BEN, 'put', `/${OPEN}/forms/${form.id}`, { title: 'Picnic again' }).expect(200);
    expect(await q('SELECT version FROM channel_form_versions WHERE "formId" = $1', [form.id])).toEqual([{ version: 1 }]);
    await eraseAccountData(db._pool, db._transaction as TransactionRunner, BEN);
    expect(await q('SELECT "createdBy" FROM channel_forms WHERE _id = $1', [form.id])).toEqual([{ createdBy: TOMBSTONE_USER_ID }]);
    expect(await q('SELECT "userId" FROM channel_form_responses WHERE "formId" = $1', [form.id])).toEqual([{ userId: ANNA }]);
    await q('DELETE FROM channels WHERE _id = $1', [OPEN]);
    expect(await q('SELECT 1 FROM channel_forms WHERE _id = $1 UNION ALL SELECT 1 FROM channel_form_responses WHERE "formId" = $1 UNION ALL SELECT 1 FROM channel_form_versions WHERE "formId" = $1', [form.id])).toEqual([]);
  });
});
