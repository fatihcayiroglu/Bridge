// Bridge Workspace and Knowledge on real PostgreSQL (migration 131): tags, links and backlinks, the graph, search inside a
// channel and across a community (only what may be read), the board, the community's files, and a person's own notes.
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

const db = require('../../db/loader').default;
const { default: pagesRouter } = require('../../routes/channelPages');
const { default: workspaceRouter } = require('../../routes/workspace');
const { default: notesRouter } = require('../../routes/notes');
const { PERMS } = require('../../lib/permissions');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-ws-';
const [OWNER, ANNA, BEN, OUTSIDE, S, OPEN, HIDDEN] = ['owner', 'anna', 'ben', 'outside', 's', 'open', 'hidden'].map((n) => P + n) as
  [string, string, string, string, string, string, string];

RUN('workspace and knowledge', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const clean = async () => {
    await q('DELETE FROM channel_overrides WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM messages WHERE "serverId" = $1', [S]);
    await q('DELETE FROM members WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channel_pages WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channel_tasks WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channels WHERE "serverId" = $1', [S]);
    await q('DELETE FROM servers WHERE _id = $1', [S]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const as = (who: string, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) =>
    request(app)[method](`/api${path}`).set('x-as', who).send(body);

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json());
    app.set('io', { to: () => ({ emit: () => undefined }) });
    app.use('/api/channels', pagesRouter);
    app.use('/api/servers', workspaceRouter);
    app.use('/api/notes', notesRouter);
    for (const id of [OWNER, ANNA, BEN, OUTSIDE]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [S, OWNER]);
    for (const [c, name] of [[OPEN, 'general'], [HIDDEN, 'staff']]) await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, $3, \'text\', 1)', [c, S, name]);
    for (const who of [OWNER, ANNA, BEN]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, S]);
    await q('INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", deny) VALUES ($1, $2, $3, \'user\', $4)', [`${P}o`, HIDDEN, BEN, PERMS.VIEW_CHANNELS]);
  });
  beforeEach(async () => {
    await q('DELETE FROM channel_pages WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channel_tasks WHERE "serverId" = $1', [S]);
    await q('DELETE FROM personal_notes WHERE "ownerId" LIKE $1', [`${P}%`]);
  });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('links, backlinks, the graph and tags; a renamed title is found by its new name', async () => {
    const home = (await as(ANNA, 'post', `/channels/${OPEN}/pages`, { title: 'Home', body: 'Start at [[Rules]] and [[Missing page]].', tags: ['wiki'] }).expect(201)).body;
    const rules = (await as(ANNA, 'post', `/channels/${OPEN}/pages`, { title: 'Rules', body: 'Back to [[home]].', tags: ['wiki', 'policy'] }).expect(201)).body;
    expect(home).toMatchObject({ tags: ['wiki'], links: ['rules', 'missing page'] });
    expect((await as(BEN, 'get', `/channels/${OPEN}/pages/${rules.id}/backlinks`).expect(200)).body.pages.map((p: { title: string }) => p.title)).toEqual(['Home']);
    const graph = (await as(BEN, 'get', `/channels/${OPEN}/pages/graph`).expect(200)).body;
    expect(graph.edges).toEqual(expect.arrayContaining([{ from: home.id, to: rules.id }, { from: rules.id, to: home.id }]));
    expect(graph.missing).toEqual([{ from: home.id, title: 'missing page' }]);
    // Changing the text changes the links; changing only the tags keeps the text.
    const changed = (await as(ANNA, 'put', `/channels/${OPEN}/pages/${home.id}`, { title: 'Home', body: 'Nothing here.', version: 1 }).expect(200)).body;
    expect(changed).toMatchObject({ links: [], tags: ['wiki'] });
    expect((await as(BEN, 'get', `/channels/${OPEN}/pages/${rules.id}/backlinks`).expect(200)).body.pages).toEqual([]);
    expect((await as(ANNA, 'put', `/channels/${OPEN}/pages/${home.id}`, { title: 'Home', body: 'Nothing here.', tags: [], version: 2 }).expect(200)).body).toMatchObject({ version: 3, tags: [] });
    // Pages written before migration 131: their links are read from the text as the migration does.
    await q('UPDATE channel_pages SET links = \'[]\'::jsonb, body = $2 WHERE _id = $1', [rules.id, 'Old [[Home]] and [[ Home ]] [[a|b]]']);
    await q(`UPDATE channel_pages p SET links = COALESCE((SELECT jsonb_agg(DISTINCT lower(btrim(m[1]))) FROM regexp_matches(p.body, '\\[\\[([^\\[\\]\\n|]{1,120})\\]\\]', 'g') AS m WHERE btrim(m[1]) <> ''), '[]'::jsonb) WHERE _id = $1`, [rules.id]);
    expect((await q('SELECT links FROM channel_pages WHERE _id = $1', [rules.id]))[0]!.links).toEqual(['home']);
  });

  test('search finds by words and tag, escapes % and _, and across the community shows only what may be read', async () => {
    await as(ANNA, 'post', `/channels/${OPEN}/pages`, { title: 'Onboarding', body: 'Welcome! 100% of new members read this_first.', tags: ['guide'] }).expect(201);
    await as(ANNA, 'post', `/channels/${HIDDEN}/pages`, { title: 'Staff onboarding', body: 'Secret welcome.', tags: ['guide'] }).expect(201);
    const inChannel = (await as(ANNA, 'get', `/channels/${OPEN}/pages/search?q=welcome`).expect(200)).body.pages;
    expect(inChannel).toHaveLength(1);
    expect(inChannel[0].snippet).toContain('Welcome!');
    expect((await as(ANNA, 'get', `/channels/${OPEN}/pages/search?q=${encodeURIComponent('100%')}`).expect(200)).body.pages).toHaveLength(1);
    expect((await as(ANNA, 'get', `/channels/${OPEN}/pages/search?q=${encodeURIComponent('0%_o')}`).expect(200)).body.pages).toHaveLength(0);
    expect((await as(ANNA, 'get', `/channels/${OPEN}/pages/search?q=this_first`).expect(200)).body.pages).toHaveLength(1);
    expect((await as(ANNA, 'get', `/channels/${OPEN}/pages/search?q=thisxfirst`).expect(200)).body.pages).toHaveLength(0);
    const anna = (await as(ANNA, 'get', `/servers/${S}/workspace/search?tag=guide`).expect(200)).body.pages;
    expect(anna.map((p: { channelName: string }) => p.channelName).sort()).toEqual(['general', 'staff']);
    const ben = (await as(BEN, 'get', `/servers/${S}/workspace/search?q=onboarding`).expect(200)).body.pages;
    expect(ben.map((p: { title: string }) => p.title)).toEqual(['Onboarding']);
    expect((await as(OUTSIDE, 'get', `/servers/${S}/workspace/search?q=onboarding`)).status).toBe(403);
    expect((await as(ANNA, 'get', `/servers/${S}/workspace/search`)).status).toBe(400);
  });

  test('a task moves between the columns and done follows; done moves it to Done and back', async () => {
    const task = (await as(ANNA, 'post', `/channels/${OPEN}/tasks`, { title: 'Write the guide' }).expect(201)).body;
    expect(task.status).toBe('todo');
    const doing = (await as(ANNA, 'patch', `/channels/${OPEN}/tasks/${task.id}`, { status: 'doing', version: 1 }).expect(200)).body;
    expect(doing).toMatchObject({ status: 'doing', done: false });
    const done = (await as(BEN, 'patch', `/channels/${OPEN}/tasks/${task.id}`, { done: true, version: 2 }).expect(200)).body;
    expect(done).toMatchObject({ status: 'done', done: true });
    const back = (await as(BEN, 'patch', `/channels/${OPEN}/tasks/${task.id}`, { done: false, version: 3 }).expect(200)).body;
    expect(back).toMatchObject({ status: 'todo', done: false });
    await expect(q('UPDATE channel_tasks SET status = \'later\' WHERE _id = $1', [task.id])).rejects.toThrow(/channel_tasks_status_check/);
  });

  test('the files of a community are those of channels that may be read, without deleted messages', async () => {
    const msg = (id: string, channelId: string, extra: string, deletedAt: number | null = null) => q(
      `INSERT INTO messages (_id, "channelId", "serverId", "userId", username, "displayName", content, type, "fileUrl", "fileName", "fileType", "deletedAt", "createdAt")
       VALUES ($1, $2, $3, $4, 'a', 'Anna', '', 'file', $5, $6, 'application/pdf', $7, $8)`, [P + id, channelId, S, ANNA, `/uploads/${extra}`, `${extra}.pdf`, deletedAt, 1_000_000 - Number(id.slice(1))]);
    await msg('m1', OPEN, 'plan');
    await msg('m2', HIDDEN, 'payroll');
    await msg('m3', OPEN, 'gone', Date.now());
    const anna = (await as(ANNA, 'get', `/servers/${S}/workspace/files`).expect(200)).body.files;
    expect(anna.map((f: { name: string }) => f.name)).toEqual(['plan.pdf', 'payroll.pdf']);
    const ben = (await as(BEN, 'get', `/servers/${S}/workspace/files`).expect(200)).body.files;
    expect(ben).toEqual([expect.objectContaining({ name: 'plan.pdf', channelName: 'general', from: 'Anna', type: 'application/pdf' })]);
  });

  test("personal notes are their owner's alone, with versions, links, tags and search; they go with the account", async () => {
    const a = (await as(ANNA, 'post', '/notes', { title: 'Ideas', body: 'See [[Reading list]]', tags: ['personal'] }).expect(201)).body;
    const b = (await as(ANNA, 'post', '/notes', { title: 'Reading list', body: 'Books' }).expect(201)).body;
    expect((await as(ANNA, 'post', '/notes', { title: 'ideas', body: '' })).body.code).toBe('TITLE_TAKEN');
    expect((await as(BEN, 'get', `/notes/${a.id}`)).status).toBe(404);
    expect((await as(BEN, 'get', '/notes')).body.notes).toEqual([]);
    expect((await as(BEN, 'put', `/notes/${a.id}`, { title: 'x', body: '', version: 1 })).status).toBe(404);
    expect((await as(BEN, 'delete', `/notes/${a.id}`)).status).toBe(404);
    expect((await as(ANNA, 'get', `/notes/${b.id}/backlinks`).expect(200)).body.notes.map((n: { title: string }) => n.title)).toEqual(['Ideas']);
    expect((await as(ANNA, 'get', '/notes/graph').expect(200)).body.edges).toEqual([{ from: a.id, to: b.id }]);
    expect((await as(ANNA, 'get', '/notes?tag=personal').expect(200)).body.notes.map((n: { id: string }) => n.id)).toEqual([a.id]);
    expect((await as(ANNA, 'get', '/notes?q=books').expect(200)).body.notes.map((n: { id: string }) => n.id)).toEqual([b.id]);
    await as(ANNA, 'put', `/notes/${b.id}`, { title: 'Reading list', body: 'Books and papers', version: 1 }).expect(200);
    const stale = await as(ANNA, 'put', `/notes/${b.id}`, { title: 'Reading list', body: 'From another device', version: 1 });
    expect([stale.status, stale.body.code, stale.body.current.body]).toEqual([409, 'CHANGED', 'Books and papers']);
    expect((await as(ANNA, 'get', `/notes/${b.id}/versions`).expect(200)).body.versions.map((v: { version: number }) => v.version)).toEqual([1]);
    expect((await as(ANNA, 'get', `/notes/${b.id}/versions/1`).expect(200)).body).toEqual({ title: 'Reading list', body: 'Books' });
    expect((await as(BEN, 'get', `/notes/${b.id}/versions`).expect(200)).body.versions).toEqual([]);
    // Gone with the account, versions and all.
    await q('DELETE FROM users WHERE _id = $1', [ANNA]);
    expect(await q('SELECT 1 FROM personal_notes WHERE _id = ANY($1)', [[a.id, b.id]])).toEqual([]);
    expect(await q('SELECT 1 FROM personal_note_versions WHERE "noteId" = $1', [b.id])).toEqual([]);
    await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [ANNA]);
    await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1) ON CONFLICT DO NOTHING', [ANNA, S]);
  });
});
