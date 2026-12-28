// Pages and tasks of a channel over their real routes, rights and rules, on real PostgreSQL (migration 119).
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
const { default: router } = require('../../routes/channelPages');
const { eraseAccountData } = require('../../lib/accountDeletion');
const { TOMBSTONE_USER_ID } = require('../../lib/accountLifecycle');
const { PERMS } = require('../../lib/permissions');
const { setChannelKeyPackage } = require('../../lib/channelE2EE');
const { VERSIONS_KEPT, OPS_KEPT, default: ChannelPages } = require('../../db/repositories/ChannelPageRepository');
const { decodeDoc, opsToText, textOf, applyOp } = require('../../lib/pageCrdt');

const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-pages-';
const [OWNER, ANNA, BEN, OUTSIDE, S, OPEN, HIDDEN, SECRET] = ['owner', 'anna', 'ben', 'outside', 's', 'open', 'hidden', 'secret'].map((n) => P + n) as
  [string, string, string, string, string, string, string, string];

RUN('pages and tasks of a channel', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const told: Array<{ room: string; event: string; payload: unknown }> = [];
  const app = express();
  const clean = async () => {
    await q('DELETE FROM automod_rules WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channel_overrides WHERE "channelId" LIKE $1', [`${P}%`]);
    await q('DELETE FROM members WHERE "serverId" = $1', [S]);
    // Channels too: a run cut off before its end leaves them, and the next would not start.
    await q('DELETE FROM channel_pages WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channel_tasks WHERE "serverId" = $1', [S]);
    await q('DELETE FROM channels WHERE "serverId" = $1', [S]);
    await q('DELETE FROM servers WHERE _id = $1', [S]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  const as = (who: string, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) =>
    request(app)[method](`/channels${path}`).set('x-as', who).send(body);
  const page = async (title: string, body = 'words', who = ANNA) => (await as(who, 'post', `/${OPEN}/pages`, { title, body }).expect(201)).body;

  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json());
    app.set('io', { to: (room: string) => ({ emit: (event: string, payload: unknown) => { told.push({ room, event, payload }); } }) });
    app.use('/channels', router);
    for (const id of [OWNER, ANNA, BEN, OUTSIDE]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [S, OWNER]);
    for (const c of [OPEN, HIDDEN, SECRET]) await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'c\', \'text\', 1)', [c, S]);
    for (const who of [OWNER, ANNA, BEN]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, S]);
    // Ben does not see the hidden channel.
    await q('INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", deny) VALUES ($1, $2, $3, \'user\', $4)', [`${P}o`, HIDDEN, BEN, PERMS.VIEW_CHANNELS]);
  });
  beforeEach(async () => { told.length = 0; await q('DELETE FROM channel_pages WHERE "serverId" = $1', [S]); await q('DELETE FROM channel_tasks WHERE "serverId" = $1', [S]); });
  afterAll(async () => { await clean(); await db._pool.end(); });

  test('a page is written, read, changed and kept as it was before', async () => {
    const made = await page('Rules', 'be kind');
    expect(made).toMatchObject({ title: 'Rules', body: 'be kind', version: 1, createdBy: ANNA, updatedBy: ANNA });
    expect(told).toEqual([{ room: `channel:${OPEN}`, event: 'channel:pages', payload: { channelId: OPEN, kind: 'page', id: made.id } }]);
    const changed = await as(BEN, 'put', `/${OPEN}/pages/${made.id}`, { title: 'Our rules', body: 'be kind, always', version: 1 }).expect(200);
    expect(changed.body).toMatchObject({ version: 2, createdBy: ANNA, updatedBy: BEN });
    const { body: list } = await as(ANNA, 'get', `/${OPEN}/pages`).expect(200);
    expect(list.pages).toEqual([{ id: made.id, title: 'Our rules', version: 2, updatedBy: BEN, updatedAt: expect.any(Number), tags: [] }]);
    expect(list.may).toEqual({ write: true, moderate: false });
    expect((await as(OWNER, 'get', `/${OPEN}/tasks`).expect(200)).body.may).toEqual({ write: true, moderate: true });
    expect((await as(ANNA, 'get', `/${OPEN}/pages/${made.id}/versions`).expect(200)).body.versions).toEqual([{ version: 1, title: 'Rules', savedBy: ANNA, savedAt: made.updatedAt }]);
    expect((await as(ANNA, 'get', `/${OPEN}/pages/${made.id}/versions/1`).expect(200)).body).toEqual({ title: 'Rules', body: 'be kind' });
    // The same words again are no new version.
    expect((await as(BEN, 'put', `/${OPEN}/pages/${made.id}`, { title: 'Our rules', body: 'be kind, always', version: 2 }).expect(200)).body.version).toBe(2);
  });

  test('of people who change the same version at once one is taken; the others see what is there', async () => {
    const { id } = await page('Plan');
    const all = await Promise.all(['a', 'b', 'c', 'd'].map((body) => as(ANNA, 'put', `/${OPEN}/pages/${id}`, { title: 'Plan', body, version: 1 })));
    expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    const won = all.find((r) => r.status === 200)!.body;
    for (const lost of all.filter((r) => r.status === 409)) expect(lost.body).toMatchObject({ code: 'CHANGED', current: { body: won.body, version: 2 } });
  });

  test('two pages have not the same title, whoever writes at once and in whatever case', async () => {
    const all = await Promise.all(['Notes', 'notes', 'NOTES'].map((title) => as(ANNA, 'post', `/${OPEN}/pages`, { title, body: '' })));
    expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const other = await page('Other');
    expect((await as(ANNA, 'put', `/${OPEN}/pages/${other.id}`, { title: 'nOtes', body: '', version: 1 }).expect(409)).body.code).toBe('TITLE_TAKEN');
    expect(await q('SELECT 1 FROM channel_page_versions WHERE "pageId" = $1', [other.id])).toEqual([]);
  });

  test('a page that is sent again because its answer was lost is there once; the same title with other words, or by somebody else, is taken', async () => {
    const [one, two] = await Promise.all([1, 2].map(() => as(ANNA, 'post', `/${OPEN}/pages`, { title: 'Plan', body: 'from a train' })));
    expect([one!.status, two!.status]).toEqual([201, 201]);
    expect(two!.body.id).toBe(one!.body.id);
    expect(await q('SELECT 1 FROM channel_pages WHERE "channelId" = $1', [OPEN])).toHaveLength(1);
    for (const [who, body] of [[ANNA, 'other'], [BEN, 'from a train']] as const) expect((await as(who, 'post', `/${OPEN}/pages`, { title: 'Plan', body }).expect(409)).body.code).toBe('TITLE_TAKEN');
  });

  test('only so many earlier versions are kept', async () => {
    const { id } = await page('Long');
    for (let version = 1; version <= VERSIONS_KEPT + 3; version++) await as(ANNA, 'put', `/${OPEN}/pages/${id}`, { title: 'Long', body: `${version}`, version }).expect(200);
    const { versions } = (await as(ANNA, 'get', `/${OPEN}/pages/${id}/versions`).expect(200)).body;
    expect([versions.length, versions[0].version, versions.at(-1).version]).toEqual([VERSIONS_KEPT, VERSIONS_KEPT + 3, 4]);
  });

  test('nobody from outside, and nobody who does not see the channel, reads or writes anything of it', async () => {
    const made = (await as(ANNA, 'post', `/${HIDDEN}/pages`, { title: 'Hidden', body: 'x' }).expect(201)).body;
    const task = (await as(ANNA, 'post', `/${HIDDEN}/tasks`, { title: 'Hidden' }).expect(201)).body;
    const asks: Array<[Parameters<typeof as>[1], string, object?]> = [
      ['get', '/pages'], ['get', `/pages/${made.id}`], ['get', `/pages/${made.id}/versions`], ['get', `/pages/${made.id}/versions/1`], ['get', '/tasks'],
      ['post', '/pages', { title: 'x', body: '' }], ['put', `/pages/${made.id}`, { title: 'x', body: '', version: 1 }], ['delete', `/pages/${made.id}`],
      ['post', '/tasks', { title: 'x' }], ['patch', `/tasks/${task.id}`, { done: true, version: 1 }], ['delete', `/tasks/${task.id}`],
    ];
    for (const who of [BEN, OUTSIDE]) for (const [method, path, body] of asks) expect([who, method, path, (await as(who, method, `/${HIDDEN}${path}`, body)).status]).toEqual([who, method, path, 403]);
    // Nor by naming it under a channel that is open to them.
    expect((await as(BEN, 'get', `/${OPEN}/pages/${made.id}`)).status).toBe(404);
    expect((await as(BEN, 'put', `/${OPEN}/pages/${made.id}`, { title: 'x', body: '', version: 1 })).status).toBe(404);
    expect((await as(BEN, 'get', `/${OPEN}/pages/${made.id}/versions`)).body.versions).toEqual([]);
    expect((await as(BEN, 'patch', `/${OPEN}/tasks/${task.id}`, { done: true, version: 1 })).status).toBe(404);
    expect((await as(BEN, 'delete', `/${OPEN}/tasks/${task.id}`)).status).toBe(404);
    // And Ben cannot be given a task there.
    expect((await as(ANNA, 'post', `/${HIDDEN}/tasks`, { title: 'x', assigneeId: BEN })).status).toBe(400);
  });

  test('who loses the channel, or the right to write, in the middle is refused from the next request on, also for their own things', async () => {
    const made = await page('Mine', 'words', BEN);
    await as(BEN, 'put', `/${OPEN}/pages/${made.id}`, { title: 'Mine', body: 'more', version: 1 }).expect(200);
    const task = (await as(BEN, 'post', `/${OPEN}/tasks`, { title: 'mine' }).expect(201)).body;
    const reads = [`pages`, `pages/${made.id}`, `pages/${made.id}/versions`, `pages/${made.id}/versions/1`, 'tasks'];
    const writes: Array<['post' | 'put' | 'patch' | 'delete', string, object]> = [
      ['post', 'pages', { title: 'New', body: 'x' }], ['put', `pages/${made.id}`, { title: 'Mine', body: 'y', version: 2 }],
      ['post', 'tasks', { title: 'x' }], ['patch', `tasks/${task.id}`, { done: true, version: 1 }],
      ['delete', `pages/${made.id}`, {}], ['delete', `tasks/${task.id}`, {}],
    ];
    const deny = async (bits: number) => {
      await q('DELETE FROM channel_overrides WHERE _id = $1', [`${P}r`]);
      if (bits) await q('INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", deny) VALUES ($1, $2, $3, \'user\', $4)', [`${P}r`, OPEN, BEN, bits]);
      await require('../../lib/permissions').invalidateChannelOverridesCache?.(OPEN);
    };
    try {
      told.length = 0;
      await deny(PERMS.SEND_MESSAGES);
      for (const path of reads) await as(BEN, 'get', `/${OPEN}/${path}`).expect(200);
      for (const [method, path, body] of writes.slice(0, 4)) await as(BEN, method, `/${OPEN}/${path}`, body).expect(403);
      expect((await as(BEN, 'get', `/${OPEN}/pages`)).body.may.write).toBe(false);
      for (const bits of [PERMS.VIEW_CHANNELS, PERMS.READ_HISTORY]) {
        await deny(bits);
        for (const path of reads) expect(JSON.stringify((await as(BEN, 'get', `/${OPEN}/${path}`).expect(403)).body)).not.toContain('Mine');
        for (const [method, path, body] of writes) expect(JSON.stringify((await as(BEN, method, `/${OPEN}/${path}`, body).expect(403)).body)).not.toContain('Mine');
      }
      await deny(0);
      await q('DELETE FROM members WHERE "userId" = $1 AND "serverId" = $2', [BEN, S]);
      for (const path of reads) await as(BEN, 'get', `/${OPEN}/${path}`).expect(403);
      for (const [method, path, body] of writes) await as(BEN, method, `/${OPEN}/${path}`, body).expect(403);
      expect(told).toEqual([]);
    } finally {
      await deny(0);
      await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1) ON CONFLICT DO NOTHING', [BEN, S]);
    }
    expect((await as(ANNA, 'get', `/${OPEN}/pages/${made.id}`).expect(200)).body).toMatchObject({ body: 'more', version: 2 });
    expect((await as(ANNA, 'get', `/${OPEN}/tasks`).expect(200)).body.tasks).toEqual([expect.objectContaining({ id: task.id, done: false, version: 1 })]);
  });

  test('of changes of one task at once one is taken; nothing that was deleted comes back', async () => {
    const task = (await as(ANNA, 'post', `/${OPEN}/tasks`, { title: 'sweep' }).expect(201)).body;
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => as(i % 2 ? ANNA : BEN, 'patch', `/${OPEN}/tasks/${task.id}`, { title: `sweep ${i}`, version: 1 })));
    expect(all.map((r) => r.status).sort()).toEqual([200, ...Array(7).fill(409)]);
    const { body } = await as(ANNA, 'get', `/${OPEN}/tasks`).expect(200);
    expect(body.tasks).toEqual([expect.objectContaining({ version: 2, title: all.find((r) => r.status === 200)!.body.title })]);
    for (let round = 0; round < 6; round++) {
      const one = await page(`P${round}`);
      const work = (await as(ANNA, 'post', `/${OPEN}/tasks`, { title: 'x' }).expect(201)).body;
      const [changed, gone, ticked, away] = await Promise.all([
        as(BEN, 'put', `/${OPEN}/pages/${one.id}`, { title: `P${round}`, body: 'late', version: 1 }), as(ANNA, 'delete', `/${OPEN}/pages/${one.id}`),
        as(BEN, 'patch', `/${OPEN}/tasks/${work.id}`, { done: true, version: 1 }), as(ANNA, 'delete', `/${OPEN}/tasks/${work.id}`),
      ]);
      expect([200, 404]).toContain(changed.status); expect([200, 404]).toContain(ticked.status);
      expect([gone.status, away.status].every((status) => status < 300)).toBe(true);
      await as(ANNA, 'get', `/${OPEN}/pages/${one.id}`).expect(404);
      expect(await q('SELECT 1 FROM channel_page_versions WHERE "pageId" = $1', [one.id])).toEqual([]);
      expect(await q('SELECT 1 FROM channel_tasks WHERE _id = $1', [work.id])).toEqual([]);
    }
  });

  test('what somebody else wrote is removed by those who may remove messages', async () => {
    const made = await page('Mine');
    const task = (await as(ANNA, 'post', `/${OPEN}/tasks`, { title: 'mine' }).expect(201)).body;
    await as(BEN, 'delete', `/${OPEN}/pages/${made.id}`).expect(403);
    await as(BEN, 'delete', `/${OPEN}/tasks/${task.id}`).expect(403);
    await as(OWNER, 'delete', `/${OPEN}/pages/${made.id}`).expect(200);
    await as(ANNA, 'delete', `/${OPEN}/tasks/${task.id}`).expect(200);
    expect((await as(ANNA, 'get', `/${OPEN}/pages/${made.id}`)).status).toBe(404);
  });

  test('tasks: open ones first by when they are due, given to somebody, done, and not changed from an old state', async () => {
    const add = async (body: object) => (await as(ANNA, 'post', `/${OPEN}/tasks`, body).expect(201)).body;
    const [some, late, soon] = [await add({ title: 'some day' }), await add({ title: 'late', dueAt: 2_000 }), await add({ title: 'soon', dueAt: 1_000, assigneeId: BEN })];
    expect(soon).toMatchObject({ assigneeId: BEN, dueAt: 1_000, done: false, version: 1 });
    await as(BEN, 'patch', `/${OPEN}/tasks/${late.id}`, { done: true, version: 1 }).expect(200);
    const { tasks } = (await as(BEN, 'get', `/${OPEN}/tasks`).expect(200)).body;
    expect(tasks.map((t: { title: string }) => t.title)).toEqual(['soon', 'some day', 'late']);
    expect((await as(ANNA, 'patch', `/${OPEN}/tasks/${late.id}`, { title: 'x', version: 1 }).expect(409)).body).toMatchObject({ code: 'CHANGED', current: { done: true, version: 2 } });
    expect((await as(ANNA, 'patch', `/${OPEN}/tasks/${soon.id}`, { assigneeId: null, dueAt: null, version: 1 }).expect(200)).body).toMatchObject({ title: 'soon', assigneeId: null, dueAt: null });
    for (const bad of [{ version: 1 }, { title: '', version: 1 }, { done: 'yes', version: 1 }, { dueAt: -1, version: 1 }, { assigneeId: OUTSIDE, version: 1 }, { done: true }])
      expect([bad, (await as(ANNA, 'patch', `/${OPEN}/tasks/${some.id}`, bad)).status]).toEqual([bad, 400]);
  });

  test('the rules for messages hold: words that are refused, people who are timed out, texts that are too long', async () => {
    await db.automodRules.insert({ _id: `${P}r`, serverId: S, type: 'blocked_words', enabled: true, config: { words: ['forbidden'], action: 'delete' }, createdBy: OWNER, createdAt: 1 });
    const made = await page('Fine');
    await as(ANNA, 'post', `/${OPEN}/pages`, { title: 'x', body: 'a forbidden word' }).expect(422);
    await as(ANNA, 'post', `/${OPEN}/tasks`, { title: 'forbidden' }).expect(422);
    await as(ANNA, 'put', `/${OPEN}/pages/${made.id}`, { title: 'Fine', body: 'forbidden', version: 1 }).expect(422);
    expect((await as(ANNA, 'get', `/${OPEN}/pages/${made.id}`)).body.body).toBe('words');
    await q('UPDATE members SET "timeoutUntil" = $1 WHERE "userId" = $2', [Date.now() + 60_000, ANNA]);
    await as(ANNA, 'post', `/${OPEN}/pages`, { title: 'y', body: '' }).expect(403);
    await as(ANNA, 'get', `/${OPEN}/pages`).expect(200);
    await q('UPDATE members SET "timeoutUntil" = NULL WHERE "userId" = $1', [ANNA]);
    for (const bad of [{ title: ' ', body: '' }, { title: 'x'.repeat(121), body: '' }, { title: 'x', body: 'x'.repeat(50_001) }, { title: 'x', body: 5 }, { title: 'x', body: 'a\u0000b' }, []])
      expect((await as(BEN, 'post', `/${OPEN}/pages`, bad)).status).toBe(400);
  });

  test('where messages are encrypted nothing readable is written; what is there can be removed', async () => {
    const made = (await as(ANNA, 'post', `/${SECRET}/pages`, { title: 'before', body: 'x' }).expect(201)).body;
    await setChannelKeyPackage(SECRET, { [ANNA]: 'wrapped' });
    expect((await as(ANNA, 'post', `/${SECRET}/pages`, { title: 'after', body: 'x' }).expect(409)).body.code).toBe('CHANNEL_ENCRYPTED');
    await as(ANNA, 'post', `/${SECRET}/tasks`, { title: 'after' }).expect(409);
    expect((await as(ANNA, 'get', `/${SECRET}/pages`).expect(200)).body.may.write).toBe(false);
    await as(ANNA, 'delete', `/${SECRET}/pages/${made.id}`).expect(200);
  });

  // D10-11-11, D10-12-11: typing together (migration 140).
  const device = async (who: string, id: string, replica: string) => {
    const live = (await as(who, 'get', `/${OPEN}/pages/${id}/live`).expect(200)).body;
    return { replica, seq: live.seq as number, doc: decodeDoc(live.state), who };
  };
  type Device = Awaited<ReturnType<typeof device>>;
  const post = async (d: Device, id: string, next: string, extra: object = {}) => {
    const ops = opsToText(d.doc, d.replica, next);
    const res = await as(d.who, 'post', `/${OPEN}/pages/${id}/changes`, { replica: d.replica, since: d.seq, ops, ...extra });
    if (res.status === 200) {
      for (const change of res.body.missed) for (const op of change.ops) applyOp(d.doc, op);
      d.seq = res.body.seq;
    }
    return res;
  };

  test('two people type in a page at once and the page and both of them end with the same text', async () => {
    const made = await page('Together', 'Shopping list');
    const ann = await device(ANNA, made.id, 'annann');
    const ben = await device(BEN, made.id, 'benben');
    expect(ann.seq).toBe(0);
    // Sent at once: one waits for the page's lock, and its answer brings the other's change along.
    const [a, b] = await Promise.all([post(ann, made.id, 'Shopping list: milk'), post(ben, made.id, 'Our Shopping list')]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const after = (await as(ANNA, 'get', `/${OPEN}/pages/${made.id}`).expect(200)).body;
    expect(after.body).toBe('Our Shopping list: milk');
    expect(after.version).toBe(3);
    // Whichever was second already has the other's; the first asks for what it missed.
    for (const d of [ann, ben]) {
      const missed = (await as(d.who, 'get', `/${OPEN}/pages/${made.id}/changes?since=${d.seq}`).expect(200)).body;
      for (const change of missed.changes) if (change.replica !== d.replica) for (const op of change.ops) applyOp(d.doc, op);
      expect(textOf(d.doc)).toBe('Our Shopping list: milk');
    }
    // The room hears the number, never the words.
    const heard = told.filter((t) => t.event === 'channel:pages' && (t.payload as { seq?: number }).seq);
    expect(heard.map((t) => (t.payload as { seq: number }).seq).sort()).toEqual([1, 2]);
    expect(JSON.stringify(heard)).not.toContain('milk');
    // Who may only read may look, not type.
    await q('INSERT INTO channel_overrides (_id, "channelId", "targetId", "targetType", deny) VALUES ($1, $2, $3, \'user\', $4)', [`${P}ro`, OPEN, BEN, PERMS.SEND_MESSAGES]);
    try {
      await as(BEN, 'get', `/${OPEN}/pages/${made.id}/live`).expect(200);
      expect((await post(ben, made.id, 'x')).status).toBe(403);
    } finally { await q('DELETE FROM channel_overrides WHERE _id = $1', [`${P}ro`]); }
    await as(OUTSIDE, 'get', `/${OPEN}/pages/${made.id}/live`).expect(403);
  });

  test('a page saved whole is followed by the shared text, the title and tags change with it, and old changes go', async () => {
    const made = await page('Followed', 'Be kind');
    const ann = await device(ANNA, made.id, 'annann');
    await as(BEN, 'put', `/${OPEN}/pages/${made.id}`, { title: 'Followed', body: 'Be very kind', version: 1 }).expect(200);
    const missed = (await as(ANNA, 'get', `/${OPEN}/pages/${made.id}/changes?since=0`).expect(200)).body;
    expect(missed.changes).toEqual([expect.objectContaining({ seq: 1, replica: 'bridge-server' })]);
    expect((await post(ann, made.id, 'Be kind!', { title: 'Kindness', tags: ['home'] })).status).toBe(200);
    const now = (await as(ANNA, 'get', `/${OPEN}/pages/${made.id}`).expect(200)).body;
    expect(now).toMatchObject({ title: 'Kindness', tags: ['home'], body: 'Be very kind!' });
    // A title that another page has is refused, and nothing of that change is kept.
    await page('Taken');
    const taken = await post(ann, made.id, 'Be very kind!!', { title: 'Taken' });
    expect(taken.body.code).toBe('TITLE_TAKEN');
    expect((await as(ANNA, 'get', `/${OPEN}/pages/${made.id}`).expect(200)).body.body).toBe('Be very kind!');
    // Past so many changes the oldest go; a device that had only those loads the text again.
    let text = 'Be very kind!';
    for (let i = 0; i <= OPS_KEPT; i += 1) {
      text += 'x';
      const live = await ChannelPages.liveOf(OPEN, made.id);
      const doc = decodeDoc(live.state);
      expect((await ChannelPages.applyLive(OPEN, made.id, ANNA, 'annann', live.seq, opsToText(doc, 'annann', text), 50_000, async () => true)).ok).toBe(true);
    }
    expect((await as(ANNA, 'get', `/${OPEN}/pages/${made.id}/changes?since=1`)).body.code).toBe('RESYNC');
    expect((await post(ann, made.id, 'late')).body.code).toBe('RESYNC');
    const [row] = await q('SELECT seq, "compactedSeq" FROM channel_page_live WHERE "pageId" = $1', [made.id]);
    expect(Number(row!.seq) - Number(row!.compactedSeq)).toBeLessThanOrEqual(OPS_KEPT);
    expect(Number((await q('SELECT count(*) AS n FROM channel_page_ops WHERE "pageId" = $1', [made.id]))[0]!.n)).toBeLessThanOrEqual(OPS_KEPT);
    expect((await as(ANNA, 'get', `/${OPEN}/pages/${made.id}`).expect(200)).body.body).toBe(text);
    // Gone with the page.
    await as(ANNA, 'delete', `/${OPEN}/pages/${made.id}`).expect(200);
    expect(await q('SELECT 1 FROM channel_page_live WHERE "pageId" = $1 UNION ALL SELECT 1 FROM channel_page_ops WHERE "pageId" = $1', [made.id])).toEqual([]);
  });

  test('the words of a person who leaves for good stay without their name; those of a channel go with it', async () => {
    const made = await page('Of Ben', 'x', BEN);
    await as(BEN, 'put', `/${OPEN}/pages/${made.id}`, { title: 'Of Ben', body: 'y', version: 1 }).expect(200);
    await as(ANNA, 'post', `/${OPEN}/tasks`, { title: 'for Ben', assigneeId: BEN }).expect(201);
    await eraseAccountData(db._pool, db._transaction as TransactionRunner, BEN);
    const gone = TOMBSTONE_USER_ID;
    expect(await q('SELECT "createdBy", "updatedBy" FROM channel_pages WHERE _id = $1', [made.id])).toEqual([{ createdBy: gone, updatedBy: gone }]);
    expect(await q('SELECT "savedBy" FROM channel_page_versions WHERE "pageId" = $1', [made.id])).toEqual([{ savedBy: gone }]);
    expect(await q('SELECT "assigneeId" FROM channel_tasks WHERE "channelId" = $1', [OPEN])).toEqual([{ assigneeId: gone }]);
    await q('DELETE FROM channels WHERE _id = $1', [OPEN]);
    expect(await q('SELECT 1 FROM channel_pages WHERE "channelId" = $1 UNION ALL SELECT 1 FROM channel_tasks WHERE "channelId" = $1', [OPEN])).toEqual([]);
    expect(await q('SELECT 1 FROM channel_page_versions WHERE "pageId" = $1', [made.id])).toEqual([]);
  });
});
