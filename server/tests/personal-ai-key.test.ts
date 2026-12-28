// A person's own AI key (D10-13-03): when it may be kept, how it is sealed and bound, what is sent to which fixed
// address, which AI answers a person's own request, and the account routes (step-up `ai.key` to keep one).
const HEX = 'ab'.repeat(32);
process.env.AP_ENCRYPTION_KEY = HEX;
process.env.BRIDGE_AI_PERSONAL_KEYS = '1';
delete process.env.AI_PROVIDER;

const mockRows = new Map<string, { provider: string; model: string; sealed: string; lastFour: string; createdAt: number }>();
jest.mock('../db/repositories/PersonalAiKeyRepository', () => ({
  PersonalAiKeys: {
    describe: async (id: string) => { const r = mockRows.get(id); return r ? { provider: r.provider, model: r.model, lastFour: r.lastFour, createdAt: r.createdAt } : null; },
    sealedFor: async (id: string) => { if (id === 'broken') throw new Error('db down'); const r = mockRows.get(id); return r ? { provider: r.provider, model: r.model, sealed: r.sealed } : null; },
    keep: async (id: string, k: { provider: string; model: string; sealed: string; lastFour: string }) => { mockRows.set(id, { ...k, createdAt: 5 }); },
    remove: async (id: string) => mockRows.delete(id),
  },
}));
const mockFetch = jest.fn();
jest.mock('../lib/fetch', () => ({ fetchT: (...a: unknown[]) => mockFetch(...a) }));
const mockSteps: string[] = [];
jest.mock('../lib/stepUp', () => ({
  requireStepUp: (action: string) => (_req: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }, next: () => void) => {
    mockSteps.push(action);
    if (process.env.TEST_NO_PROOF === '1') return res.status(403).json({ error: 'STEP_UP_REQUIRED', action });
    next();
  },
}));
jest.mock('../middleware/auth', () => ({
  authMiddleware: (req: { headers: Record<string, string>; user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: req.headers['x-test-user'] ?? 'me' }; next(); },
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: new Proxy({}, { get: () => () => (_req: unknown, _res: unknown, next: () => void) => next() }),
}));

import express from 'express';
import request from 'supertest';
import {
  PERSONAL_PROVIDERS, PersonalKeyError, isPersonalProvider, keyOf, lastFour, modelOf, openPersonalKey, personalAnswer,
  personalKeysAllowed, personalRequest, sealPersonalKey,
} from '../lib/personalAiKey';
import { aiFor, callWithPersonalKey } from '../lib/aiForPerson';
import accountAiKeyRouter from '../routes/accountAiKey';

const KEY = 'sk-test-0123456789abcdefWXYZ';
const env = (over: Record<string, string | undefined> = {}) => ({ AP_ENCRYPTION_KEY: HEX, BRIDGE_AI_PERSONAL_KEYS: '1', ...over }) as NodeJS.ProcessEnv;

beforeEach(() => { mockRows.clear(); mockFetch.mockReset(); mockSteps.length = 0; delete process.env.TEST_NO_PROOF; });

describe('when a key may be kept', () => {
  test('only with the operator\'s switch, AI not turned off and a sealing key', () => {
    expect(personalKeysAllowed(env())).toBe(true);
    expect(personalKeysAllowed(env({ BRIDGE_AI_PERSONAL_KEYS: undefined }))).toBe(false);
    expect(personalKeysAllowed(env({ BRIDGE_AI_PERSONAL_KEYS: 'true' }))).toBe(false);
    for (const off of ['none', 'off', 'rules', 'unknown-provider']) expect(personalKeysAllowed(env({ AI_PROVIDER: off }))).toBe(false);
    expect(personalKeysAllowed(env({ AI_PROVIDER: 'groq' }))).toBe(true);
    expect(personalKeysAllowed(env({ AP_ENCRYPTION_KEY: 'short' }))).toBe(false);
  });

  test('keys, models and providers are read strictly', () => {
    expect(keyOf(`  ${KEY} `)).toBe(KEY);
    for (const bad of ['short', 'x'.repeat(301), 'sk-has a space 0123456789', 'sk-ünïcode-0123456789abc', 5]) expect(() => keyOf(bad)).toThrow(PersonalKeyError);
    expect(modelOf('openai', undefined)).toBe('gpt-4o-mini');
    expect(modelOf('gemini', '')).toBe('gemini-1.5-flash');
    expect(modelOf('openrouter', 'anthropic/claude-3.5-sonnet:beta')).toBe('anthropic/claude-3.5-sonnet:beta');
    for (const bad of ['../x', 'a b', '-x', 'x'.repeat(81), 3]) expect(() => modelOf('openai', bad)).toThrow(PersonalKeyError);
    expect(isPersonalProvider('groq')).toBe(true);
    expect(isPersonalProvider('constructor')).toBe(false);
    expect(lastFour(KEY)).toBe('WXYZ');
  });
});

describe('sealing', () => {
  test('a sealed key opens only for the same person, provider and sealing key', () => {
    const sealed = sealPersonalKey(KEY, 'u1', 'openai', env());
    expect(sealed.startsWith('v1:')).toBe(true);
    expect(sealed).not.toContain(KEY);
    expect(sealPersonalKey(KEY, 'u1', 'openai', env())).not.toBe(sealed);
    expect(openPersonalKey(sealed, 'u1', 'openai', env())).toBe(KEY);
    expect(openPersonalKey(sealed, 'u2', 'openai', env())).toBeNull();
    expect(openPersonalKey(sealed, 'u1', 'groq', env())).toBeNull();
    expect(openPersonalKey(sealed, 'u1', 'openai', env({ AP_ENCRYPTION_KEY: 'cd'.repeat(32) }))).toBeNull();
    expect(openPersonalKey(sealed, 'u1', 'openai', env({ AP_ENCRYPTION_KEY: undefined }))).toBeNull();
    expect(openPersonalKey(KEY, 'u1', 'openai', env())).toBeNull();
    expect(openPersonalKey('v1:garbage', 'u1', 'openai', env())).toBeNull();
    expect(openPersonalKey(null, 'u1', 'openai', env())).toBeNull();
    expect(() => sealPersonalKey(KEY, 'u1', 'openai', env({ AP_ENCRYPTION_KEY: '' }))).toThrow(PersonalKeyError);
  });
});

describe('what is sent', () => {
  test('to the fixed address of each provider, the key in a header and never in the address', () => {
    for (const provider of Object.keys(PERSONAL_PROVIDERS) as Array<keyof typeof PERSONAL_PROVIDERS>) {
      const req = personalRequest({ provider, model: modelOf(provider, undefined), key: KEY }, 'sys', 'hello', 50);
      expect(req.url.startsWith('https://')).toBe(true);
      expect(req.url).not.toContain(KEY);
      expect(JSON.stringify(req.headers)).toContain(KEY);
      expect(req.body).not.toContain(KEY);
    }
    const gemini = personalRequest({ provider: 'gemini', model: 'gemini-1.5-pro', key: KEY }, 'sys', 'hello', 50);
    expect(gemini.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-pro:generateContent');
    expect(gemini.headers['x-goog-api-key']).toBe(KEY);
    const openai = personalRequest({ provider: 'openai', model: 'gpt-4o-mini', key: KEY }, 'sys', 'hello', 50);
    expect(JSON.parse(openai.body)).toMatchObject({ model: 'gpt-4o-mini', max_tokens: 50, messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hello' }] });
    expect(personalAnswer('openai', { choices: [{ message: { content: ' hi ' } }] })).toBe('hi');
    expect(personalAnswer('gemini', { candidates: [{ content: { parts: [{ text: ' yo ' }] } }] })).toBe('yo');
    expect(personalAnswer('groq', null)).toBe('');
  });
});

describe('which AI answers a person', () => {
  const keep = (id: string, provider = 'groq') => mockRows.set(id, { provider, model: 'm1', sealed: sealPersonalKey(KEY, id, provider as 'groq'), lastFour: 'WXYZ', createdAt: 1 });

  test('their own key when they keep one; the installation otherwise, and when the key cannot be read or opened', async () => {
    keep('me');
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'answer' } }] }) });
    const mine = await aiFor('me');
    expect(mine).toMatchObject({ enabled: true, personal: true, provider: 'groq' });
    expect(await mine.call('sys', 'question', 10)).toBe('answer');
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect((init as { headers: Record<string, string> }).headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse((init as { body: string }).body).model).toBe('m1');

    expect((await aiFor('someone-else')).personal).toBe(false);
    expect((await aiFor('broken')).personal).toBe(false);
    mockRows.set('stolen', { ...mockRows.get('me')! });
    expect((await aiFor('stolen')).personal).toBe(false);
    mockRows.set('odd', { provider: 'nope', model: 'm', sealed: 'v1:x', lastFour: 'abcd', createdAt: 1 });
    expect((await aiFor('odd')).personal).toBe(false);
    process.env.BRIDGE_AI_PERSONAL_KEYS = '0';
    try { expect((await aiFor('me')).personal).toBe(false); } finally { process.env.BRIDGE_AI_PERSONAL_KEYS = '1'; }
  });

  test('a refused key is an error with the provider and status only', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
    await expect(callWithPersonalKey({ provider: 'openai', model: 'gpt-4o-mini', key: KEY }, 's', 'u')).rejects.toThrow('personal openai 401');
  });
});

describe('/api/account/ai-key', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/account/ai-key', accountAiKeyRouter);

  test('describes the key without ever giving it back, and keeping one needs a fresh proof', async () => {
    expect((await request(app).get('/api/account/ai-key').expect(200)).body).toMatchObject({ allowed: true, key: null });
    process.env.TEST_NO_PROOF = '1';
    await request(app).put('/api/account/ai-key').send({ provider: 'openai', key: KEY }).expect(403);
    expect(mockRows.size).toBe(0);
    delete process.env.TEST_NO_PROOF;
    const kept = await request(app).put('/api/account/ai-key').send({ provider: 'openai', key: KEY, model: 'gpt-4o' }).expect(200);
    expect(mockSteps).toEqual(['ai.key', 'ai.key']);
    expect(kept.body.key).toEqual({ provider: 'openai', model: 'gpt-4o', lastFour: 'WXYZ', createdAt: 5 });
    expect(JSON.stringify(kept.body)).not.toContain(KEY);
    expect(openPersonalKey(mockRows.get('me')!.sealed, 'me', 'openai')).toBe(KEY);
    const read = await request(app).get('/api/account/ai-key').expect(200);
    expect(JSON.stringify(read.body)).not.toContain(KEY);
    expect(read.body.providers.map((p: { id: string }) => p.id)).toEqual(['openai', 'groq', 'openrouter', 'gemini']);
    expect(read.headers['cache-control']).toBe('private, no-store');
  });

  test('refuses what cannot be a key, and anything when the installation does not allow keys', async () => {
    expect((await request(app).put('/api/account/ai-key').send({ provider: 'mine', key: KEY }).expect(400)).body.code).toBe('INVALID_PROVIDER');
    expect((await request(app).put('/api/account/ai-key').send({ provider: 'groq', key: 'short' }).expect(400)).body.code).toBe('INVALID_KEY');
    expect((await request(app).put('/api/account/ai-key').send({ provider: 'groq', key: KEY, model: '../x' }).expect(400)).body.code).toBe('INVALID_MODEL');
    process.env.BRIDGE_AI_PERSONAL_KEYS = '0';
    try {
      expect((await request(app).put('/api/account/ai-key').send({ provider: 'groq', key: KEY }).expect(403)).body.code).toBe('PERSONAL_KEYS_OFF');
      expect((await request(app).get('/api/account/ai-key').expect(200)).body.allowed).toBe(false);
    } finally { process.env.BRIDGE_AI_PERSONAL_KEYS = '1'; }
    expect(mockRows.size).toBe(0);
  });

  test('forgetting needs no proof and always works', async () => {
    mockRows.set('me', { provider: 'groq', model: 'm', sealed: 'v1:x', lastFour: 'abcd', createdAt: 1 });
    expect((await request(app).delete('/api/account/ai-key').expect(200)).body.key).toBeNull();
    expect(mockRows.size).toBe(0);
    expect(mockSteps).toEqual([]);
  });
});
