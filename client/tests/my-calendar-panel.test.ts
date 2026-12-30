// A person's own calendar (D10-11-05): what they said they go to, or every event of their communities, grouped by day,
// each read again when what is shown changes, and the same taken away as one .ics file.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

let asked: string[];
let reply: (url: string) => { status: number; body: unknown; text?: string };
let gate: Promise<void> | null = null;
vi.mock('../js/core/globals.ts', () => ({ getAPI: () => 'https://bridge.test' }));
vi.mock('../js/core/api-fetch.ts', () => ({
  apiFetch: async (url: string) => {
    asked.push(url.replace('https://bridge.test/api', ''));
    const r = reply(url);
    if (gate) await gate;
    if (r.status === 0) throw new Error('offline');
    return { ok: r.status < 300, status: r.status, json: async () => r.body, text: async () => r.text ?? '' } as Response;
  },
}));

import MyCalendarPanel from '../js/core/calendar/MyCalendarPanel.svelte';

const at = (days: number, hour: number) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(hour, 30, 0, 0); return d.toISOString(); };
const EVENTS = [
  { id: 'a', serverId: 's1', serverName: 'Book club', title: 'Reading', location: 'Library', nextAt: at(1, 18), endsAt: null, repeats: 'weekly', myRsvp: 'going' },
  { id: 'b', serverId: 's2', serverName: 'Chess', title: 'Blitz night', location: null, nextAt: at(1, 20), endsAt: null, repeats: null, myRsvp: 'interested' },
  { id: 'c', serverId: 's1', serverName: 'Book club', title: 'Swap', location: null, nextAt: at(3, 11), endsAt: null, repeats: 'monthly', myRsvp: null },
];

describe('MyCalendarPanel', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => { gate = null; asked = []; reply = () => ({ status: 200, body: { events: EVENTS.slice(0, 2), max: 300 } }); });
  afterEach(() => cleanup());

  const openIt = async () => {
    render(MyCalendarPanel);
    flushSync(() => BridgeRegistry.call('openMyCalendar'));
    return screen.findByRole('dialog', { name: 'My calendar' });
  };

  it('shows what one goes to, by day, with the community, the place, the repetition and the answer', async () => {
    await openIt();
    const day = await screen.findByRole('region', { name: new Date(EVENTS[0]!.nextAt).toLocaleDateString('en', { weekday: 'long', day: 'numeric', month: 'long' }) });
    expect(day.textContent).toContain('Reading');
    expect(day.textContent).toContain('Book club · Library');
    expect(day.textContent).toContain('Repeats every week · Going');
    expect(day.textContent).toContain('Blitz night');
    expect(day.textContent).toContain('Interested');
    expect(asked[0]).toMatch(/^\/account\/calendar\?from=.+&until=.+$/);
    expect(asked[0]).not.toContain('all=1');
  });

  it('every event of the communities, a longer time, and nothing to show said in words', async () => {
    await openIt();
    await screen.findByText('Reading');
    reply = () => ({ status: 200, body: { events: EVENTS, max: 3 } });
    await fireEvent.click(screen.getByLabelText('All events of my communities'));
    expect(await screen.findByText('Swap')).toBeTruthy();
    expect(asked.at(-1)).toContain('all=1');
    expect(screen.getByText(/Repeats every month/)).toBeTruthy();
    expect(screen.getByText(/Only the first 300 events are shown/)).toBeTruthy();
    reply = () => ({ status: 200, body: { events: [], max: 300 } });
    await fireEvent.change(screen.getByLabelText(/Time ahead/), { target: { value: '92' } });
    expect(await screen.findByText('Your communities have no events in this time.')).toBeTruthy();
    const q = new URLSearchParams(asked.at(-1)!.split('?')[1]);
    expect(new Date(q.get('until')!).getTime() - new Date(q.get('from')!).getTime()).toBe(92 * 86_400_000);
    await fireEvent.click(screen.getByLabelText("What I'm going to"));
    expect(await screen.findByText("You haven't said you're going to any event in this time.")).toBeTruthy();
  });

  it('says when the calendar cannot be read, also without a connection', async () => {
    reply = () => ({ status: 500, body: {} });
    await openIt();
    expect((await screen.findByRole('alert')).textContent).toBe('The calendar could not be read.');
    reply = () => ({ status: 0, body: {} });
    await fireEvent.click(screen.getByLabelText('All events of my communities'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The calendar could not be read.'));
  });

  it('downloads the same events as one .ics file, and says when it cannot', async () => {
    const created = vi.fn(() => 'blob:x');
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: created, revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await openIt();
    await screen.findByText('Reading');
    reply = (url) => (url.includes('/ics') ? { status: 200, body: {}, text: 'BEGIN:VCALENDAR' } : { status: 200, body: { events: EVENTS } });
    await fireEvent.click(screen.getByRole('button', { name: 'Download .ics' }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(asked.at(-1)).toMatch(/^\/account\/calendar\/ics\?from=/);
    expect(created).toHaveBeenCalledOnce();
    reply = () => ({ status: 403, body: {} });
    await fireEvent.click(screen.getByRole('button', { name: 'Download .ics' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The calendar file could not be downloaded.');
    click.mockRestore();
  });

  it('only the newest read is shown when one changes what to show quickly, and a daily event says so', async () => {
    reply = () => ({ status: 200, body: { events: [EVENTS[1]] } });
    await openIt();
    await screen.findByText('Blitz night');
    // A slow read of every event, then at once a read of one's own: the slow answer, when it comes, shows nothing.
    let release!: () => void;
    gate = new Promise<void>((r) => { release = r; });
    reply = () => ({ status: 200, body: { events: [EVENTS[2]] } });
    await fireEvent.click(screen.getByLabelText('All events of my communities'));
    const daily = { ...EVENTS[0]!, id: 'd', title: 'Standup', repeats: 'daily' };
    reply = () => ({ status: 200, body: { events: [daily] } });
    await fireEvent.click(screen.getByLabelText("What I'm going to"));
    gate = null;
    release();
    expect(await screen.findByText(/Repeats every day/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Swap')).toBeNull();
    // An answer that is not a list shows no events.
    reply = () => ({ status: 200, body: { events: 'not a list' } });
    await fireEvent.click(screen.getByLabelText('All events of my communities'));
    expect(await screen.findByText('Your communities have no events in this time.')).toBeTruthy();
  });

  it('closes with its button and with Escape', async () => {
    await openIt();
    await fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    flushSync(() => BridgeRegistry.call('openMyCalendar'));
    await fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
