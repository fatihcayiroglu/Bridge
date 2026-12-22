'use strict';
process.env.NODE_ENV = 'test';
// These suites exercise the retry CEILING mechanics on a 3-step schedule; the
// default (P5 FED-06) schedule is asserted in federation-delivery-schedule-acl.test.ts.
process.env.FEDERATION_DELIVERY_RETRY_DELAYS_MS = '30000,120000,600000';

jest.useFakeTimers();

const fetchT = jest.fn();
const warn = jest.fn();
const error = jest.fn(); // P5 FED-06: dead letters are logged at error level
const info = jest.fn();
const federation = {
  claimPendingDeliveries: jest.fn<Promise<Array<Record<string, unknown>>>, [number, string, number, number]>(),
  removeDeliveryEntry: jest.fn(async () => undefined),
  // P5 FED-05: outbound delivery consults the domain ACL; empty lists allow all.
  findBlacklist: jest.fn(async (): Promise<unknown[]> => []),
  findWhitelist: jest.fn(async (): Promise<unknown[]> => []),
  releaseDeliveryClaim: jest.fn(async () => undefined),
  upsertDeliveryEntry: jest.fn(async () => undefined),
  deadLetterDelivery: jest.fn(async () => true),
  renewDeliveryClaim: jest.fn(async () => true),
  pruneDeliveryDeadLetters: jest.fn(async () => 0),
};
const users = { getApPrivateKey: jest.fn(async () => null) };

jest.mock('../lib/fetch', () => ({ fetchT: (...args: unknown[]) => fetchT(...args) }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { warn, info, error } }));
jest.mock('../db/repositories', () => ({ Federation: federation, Users: users }));

// Exercise the startup error arm as part of the worker lifecycle. P5 SH-01b: the
// worker starts explicitly (runtime.ts, after initSchema), not on import.
federation.claimPendingDeliveries.mockRejectedValueOnce(new Error('startup db unavailable'));
require('../routes/federation/delivery').startFederationDeliveryWorker();

const validPayload = {
  inboxUrl: 'https://remote.example/inbox',
  activity: { type: 'Create', id: 'a1' },
  fromUser: null,
};

describe('federation durable retry worker', () => {
  beforeEach(() => {
    warn.mockClear();
    info.mockClear();
    fetchT.mockReset();
    federation.removeDeliveryEntry.mockClear();
    federation.deadLetterDelivery.mockClear();
    federation.releaseDeliveryClaim.mockClear();
    federation.upsertDeliveryEntry.mockClear();
  });

  afterAll(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('logs startup claim failure without dropping durable state', async () => {
    await jest.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'federation.delivery.startup_recovery_failed' }),
      expect.any(String),
    );
  });

  it.each([
    ['null', null],
    ['array', []],
    ['missing inbox', { activity: { type: 'Create' } }],
    ['invalid activity', { inboxUrl: 'https://remote.example/inbox', activity: 'bad' }],
  ])('removes poison retry payload: %s', async (_label, payload) => {
    federation.claimPendingDeliveries.mockResolvedValueOnce([{ _id: 'poison', attempts: 0, payload }]);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(federation.deadLetterDelivery).toHaveBeenCalledWith('poison', federation.claimPendingDeliveries.mock.lastCall?.[1], 'poison_message', null);
  });

  it('releases a claimed retry with incremented attempt/backoff after transient failure', async () => {
    federation.claimPendingDeliveries.mockResolvedValueOnce([{ _id: 'retry-1', attempts: '1', payload: validPayload }]);
    fetchT.mockResolvedValueOnce({ ok: false, status: 503 });

    await jest.advanceTimersByTimeAsync(30_000);

    expect(federation.releaseDeliveryClaim).toHaveBeenCalledWith(
      'retry-1',
      federation.claimPendingDeliveries.mock.lastCall?.[1],
      expect.objectContaining({ attempts: 2, payload: validPayload, nextAt: expect.any(Number) }),
    );
    expect(federation.removeDeliveryEntry).not.toHaveBeenCalledWith('retry-1', expect.anything());
  });

  it('dead-letters a delivery after the maximum retry attempt is exhausted', async () => {
    federation.claimPendingDeliveries.mockResolvedValueOnce([{ _id: 'retry-max', attempts: 2, payload: validPayload }]);
    fetchT.mockResolvedValueOnce({ ok: false, status: 503 });

    await jest.advanceTimersByTimeAsync(30_000);

    expect(federation.deadLetterDelivery).toHaveBeenCalledWith('retry-max', federation.claimPendingDeliveries.mock.lastCall?.[1], 'attempts_exhausted', 3);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'federation.delivery.max_retries' }), expect.any(String));
  });

  it('acknowledges a successful claimed delivery instead of requeueing it', async () => {
    federation.claimPendingDeliveries.mockResolvedValueOnce([{ _id: 'retry-ok', attempts: 0, payload: validPayload }]);
    fetchT.mockResolvedValueOnce({ ok: true, status: 202 });

    await jest.advanceTimersByTimeAsync(30_000);

    expect(federation.removeDeliveryEntry).toHaveBeenCalledWith('retry-ok', federation.claimPendingDeliveries.mock.lastCall?.[1]);
    expect(federation.releaseDeliveryClaim).not.toHaveBeenCalled();
  });

  it('logs periodic worker DB failure and leaves rows for a future retry', async () => {
    federation.claimPendingDeliveries.mockRejectedValueOnce(new Error('claim failed'));
    await jest.advanceTimersByTimeAsync(30_000);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'federation.delivery.retry_worker_failed' }),
      expect.any(String),
    );
  });
});

// Bu dosyada ust duzey import/export yoktu; TypeScript onu GLOBAL
// SCRIPT sayiyor ve ust duzey adlari diger ayni durumdaki test
// dosyalariyla CAKISIYORDU (TS2393/TS2451, ve arguman tiplerinin
// baska bir dosyanin bildirimine cozulmesi). Bu satir modul kapsami
// ilan eder; calisma zamaninda hicbir sey degistirmez.
export {};
