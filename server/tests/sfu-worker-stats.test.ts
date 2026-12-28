// server/tests/sfu-worker-stats.test.ts — the real media worker pool answers how many workers it has and how many take
// rooms (D10-39-04). The readiness probe, /health/mediasoup and the status page asked for `getWorkerStats`, but the
// module never exported it, so every test that mocked it passed while production always read "no workers".
process.env.NODE_ENV = 'test';

const workerStub = (id: string) => ({ _id: id, close: jest.fn(), on: jest.fn(), closed: false, createRouter: jest.fn() });
let counter = 0;
const mediasoupStub = { createWorker: jest.fn(async () => workerStub(`w${++counter}`)) };
jest.mock('mediasoup', () => mediasoupStub, { virtual: true });

import express from 'express';
import request from 'supertest';
import { getWorkerStats, initMediasoup, sfuWorkers, stopScalingMonitor, _resetWorkersForTest } from '../socket/handlers/mediasoup/workers';

afterEach(() => { stopScalingMonitor(); _resetWorkersForTest(); });

it('counts workers and those that take rooms, and none before the pool starts', async () => {
  expect(await getWorkerStats()).toEqual({ workers: 0, healthy: 0 });
  expect(await initMediasoup(undefined, undefined, 2)).toBe(true);
  expect(await getWorkerStats()).toEqual({ workers: 2, healthy: 2 });
  (sfuWorkers[1] as unknown as { closed: boolean }).closed = true;
  expect(await getWorkerStats()).toEqual({ workers: 2, healthy: 1 });
});

it('lets the media check read the real pool instead of saying it is not configured', async () => {
  jest.resetModules();
  const health = (await import('../routes/health')).default;
  const app = express();
  app.use('/health', health);
  const media = await request(app).get('/health/mediasoup');
  expect(media.body.note).toBeUndefined();
  expect(media.body.workers).toEqual({ workers: 0, healthy: 0 });
});
