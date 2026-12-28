// server/tests/automation-route-rules.test.ts — what tests/automation-route.test.ts leaves out of routes/automation.ts:
// each refusal of what a workflow names, saving over another save, pausing and resuming, running by hand or as a test,
// restoring a version, and listing and cancelling runs (directive D10-15).
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';

const mockAuto = {
  list: jest.fn(), count: jest.fn(), get: jest.fn(), create: jest.fn(), save: jest.fn(), setPaused: jest.fn(), remove: jest.fn(),
  versions: jest.fn(), version: jest.fn(), runs: jest.fn(), cancelRun: jest.fn(),
};
const mockStart = jest.fn();
const mockAudit = jest.fn(async () => undefined);
let mockManagers = new Set(['owner']);

jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: () => void) => { req.user = { id: req.headers['x-user'] || 'owner' }; next(); },
}));
jest.mock('../middleware/rateLimit', () => ({ rateLimit: () => (_req: any, _res: any, next: () => void) => next() }));
jest.mock('../lib/permissions', () => ({ canManageRole: async (_u: string, roleId: string) => roleId !== 'top', logAudit: (...a: unknown[]) => (mockAudit as any)(...a) }));
jest.mock('../db/repositories', () => ({
  Channels: { findByIdAndServer: async (id: string) => (id.startsWith('c') ? { _id: id } : null) },
  Roles: { findByIdAndServer: async (id: string) => (id === 'gone' ? null : { _id: id }) },
}));
jest.mock('../lib/automation/runtime', () => ({
  MAX_WORKFLOWS: 2,
  mayManage: async (u: string) => mockManagers.has(u),
  start: (...a: unknown[]) => mockStart(...a),
}));
jest.mock('../db/repositories/AutomationRepository', () => ({ get Automations() { return mockAuto; } }));

import router, { TEMPLATES } from '../routes/automation';
import { FORMAT } from '../lib/automation/engine';

const app = express();
app.use(express.json());
app.use('/api/servers', router);
const B = '/api/servers/s1/automation';

const send = (channelId: string, id = 'a') => ({ id, type: 'action', action: 'send_message', channelId, text: 'x' });
const role = (roleId: string, id = 'r') => ({ id, type: 'action', action: 'add_role', roleId });
const manual = { trigger: { type: 'manual' }, variables: {}, steps: [{ id: 'a', type: 'action', action: 'log', text: 'ran' }] };
const daily = { trigger: { type: 'schedule', dailyAt: '09:00' }, variables: {}, steps: [send('c1')] };
const W = (over: Record<string, unknown> = {}) => ({
  _id: 'w1', serverId: 's1', name: 'Greeter', version: 1, definition: manual, triggerType: 'manual', paused: false, pauseReason: null,
  failures: 0, nextRunAt: null, createdBy: 'owner', createdAt: 1, updatedAt: 1, ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  mockManagers = new Set(['owner']);
  mockAuto.get.mockResolvedValue(W());
  mockAuto.count.mockResolvedValue(0);
  mockAudit.mockResolvedValue(undefined);
});

describe('who may', () => {
  it('only a manager of the community sees the templates and the workflows', async () => {
    expect((await request(app).get(`${B}/templates`).set('x-user', 'ada')).status).toBe(403);
    expect((await request(app).get(`${B}/templates`)).body.templates).toEqual(TEMPLATES);
    mockAuto.list.mockResolvedValue([W()]);
    const { body } = await request(app).get(`${B}/workflows`);
    expect(body).toEqual({ workflows: [expect.objectContaining({ id: 'w1', name: 'Greeter' })], limit: 2 });
  });

  it('a workflow of another community, or none, is not found', async () => {
    mockAuto.get.mockResolvedValue(null);
    for (const [method, path] of [['get', '/workflows/x'], ['put', '/workflows/x'], ['delete', '/workflows/x'], ['post', '/workflows/x/pause'], ['post', '/workflows/x/run'],
      ['get', '/workflows/x/export'], ['get', '/workflows/x/versions'], ['post', '/workflows/x/restore'], ['get', '/workflows/x/runs'], ['post', '/workflows/x/runs/r/cancel']] as const) {
      expect((await (request(app) as any)[method](`${B}${path}`).send({})).body.error).toBe('WORKFLOW_NOT_FOUND');
    }
    mockManagers.clear();
    expect((await request(app).get(`${B}/workflows/x`)).status).toBe(403);
  });
});

describe('what a workflow names', () => {
  const make = (definition: unknown) => request(app).post(`${B}/workflows`).send({ name: 'W', definition });

  it('every channel and role is of this community, and every role one the person could give', async () => {
    expect((await make({ trigger: { type: 'message.created', channelIds: ['zz'] }, variables: {}, steps: [send('c1')] })).body).toEqual({ error: 'CHANNEL_NOT_FOUND' });
    expect((await make({ trigger: { type: 'manual' }, variables: {}, steps: [send('zz')] })).body).toEqual({ error: 'CHANNEL_NOT_FOUND', at: 'a' });
    expect((await make({ trigger: { type: 'manual' }, variables: {}, steps: [role('gone')] })).body).toEqual({ error: 'ROLE_NOT_FOUND', at: 'r' });
    const nested = { trigger: { type: 'manual' }, variables: {}, steps: [{ id: 'c', type: 'condition', left: 'x', op: 'is_empty', then: [], else: [role('top')] }] };
    expect((await make(nested)).body).toEqual({ error: 'ROLE_ABOVE_YOU', at: 'r' });
    expect(mockAuto.create).not.toHaveBeenCalled();
  });

  it('a name and a definition that can be are needed, and there is a limit', async () => {
    expect((await request(app).post(`${B}/workflows`).send({ name: '  ', definition: manual })).body.error).toBe('NAME_INVALID');
    expect((await request(app).post(`${B}/workflows`).send({ name: 5, definition: manual })).body.error).toBe('NAME_INVALID');
    expect((await request(app).post(`${B}/workflows`).send({ name: 'x'.repeat(81), definition: manual })).body.error).toBe('NAME_INVALID');
    expect((await request(app).post(`${B}/workflows`).send({ name: 'W', definition: { trigger: { type: 'nope' } } })).body.error).toBe('TRIGGER_INVALID');
    mockAuto.count.mockResolvedValue(2);
    expect((await request(app).post(`${B}/workflows`).send({ name: 'W', definition: manual })).body.error).toBe('TOO_MANY_WORKFLOWS');
    mockManagers.clear();
    expect((await request(app).post(`${B}/workflows`).send({ name: 'W', definition: manual })).status).toBe(403);
  });

  it('imports a document of a workflow, checked like a new one', async () => {
    // Who may is asked first: someone who may not manage workflows learns nothing about what they sent.
    for (const doc of [{ format: 'other' }, { format: FORMAT, name: 'W', definition: manual }]) {
      expect((await request(app).post(`${B}/import`).set('x-user', 'ada').send(doc)).status).toBe(403);
    }
    expect(mockAuto.create).not.toHaveBeenCalled();
    expect((await request(app).post(`${B}/import`).send({ format: 'other' })).body.error).toBe('FORMAT_INVALID');
    expect((await request(app).post(`${B}/import`)).body.error).toBe('FORMAT_INVALID');
    mockAuto.create.mockResolvedValue(W({ name: 'Imported' }));
    const res = await request(app).post(`${B}/import`).send({ format: FORMAT, name: 'Imported', definition: manual });
    expect(res.status).toBe(201);
    expect(mockAudit).toHaveBeenCalledWith('s1', 'owner', 'automation_create', 'w1', { name: 'Imported' });
  });
});

describe('saving', () => {
  const save = (body: Record<string, unknown>) => request(app).put(`${B}/workflows/w1`).send(body);

  it('refuses what cannot be, a save over another, and a workflow gone meanwhile', async () => {
    expect((await save({ definition: manual })).body.error).toBe('NAME_INVALID');
    expect((await save({ name: 'W', definition: { trigger: { type: 'manual' }, steps: [] } })).body.error).toBe('STEPS_REQUIRED');
    expect((await save({ name: 'W', definition: { trigger: { type: 'manual' }, variables: {}, steps: [send('zz')] } })).body.error).toBe('CHANNEL_NOT_FOUND');
    mockAuto.save.mockResolvedValueOnce('conflict');
    expect((await save({ name: 'W', definition: manual, version: 1 })).body.error).toBe('VERSION_CONFLICT');
    expect(mockAuto.save).toHaveBeenLastCalledWith('w1', 's1', expect.objectContaining({ expectedVersion: 1 }));
    mockAuto.save.mockResolvedValueOnce(null);
    expect((await save({ name: 'W', definition: manual })).body.error).toBe('WORKFLOW_NOT_FOUND');
    expect(mockAuto.save).toHaveBeenLastCalledWith('w1', 's1', expect.objectContaining({ expectedVersion: undefined }));
  });

  it('a schedule that is running starts counting again; the workflow is read back as saved', async () => {
    mockAuto.save.mockResolvedValueOnce(W({ version: 2, triggerType: 'schedule', definition: daily }));
    mockAuto.get.mockResolvedValueOnce(W()).mockResolvedValueOnce(null);
    const res = await save({ name: 'W', definition: daily });
    expect(res.body.workflow.version).toBe(2);
    expect(mockAuto.setPaused).toHaveBeenCalledWith('w1', 's1', false, null, expect.any(Number));
    expect(mockAudit).toHaveBeenCalledWith('s1', 'owner', 'automation_save', 'w1', { version: 2 });
    mockAuto.save.mockResolvedValueOnce(W({ version: 3, paused: true, triggerType: 'schedule' }));
    mockAuto.get.mockResolvedValue(W({ version: 3 }));
    mockAuto.setPaused.mockClear();
    expect((await save({ name: 'W', definition: daily })).body.workflow.version).toBe(3);
    expect(mockAuto.setPaused).not.toHaveBeenCalled();
  });

  it('removes a workflow', async () => {
    expect((await request(app).delete(`${B}/workflows/w1`)).body).toEqual({ ok: true });
    expect(mockAuto.remove).toHaveBeenCalledWith('w1', 's1');
    expect(mockAudit).toHaveBeenCalledWith('s1', 'owner', 'automation_delete', 'w1', { name: 'Greeter' });
  });
});

describe('pausing and resuming', () => {
  it('pauses unless told otherwise; resuming checks again what it names', async () => {
    mockAuto.setPaused.mockResolvedValueOnce(W({ paused: true, pauseReason: 'BY_PERSON' }));
    expect((await request(app).post(`${B}/workflows/w1/pause`)).body.workflow.pauseReason).toBe('BY_PERSON');
    expect(mockAuto.setPaused).toHaveBeenLastCalledWith('w1', 's1', true, 'BY_PERSON', null);
    expect(mockAudit).toHaveBeenLastCalledWith('s1', 'owner', 'automation_pause', 'w1', {});

    mockAuto.get.mockResolvedValue(W({ definition: { ...manual, steps: [send('zz')] } }));
    expect((await request(app).post(`${B}/workflows/w1/pause`).send({ paused: false })).body.error).toBe('CHANNEL_NOT_FOUND');

    mockAuto.get.mockResolvedValue(W({ definition: daily, triggerType: 'schedule' }));
    mockAuto.setPaused.mockResolvedValueOnce(null);
    expect((await request(app).post(`${B}/workflows/w1/pause`).send({ paused: false })).body).toEqual({ workflow: null });
    expect(mockAuto.setPaused).toHaveBeenLastCalledWith('w1', 's1', false, null, expect.any(Number));
    expect(mockAudit).toHaveBeenLastCalledWith('s1', 'owner', 'automation_resume', 'w1', {});
  });
});

describe('running by hand', () => {
  const RUN = { _id: 'run1', status: 'done', code: null, log: [], test: false, resumeAt: null };

  it('only a manual workflow that is not paused runs for real; any may be tested', async () => {
    mockAuto.get.mockResolvedValue(W({ triggerType: 'member.joined' }));
    expect((await request(app).post(`${B}/workflows/w1/run`)).body.error).toBe('NOT_MANUAL');
    mockAuto.get.mockResolvedValue(W({ paused: true }));
    expect((await request(app).post(`${B}/workflows/w1/run`)).body.error).toBe('PAUSED');
    mockStart.mockResolvedValue({ ...RUN, test: true });
    const res = await request(app).post(`${B}/workflows/w1/run`).send({ test: true, sample: { 'message.content': 'hi', 'member.name': 'Ada', other: 1 } });
    expect(res.body.run).toEqual({ id: 'run1', status: 'done', code: null, log: [], test: true, resumeAt: null });
    expect(mockStart.mock.calls[0]![0].trigger).toEqual(expect.objectContaining({ 'message.content': 'hi', 'member.name': 'Ada', 'member.id': 'owner', 'reaction.emoji': '' }));
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('a real run is recorded; a refusal and a failure are said', async () => {
    mockStart.mockResolvedValueOnce(RUN);
    expect((await request(app).post(`${B}/workflows/w1/run`).send({ sample: 'x' })).body.run.id).toBe('run1');
    expect(mockStart.mock.calls[0]![0].trigger['member.name']).toBe('Test member');
    expect(mockAudit).toHaveBeenCalledWith('s1', 'owner', 'automation_run', 'w1', { runId: 'run1' });
    mockStart.mockResolvedValueOnce({ refused: 'RATE_LIMITED' });
    expect((await request(app).post(`${B}/workflows/w1/run`)).body.error).toBe('RATE_LIMITED');
    mockStart.mockRejectedValueOnce(new Error('down'));
    expect((await request(app).post(`${B}/workflows/w1/run`)).body.error).toBe('AUTOMATION_UNAVAILABLE');
  });
});

describe('versions and runs', () => {
  it('exports a workflow and lists its versions', async () => {
    expect((await request(app).get(`${B}/workflows/w1/export`)).body).toEqual({ format: FORMAT, name: 'Greeter', definition: manual });
    mockAuto.versions.mockResolvedValue([{ version: 1 }]);
    expect((await request(app).get(`${B}/workflows/w1/versions`)).body.versions).toEqual([{ version: 1 }]);
  });

  it('restores an old version only as it can be today', async () => {
    mockAuto.version.mockResolvedValueOnce(null);
    expect((await request(app).post(`${B}/workflows/w1/restore`).send({ version: 9 })).body.error).toBe('VERSION_NOT_FOUND');
    mockAuto.version.mockResolvedValueOnce({ version: 1, name: 'Old', definition: { trigger: { type: 'nope' } } });
    expect((await request(app).post(`${B}/workflows/w1/restore`).send({ version: 1 })).body.error).toBe('TRIGGER_INVALID');
    mockAuto.version.mockResolvedValueOnce({ version: 1, name: 'Old', definition: { ...manual, steps: [role('gone')] } });
    expect((await request(app).post(`${B}/workflows/w1/restore`).send({ version: 1 })).body.error).toBe('ROLE_NOT_FOUND');
    for (const saved of [null, 'conflict']) {
      mockAuto.version.mockResolvedValueOnce({ version: 1, name: 'Old', definition: manual });
      mockAuto.save.mockResolvedValueOnce(saved);
      expect((await request(app).post(`${B}/workflows/w1/restore`)).body.error).toBe('VERSION_CONFLICT');
    }
    mockAuto.version.mockResolvedValueOnce({ version: 1, name: 'Old', definition: manual });
    mockAuto.save.mockResolvedValueOnce(W({ name: 'Old', version: 4 }));
    expect((await request(app).post(`${B}/workflows/w1/restore`).send({ version: 1 })).body.workflow.version).toBe(4);
    expect(mockAudit).toHaveBeenCalledWith('s1', 'owner', 'automation_restore', 'w1', { from: 1, version: 4 });
  });

  it('lists the runs and cancels one', async () => {
    mockAuto.runs.mockResolvedValue([{ _id: 'r1', version: 1, triggerType: 'manual', test: false, status: 'waiting', code: null, log: [], startedAt: 1, finishedAt: null, resumeAt: 9, state: {} }]);
    expect((await request(app).get(`${B}/workflows/w1/runs`)).body.runs).toEqual([{ id: 'r1', version: 1, trigger: 'manual', test: false, status: 'waiting', code: null, log: [], startedAt: 1, finishedAt: null, resumeAt: 9 }]);
    mockAuto.cancelRun.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await request(app).post(`${B}/workflows/w1/runs/r1/cancel`)).body.error).toBe('RUN_NOT_FOUND');
    expect((await request(app).post(`${B}/workflows/w1/runs/r1/cancel`)).body).toEqual({ ok: true });
    expect(mockAuto.cancelRun).toHaveBeenLastCalledWith('r1', 'w1');
  });
});
