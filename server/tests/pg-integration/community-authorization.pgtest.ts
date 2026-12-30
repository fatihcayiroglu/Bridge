// WHO MAY CHANGE A COMMUNITY, asked of the server itself: every route that changes something of a community is taken from the real list
// of routes and called by somebody from outside and by a plain member. The interface hides what somebody may not do; this shows that
// it would not matter if it did not. A new route is in the list by itself.
jest.mock('../../middleware/auth', () => {
  const real = jest.requireActual('../../middleware/auth');
  return { ...real, authMiddleware: (req: { user?: unknown; headers: Record<string, string> }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-as'], username: req.headers['x-as'] }; next(); } };
});
jest.mock('../../middleware/rateLimit', () => ({
  ...jest.requireActual('../../middleware/rateLimit'),
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));
// Asked for a second time who one is, one is let through here: a refusal must come from the rights and not from that question.
jest.mock('../../lib/stepUp', () => ({ ...jest.requireActual('../../lib/stepUp'), enforceStepUp: async () => true, requireStepUp: () => (_req: unknown, _res: unknown, next: () => void) => next() }));

import express from 'express';
import request from 'supertest';

type Layer = { route?: { path: string; methods: Record<string, boolean> }; handle: { stack?: Layer[] }; under?: string };
type Stack = { stack: Layer[] };
// Express 5 does not keep the path of a router inside of a router. It is written down while they are put together.
const proto = (express.Router as unknown as { prototype: unknown }).prototype as { use: (...all: unknown[]) => unknown };
const use = proto.use;
proto.use = function (this: Stack, ...all: unknown[]) {
  const before = this.stack.length;
  const out = use.apply(this, all);
  for (const layer of this.stack.slice(before)) layer.under = typeof all[0] === 'string' ? all[0] : '';
  return out;
};

const db = require('../../db/loader').default;
const { setupRoutes } = require('../../app/setupRoutes');
const RUN = process.env.PG_TEST_URL ? describe : describe.skip;
const P = 'pgt-ca-';
const [OWNER, MEMBER, OUTSIDE, SERVER, CHANNEL] = ['owner', 'member', 'outside', 'srv', 'ch'].map((n) => P + n) as [string, string, string, string, string];

const DAY = 86_400_000;
const EVENT = { title: 'an evening', startsAt: new Date(Date.now() + DAY).toISOString(), endsAt: new Date(Date.now() + 2 * DAY).toISOString() };
let eventId = '';
/** What a route wants to be told before it looks at the person. */
const BODIES: Array<[RegExp, object]> = [
  [/\/expiry$/, { expiresAt: Date.now() + DAY }],
  [/\/reports\/:reportId$/, { resolution: 'resolved' }],
  [/\/timeout$/, { durationMs: 60_000, reason: 'x' }],
  [/\/bans$/, { userId: OWNER, reason: 'x' }],
  [/\/bots$/, { name: 'a bot' }],
  [/\/bots\/:botId$/, { isPublic: true }],
  [/\/appeals\/:id\/decision$/, { outcome: 'overturned', reasonCode: 'mistaken' }],
  [/\/vanity$/, { vanityUrl: 'a-nice-name' }],
  [/\/occurrences$/, { at: EVENT.startsAt, cancelled: true }],
  [/\/events\/:eid\/invitations$/, { username: OWNER }],
  [/\/events(\/:eid)?$/, EVENT],
  [/\/reaction-roles\/:rrId$/, { exclusive: true }],
];
/** What a member decides alone, about nobody else. */
// Routes that take a body by POST but only read (asking the community's pages, D10-13-12): every member may use them,
// so they are not changes; somebody outside is still refused, which the test below checks for each of them.
const READS = [/\/workspace\/ask$/];
const OWN_AFFAIR = [/\/servers\/:sid\/leave$/, /\/servers\/:sid\/join$/, /\/discover\/:serverId\/join$/, /\/favorite$/, /\/onboarding\/complete$/, /\/boosts$/, /\/rsvp$/, /\/invitations\/me$/, /\/members\/me\//];

const routes: Array<{ method: string; path: string }> = [];
function walk(stack: Layer[], under: string): void {
  for (const layer of stack) {
    if (layer.route) for (const method of Object.keys(layer.route.methods)) routes.push({ method, path: `${under}${layer.route.path}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1') });
    else if (layer.handle.stack) walk(layer.handle.stack, under + (layer.under === '/' ? '' : layer.under ?? ''));
  }
}

RUN('who may change a community', () => {
  const q = async (sql: string, params: unknown[] = []) => (await db._pool.query(sql, params)).rows as Array<Record<string, unknown>>;
  const app = express();
  const clean = async () => {
    await q('DELETE FROM server_events WHERE server_id LIKE $1', [`${P}%`]);
    for (const table of ['audit_logs', 'members', 'channels']) await q(`DELETE FROM ${table} WHERE "serverId" LIKE $1`, [`${P}%`]);
    await q('DELETE FROM servers WHERE _id LIKE $1', [`${P}%`]);
    await q('DELETE FROM users WHERE _id LIKE $1', [`${P}%`]);
  };
  /** All that is written down about this community. */
  const everything = async () => {
    const tables = await q("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('serverId', 'server_id') AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_type = 'BASE TABLE') ORDER BY 1");
    const out: Record<string, unknown> = { servers: await q('SELECT * FROM servers WHERE _id = $1', [SERVER]) };
    for (const { t, c } of tables) out[String(t)] = await q(`SELECT * FROM "${String(t)}" AS one WHERE "${String(c)}" = $1 ORDER BY one::text`, [SERVER]);
    return out;
  };
  beforeAll(async () => {
    await db._initSchema();
    await clean();
    app.use(express.json());
    app.set('io', { to: () => ({ emit: () => undefined }), in: () => ({ fetchSockets: async () => [], socketsLeave: () => undefined, disconnectSockets: () => undefined }), emit: () => undefined, sockets: { sockets: new Map() } });
    setupRoutes(app);
    walk((app as unknown as { router: Stack }).router.stack, '');
    for (const id of [OWNER, MEMBER, OUTSIDE]) await q('INSERT INTO users (_id, username, "displayName", password, "createdAt") VALUES ($1, $1, $1, \'x\', 1)', [id]);
    await q('INSERT INTO servers (_id, name, "ownerId", "createdAt") VALUES ($1, $1, $2, 1)', [SERVER, OWNER]);
    await q('INSERT INTO channels (_id, "serverId", name, type, "createdAt") VALUES ($1, $2, \'c\', \'text\', 1)', [CHANNEL, SERVER]);
    for (const who of [OWNER, MEMBER]) await q('INSERT INTO members ("userId", "serverId", roles, "joinedAt") VALUES ($1, $2, \'[]\'::jsonb, 1)', [who, SERVER]);
    const event = await request(app).post(`/api/v1/servers/${SERVER}/events`).set('x-as', OWNER).send(EVENT);
    expect([event.status, event.body]).toEqual([201, expect.anything()]);
    eventId = String(event.body._id ?? event.body.id ?? event.body.event?._id);
  });
  afterAll(clean);

  const changing = () => routes.filter((r) => r.method !== 'get' && r.path.startsWith('/api/v1') && /:(sid|serverId)\b|\/servers\/:id\b/.test(r.path));
  const call = (r: { method: string; path: string }, who: string) => {
    const url = r.path.replace(/:(sid|serverId)\b/, SERVER).replace('/servers/:id', `/servers/${SERVER}`).replace(/:(channelId|cid|chId)\b/, CHANNEL)
      .replace(/:eid\b/, eventId).replace(/:(userId|uid)\b/, OWNER).replace(/:\w+/g, 'nothing');
    const body = BODIES.find(([path]) => path.test(r.path))?.[1] ?? {};
    return (request(app) as unknown as Record<string, (u: string) => request.Test>)[r.method]!(url).set('x-as', who).send(body);
  };

  test('nobody without the right to it changes anything, from outside or as a member', async () => {
    const mine = changing().filter((r) => !OWN_AFFAIR.some((path) => path.test(r.path)) && !READS.some((path) => path.test(r.path)));
    // Less than this, and the list was not read as it is.
    expect(mine.length).toBeGreaterThan(75);
    const before = await everything();
    const wrong: string[] = [];
    for (const r of mine) for (const who of [OUTSIDE, MEMBER]) {
      const res = await call(r, who);
      // 400 is no answer to the question: the body was refused before the person. Such a route needs a body in BODIES.
      if (![403, 404].includes(res.status)) wrong.push(`${r.method} ${r.path} as ${who.slice(P.length)}: ${res.status} ${JSON.stringify(res.body).slice(0, 90)}`);
    }
    expect(wrong).toEqual([]);
    expect(await everything()).toEqual(before);
  }, 120_000);

  test('a route that only reads by POST refuses somebody outside, whatever the body', async () => {
    const reads = changing().filter((r) => READS.some((path) => path.test(r.path)));
    expect(reads.length).toBeGreaterThan(0);
    for (const r of reads) for (const body of [{}, { question: 'What are the rules here?' }]) {
      const url = r.path.replace(/:(sid|serverId)\b/, SERVER);
      const res = await (request(app) as unknown as Record<string, (u: string) => request.Test>)[r.method]!(url).set('x-as', OUTSIDE).send(body);
      expect([403, 404]).toContain(res.status);
    }
  });

  test('what everybody decides for themselves is asked of nobody from outside', async () => {
    const own = changing().filter((r) => OWN_AFFAIR.some((path) => path.test(r.path)));
    for (const path of OWN_AFFAIR) expect([String(path), own.some((r) => path.test(r.path))]).toEqual([String(path), true]);
    const before = await everything();
    for (const r of own) expect([r.method, r.path, (await call(r, OUTSIDE)).status < 500]).toEqual([r.method, r.path, true]);
    expect(await everything()).toEqual(before);
  });

  test('the same calls do reach the owner: it is the person who is refused', async () => {
    const res = await request(app).patch(`/api/v1/servers/${SERVER}`).set('x-as', OWNER).send({ name: 'another name' });
    expect(res.status).toBe(200);
    expect((await q('SELECT name FROM servers WHERE _id = $1', [SERVER]))[0]!.name).toBe('another name');
  });
});
