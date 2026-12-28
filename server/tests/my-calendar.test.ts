// D10-11-05: the stretch of a person's calendar, what is left out of it, and the many-event iCalendar file.
jest.mock('../db/repositories', () => ({ Channels: { findByIdAndServer: jest.fn() }, Members: { findByUser: jest.fn() } }));
jest.mock('../db/repositories/ServerEventRepository.js', () => ({ ServerEvents: { findForPerson: jest.fn() } }));
jest.mock('../lib/permissions', () => ({ ...jest.requireActual('../lib/permissions'), resolvePermissions: jest.fn() }));
jest.mock('../middleware/auth', () => ({ authMiddleware: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: 'me' }; next(); } }));
jest.mock('../middleware/rateLimit', () => ({ limits: new Proxy({}, { get: () => () => (_r: unknown, _s: unknown, n: () => void) => n() }) }));

import express from 'express';
import request from 'supertest';
import { Channels, Members } from '../db/repositories';
import { ServerEvents } from '../db/repositories/ServerEventRepository.js';
import { PERMS, resolvePermissions } from '../lib/permissions';
import router, { CALENDAR_MAX_DAYS, calendarOf, windowOf } from '../routes/myCalendar';
import { eventToICalendar, eventsToICalendar } from '../lib/icalendar';

const now = new Date('2027-03-01T10:00:00Z');
const row = (id: string, server: string, channel: string | null) => ({
  id, server_id: server, channel_id: channel, title: id, description: null, location: null, starts_at: now, ends_at: null,
  status: 'scheduled', updated_at: now, recurrence_freq: null, recurrence_count: null, recurrence_skips: null, activity: null,
  server_name: server, next_occurrence_at: now, my_rsvp: 'going',
});

describe('the stretch of a calendar', () => {
  it('is the next 31 days by default, only what one answered, and at most 92 days', () => {
    expect(windowOf({}, now)).toEqual({ from: now, until: new Date('2027-04-01T10:00:00Z'), mine: true });
    expect(windowOf({ all: '1' }, now)?.mine).toBe(false);
    expect(windowOf({ all: '0' }, now)?.mine).toBe(true);
    expect(windowOf({ until: new Date(now.getTime() + CALENDAR_MAX_DAYS * 86_400_000).toISOString() }, now)).not.toBeNull();
    for (const bad of [{ until: new Date(now.getTime() + (CALENDAR_MAX_DAYS + 1) * 86_400_000).toISOString() },
      { until: now.toISOString() }, { from: 'x' }, { from: ['a'] }, { from: 'y'.repeat(41) }, { all: 'yes' }]) {
      expect(windowOf(bad, now)).toBeNull();
    }
  });
});

describe('what a calendar leaves out', () => {
  beforeEach(() => jest.clearAllMocks());

  it('communities one was banned from, and events in channels one cannot see, asking once a channel', async () => {
    (Members.findByUser as jest.Mock).mockResolvedValue([{ serverId: 'a' }, { serverId: 'a' }, { serverId: 'b', banned: true }, { serverId: '' }]);
    (ServerEvents.findForPerson as jest.Mock).mockResolvedValue([row('open', 'a', null), row('seen', 'a', 'c1'), row('seen2', 'a', 'c1'), row('hidden', 'a', 'c2'), row('gone', 'a', 'c3')]);
    (Channels.findByIdAndServer as jest.Mock).mockImplementation(async (id: string) => (id === 'c3' ? null : { _id: id }));
    (resolvePermissions as jest.Mock).mockImplementation(async (_u: string, _s: string, ch: string) => {
      if (ch === 'c2') throw new Error('no');
      return PERMS.VIEW_CHANNELS;
    });
    const out = await calendarOf('me', { from: now, until: now, mine: true });
    expect(out.map((e) => e.id)).toEqual(['open', 'seen', 'seen2']);
    expect((ServerEvents.findForPerson as jest.Mock).mock.calls[0]![1]).toEqual(['a']);
    expect(resolvePermissions).toHaveBeenCalledTimes(2);
  });

  it('answers the route with the events and refuses a stretch that is not one', async () => {
    (Members.findByUser as jest.Mock).mockResolvedValue([{ serverId: 'a' }]);
    (ServerEvents.findForPerson as jest.Mock).mockResolvedValue([row('open', 'a', null)]);
    const app = express();
    app.use('/account/calendar', router);
    const list = await request(app).get('/account/calendar').expect(200);
    expect(list.body.events).toEqual([expect.objectContaining({ id: 'open', serverName: 'a', myRsvp: 'going' })]);
    expect(list.headers['cache-control']).toBe('private, no-store');
    await request(app).get('/account/calendar?all=2').expect(400);
    await request(app).get('/account/calendar/ics?from=nope').expect(400);
    const file = await request(app).get('/account/calendar/ics').expect(200);
    expect(file.text).toContain('X-WR-CALNAME:Bridge');
    expect(file.text.match(/BEGIN:VEVENT/g)).toHaveLength(1);
  });
});

describe('many events in one iCalendar file', () => {
  it('writes each as its own VEVENT inside one calendar, and one event as before', () => {
    const a = { id: 'a', title: 'One', starts_at: now };
    const b = { id: 'b', title: 'Two, three', starts_at: now, status: 'cancelled' };
    const both = eventsToICalendar([a, b], { host: 'h.example', now, name: 'Mine; all' });
    expect(both.match(/BEGIN:VCALENDAR/g)).toHaveLength(1);
    expect(both.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(both).toContain('X-WR-CALNAME:Mine\\; all');
    expect(both).toContain('SUMMARY:Two\\, three');
    expect(both).toContain('STATUS:CANCELLED');
    expect(eventsToICalendar([], { host: 'bad host', now })).toBe('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Bridge//Community Events//EN\r\nCALSCALE:GREGORIAN\r\nMETHOD:PUBLISH\r\nEND:VCALENDAR\r\n');
    expect(eventToICalendar(a, { host: 'bad host', now })).toContain('UID:a@bridge.invalid');
  });
});
