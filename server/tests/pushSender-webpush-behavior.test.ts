'use strict';

const sendNotification = jest.fn();
const setVapidDetails = jest.fn();
const assertUrlIsPublic = jest.fn();
const removePushSubscriptionWhere = jest.fn();
const findPushSubscriptionsForUser = jest.fn();
const findNativeTokensForUser = jest.fn();
const findFcmTokensForUser = jest.fn();
const loggerWarn = jest.fn();

jest.mock('web-push', () => ({
  __esModule: true,
  default: { sendNotification, setVapidDetails },
}), { virtual: true });
jest.mock('../lib/ssrfGuard', () => ({
  assertUrlIsPublic: (...args: unknown[]) => assertUrlIsPublic(...args),
}));
jest.mock('../db/repositories', () => ({
  Notifications: {
    removePushSubscriptionWhere: (...args: unknown[]) => removePushSubscriptionWhere(...args),
    findPushSubscriptionsForUser: (...args: unknown[]) => findPushSubscriptionsForUser(...args),
    findNativeTokensForUser: (...args: unknown[]) => findNativeTokensForUser(...args),
    findFcmTokensForUser: (...args: unknown[]) => findFcmTokensForUser(...args),
  },
  Members: {}, Channels: {}, Messages: {}, Dms: {},
}));
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { warn: (...args: unknown[]) => loggerWarn(...args), info: jest.fn() },
}));

describe('sendWebPush provider, SSRF, retry, and cleanup behavior', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env.VAPID_PUBLIC_KEY = 'public-key';
    process.env.VAPID_PRIVATE_KEY = 'private-key';
    delete process.env.VAPID_SUBJECT;
    assertUrlIsPublic.mockResolvedValue(undefined);
    sendNotification.mockResolvedValue(undefined);
    findPushSubscriptionsForUser.mockResolvedValue([]);
    findNativeTokensForUser.mockResolvedValue([]);
    findFcmTokensForUser.mockResolvedValue([]);
    removePushSubscriptionWhere.mockResolvedValue(undefined);
  });

  afterEach(() => {
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    delete process.env.VAPID_SUBJECT;
    jest.useRealTimers();
  });

  it('loads the provider, configures the default VAPID subject, and sends serialized payload', async () => {
    const { sendWebPush } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const subscription = { endpoint: 'https://push.example.test/sub', keys: { p256dh: 'a', auth: 'b' } };
    await sendWebPush(subscription, { title: 'Bridge', body: 'hello', data: { channelId: 'c1' } });

    expect(setVapidDetails).toHaveBeenCalledWith('mailto:admin@bridge.app', 'public-key', 'private-key');
    expect(assertUrlIsPublic).toHaveBeenCalledWith(subscription.endpoint);
    expect(sendNotification).toHaveBeenCalledWith(
      subscription,
      JSON.stringify({ title: 'Bridge', body: 'hello', data: { channelId: 'c1' } }),
    );
  });

  it('shares provider initialization across concurrent deliveries and reuses the configured provider', async () => {
    process.env.VAPID_SUBJECT = 'mailto:push-ops@example.test';
    const { sendWebPush } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const payload = { title: 'Bridge', body: 'hello' };
    const endpoints = ['one', 'two', 'three'].map(id => `https://push.example.test/${id}`);
    await Promise.all(endpoints.slice(0, 2).map(endpoint => sendWebPush({ endpoint, keys: {} }, payload)));
    await sendWebPush({ endpoint: endpoints[2]!, keys: {} }, payload);

    expect(setVapidDetails).toHaveBeenCalledTimes(1);
    expect(setVapidDetails).toHaveBeenCalledWith('mailto:push-ops@example.test', 'public-key', 'private-key');
    expect(sendNotification.mock.calls.map(([subscription]) => subscription.endpoint)).toEqual(endpoints);
  });

  it('allows a reminder to retry after provider initialization failed, then delivers after recovery', async () => {
    setVapidDetails.mockImplementationOnce(() => { throw new Error('VAPID initialization failed'); });
    const { sendPushToUser } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const subscription = { endpoint: 'https://push.example.test/recover', keys: {} };
    findPushSubscriptionsForUser.mockResolvedValue([subscription]);
    const payload = { title: 'Bridge', body: 'Reminder' };
    const options = { retryWhenUndelivered: true };

    await expect(sendPushToUser('u', payload, options)).rejects.toThrow(/retry is safe/);
    expect(sendNotification).not.toHaveBeenCalled();
    await expect(sendPushToUser('u', payload, options)).resolves.toBeUndefined();
    expect(setVapidDetails).toHaveBeenCalledTimes(2);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification).toHaveBeenCalledWith(subscription, JSON.stringify({ ...payload, badge: 0 }), { timeout: 10_000 });
  });

  it('leaves corrupt stored subscriptions out of fanout and redacts an encrypted body for the valid device', async () => {
    const { sendPushToUser } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const subscription = { endpoint: 'https://push.example.test/valid', keys: { p256dh: 'valid-key' } };
    findPushSubscriptionsForUser.mockResolvedValue([
      null,
      'old-format',
      { keys: {} },
      { endpoint: '', keys: {} },
      { endpoint: 'https://push.example.test/invalid-keys', keys: ['legacy-key'] },
      { endpoint: 'https://push.example.test/invalid-value', keys: { p256dh: 'valid-key', auth: 1 } },
      subscription,
    ]);
    const payload = { title: 'Bridge', body: '🔒e2e:opaque-ciphertext' };

    await sendPushToUser('u', payload);

    expect(findPushSubscriptionsForUser).toHaveBeenCalledWith('u');
    expect(assertUrlIsPublic).toHaveBeenCalledTimes(1);
    expect(assertUrlIsPublic).toHaveBeenCalledWith(subscription.endpoint);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification).toHaveBeenCalledWith(subscription, JSON.stringify({ title: 'Bridge', body: '🔒 Şifreli mesaj', badge: 0 }));
  });

  it('does not let corrupt channel registrations expand or suppress authorized push fanout', async () => {
    const push = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const send = jest.spyOn(push, 'sendFCM').mockResolvedValue(undefined);
    findPushSubscriptionsForUser.mockResolvedValue({ endpoint: 'https://push.example.test/not-an-array' });
    findNativeTokensForUser.mockResolvedValue([
      null, 'legacy-scalar', { token: 42 }, { token: '' },
      { token: 'native-current', platform: 'android' },
      { token: 'metadata-missing', platform: false },
    ]);
    findFcmTokensForUser.mockResolvedValue([{ token: 'native-current' }, { token: 'legacy-current' }]);
    try {
      await push.sendPushToUser('recipient', { title: 'Bridge', body: '🔒e2e:opaque' }, { retryWhenUndelivered: true });
      expect(findNativeTokensForUser).toHaveBeenCalledWith('recipient');
      expect(findFcmTokensForUser).toHaveBeenCalledWith('recipient');
      expect(assertUrlIsPublic).not.toHaveBeenCalled();
      expect(sendNotification).not.toHaveBeenCalled();
      expect(send.mock.calls).toEqual(['native-current', 'metadata-missing', 'legacy-current'].map(token => [
        token, { title: 'Bridge', body: '🔒 Şifreli mesaj', badge: 0 }, expect.any(Function),
      ]));
    } finally {
      send.mockRestore();
    }
  });

  it('a corrupt native result does not prevent a valid legacy token from being delivered', async () => {
    const push = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const send = jest.spyOn(push, 'sendFCM').mockResolvedValue(undefined);
    findNativeTokensForUser.mockResolvedValue({ token: 'not-a-list' });
    findFcmTokensForUser.mockResolvedValue([{ token: 'legacy-allowed' }]);
    try {
      await push.sendPushToUser('recipient', { title: 'Bridge', body: 'Synthetic activity' });
      expect(send.mock.calls).toEqual([['legacy-allowed', { title: 'Bridge', body: 'Synthetic activity', badge: 0 }]]);
    } finally {
      send.mockRestore();
    }
  });

  it('blocks a rebinding/private endpoint at send time before invoking the provider', async () => {
    assertUrlIsPublic.mockRejectedValueOnce(new Error('private address'));
    const { sendWebPush } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    await expect(sendWebPush(
      { endpoint: 'https://127.0.0.1/push', keys: {} },
      { title: 'Bridge', body: 'blocked' },
    )).resolves.toBeUndefined();

    expect(sendNotification).not.toHaveBeenCalled();
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'push.webpush.blocked_ssrf', endpoint: 'https://127.0.0.1/push' }),
      expect.any(String),
    );
  });

  it.each([404, 410])('removes a terminal HTTP %s subscription without retrying', async (statusCode) => {
    sendNotification.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode }));
    const { sendWebPush } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const endpoint = `https://push.example.test/${statusCode}`;
    await sendWebPush({ endpoint, keys: {} }, { title: 'Bridge', body: 'gone' });

    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(removePushSubscriptionWhere).toHaveBeenCalledWith({ endpoint }, { multi: false });
  });

  it('logs cleanup failure while keeping terminal delivery best-effort', async () => {
    sendNotification.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 410 }));
    removePushSubscriptionWhere.mockRejectedValueOnce(new Error('database unavailable'));
    const { sendWebPush } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    await sendWebPush(
      { endpoint: 'https://push.example.test/stale', keys: {} },
      { title: 'Bridge', body: 'gone' },
    );
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'push.webpush.cleanup_failed', err: 'database unavailable' }),
      expect.any(String),
    );
  });

  it('retries transient provider failures with bounded backoff and eventually succeeds', async () => {
    jest.useFakeTimers();
    sendNotification
      .mockRejectedValueOnce(Object.assign(new Error('busy'), { statusCode: 503 }))
      .mockRejectedValueOnce(Object.assign(new Error('still busy'), { status: 503 }))
      .mockResolvedValueOnce(undefined);
    const { sendWebPush } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const pending = sendWebPush(
      { endpoint: 'https://push.example.test/retry', keys: {} },
      { title: 'Bridge', body: 'retry' },
    );
    await jest.runAllTimersAsync();
    await expect(pending).resolves.toBeUndefined();
    expect(sendNotification).toHaveBeenCalledTimes(3);
    expect(removePushSubscriptionWhere).not.toHaveBeenCalled();
  });

  it('exhausts the bounded backoff for a legacy delivery and retains the subscription', async () => {
    jest.useFakeTimers();
    sendNotification.mockRejectedValue(Object.assign(new Error('provider overloaded'), { statusCode: 503 }));
    const { sendWebPush } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const pending = sendWebPush(
      { endpoint: 'https://push.example.test/backpressure', keys: {} },
      { title: 'Bridge', body: 'retry' },
    );
    await jest.advanceTimersByTimeAsync(499);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(sendNotification).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(999);
    expect(sendNotification).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeUndefined();
    expect(sendNotification).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);
    expect(removePushSubscriptionWhere).not.toHaveBeenCalled();
  });

  it('does not retry authentication/payload failures and logs the provider error', async () => {
    sendNotification.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }));
    const { sendWebPush } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    await sendWebPush(
      { endpoint: 'https://push.example.test/auth', keys: {} },
      { title: 'Bridge', body: 'bad auth' },
    );
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(loggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'push.webpush.failed', err: 'unauthorized' }),
      expect.any(String),
    );
  });

  it('allows a reminder to retry after targets could not be listed or every provider refused it', async () => {
    const { sendPushToUser } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    const payload = { title: 'Bridge', body: 'Reminder' };
    const options = { retryWhenUndelivered: true };
    findPushSubscriptionsForUser.mockRejectedValueOnce(new Error('target lookup unavailable'));
    await expect(sendPushToUser('u', payload, options)).rejects.toThrow(/retry is safe/);
    expect(sendNotification).not.toHaveBeenCalled();
    findPushSubscriptionsForUser.mockResolvedValueOnce([{ endpoint: 'https://push.example.test/retry', keys: {} }]);
    sendNotification.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { statusCode: 429 }));
    await expect(sendPushToUser('u', payload, options)).rejects.toThrow(/retry is safe/);
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification.mock.calls[0][2]).toEqual({ timeout: 10_000 });
  });

  it.each(['accepted', 'unknown'])('retains the reminder claim when another recipient device is %s', async (result) => {
    const { sendPushToUser } = require('../lib/pushSender') as typeof import('../lib/pushSender');
    findPushSubscriptionsForUser.mockResolvedValueOnce([
      { endpoint: 'https://push.example.test/limited', keys: {} },
      { endpoint: 'https://push.example.test/other', keys: {} },
    ]);
    sendNotification.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { statusCode: 429 }));
    if (result === 'unknown') sendNotification.mockRejectedValueOnce(new Error('connection closed'));
    await expect(sendPushToUser('u', { title: 'Bridge', body: 'Reminder' }, { retryWhenUndelivered: true })).resolves.toBeUndefined();
    expect(sendNotification).toHaveBeenCalledTimes(2);
  });
});

// Bu dosyada ust duzey import/export yoktu; TypeScript onu GLOBAL
// SCRIPT sayiyor ve ust duzey adlari diger ayni durumdaki test
// dosyalariyla CAKISIYORDU (TS2393/TS2451, ve arguman tiplerinin
// baska bir dosyanin bildirimine cozulmesi). Bu satir modul kapsami
// ilan eder; calisma zamaninda hicbir sey degistirmez.
export {};
