// What is asked, what is not told, and what happens when nobody answers.
import { createHash } from 'node:crypto';

const ask = jest.fn();
const warn = jest.fn();
jest.mock('../lib/outboundBreaker', () => ({ guardedFetch: (...a: unknown[]) => ask(...a) }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { warn: (...a: unknown[]) => warn(...a), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
import { isLeaked, rangeUrl } from '../lib/leakedPassword';

const PASSWORD = 'correct horse battery';
const DIGEST = createHash('sha1').update(PASSWORD).digest('hex').toUpperCase();
const answer = (text: string, status = 200, headers: Record<string, string> = {}) => new Response(text, { status, headers });

beforeEach(() => { ask.mockReset(); warn.mockReset(); process.env.LEAKED_PASSWORD_RANGE_URL = 'https://list.example/range'; });
afterAll(() => { delete process.env.LEAKED_PASSWORD_RANGE_URL; });

test('only five signs of the digest leave the server', async () => {
  ask.mockResolvedValue(answer(`${'0'.repeat(35)}:3\r\n${DIGEST.slice(5)}:17\r\n`));
  expect(await isLeaked(PASSWORD)).toBe(true);
  const sent = JSON.stringify([String(ask.mock.calls[0]![1]), ask.mock.calls[0]![2]]);
  expect(String(ask.mock.calls[0]![1])).toBe(`https://list.example/range/${DIGEST.slice(0, 5)}`);
  expect(sent).not.toContain(DIGEST.slice(0, 6));
  expect(sent).not.toContain(PASSWORD);
  expect(ask.mock.calls[0]![2]).toMatchObject({ headers: { 'Add-Padding': 'true' }, redirect: 'error' });
});

test('padding and other endings are no leak', async () => {
  ask.mockResolvedValue(answer(`${DIGEST.slice(5)}:0\r\n${'F'.repeat(35)}:9`));
  expect(await isLeaked(PASSWORD)).toBe(false);
});

test.each([
  ['the list is down', () => Promise.reject(new Error(`connect ${DIGEST}`))],
  ['it refuses', () => Promise.resolve(answer('', 503))],
  ['it says far too much', () => Promise.resolve(answer('x', 200, { 'content-length': '99999999' }))],
])('nobody is held when %s, and the log keeps the secret', async (_name, how) => {
  ask.mockImplementation(how);
  expect(await isLeaked(PASSWORD)).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
  const said = JSON.stringify(warn.mock.calls);
  expect(said).not.toContain(DIGEST.slice(0, 5));
  expect(said).not.toContain(PASSWORD);
});

test('off unless a plain https address is named', async () => {
  for (const url of [undefined, '', 'http://list.example/', 'https://a:b@list.example/', 'https://list.example/?q=', 'nonsense']) {
    expect(rangeUrl({ LEAKED_PASSWORD_RANGE_URL: url } as NodeJS.ProcessEnv)).toBeNull();
  }
  delete process.env.LEAKED_PASSWORD_RANGE_URL;
  expect(await isLeaked(PASSWORD)).toBe(false);
  expect(ask).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});
