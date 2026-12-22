import {
  DesktopCoreSessions, desktopCoreAccountKey, desktopCoreOriginKey, type DesktopCoreAccount,
} from '../bridge-core/desktopSessions';

const origin = 'https://bridge.example.test';
const otherOrigin = 'https://community.example.test';
const path = (route: string): string => `${origin}${route}`;
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

function token(id: string, signature = 'first'): string {
  return `Bearer header.${Buffer.from(JSON.stringify({ id })).toString('base64url')}.${signature}`;
}

function setup() {
  const events: string[] = [];
  const verify = jest.fn(async (_origin: string, _authorization: string, _signal: AbortSignal) => 'alice' as string | null);
  const report = jest.fn();
  const create = jest.fn((account: DesktopCoreAccount) => ({
    request: jest.fn(async (operation: string) => {
      events.push(`${account.accountId}:${operation}`);
      return operation === 'session.status' ? { userId: desktopCoreAccountKey(account) } : null;
    }),
    close: jest.fn(async () => { events.push(`${account.accountId}:close`); }),
  }));
  const sessions = new DesktopCoreSessions({ verify, report, create });
  return { sessions, verify, create, report, events };
}

function read(sessions: DesktopCoreSessions, auth = token('alice'), url = path('/api/me'), appOrigin = origin): void {
  sessions.observeTrustedRequest(appOrigin, { id: 1, url, method: 'GET', requestHeaders: { Authorization: auth } });
}

function eraseRequest(sessions: DesktopCoreSessions, id: number, auth = token('alice')): void {
  sessions.observeTrustedRequest(origin, {
    id, url: path('/api/account'), method: 'DELETE', requestHeaders: { Authorization: auth },
  });
}

function reply(sessions: DesktopCoreSessions, id: number, statusCode = 200, fromCache = false): void {
  sessions.finishRequest({ id, url: path('/api/account'), method: 'DELETE', statusCode, fromCache });
}

test('requires independent authority for the same origin and JWT account', async () => {
  const { sessions, verify, create } = setup();
  read(sessions, token('alice'), `${otherOrigin}/api/me`);
  read(sessions, token('alice'), path('/api/unrelated'));
  read(sessions, 'Bearer token');
  expect(verify).not.toHaveBeenCalled();
  verify.mockResolvedValueOnce('wrong');
  read(sessions);
  await flush();
  expect(create).not.toHaveBeenCalled();
  read(sessions);
  read(sessions);
  await flush();
  expect(verify).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledWith({ origin, accountId: 'alice' });
  expect(create).toHaveBeenCalledTimes(1);
  await sessions.stop();
});

test('isolates identical account identifiers and databases across server origins', () => {
  expect(desktopCoreAccountKey({ origin, accountId: 'alice' })).not.toBe(desktopCoreAccountKey({ origin: otherOrigin, accountId: 'alice' }));
  expect(desktopCoreOriginKey(origin)).not.toBe(desktopCoreOriginKey(otherOrigin));
});

test('uses one sidecar for an account and fences pending verification on logout', async () => {
  const { sessions, verify, create, events } = setup();
  read(sessions);
  await flush();
  read(sessions, token('alice', 'refresh'));
  await flush();
  expect(create).toHaveBeenCalledTimes(1);
  verify.mockResolvedValueOnce(null);
  read(sessions, token('unverified'));
  await flush();
  expect(events).toEqual(['alice:session.status']);
  let late: (id: string) => void = () => {};
  verify.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  read(sessions, token('bob'));
  sessions.observeTrustedRequest(origin, {
    id: 2, url: path('/api/refresh/logout'), method: 'POST', requestHeaders: {},
  });
  late('bob');
  read(sessions, token('bob'));
  await flush();
  expect(verify.mock.calls[verify.mock.calls.length - 1][2].aborted).toBe(true);
  expect(events).toEqual(['alice:session.status', 'alice:close']);
  expect(create).toHaveBeenCalledTimes(1);
});

test('erases only a verified account with its own successful uncached response', async () => {
  const { sessions, events } = setup();
  read(sessions);
  await flush();
  eraseRequest(sessions, 2, token('other'));
  reply(sessions, 2);
  eraseRequest(sessions, 3);
  reply(sessions, 3, 403);
  eraseRequest(sessions, 7);
  reply(sessions, 7, 202);
  eraseRequest(sessions, 4);
  reply(sessions, 4, 200, true);
  eraseRequest(sessions, 5);
  sessions.discardRequest(5);
  reply(sessions, 5);
  await flush();
  expect(events).toEqual(['alice:session.status']);

  eraseRequest(sessions, 6, token('alice', 'just-refreshed'));
  reply(sessions, 6);
  reply(sessions, 6);
  await flush();
  expect(events).toEqual(['alice:session.status', 'alice:session.erase', 'alice:close']);
});

test('does not send a late deletion to the replacement account', async () => {
  const { sessions, verify, events } = setup();
  read(sessions);
  await flush();
  eraseRequest(sessions, 2);
  verify.mockResolvedValueOnce('bob');
  read(sessions, token('bob'));
  await flush();
  reply(sessions, 2);
  await flush();
  expect(events).toEqual([
    'alice:session.status', 'alice:close', 'bob:session.status', 'bob:close',
    'alice:session.erase', 'alice:close',
  ]);
});

test('shutdown cancels a pending proof and never starts its child', async () => {
  const { sessions, verify, create } = setup();
  let late: (id: string) => void = () => {};
  verify.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  read(sessions);
  expect(sessions.hasWork).toBe(true);
  await sessions.stop();
  late('alice');
  await flush();
  expect(verify.mock.calls[0][2].aborted).toBe(true);
  expect(create).not.toHaveBeenCalled();
  expect(sessions.hasWork).toBe(false);
});
