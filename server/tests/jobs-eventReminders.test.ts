// server/tests/jobs-eventReminders.test.ts
// Sprint 96 — Event Reminder Job unit tests
process.env.NODE_ENV = 'test';

// ── Mocks ────────────────────────────────────────────────────────────────────

const mockCacheStore: Record<string, unknown> = {};
let mockRedisAvailable = true;

jest.mock('../lib/redisAdapter', () => ({
  isRedisAvailable: () => mockRedisAvailable,
  cache: {
    get: jest.fn(async (key: string) => mockCacheStore[key] ?? null),
    set: jest.fn(async (key: string, val: string) => { mockCacheStore[key] = val; }),
    setIfAbsentAuthoritative: jest.fn(async (key: string, val: unknown) => {
      if (mockCacheStore[key] !== undefined) return false;
      mockCacheStore[key] = val;
      return true;
    }),
    del: jest.fn(async (key: string) => { delete mockCacheStore[key]; }),
    delAuthoritativeIfField: jest.fn(async (key: string, field: string, value: string) => {
      const record = mockCacheStore[key];
      if (record && typeof record === 'object' && (record as Record<string, unknown>)[field] === value) {
        delete mockCacheStore[key];
      }
    }),
    invalidatePattern: jest.fn().mockResolvedValue(undefined),
    increment:         jest.fn().mockResolvedValue(1),
  },
}));

const mockSendPushToUser = jest.fn().mockResolvedValue(undefined);
jest.mock('../lib/pushSender', () => ({
  sendPushToUser: (...args: unknown[]) => mockSendPushToUser(...args),
}));


const mockMembers = {
  // Urun sozlesmesi: uyelik YOKSA `null` doner. Ikiz bunu tasimazsa
  // `mockResolvedValue(null)` tipe uymaz ve 'uye degil' dali OLCULEMEZ.
  findOne: jest.fn<Promise<{ userId: string; serverId: string } | null>, [userId: string, serverId: string]>(
    async (userId, serverId) => ({ userId, serverId }),
  ),
};
const mockFindPref = jest.fn<Promise<{ level: string; muteUntil?: number } | null>, [string, string]>();
const mockFindChannel = jest.fn<Promise<object | null>, [string, string]>();
jest.mock('../db/repositories', () => ({
  Members: mockMembers,
  Channels: { findByIdAndServer: mockFindChannel },
  Notifications: { findPref: mockFindPref },
}));

const mockResolvePermissions = jest.fn(async (..._args: unknown[]) => 1 << 0);
jest.mock('../lib/permissions', () => ({
  PERMS: { VIEW_CHANNELS: 1 << 0, ADMINISTRATOR: 1 << 30 },
  resolvePermissions: (...args: unknown[]) => mockResolvePermissions(...args),
  hasPermission: (perms: number, flag: number) => (perms & (1 << 30)) !== 0 || (perms & flag) !== 0,
}));

jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: {
    info:  jest.fn(),
    warn:  jest.fn(),
    error: jest.fn(),
  },
}));

// ── DB mock — simulates server_events + server_event_rsvp ────────────────────
// NOT: ServerEventRepository artık ../db/postgres/index.js üzerinden db.query
// değil, doğrudan ../db/postgres/pool üzerinden pool.query kullanıyor.
// Mock doğru katmanı (pool) hedeflemeli; aksi hâlde testler kendi mock'larını
// test eder, gerçek implementasyonu değil.

interface EventRow {
  id: string; server_id: string; title: string; starts_at: Date; occurrence_at: Date;
  revision: string; channel_id: string | null;
}
interface RsvpRow    { user_id: string; }

const _events: EventRow[]  = [];
const _rsvps:  { event_id: string; user_id: string; status: string }[] = [];

// `params` ISTEGE BAGLIdir: urun `query(sql)` de cagirabiliyor.
const mockPoolQuery = jest.fn(async (sql: string, params: unknown[] = []) => {
  if (sql.includes('JOIN server_event_rsvp')) {
    const [eventId, , revision, userId] = params;
    const active = _events.some(e => e.id === eventId && e.revision === revision)
      && _rsvps.some(r => r.event_id === eventId && r.user_id === userId && r.status !== 'not_going');
    return { rows: active ? [{ active }] : [] };
  }
  if (sql.includes('FROM server_events')) {
    const [from, to] = params as [string, string];
    const rows = _events.filter(e => {
      const ts = e.occurrence_at.getTime();
      return ts >= new Date(from).getTime() && ts < new Date(to).getTime();
    });
    return { rows };
  }
  if (sql.includes('FROM server_event_rsvp')) {
    const [eventId] = params as [string];
    const rows: RsvpRow[] = _rsvps
      .filter(r => r.event_id === eventId && ['going', 'interested'].includes(r.status))
      .map(r => ({ user_id: r.user_id }));
    return { rows };
  }
  return { rows: [] };
});

jest.mock('../db/postgres/pool', () => ({
  pool: { query: (sql: string, params?: unknown[]) => mockPoolQuery(sql, params) },
  default: { query: (sql: string, params?: unknown[]) => mockPoolQuery(sql, params) },
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeEvent(minutesFromNow: number, id = 'evt-1'): EventRow {
  const start = new Date(Date.now() + minutesFromNow * 60_000);
  return {
    id,
    server_id:  'srv-1',
    title:      'Test Etkinliği',
    starts_at: start,
    occurrence_at: start,
    revision: '2027-01-01T00:00:00Z',
    channel_id: 'ch-1',
  };
}

function seedEvent(ev: EventRow) { _events.push(ev); }
function seedRsvp(eventId: string, userId: string, status = 'going') {
  _rsvps.push({ event_id: eventId, user_id: userId, status });
}

function resetAll() {
  _events.length = 0;
  _rsvps.length  = 0;
  Object.keys(mockCacheStore).forEach(k => delete mockCacheStore[k]);
  mockPoolQuery.mockClear();
  jest.clearAllMocks();
  mockMembers.findOne.mockImplementation(async (userId: string, serverId: string) => ({ userId, serverId }));
  mockResolvePermissions.mockResolvedValue(1 << 0);
  mockFindPref.mockResolvedValue(null);
  mockFindChannel.mockResolvedValue({});
  mockSendPushToUser.mockResolvedValue(undefined);
  mockRedisAvailable = true;
  delete process.env.REDIS_URL;
}

// ── Import after mocks ────────────────────────────────────────────────────────

import { sendEventReminders, startEventReminderJob, stopEventReminderJob } from '../jobs/eventReminders';
import { cache } from '../lib/redisAdapter';

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('startEventReminderJob', () => {
  beforeEach(() => {
    stopEventReminderJob();
    resetAll();
  });
  afterEach(() => {
    stopEventReminderJob();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('starts without throwing', () => {
    jest.useFakeTimers();
    expect(() => startEventReminderJob()).not.toThrow();
  });

  it('does not schedule duplicate startup timers', () => {
    jest.useFakeTimers();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');

    startEventReminderJob();
    startEventReminderJob();

    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
  });

  it('sends push to going/interested users for 5-min window', async () => {
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-a', 'going');
    seedRsvp('evt-1', 'user-b', 'interested');

    await sendEventReminders(); // initial 15s delay + tick

    expect(mockSendPushToUser).toHaveBeenCalledTimes(2);
    const [uid, payload] = mockSendPushToUser.mock.calls[0];
    expect(['user-a', 'user-b']).toContain(uid);
    expect(payload.title).toContain('Test Etkinliği');
    expect(payload.body).toContain('5 dakika');
    expect(payload.data?.type).toBe('event:reminder');

  });

  it('sends push for 15-min window', async () => {
    seedEvent(makeEvent(15));
    seedRsvp('evt-1', 'user-c', 'going');

    await sendEventReminders();

    expect(mockSendPushToUser).toHaveBeenCalledTimes(1);
    expect(mockSendPushToUser.mock.calls[0][1].body).toContain('15 dakika');

  });

  it('does NOT send to not_going users', async () => {
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-d', 'not_going');

    await sendEventReminders();

    expect(mockSendPushToUser).not.toHaveBeenCalled();

  });

  it('does NOT send duplicate within TTL window (atomic per-user claim)', async () => {
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-e', 'going');

    await sendEventReminders();
    expect(mockSendPushToUser).toHaveBeenCalledTimes(1);

    // Second tick (1 min later) — Redis flag still set, should not resend
    await sendEventReminders();
    expect(mockSendPushToUser).toHaveBeenCalledTimes(1); // still 1

  });

  it('claims each recipient atomically with a 300s TTL', async () => {
    const occurrence = makeEvent(5);
    seedEvent({ ...occurrence, starts_at: new Date(occurrence.starts_at.getTime() - 86_400_000) });
    seedRsvp('evt-1', 'user-f', 'going');

    await sendEventReminders();

    expect(cache.setIfAbsentAuthoritative).toHaveBeenCalledWith(
      `evtremind:evt-1:${occurrence.occurrence_at.toISOString()}:5:user-f`,
      { owner: expect.any(String) }, 300,
    );
  });

  it('releases only the failed recipient claim so retry does not duplicate successful pushes', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-01-31T10:00:00Z'));
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-ok', 'going');
    seedRsvp('evt-1', 'user-retry', 'going');

    mockSendPushToUser.mockImplementation(async (userId: string) => {
      if (userId === 'user-retry' && mockSendPushToUser.mock.calls.filter(([u]) => u === 'user-retry').length === 1) {
        throw new Error('temporary push outage');
      }
    });

    await sendEventReminders();
    jest.setSystemTime(new Date('2027-01-31T10:01:00Z'));
    await sendEventReminders();

    const okCalls = mockSendPushToUser.mock.calls.filter(([u]) => u === 'user-ok');
    const retryCalls = mockSendPushToUser.mock.calls.filter(([u]) => u === 'user-retry');
    expect(okCalls).toHaveLength(1);
    expect(retryCalls).toHaveLength(2);
    const key = 'evtremind:evt-1:5:user-retry';
    const claims = jest.mocked(cache.setIfAbsentAuthoritative).mock.calls.filter(([candidate]) => candidate === key);
    const failedClaim = claims[0][1] as { owner: string };
    expect(cache.delAuthoritativeIfField).toHaveBeenCalledWith(key, 'owner', failedClaim.owner);
    expect(claims[1][1]).not.toEqual(claims[0][1]);
  });

  it('preserves a replacement claim if an earlier dispatch fails after losing its claim', async () => {
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-retry');
    const key = 'evtremind:evt-1:5:user-retry';
    const replacement = { owner: 'replacement-worker' };
    mockSendPushToUser.mockImplementationOnce(async () => {
      mockCacheStore[key] = replacement;
      throw new Error('late delivery failure');
    });

    await sendEventReminders();

    expect(mockCacheStore[key]).toEqual(replacement);
    await sendEventReminders();
    expect(mockSendPushToUser).toHaveBeenCalledTimes(1);
  });


  it('fails closed when idempotency claim throws', async () => {
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-claim-error', 'going');
    (cache.setIfAbsentAuthoritative as jest.Mock).mockRejectedValueOnce(new Error('cache unavailable'));

    await sendEventReminders();

    expect(mockSendPushToUser).not.toHaveBeenCalled();
  });

  it('honors inherited and explicit notification preferences', async () => {
    seedEvent(makeEvent(5));
    for (const userId of ['muted', 'override', 'expired', 'mentions', 'bad-pref']) seedRsvp('evt-1', userId);
    mockFindPref.mockImplementation(async (userId, scope) => {
      if (userId === 'bad-pref') throw new Error('preferences unavailable');
      if (userId === 'muted' && scope === 'server:srv-1') return { level: 'mute' };
      if (userId === 'override') return { level: scope === 'ch-1' ? 'all' : 'mute' };
      if (userId === 'expired' && scope === 'ch-1') return { level: 'mute', muteUntil: Date.now() - 1 };
      if (userId === 'mentions' && scope === 'ch-1') return { level: 'mentions' };
      return null;
    });
    await sendEventReminders();
    expect(mockSendPushToUser.mock.calls.map(([userId]) => userId)).toEqual(['override', 'expired']);
  });

  it('does not use an orphaned or moved channel to authorize a reminder', async () => {
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-e');
    mockFindChannel.mockResolvedValue(null);
    await sendEventReminders();
    expect(mockSendPushToUser).not.toHaveBeenCalled();
  });

  it('honors a legacy claim for the first occurrence while old workers drain', async () => {
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-e');
    mockCacheStore['evtremind:evt-1:5:user-e'] = '1';
    await sendEventReminders();
    expect(mockSendPushToUser).not.toHaveBeenCalled();
  });

  it('catches a due reminder after a missed poll and never sends it more than once', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-01-31T10:00:00Z'));
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-e');
    jest.setSystemTime(new Date('2027-01-31T10:01:00Z'));
    await sendEventReminders();
    await sendEventReminders();
    expect(mockSendPushToUser).toHaveBeenCalledTimes(1);
  });

  it('fails closed in configured cluster mode when Redis is unavailable', async () => {
    process.env.REDIS_URL = 'redis://cluster.example:6379';
    mockRedisAvailable = false;
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'user-cluster', 'going');

    await sendEventReminders();

    expect(cache.setIfAbsentAuthoritative).not.toHaveBeenCalled();
    expect(mockSendPushToUser).not.toHaveBeenCalled();
  });

  it('skips events with no RSVP rows without calling sendPushToUser', async () => {
    seedEvent(makeEvent(5));
    // no rsvp

    await sendEventReminders();

    expect(mockSendPushToUser).not.toHaveBeenCalled();
  });

  it('skips a recipient who is no longer a server member', async () => {
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'removed-user', 'going');
    mockMembers.findOne.mockResolvedValue(null);

    await sendEventReminders();

    expect(mockSendPushToUser).not.toHaveBeenCalled();
    expect(cache.setIfAbsentAuthoritative).not.toHaveBeenCalled();
  });

  it('skips a channel-bound reminder after VIEW_CHANNELS is revoked', async () => {
    seedEvent(makeEvent(5));
    seedRsvp('evt-1', 'revoked-user', 'going');
    mockResolvePermissions.mockResolvedValue(0);

    await sendEventReminders();

    expect(mockSendPushToUser).not.toHaveBeenCalled();
    expect(cache.setIfAbsentAuthoritative).not.toHaveBeenCalled();
  });

  it('keeps server-wide event reminders available to current members', async () => {
    seedEvent({ ...makeEvent(5), channel_id: null });
    seedRsvp('evt-1', 'member-user', 'going');
    mockResolvePermissions.mockResolvedValue(0);

    await sendEventReminders();

    expect(mockSendPushToUser).toHaveBeenCalledTimes(1);
  });

  it('continues processing other events if push throws', async () => {
    seedEvent(makeEvent(5, 'evt-fail'));
    seedEvent(makeEvent(5, 'evt-ok'));
    seedRsvp('evt-fail', 'user-bad');
    seedRsvp('evt-ok', 'user-good');

    mockSendPushToUser
      .mockRejectedValueOnce(new Error('push failed'))
      .mockResolvedValueOnce(undefined);

    await sendEventReminders();

    expect(mockSendPushToUser).toHaveBeenCalledTimes(2);
  });
});
