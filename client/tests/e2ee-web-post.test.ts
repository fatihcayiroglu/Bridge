// The delivery routes as the web courier asks for them: paths, the device header, bodies, and refusals with codes.
import { describe, expect, it } from 'vitest';
import { serverPost } from '../js/core/e2ee/post.ts';
import { PostError } from '../js/core/e2ee/courier.ts';

function server(answers: Record<string, [number, unknown]>) {
  const asked: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = async (url: string, init: RequestInit = {}) => {
    asked.push({ url, init });
    const key = `${init.method} ${url}`;
    const [status, body] = answers[key] ?? [404, { code: 'NOT_FOUND' }];
    return new Response(body === undefined ? 'not json' : JSON.stringify(body), { status });
  };
  return { asked, fetcher };
}

describe('the delivery routes', () => {
  it('ask as the device, with the bodies the server takes', async () => {
    const { asked, fetcher } = server({
      'PUT /api/e2ee/devices/d%2F1': [200, { packages: 3 }],
      'GET /api/e2ee/invitations': [200, { invitations: [{ conversationId: 'a_b', position: 2, at: 1, bytes: 'AA==' }] }],
      'DELETE /api/e2ee/invitations/a_b': [200, { ok: true }],
      'GET /api/e2ee/conversations/a_b': [200, { state: null, participants: ['a', 'b'], devices: [] }],
      'POST /api/e2ee/conversations/a_b/packages': [200, { packages: [{ deviceId: 'x', package: 'KP' }] }],
      'GET /api/e2ee/conversations/a_b/log?after=4': [200, { lines: [], state: null }],
      'POST /api/e2ee/conversations/a_b/log': [200, { position: 5 }],
    });
    const post = serverPost('d/1', fetcher);
    expect(await post.register(['p'], 'last')).toBe(3);
    expect(await post.invitations()).toHaveLength(1);
    await post.invitationDone('a_b');
    expect((await post.conversation('a_b')).participants).toEqual(['a', 'b']);
    expect(await post.packages('a_b', ['x'])).toEqual([{ deviceId: 'x', package: 'KP' }]);
    expect(await post.log('a_b', 4)).toEqual({ lines: [], state: null });
    expect(await post.append('a_b', { group: 'g', epoch: 1, id: 'm', bytes: 'AA==', change: null })).toBe(5);
    for (const one of asked) expect((one.init.headers as Record<string, string>)['X-Bridge-Device']).toBe('d/1');
    expect(JSON.parse(String(asked[0]!.init.body))).toEqual({ packages: ['p'], lastResort: 'last' });
    expect(JSON.parse(String(asked[4]!.init.body))).toEqual({ devices: ['x'] });
    expect(asked[1]!.init.body).toBeUndefined();
  });

  it('throw the server’s refusal with its code, or without one when it gave none', async () => {
    const { fetcher } = server({
      'POST /api/e2ee/conversations/a_b/log': [409, { code: 'STALE', state: {} }],
      'GET /api/e2ee/invitations': [502, undefined],
      'GET /api/e2ee/conversations/a_b': [403, { code: 7 }],
    });
    const post = serverPost('d', fetcher);
    await expect(post.append('a_b', { group: 'g', epoch: 1, id: 'm', bytes: 'AA==', change: null })).rejects.toMatchObject({ status: 409, code: 'STALE' });
    const unread = await post.invitations().catch((e: unknown) => e);
    expect(unread).toBeInstanceOf(PostError);
    expect(unread).toMatchObject({ status: 502, code: null });
    await expect(post.conversation('a_b')).rejects.toMatchObject({ status: 403, code: null });
  });
});
