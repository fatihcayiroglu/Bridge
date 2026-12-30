// server/tests/automation-route.test.ts — making and running workflows (routes/automation.ts, directive D10-15).
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';

const store: any[] = [];
const versions: any[] = [];
const managers = new Set(['owner']);
const started: any[] = [];

jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: () => void) => { req.user = { id: req.headers['x-user'] || 'owner' }; next(); },
}));
jest.mock('../middleware/rateLimit', () => ({ rateLimit: () => (_req: any, _res: any, next: () => void) => next() }));
jest.mock('../lib/permissions', () => ({ canManageRole: async (_u: string, roleId: string) => roleId !== 'top', logAudit: jest.fn(async () => undefined) }));
jest.mock('../db/repositories', () => ({
  Channels: { findByIdAndServer: async (id: string, sid: string) => (sid === 's1' && id.startsWith('c') ? { _id: id } : null) },
  Roles: { findByIdAndServer: async (id: string, sid: string) => (sid === 's1' ? { _id: id } : null) },
}));
jest.mock('../lib/automation/runtime', () => ({
  MAX_WORKFLOWS: 2,
  mayManage: async (u: string) => managers.has(u),
  start: jest.fn(async (input: any) => { started.push(input); return { _id: 'run1', status: 'done', code: null, log: [], test: input.test === true, resumeAt: null }; }),
}));
jest.mock('../db/repositories/AutomationRepository', () => ({
  Automations: {
    list: async (sid: string) => store.filter((w) => w.serverId === sid),
    count: async (sid: string) => store.filter((w) => w.serverId === sid).length,
    get: async (id: string, sid: string) => store.find((w) => w._id === id && w.serverId === sid) ?? null,
    create: async (i: any) => { const w = { _id: `w${store.length + 1}`, version: 1, paused: true, pauseReason: null, failures: 0, nextRunAt: null, triggerType: i.definition.trigger.type, ...i }; store.push(w); versions.push({ wid: w._id, version: 1, name: i.name, definition: i.definition }); return w; },
    save: async (id: string, sid: string, i: any) => {
      const w = store.find((x) => x._id === id && x.serverId === sid);
      if (!w) return null;
      if (i.expectedVersion != null && i.expectedVersion !== w.version) return 'conflict';
      Object.assign(w, { name: i.name, definition: i.definition, version: w.version + 1, triggerType: i.definition.trigger.type });
      versions.push({ wid: id, version: w.version, name: i.name, definition: i.definition });
      return w;
    },
    setPaused: async (id: string, sid: string, paused: boolean, reason: string | null) => { const w = store.find((x) => x._id === id && x.serverId === sid); if (w) Object.assign(w, { paused, pauseReason: reason }); return w ?? null; },
    remove: async (id: string) => { const i = store.findIndex((w) => w._id === id); if (i >= 0) store.splice(i, 1); return i >= 0; },
    versions: async (id: string) => versions.filter((v) => v.wid === id).reverse(),
    version: async (id: string, v: number) => versions.find((x) => x.wid === id && x.version === v) ?? null,
    runs: async () => [],
    cancelRun: async () => false,
  },
}));

import router from '../routes/automation';

const app = express();
app.use(express.json());
app.use('/api/servers', router);

const greeter = { trigger: { type: 'member.joined' }, variables: {}, steps: [{ id: 'a', type: 'action', action: 'send_message', channelId: 'c1', text: 'Hi {{member.name}}' }] };
const manual = { trigger: { type: 'manual' }, variables: {}, steps: [{ id: 'a', type: 'action', action: 'log', text: 'ran' }] };

beforeEach(() => { store.length = 0; versions.length = 0; started.length = 0; managers.clear(); managers.add('owner'); });

describe('/api/servers/:sid/automation', () => {
  it('only someone who manages the community sees or makes workflows', async () => {
    expect((await request(app).get('/api/servers/s1/automation/workflows').set('x-user', 'guest')).status).toBe(403);
    expect((await request(app).post('/api/servers/s1/automation/workflows').set('x-user', 'guest').send({ name: 'x', definition: greeter })).status).toBe(403);
    expect(store).toEqual([]);
  });

  it('makes a paused workflow, and refuses what is not the language or not of this community', async () => {
    const made = await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'Greeter', definition: greeter });
    expect(made.status).toBe(201);
    expect(made.body.workflow).toMatchObject({ name: 'Greeter', paused: true, version: 1 });
    const shell = await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'x', definition: { ...greeter, steps: [{ id: 'a', type: 'action', action: 'run_command', text: 'ls' }] } });
    expect(shell.body).toEqual({ error: 'ACTION_INVALID', at: 'a' });
    const elsewhere = await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'x', definition: { ...greeter, steps: [{ id: 'a', type: 'action', action: 'send_message', channelId: 'zz', text: 'x' }] } });
    expect(elsewhere.body).toEqual({ error: 'CHANNEL_NOT_FOUND', at: 'a' });
    const higher = await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'x', definition: { ...greeter, steps: [{ id: 'a', type: 'action', action: 'add_role', roleId: 'top' }] } });
    expect(higher.body).toEqual({ error: 'ROLE_ABOVE_YOU', at: 'a' });
    await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'Second', definition: manual });
    expect((await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'Third', definition: manual })).body).toEqual({ error: 'TOO_MANY_WORKFLOWS' });
  });

  it('a save is a new version; a save over someone else\'s is refused; an old version comes back as the newest', async () => {
    const { body } = await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'Greeter', definition: greeter });
    const id = body.workflow.id;
    const changed = { ...greeter, steps: [{ ...greeter.steps[0], text: 'Welcome!' }] };
    expect((await request(app).put(`/api/servers/s1/automation/workflows/${id}`).send({ name: 'Greeter', definition: changed, version: 1 })).body.workflow.version).toBe(2);
    expect((await request(app).put(`/api/servers/s1/automation/workflows/${id}`).send({ name: 'Greeter', definition: changed, version: 1 })).status).toBe(409);
    const restored = await request(app).post(`/api/servers/s1/automation/workflows/${id}/restore`).send({ version: 1 });
    expect(restored.body.workflow).toMatchObject({ version: 3 });
    expect(store[0].definition.steps[0].text).toBe('Hi {{member.name}}');
    expect((await request(app).get(`/api/servers/s1/automation/workflows/${id}/versions`)).body.versions.map((v: any) => v.version)).toEqual([3, 2, 1]);
  });

  it('a workflow of another community is not found here', async () => {
    store.push({ _id: 'other', serverId: 's2', name: 'x', version: 1, definition: manual, triggerType: 'manual', paused: false });
    expect((await request(app).get('/api/servers/s1/automation/workflows/other')).status).toBe(404);
    expect((await request(app).delete('/api/servers/s1/automation/workflows/other')).status).toBe(404);
    expect(store).toHaveLength(1);
  });

  it('runs by hand only a manual workflow that is not paused; tests any workflow with a sample', async () => {
    const g = (await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'Greeter', definition: greeter })).body.workflow.id;
    expect((await request(app).post(`/api/servers/s1/automation/workflows/${g}/run`).send({})).body).toEqual({ error: 'NOT_MANUAL' });
    const tested = await request(app).post(`/api/servers/s1/automation/workflows/${g}/run`).send({ test: true, sample: { 'member.name': 'Ada', 'process.env': 'x' } });
    expect(tested.body.run).toMatchObject({ test: true, status: 'done' });
    expect(started[0]).toMatchObject({ test: true, trigger: expect.objectContaining({ 'member.name': 'Ada' }) });
    expect(started[0].trigger['process.env']).toBeUndefined();
    const m = (await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'Manual', definition: manual })).body.workflow.id;
    expect((await request(app).post(`/api/servers/s1/automation/workflows/${m}/run`).send({})).body).toEqual({ error: 'PAUSED' });
    await request(app).post(`/api/servers/s1/automation/workflows/${m}/pause`).send({ paused: false });
    expect((await request(app).post(`/api/servers/s1/automation/workflows/${m}/run`).send({})).body.run.status).toBe('done');
  });

  it('exports a document that imports as a new paused workflow', async () => {
    const id = (await request(app).post('/api/servers/s1/automation/workflows').send({ name: 'Greeter', definition: greeter })).body.workflow.id;
    const doc = (await request(app).get(`/api/servers/s1/automation/workflows/${id}/export`)).body;
    expect(doc).toMatchObject({ format: 'bridge.automation/1', name: 'Greeter' });
    store.length = 0;
    const imported = await request(app).post('/api/servers/s1/automation/import').send(doc);
    expect(imported.status).toBe(201);
    expect(imported.body.workflow).toMatchObject({ name: 'Greeter', paused: true });
    expect((await request(app).post('/api/servers/s1/automation/import').send({ ...doc, format: 'zapier' })).body).toEqual({ error: 'FORMAT_INVALID' });
  });
});
