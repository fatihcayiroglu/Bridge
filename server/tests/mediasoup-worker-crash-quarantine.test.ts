// Production SFU routing regression: a crashed worker cannot be selected
// during the restart delay, after a failed restart or after pool reindexing.
import type { MediasoupRouter, MediasoupWorker } from '../socket/handlers/mediasoup/types';

process.env.NODE_ENV = 'test';

function makeWorker(name: string) {
  const listeners = new Map<string, (error: Error) => void>();
  return {
    name,
    createRouter: jest.fn(async (): Promise<MediasoupRouter> => {
      throw new Error('router creation is outside this worker pool fixture');
    }),
    close: jest.fn(),
    on: jest.fn((event: string, cb: (error: Error) => void) => listeners.set(event, cb)),
    die: () => listeners.get('died')?.(new Error('worker died')),
  } satisfies MediasoupWorker & { name: string; die(): void };
}

let next = 0;
const mediasoupStub = {
  createWorker: jest.fn(async () => makeWorker(`w${next++}`)),
};
jest.mock('mediasoup', () => mediasoupStub, { virtual: true });

import {
  initMediasoup, sfuWorkers, isSFUReady, getNextWorkerWithIndex,
  incrementWorkerLoad, decrementWorkerLoad, stopScalingMonitor, _resetWorkersForTest,
} from '../socket/handlers/mediasoup/workers';

beforeEach(() => {
  jest.useFakeTimers();
  next = 0;
  _resetWorkersForTest();
  mediasoupStub.createWorker.mockReset().mockImplementation(async () => makeWorker(`w${next++}`));
});
afterEach(() => {
  stopScalingMonitor();
  _resetWorkersForTest();
  jest.useRealTimers();
});

it('quarantines a crashed sole worker immediately, before the first restart timer', async () => {
  await initMediasoup(mediasoupStub as never, undefined, 1);
  const original = sfuWorkers[0] as ReturnType<typeof makeWorker>;
  original.die();
  expect(isSFUReady()).toBe(false);
  expect(() => getNextWorkerWithIndex()).toThrow(/Tüm worker/);
  expect(mediasoupStub.createWorker).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(2000);
  expect(isSFUReady()).toBe(true);
  expect(sfuWorkers[0]).not.toBe(original);
});

it('continues routing to a surviving worker while the other is quarantined', async () => {
  await initMediasoup(mediasoupStub as never, undefined, 2);
  const failed = sfuWorkers[0] as ReturnType<typeof makeWorker>;
  const surviving = sfuWorkers[1];
  failed.die();
  for (let i = 0; i < 4; i++) expect(getNextWorkerWithIndex().worker).toBe(surviving);
  expect(isSFUReady()).toBe(true);
});

it('never reopens the failed worker after createWorker rejects; retries automatically', async () => {
  await initMediasoup(mediasoupStub as never, undefined, 1);
  const original = sfuWorkers[0] as ReturnType<typeof makeWorker>;
  mediasoupStub.createWorker
    .mockRejectedValueOnce(new Error('restart failed'))
    .mockImplementationOnce(async () => makeWorker('recovered'));
  original.die();
  await jest.advanceTimersByTimeAsync(2000);
  expect(isSFUReady()).toBe(false);
  expect(() => getNextWorkerWithIndex()).toThrow(/Tüm worker/);
  await jest.advanceTimersByTimeAsync(3999);
  expect(isSFUReady()).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(isSFUReady()).toBe(true);
  expect(sfuWorkers[0]).not.toBe(original);
});

it('ignores duplicate crash events and a late event from the replaced worker', async () => {
  await initMediasoup(mediasoupStub as never, undefined, 1);
  const old = sfuWorkers[0] as ReturnType<typeof makeWorker>;
  old.die(); old.die();
  await jest.advanceTimersByTimeAsync(2000);
  expect(mediasoupStub.createWorker).toHaveBeenCalledTimes(2);
  const replacement = sfuWorkers[0];
  old.die();
  expect(isSFUReady()).toBe(true);
  await jest.advanceTimersByTimeAsync(2000);
  expect(sfuWorkers[0]).toBe(replacement);
  expect(mediasoupStub.createWorker).toHaveBeenCalledTimes(2);
});

it('restarts the remaining worker in its original slot after scale-down', async () => {
  await initMediasoup(mediasoupStub as never, undefined, 2);
  const surviving = sfuWorkers[0] as ReturnType<typeof makeWorker>;
  incrementWorkerLoad(0);
  // The idle tail can be removed without moving the remaining live worker.
  await jest.advanceTimersByTimeAsync(30_000);
  expect(sfuWorkers).toHaveLength(1);
  expect(sfuWorkers[0]).toBe(surviving);
  surviving.die();
  expect(isSFUReady()).toBe(false);
  await jest.advanceTimersByTimeAsync(2000);
  expect(isSFUReady()).toBe(true);
  expect(sfuWorkers[0]).not.toBe(surviving);
});

it('does not publish an obsolete replacement after a test pool reset', async () => {
  await initMediasoup(mediasoupStub as never, undefined, 1);
  const old = sfuWorkers[0] as ReturnType<typeof makeWorker>;
  let finish!: (replacement: ReturnType<typeof makeWorker>) => void;
  mediasoupStub.createWorker.mockImplementationOnce(() =>
    new Promise<ReturnType<typeof makeWorker>>(resolve => { finish = resolve; }));
  old.die();
  await jest.advanceTimersByTimeAsync(2000);
  _resetWorkersForTest();
  const late = makeWorker('late');
  finish(late);
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(isSFUReady()).toBe(false);
  expect(sfuWorkers).toHaveLength(0);
  expect(late.close).toHaveBeenCalledTimes(1);
});


it('never shifts a live room index when scaling down an idle lower-index worker', async () => {
  await initMediasoup(mediasoupStub as never, undefined, 2);
  const first = sfuWorkers[0];
  const last = sfuWorkers[1];
  incrementWorkerLoad(1); // real room retains _workerIndex=1
  await jest.advanceTimersByTimeAsync(30_000);
  expect(sfuWorkers).toHaveLength(2);
  expect(sfuWorkers[0]).toBe(first);
  expect(sfuWorkers[1]).toBe(last);
  // Once no room retains the tail index, it can be closed safely.
  decrementWorkerLoad(1);
  await jest.advanceTimersByTimeAsync(30_000);
  expect(sfuWorkers).toHaveLength(1);
  expect(sfuWorkers[0]).toBe(first);
  expect(last.close).toHaveBeenCalledTimes(1);
});

it('rolls back native workers on incomplete initial pool creation', async () => {
  const first = makeWorker('partial');
  mediasoupStub.createWorker.mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error('second worker fails'));
  expect(await initMediasoup(mediasoupStub as never, undefined, 2)).toBe(false);
  expect(first.close).toHaveBeenCalledTimes(1);
  expect(sfuWorkers).toHaveLength(0);
  expect(isSFUReady()).toBe(false);
});

it('refuses a duplicate initialization instead of leaking native processes', async () => {
  expect(await initMediasoup(mediasoupStub as never, undefined, 1)).toBe(true);
  const original = sfuWorkers[0];
  expect(await initMediasoup(mediasoupStub as never, undefined, 1)).toBe(false);
  expect(sfuWorkers).toEqual([original]);
  expect(mediasoupStub.createWorker).toHaveBeenCalledTimes(1);
});
