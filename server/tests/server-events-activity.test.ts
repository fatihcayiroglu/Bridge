process.env.JWT_SECRET = 'test-jwt-secret-long-enough-32chars!!';
process.env.REFRESH_SECRET = 'test-refresh-secret-long-enough-32!!';
process.env.NODE_ENV = 'test';

// X-P10-C (migration 105): a scheduled event may name the voice-channel activity it is for
// (Watch Together, Chess, Draw Together). Activities run inside a voice room, so the event must be
// attached to a voice channel of the same community. Unknown activities, text channels and
// unattached events are refused; null clears the activity.
const mockServerEvents = {
  create: jest.fn(),
  findOne: jest.fn(),
  update: jest.fn(),
};
jest.mock('../db/repositories/ServerEventRepository', () => ({ ServerEvents: mockServerEvents }));

const mockMembers = { findOne: jest.fn() };
const mockChannels = { findByIdAndServer: jest.fn() };
const mockUsers = { findById: jest.fn(async (id: string) => ({ _id: id, id, username: `user-${id}`, tokenVersion: 0 })) };
jest.mock('../db/repositories', () => ({ Members: mockMembers, Channels: mockChannels, Users: mockUsers }));

const PERMS = { VIEW_CHANNELS: 1 << 0, MANAGE_CHANNELS: 1 << 1, MANAGE_SERVER: 1 << 3, ADMINISTRATOR: 1 << 30 };
const mockResolvePermissions = jest.fn();
jest.mock('../lib/permissions', () => ({
  PERMS,
  resolvePermissions: (...a: unknown[]) => mockResolvePermissions(...a),
  hasPermission: (perms: number, flag: number) => (perms & (1 << 30)) !== 0 || (perms & flag) !== 0,
}));
jest.mock('../middleware/rateLimit', () => ({
  limits: {
    api: (_req: unknown, _res: unknown, next: () => void) => next(),
    serverEvents: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    write: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  },
}));
jest.mock('../lib/security', () => ({ isSafeUrl: (url: string) => url.startsWith('https://') }));
jest.mock('../lib/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

import request from 'supertest';
import express from 'express';
import jwt from 'jsonwebtoken';
import serverEventsRouter from '../routes/serverEvents';
import { SCHEDULABLE_ACTIVITY_IDS, SCHEDULED_ACTIVITY_IDS, isSchedulableActivityId, isScheduledActivityId, parseScheduledActivity } from '../lib/scheduledActivities';

const SID = 'srv-1';
const USER = 'usr-1';
const START = '2026-12-20T18:00:00.000Z';
const tok = (userId: string) => jwt.sign({ id: userId, v: 0 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
const emit = jest.fn();
const app = () => {
  const a = express();
  a.use(express.json());
  a.set('io', { to: jest.fn(() => ({ emit })) });
  a.use('/api/servers', serverEventsRouter);
  return a;
};
const channels: Record<string, { _id: string; serverId: string; type: string }> = {
  'voice-1': { _id: 'voice-1', serverId: SID, type: 'voice' },
  'voice-2': { _id: 'voice-2', serverId: SID, type: 'voice' },
  'text-1': { _id: 'text-1', serverId: SID, type: 'text' },
};
const existing = {
  id: 'evt-1', server_id: SID, channel_id: 'voice-1' as string | null, title: 'Chess night', starts_at: new Date(START),
  ends_at: null, status: 'scheduled', recurrence_freq: null, recurrence_count: null, recurrence_skips: null,
  activity: 'chess' as string | null,
};
const post = (body: Record<string, unknown>) =>
  request(app()).post(`/api/servers/${SID}/events`).set('Authorization', `Bearer ${tok(USER)}`).send(body);
const patch = (body: Record<string, unknown>) =>
  request(app()).patch(`/api/servers/${SID}/events/evt-1`).set('Authorization', `Bearer ${tok(USER)}`).send(body);

beforeEach(() => {
  jest.clearAllMocks();
  mockMembers.findOne.mockResolvedValue({ userId: USER, serverId: SID });
  mockResolvePermissions.mockResolvedValue(PERMS.ADMINISTRATOR);
  mockChannels.findByIdAndServer.mockImplementation(async (id: string, sid: string) =>
    (channels[id]?.serverId === sid ? channels[id] : null));
  mockServerEvents.create.mockImplementation(async (input: Record<string, unknown>) => ({
    id: 'evt-new', server_id: input.serverId, channel_id: input.channelId, activity: input.activity ?? null,
  }));
  mockServerEvents.findOne.mockResolvedValue({ ...existing });
  mockServerEvents.update.mockImplementation(async (_e: string, _s: string, fields: Record<string, unknown>) => ({
    ...existing, ...('channelId' in fields ? { channel_id: fields.channelId } : {}),
    ...('activity' in fields ? { activity: fields.activity } : {}),
  }));
});

describe('scheduled activity identifiers', () => {
  test('only the activities a client can mount in a voice room can be scheduled', () => {
    expect([...SCHEDULED_ACTIVITY_IDS]).toEqual(['watch-together', 'chess', 'draw-together']);
    expect(isScheduledActivityId('chess')).toBe(true);
    expect(isScheduledActivityId('trivia')).toBe(false);
    expect(isScheduledActivityId(1)).toBe(false);
  });

  test('parsing distinguishes absent, cleared, valid and refused input', () => {
    expect(parseScheduledActivity(undefined)).toEqual({ ok: true, value: undefined });
    expect(parseScheduledActivity(null)).toEqual({ ok: true, value: null });
    expect(parseScheduledActivity('draw-together')).toEqual({ ok: true, value: 'draw-together' });
    for (const bad of ['', 'Chess', 'trivia', 'word-snack', 42, true, ['chess'], { id: 'chess' }]) {
      expect(parseScheduledActivity(bad)).toEqual({ ok: false });
    }
  });
});

describe('POST /servers/:sid/events with an activity', () => {
  test('stores the activity for an event in a voice channel and broadcasts it', async () => {
    const res = await post({ title: 'Chess night', startsAt: START, channelId: 'voice-1', activity: 'chess' });
    expect(res.status).toBe(201);
    expect(mockServerEvents.create).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'voice-1', activity: 'chess' }));
    expect(res.body.event.activity).toBe('chess');
  });

  test('an event without an activity stores null', async () => {
    const res = await post({ title: 'Town hall', startsAt: START });
    expect(res.status).toBe(201);
    expect(mockServerEvents.create).toHaveBeenCalledWith(expect.objectContaining({ activity: null }));
  });

  test.each([
    ['an unknown activity', { channelId: 'voice-1', activity: 'trivia' }, 'INVALID_ACTIVITY'],
    ['a non-string activity', { channelId: 'voice-1', activity: 7 }, 'INVALID_ACTIVITY'],
    ['no channel', { activity: 'chess' }, 'ACTIVITY_NEEDS_VOICE_CHANNEL'],
    ['a text channel', { channelId: 'text-1', activity: 'watch-together' }, 'ACTIVITY_NEEDS_VOICE_CHANNEL'],
  ])('refuses %s without writing', async (_label, extra, code) => {
    const res = await post({ title: 'Night', startsAt: START, ...extra });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(code);
    expect(mockServerEvents.create).not.toHaveBeenCalled();
  });
});

describe('PATCH /servers/:sid/events/:eid activity', () => {
  test('concurrent activity-only and channel-only edits cannot commit a text-channel activity', async () => {
    let current: typeof existing = { ...existing, activity: null };
    let reads = 0;
    let releaseReads!: () => void;
    const snapshotsTaken = new Promise<void>((resolve) => { releaseReads = resolve; });
    mockServerEvents.findOne.mockImplementation(async () => {
      const snapshot = { ...current };
      if (++reads === 2) releaseReads();
      await snapshotsTaken;
      return snapshot;
    });
    mockServerEvents.update.mockImplementation(async (
      _eventId: string, _serverId: string, fields: { channelId?: string; activity?: string | null },
      expected?: { channelId: string | null; activity: string | null },
    ) => {
      if (expected && (expected.channelId !== current.channel_id || expected.activity !== current.activity)) return null;
      current = {
        ...current,
        channel_id: fields.channelId ?? current.channel_id,
        activity: fields.activity === undefined ? current.activity : fields.activity,
      };
      return current;
    });

    const responses = await Promise.all([patch({ channelId: 'text-1' }), patch({ activity: 'chess' })]);
    expect(responses.map(res => res.status).sort((a, b) => a - b)).toEqual([200, 409]);
    expect(responses.find(res => res.status === 409)?.body.code).toBe('EVENT_EDIT_CONFLICT');
    expect(current.channel_id === 'voice-1' || current.activity === null).toBe(true);
    expect(emit.mock.calls.filter(([kind]) => kind === 'server:event:updated')).toHaveLength(1);
  });

  test('changes the activity on the same voice channel', async () => {
    const res = await patch({ activity: 'draw-together' });
    expect(res.status).toBe(200);
    expect(mockServerEvents.update).toHaveBeenCalledWith(
      'evt-1', SID, expect.objectContaining({ activity: 'draw-together' }), { channelId: 'voice-1', activity: 'chess' },
    );
    expect(res.body.event.activity).toBe('draw-together');
  });

  test('null clears the activity, even if the event later has no voice channel', async () => {
    mockServerEvents.findOne.mockResolvedValue({ ...existing, channel_id: 'text-1', activity: null });
    const res = await patch({ activity: null });
    expect(res.status).toBe(200);
    expect(mockServerEvents.update).toHaveBeenCalledWith(
      'evt-1', SID, expect.objectContaining({ activity: null }), { channelId: 'text-1', activity: null },
    );
  });

  test('moving an activity event to another voice channel keeps the activity', async () => {
    const res = await patch({ channelId: 'voice-2' });
    expect(res.status).toBe(200);
    const fields = mockServerEvents.update.mock.calls[0][2] as Record<string, unknown>;
    expect(fields.channelId).toBe('voice-2');
    expect('activity' in fields).toBe(false);
  });

  test('moving an activity event to a text channel is refused', async () => {
    const res = await patch({ channelId: 'text-1' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ACTIVITY_NEEDS_VOICE_CHANNEL');
    expect(mockServerEvents.update).not.toHaveBeenCalled();
  });

  test('moving to a text channel while clearing the activity is allowed', async () => {
    const res = await patch({ channelId: 'text-1', activity: null });
    expect(res.status).toBe(200);
    expect(mockServerEvents.update).toHaveBeenCalledWith(
      'evt-1', SID, expect.objectContaining({ channelId: 'text-1', activity: null }), { channelId: 'voice-1', activity: 'chess' },
    );
  });

  test('adding an activity to an unattached event is refused', async () => {
    mockServerEvents.findOne.mockResolvedValue({ ...existing, channel_id: null, activity: null });
    const res = await patch({ activity: 'chess' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ACTIVITY_NEEDS_VOICE_CHANNEL');
    expect(mockServerEvents.update).not.toHaveBeenCalled();
  });

  test('adding an activity to an event whose stored channel is text is refused', async () => {
    mockServerEvents.findOne.mockResolvedValue({ ...existing, channel_id: 'text-1', activity: null });
    const res = await patch({ activity: 'chess' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ACTIVITY_NEEDS_VOICE_CHANNEL');
  });

  test('an invalid activity is refused before any write', async () => {
    const res = await patch({ activity: 'word-snack' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('INVALID_ACTIVITY');
    expect(mockServerEvents.update).not.toHaveBeenCalled();
  });

  test('a patch that does not mention the activity or channel leaves it untouched', async () => {
    const res = await patch({ title: 'Chess night II' });
    expect(res.status).toBe(200);
    const fields = mockServerEvents.update.mock.calls[0][2] as Record<string, unknown>;
    expect('activity' in fields).toBe(false);
    expect(mockChannels.findByIdAndServer).not.toHaveBeenCalled();
  });
});

// Watch Together has no client mount until the owner's YouTube CSP frame-src decision (ActivityHostPanel MOUNTABLE).
// Conservative product choice (2026-12-03): new schedules are limited to activities a client can join. Stored
// watch-together rows stay valid (migration 105 CHECK unchanged) and are left alone by edits that do not set them.
describe('Watch Together is not schedulable until it can be mounted', () => {
  test('the schedulable list is exactly the mountable activities', () => {
    expect([...SCHEDULABLE_ACTIVITY_IDS]).toEqual(['chess', 'draw-together']);
    expect(isSchedulableActivityId('chess')).toBe(true);
    expect(isSchedulableActivityId('draw-together')).toBe(true);
    expect(isSchedulableActivityId('watch-together')).toBe(false);
    expect(isSchedulableActivityId('trivia')).toBe(false);
    expect(isSchedulableActivityId(undefined)).toBe(false);
    // Still a valid stored value.
    expect(isScheduledActivityId('watch-together')).toBe(true);
  });

  test('POST refuses a new Watch Together schedule without writing', async () => {
    const res = await post({ title: 'Movie night', startsAt: START, channelId: 'voice-1', activity: 'watch-together' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ACTIVITY_NOT_AVAILABLE');
    expect(mockServerEvents.create).not.toHaveBeenCalled();
  });

  test('PATCH refuses setting Watch Together without writing', async () => {
    const res = await patch({ activity: 'watch-together' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ACTIVITY_NOT_AVAILABLE');
    expect(mockServerEvents.update).not.toHaveBeenCalled();
  });

  test('a stored Watch Together event can still be edited, moved between voice channels and cleared', async () => {
    mockServerEvents.findOne.mockResolvedValue({ ...existing, activity: 'watch-together' });
    let res = await patch({ title: 'Renamed' });
    expect(res.status).toBe(200);
    res = await patch({ channelId: 'voice-2' });
    expect(res.status).toBe(200);
    expect('activity' in (mockServerEvents.update.mock.calls[1][2] as Record<string, unknown>)).toBe(false);
    res = await patch({ activity: null });
    expect(res.status).toBe(200);
    expect(mockServerEvents.update.mock.calls[2][2]).toEqual(expect.objectContaining({ activity: null }));
  });

  test('a stored Watch Together event still cannot move to a text channel', async () => {
    mockServerEvents.findOne.mockResolvedValue({ ...existing, activity: 'watch-together' });
    const res = await patch({ channelId: 'text-1' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('ACTIVITY_NEEDS_VOICE_CHANNEL');
  });
});
