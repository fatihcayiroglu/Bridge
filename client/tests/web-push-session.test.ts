// Web push follows the account of the page: an account that comes back gets its paused notifications again, and
// signing out retires the browser's subscription (P4, accounts in one browser).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => vi.fn());
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => api(...args) }));

const VAPID = btoa('bridge-test-application-server-key-0123456789').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

let permission: NotificationPermission;
let unsubscribe: ReturnType<typeof vi.fn>;
let subscription: { endpoint: string; unsubscribe: typeof unsubscribe; toJSON(): unknown } | null;

// The listeners live on the document for the life of the page: bound once, as the app does.
beforeAll(async () => {
  const push = await import('../js/core/notifications/web-push-client.ts');
  push.bindWebPushToSession();
  push.bindWebPushToSession();
});

beforeEach(() => {
  localStorage.clear();
  permission = 'granted';
  unsubscribe = vi.fn(async () => true);
  subscription = { endpoint: 'https://push.test/abc', unsubscribe, toJSON: () => ({ endpoint: 'https://push.test/abc', keys: { p256dh: 'k1', auth: 'k2' } }) };
  api.mockReset();
  api.mockImplementation(async (url: string) => ok(url.includes('vapid') ? { publicKey: VAPID } : { ok: true }));
  vi.stubGlobal('Notification', { get permission() { return permission; }, requestPermission: async () => permission });
  vi.stubGlobal('PushManager', function PushManagerStub() { /* present */ });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { get ready() { return Promise.resolve({ pushManager: { getSubscription: async () => subscription, subscribe: async () => subscription } }); } },
  });
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

const signedIn = (detail: unknown) => document.dispatchEvent(new CustomEvent('bridge:auth-success', { detail }));

describe('web push and the account of the page', () => {
  it('an account whose notifications were paused gets them again, once, and the pause is forgotten', async () => {
    localStorage.setItem('bridge_web_push_again:u1', 'yes');
    signedIn({ _id: 'u1' });
    await settle();
    expect(api.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining(['/api/webpush/subscribe']));
    expect(localStorage.getItem('bridge_web_push_again:u1')).toBeNull();
  });

  it('asks nothing for an account with no pause, without an id, or where notifications are not allowed', async () => {
    signedIn({ id: 'u2' });
    signedIn(null);
    localStorage.setItem('bridge_web_push_again:u3', 'yes');
    permission = 'default';
    signedIn({ _id: 'u3' });
    await settle();
    expect(api).not.toHaveBeenCalled();
    expect(localStorage.getItem('bridge_web_push_again:u3')).toBe('yes');
  });

  it('a pause stays when the server does not take the subscription', async () => {
    localStorage.setItem('bridge_web_push_again:u4', 'yes');
    api.mockImplementation(async (url: string) => (url.includes('vapid') ? ok({ publicKey: VAPID }) : ({ ok: false, status: 503, json: async () => ({}) }) as Response));
    signedIn({ _id: 'u4' });
    await settle();
    expect(localStorage.getItem('bridge_web_push_again:u4')).toBe('yes');
  });

  it('signing out retires the subscription of this browser, and a browser with none is left alone', async () => {
    localStorage.setItem('bridge_web_push_server_synced_v1', 'yes');
    document.dispatchEvent(new Event('bridge:auth-logout'));
    await settle();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(localStorage.getItem('bridge_web_push_server_synced_v1')).toBeNull();
    subscription = null;
    document.dispatchEvent(new Event('bridge:auth-logout'));
    await settle();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
