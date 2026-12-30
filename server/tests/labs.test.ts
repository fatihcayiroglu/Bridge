// server/tests/labs.test.ts — Bridge Labs (D10-24): channels, flags, dependencies, signed kill switches, rollback, and
// locked security-sensitive features.
process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.NODE_ENV = 'test';

import express from 'express';
import request from 'supertest';

type Sw = { id: string; killed: boolean; note: string; updatedBy: string | null; updatedAt: number; signature: string };
const stored = new Map<string, Sw>();
const history: Array<Sw & { _id: string; featureId: string; changedBy: string | null; changedAt: number }> = [];
const users = new Map<string, Record<string, unknown>>();
let unreadable = false;
const adminLog: unknown[] = [];
const staff = new Map<string, string[]>();

jest.mock('../db/repositories/LabsRepository', () => ({
  Labs: {
    switches: async () => { if (unreadable) throw new Error('down'); return [...stored.values()].map((s) => ({ ...s })); },
    history: async (id: string | null, limit: number) =>
      history.filter((h) => !id || h.featureId === id).sort((a, b) => b.changedAt - a.changedAt).slice(0, limit),
    set: async (row: Sw) => {
      stored.set(row.id, { ...row });
      history.push({ ...row, _id: `h${history.length}`, featureId: row.id, changedBy: row.updatedBy, changedAt: row.updatedAt });
    },
  },
}));
jest.mock('../db/repositories', () => ({
  Users: {
    findById: async (id: string) => users.get(id) ?? null,
    update: async (id: string, set: Record<string, unknown>) => { users.set(id, { ...(users.get(id) ?? {}), ...set }); },
  },
  Auth: { insertAdminLog: async (row: unknown) => { adminLog.push(row); } },
}));
jest.mock('../lib/adminAuthority', () => ({
  authorityOf: async (id: string) => (staff.has(id) ? { userId: id, owner: false, capabilities: new Set(staff.get(id)), roles: [] } : null),
}));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: any, res: any, next: () => void) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).json({ error: 'UNAUTHORIZED' });
    req.user = { id, username: id };
    next();
  },
}));
jest.mock('../middleware/rateLimit', () => ({ limits: { write: () => (_req: any, _res: any, next: () => void) => next() } }));

import { FEATURES, inOrder, validateCatalogue, type LabFeature } from '../lib/labs/catalogue';
import { evaluate, normalizeChoice, onForEverybody } from '../lib/labs/evaluate';
import { featureOn, forgetSwitches, killedFeatures, rollbackSwitch, setSwitch, signSwitch, signatureHolds } from '../lib/labs/switches';
import { labsRouter, adminLabsRouter } from '../routes/labs';

const told: unknown[] = [];
const app = express();
app.use(express.json());
app.set('io', {
  to: (room: string) => ({ emit: (event: string, data: unknown) => told.push([room, event, data]) }),
  emit: (event: string, data: unknown) => told.push(['all', event, data]),
});
app.use('/labs', labsRouter);
app.use('/admin', adminLabsRouter);
const as = (id: string) => ({ 'x-test-user': id });

beforeEach(() => {
  stored.clear(); history.length = 0; users.clear(); told.length = 0; adminLog.length = 0; staff.clear();
  unreadable = false; forgetSwitches();
  users.set('ada', { _id: 'ada' });
  staff.set('ops', ['infrastructure.read', 'labs.manage']);
  staff.set('auditor', ['infrastructure.read']);
  delete process.env.BRIDGE_E2EE_ENABLED;
});

const f = (id: string, channel: LabFeature['channel'], requires: string[] = [], extra: Partial<LabFeature> = {}): LabFeature =>
  ({ id, channel, where: 'client', requires, killable: true, ...extra });
const env = (killed: string[] = [], operator: string[] = []) => ({ killed: new Set(killed), operator: (n: string) => operator.includes(n) });

describe('catalogue (D10-24-05, -11)', () => {
  it('the real catalogue is valid, and every security-sensitive feature is a locked experiment', () => {
    expect(validateCatalogue(FEATURES)).toEqual([]);
    for (const x of FEATURES.filter((y) => y.securitySensitive)) {
      expect(x.channel).toBe('experimental');
      expect(x.operatorSwitch).toBeTruthy();
    }
  });

  it('finds unknown needs, circles, a stable feature that rests on an experiment, and duplicates', () => {
    expect(validateCatalogue([f('aa', 'stable', ['zz'])])).toEqual(['aa: needs unknown zz']);
    expect(validateCatalogue([f('aa', 'beta', ['bb']), f('bb', 'beta', ['aa'])]).some((p) => p.startsWith('circle'))).toBe(true);
    expect(validateCatalogue([f('aa', 'stable', ['bb']), f('bb', 'experimental')])).toEqual(['aa: needs the less settled bb']);
    expect(validateCatalogue([f('aa', 'stable'), f('aa', 'stable')])).toContain('aa: listed twice');
    expect(validateCatalogue([f('aa', 'beta', [], { securitySensitive: true })])).toHaveLength(1);
    expect(validateCatalogue([f('aa', 'experimental', ['bb']), f('bb', 'experimental', [], { securitySensitive: true, operatorSwitch: 'X' })]))
      .toEqual(['aa: rests on the security-sensitive bb']);
    expect(validateCatalogue([f('A!', 'stable')])).toEqual(['A!: bad id']);
    expect(inOrder([f('aa', 'beta', ['bb']), f('bb', 'beta')]).map((x) => x.id)).toEqual(['bb', 'aa']);
  });
});

describe('evaluation (D10-24-01…05)', () => {
  const list = [f('st', 'stable'), f('be', 'beta'), f('ex', 'experimental'), f('dep', 'beta', ['st']),
    f('lock', 'experimental', [], { securitySensitive: true, operatorSwitch: 'LOCK_ON' }), f('op', 'beta', [], { operatorSwitch: 'OP_ON' })];

  it('stable is on for everybody; beta only on the beta channel and up; an experiment only when chosen there', () => {
    const stable = evaluate({ channel: 'stable', optIns: ['ex'], optOuts: [] }, env(), list);
    expect(stable.st).toEqual({ on: true, reason: 'on' });
    expect(stable.be).toEqual({ on: false, reason: 'channel' });
    expect(stable.ex).toEqual({ on: false, reason: 'channel' });
    const beta = evaluate({ channel: 'beta', optIns: [], optOuts: ['dep'] }, env(), list);
    expect(beta.be.on).toBe(true);
    expect(beta.dep).toEqual({ on: false, reason: 'left_out' });
    const ex = evaluate({ channel: 'experimental', optIns: [], optOuts: [] }, env(), list);
    expect(ex.ex).toEqual({ on: false, reason: 'not_chosen' });
    expect(evaluate({ channel: 'experimental', optIns: ['ex'], optOuts: [] }, env(), list).ex.on).toBe(true);
  });

  it('a switch, an operator setting or something needed that is off turns a feature off', () => {
    const beta = { channel: 'beta' as const, optIns: [], optOuts: [] };
    expect(evaluate(beta, env(['st']), list).dep).toEqual({ on: false, reason: 'dependency', blockedBy: 'st' });
    expect(evaluate(beta, env(['st']), list).st).toEqual({ on: false, reason: 'killed' });
    expect(evaluate(beta, env(), list).op).toEqual({ on: false, reason: 'operator' });
    expect(evaluate(beta, env([], ['OP_ON']), list).op.on).toBe(true);
    expect(onForEverybody('st', env(), list)).toBe(true);
    expect(onForEverybody('st', env(['st']), list)).toBe(false);
    expect(onForEverybody('nope', env(), list)).toBe(false);
  });

  it('a security-sensitive feature is never on from Labs, even chosen, with its operator setting on (D10-24-11)', () => {
    const state = evaluate({ channel: 'experimental', optIns: ['lock'], optOuts: [] }, env([], ['LOCK_ON']), list).lock;
    expect(state).toEqual({ on: false, reason: 'locked' });
  });

  it('reads a stored choice as far as it can', () => {
    expect(normalizeChoice(null)).toEqual({ channel: 'stable', optIns: [], optOuts: [] });
    expect(normalizeChoice({ channel: 'beta', optIns: ['spaces', 'spaces', 'nope', 3], optOuts: 'x' }))
      .toEqual({ channel: 'beta', optIns: ['spaces'], optOuts: [] });
    expect(normalizeChoice({ channel: 'alpha' }).channel).toBe('stable');
  });
});

describe('switches (D10-24-07, -08, -09)', () => {
  it('are signed; a row whose signature does not hold is read as off', async () => {
    const row = await setSwitch('spaces', false, 'fine', 'ops', 1000);
    expect(signatureHolds(row)).toBe(true);
    expect(await featureOn('spaces')).toBe(true);
    stored.set('spaces', { ...row, killed: false, note: 'changed by hand' });
    forgetSwitches();
    expect(signatureHolds(stored.get('spaces')!)).toBe(false);
    expect(await featureOn('spaces')).toBe(false);
    expect(await featureOn('space-workflows')).toBe(false);
    expect(signSwitch(row)).not.toBe(signSwitch({ ...row, killed: true }));
    stored.set('spaces', { ...row, signature: 'short' });
    forgetSwitches();
    expect((await killedFeatures()).has('spaces')).toBe(true);
  });

  it('a kill is read within the cache time, and an unreadable store keeps what was read last', async () => {
    await setSwitch('automation', true, 'incident', 'ops', 1000);
    expect(await featureOn('automation')).toBe(false);
    unreadable = true;
    expect((await killedFeatures(Date.now() + 60_000)).has('automation')).toBe(true);
    forgetSwitches();
    expect((await killedFeatures()).size).toBe(0);
  });

  it('rolls back to the state before the last change, and to on with only one change', async () => {
    await expect(rollbackSwitch('spaces', 'ops')).rejects.toMatchObject({ code: 'NOTHING_TO_ROLL_BACK' });
    await setSwitch('spaces', true, 'one', 'ops', 1000);
    expect((await rollbackSwitch('spaces', 'ops', 2000)).killed).toBe(false);
    await setSwitch('spaces', true, 'two', 'ops', 3000);
    await setSwitch('spaces', false, 'three', 'ops', 4000);
    expect((await rollbackSwitch('spaces', 'ops', 5000)).killed).toBe(true);
    await expect(setSwitch('nope', true, '', 'ops')).rejects.toMatchObject({ code: 'UNKNOWN_FEATURE' });
  });
});

describe('routes', () => {
  it('a person sees every feature with whether it is on and why', async () => {
    const res = await request(app).get('/labs').set(as('ada'));
    expect(res.status).toBe(200);
    expect(res.body.channel).toBe('stable');
    expect(res.body.features.find((x: any) => x.id === 'spaces')).toMatchObject({ on: true, reason: 'on', channel: 'stable' });
    expect(res.body.features.find((x: any) => x.id === 'e2ee-messages')).toMatchObject({ on: false, reason: 'operator', securitySensitive: true });
    expect((await request(app).get('/labs')).status).toBe(401);
  });

  it('takes a channel; the experimental one and each experiment only with the warning accepted; never a locked one', async () => {
    expect((await request(app).put('/labs/choice').set(as('ada')).send({ channel: 'alpha' })).body.error).toBe('UNKNOWN_CHANNEL');
    expect((await request(app).put('/labs/choice').set(as('ada')).send({ channel: 'beta', optIns: ['nope'] })).body.error).toBe('UNKNOWN_FEATURE');
    expect((await request(app).put('/labs/choice').set(as('ada')).send({ channel: 'beta', optIns: 'x' })).status).toBe(400);
    expect((await request(app).put('/labs/choice').set(as('ada')).send({ channel: 'experimental' })).body.error).toBe('WARNING_NOT_ACKNOWLEDGED');
    const ok = await request(app).put('/labs/choice').set(as('ada')).send({ channel: 'experimental', acknowledged: true });
    expect(ok.status).toBe(200);
    expect(users.get('ada')!.labs).toEqual({ channel: 'experimental', optIns: [], optOuts: [] });
    expect(told).toContainEqual(['user:ada', 'labs:changed', { scope: 'own' }]);
    // Staying on the channel needs no new warning.
    expect((await request(app).put('/labs/choice').set(as('ada')).send({ channel: 'experimental', optOuts: ['spaces'] })).status).toBe(200);
    const locked = await request(app).put('/labs/choice').set(as('ada')).send({ channel: 'experimental', optIns: ['e2ee-messages'], acknowledged: true });
    expect(locked.status).toBe(409);
    expect(locked.body.error).toBe('LOCKED');
  });

  it('only staff with labs.manage switch a feature, it is logged and everybody hears of it', async () => {
    expect((await request(app).put('/admin/labs/spaces').set(as('ada')).send({ killed: true })).status).toBe(403);
    expect((await request(app).put('/admin/labs/spaces').set(as('auditor')).send({ killed: true })).status).toBe(403);
    expect((await request(app).put('/admin/labs/spaces').set(as('ops')).send({})).body.error).toBe('KILLED_REQUIRED');
    expect((await request(app).put('/admin/labs/nope').set(as('ops')).send({ killed: true })).body.error).toBe('UNKNOWN_FEATURE');
    const res = await request(app).put('/admin/labs/spaces').set(as('ops')).send({ killed: true, note: ' incident 12 ' });
    expect(res.body).toMatchObject({ id: 'spaces', killed: true, note: 'incident 12' });
    expect(adminLog).toEqual([expect.objectContaining({ adminId: 'ops', action: 'labs_kill', target: 'spaces' })]);
    expect(told).toContainEqual(['all', 'labs:changed', { scope: 'all', featureId: 'spaces' }]);
    const person = await request(app).get('/labs').set(as('ada'));
    expect(person.body.features.find((x: any) => x.id === 'space-workflows')).toMatchObject({ on: false, reason: 'dependency', blockedBy: 'spaces' });

    const list = await request(app).get('/admin/labs').set(as('auditor'));
    expect(list.body.features.find((x: any) => x.id === 'spaces')).toMatchObject({ killed: true, signatureHolds: true, note: 'incident 12' });
    expect(list.body.features.find((x: any) => x.id === 'e2ee-messages')).toMatchObject({ securitySensitive: true, operatorOn: false });
    expect(list.body.history).toHaveLength(1);
    expect(list.body.history[0]).not.toHaveProperty('changedBy');

    expect((await request(app).post('/admin/labs/spaces/rollback').set(as('ops'))).body.killed).toBe(false);
    expect((await request(app).post('/admin/labs/automation/rollback').set(as('ops'))).status).toBe(404);
    expect((await request(app).post('/admin/labs/spaces/rollback').set(as('auditor'))).status).toBe(403);
  });

  it('says so when the store cannot be read', async () => {
    unreadable = true;
    expect((await request(app).get('/admin/labs').set(as('ops'))).status).toBe(503);
  });
});
