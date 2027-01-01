/**
 * bot-sdk/tests/api.test.ts — D10-40-03: the client for the whole API.
 *
 * The operations come from docs/api/openapi.yaml; the file made from it must be current. The HTTP is checked against
 * a fetch of the test's own; api.live.ts makes the same calls against a real server.
 */
import { execFileSync } from 'child_process';
import path from 'path';
import { BridgeApi, BridgeCallError, OPERATIONS, API_VERSION, pathOf } from '../src';

type Seen = { url: string; method: string; headers: Record<string, string>; body?: string };

function fakeFetch(answers: Array<{ status: number; body?: unknown }>) {
  const seen: Seen[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    seen.push({ url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body: init.body as string | undefined });
    const next = answers.shift() ?? { status: 500, body: { error: 'no answer left' } };
    const text = next.body === undefined ? '' : typeof next.body === 'string' ? next.body : JSON.stringify(next.body);
    return new Response(next.status === 204 ? null : text, { status: next.status, headers: { 'Content-Type': 'application/json' } });
  };
  return { fetch, seen };
}

describe('the operations', () => {
  it('are made from docs/api/openapi.yaml, and the file is current', () => {
    const root = path.resolve(__dirname, '../..');
    const out = execFileSync(process.execPath, [path.join(root, 'scripts/generate-api-sdk.mjs'), '--check'], { cwd: root, encoding: 'utf8' });
    expect(out).toContain('current');
  });

  it('name every operation of the description with its method and path', () => {
    expect(Object.keys(OPERATIONS).length).toBeGreaterThan(600);
    expect(OPERATIONS.login).toEqual({ method: 'POST', path: '/login', query: [], body: 'json' });
    expect(OPERATIONS.listMyServers.method).toBe('GET');
    expect(API_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('put path parameters in, encoded, and refuse a missing one', () => {
    expect(pathOf('getServersServerIdAuditLog', { serverId: 'a/b c' })).toBe('/servers/a%2Fb%20c/audit-log');
    expect(() => pathOf('getServersServerIdAuditLog', {})).toThrow(/serverId/);
  });
});

describe('BridgeApi', () => {
  it('signs in, keeps the token, and sends changes with the CSRF token it fetched once', async () => {
    const { fetch, seen } = fakeFetch([
      { status: 200, body: { token: 'T1', user: { _id: 'u1', username: 'ada' } } },
      { status: 200, body: { token: 'C1' } },
      { status: 201, body: { _id: 's1', name: 'Ada' } },
      { status: 201, body: { _id: 's2', name: 'Ben' } },
    ]);
    const api = new BridgeApi({ baseUrl: 'https://bridge.example/', fetch });
    const who = await api.signIn('ada', 'pw');
    expect(who.user?.username).toBe('ada');
    expect(api.token).toBe('T1');
    await api.call('createServer', { body: { name: 'Ada' } });
    await api.call('createServer', { body: { name: 'Ben' } });
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'POST https://bridge.example/api/v1/login',
      'GET https://bridge.example/api/v1/csrf-token',
      'POST https://bridge.example/api/v1/servers',
      'POST https://bridge.example/api/v1/servers',
    ]);
    expect(JSON.parse(seen[0].body!)).toEqual({ username: 'ada', password: 'pw' });
    expect(seen[2].headers).toMatchObject({ Authorization: 'Bearer T1', 'X-CSRF-Token': 'C1', 'Content-Type': 'application/json' });
    expect(seen[0].headers.Authorization).toBeUndefined();
  });

  it('fetches a stale CSRF token again, once', async () => {
    const { fetch, seen } = fakeFetch([
      { status: 200, body: { token: 'C1' } },
      { status: 403, body: { error: 'invalid csrf token', code: 'EBADCSRFTOKEN' } },
      { status: 200, body: { csrfToken: 'C2' } },
      { status: 200, body: { ok: true } },
    ]);
    const api = new BridgeApi({ baseUrl: 'https://bridge.example', token: 'T', fetch });
    await expect(api.call('patchMe', { body: { bio: 'hi' } })).resolves.toEqual({ ok: true });
    expect(seen[3].headers['X-CSRF-Token']).toBe('C2');
  });

  it('sends the query, and a bot its own token without CSRF', async () => {
    const { fetch, seen } = fakeFetch([{ status: 200, body: [] }, { status: 204 }]);
    const api = new BridgeApi({ baseUrl: 'https://bridge.example', token: 'Bot brg_bot_x', fetch });
    await api.call('getServersServerIdAuditLog', { params: { serverId: 's1' }, query: { limit: 5, action: undefined } });
    expect(seen[0].url).toBe('https://bridge.example/api/v1/servers/s1/audit-log?limit=5');
    expect(seen[0].headers.Authorization).toBe('Bot brg_bot_x');
    await expect(api.call('patchMe', { body: { bio: 'x' } })).resolves.toBeUndefined();
    expect(seen[1].headers['X-CSRF-Token']).toBeUndefined();
  });

  it('answers a refusal with its status and code, and does not retry it', async () => {
    const { fetch, seen } = fakeFetch([{ status: 409, body: { error: 'taken', code: 'NAME_TAKEN' } }]);
    const api = new BridgeApi({ baseUrl: 'http://127.0.0.1:3000', fetch });
    const refused = await api.call('login', { body: { username: 'a', password: 'b' } }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(BridgeCallError);
    expect(refused).toMatchObject({ status: 409, code: 'NAME_TAKEN', operation: 'login' });
    expect(seen).toHaveLength(1);
  });

  it('refuses an address that is not http(s)', () => {
    expect(() => new BridgeApi({ baseUrl: 'ftp://x', fetch: async () => new Response('') })).toThrow(/http/);
  });
});
