// The events panel's calendar file import (D10-19-06): only those who manage events see it; the file and the person's
// own time zone go to the server; what was made and each left-out event with its reason are shown; a file too large,
// not a calendar, or refused says so; the same file can be chosen again.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import ServerEventsPanel from '../js/core/ServerEventsPanel.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { setLocale } from '../js/core/i18n/index.ts';

const MANAGE_SERVER = 1 << 3;
const KEYS = ['apiFetch', 'socket', 'currentServer', 'openServerEvents', 'closeServerEvents'];
const response = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;
let permissions = MANAGE_SERVER;
let importReply: () => Response;
let apiFetch: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  await setLocale('en');
  permissions = MANAGE_SERVER;
  importReply = () => response({ created: 2, events: [], skipped: [{ uid: 'a', title: 'Old', reason: 'IN_THE_PAST' }, { uid: null, title: null, reason: 'NO_TITLE' }, { title: 'X', reason: 'SOMETHING_NEW' }] });
  apiFetch = vi.fn(async (url: string) => {
    if (url.includes('/me/permissions')) return response({ permissions });
    if (url.endsWith('/events/import')) return importReply();
    return response({ events: [], total: 0 });
  });
  BridgeRegistry.register('apiFetch', apiFetch as never);
  BridgeRegistry.register('currentServer', (() => ({ _id: 'srv-1', name: 'Club' })) as never);
  BridgeRegistry.register('socket', { on() {}, off() {} } as never);
});
afterEach(() => { cleanup(); for (const k of KEYS) BridgeRegistry.unregister(k); });

async function open(): Promise<void> {
  render(ServerEventsPanel);
  BridgeRegistry.call('openServerEvents');
  await waitFor(() => expect(document.querySelector('.events-panel')).not.toBeNull());
  for (let i = 0; i < 5; i += 1) { await tick(); await Promise.resolve(); }
}
const fileInput = () => document.querySelector<HTMLInputElement>('[data-testid="event-import-file"]')!;
async function choose(file: File | null): Promise<void> {
  Object.defineProperty(fileInput(), 'files', { configurable: true, value: file ? [file] : [] });
  await fireEvent.change(fileInput());
}
const ics = (text = 'BEGIN:VCALENDAR\r\nEND:VCALENDAR') => new File([text], 'club.ics', { type: 'text/calendar' });

it('is offered only to those who manage events', async () => {
  permissions = 0;
  await open();
  expect(document.querySelector('[data-testid="event-import"]')).toBeNull();
});

it('sends the file with the person’s own time zone and shows what was made and what was left out', async () => {
  await open();
  const click = vi.spyOn(fileInput(), 'click');
  (document.querySelector('[data-testid="event-import"]') as HTMLButtonElement).click();
  expect(click).toHaveBeenCalled();
  await choose(ics());
  const result = await waitFor(() => { const el = document.querySelector('[data-testid="event-import-result"]'); expect(el).not.toBeNull(); return el!; });
  const call = apiFetch.mock.calls.find(([url]) => String(url).endsWith('/events/import'))!;
  expect(call[0]).toBe('/api/servers/srv-1/events/import');
  expect(JSON.parse(call[1].body)).toEqual({ ics: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  expect(result.getAttribute('role')).toBe('status');
  expect(result.textContent).toContain('Events made: 2');
  expect(result.textContent).toContain('Left out: 3');
  expect(result.textContent).toContain('Old: has ended');
  expect(result.textContent).toContain('Untitled event: has no name');
  expect(result.textContent).toContain('X: could not be read');
  expect(apiFetch.mock.calls.filter(([url]) => String(url).includes('/events?')).length).toBeGreaterThanOrEqual(2);
  expect(fileInput().value).toBe('');
  (result.querySelector('button') as HTMLButtonElement).click();
  await waitFor(() => expect(document.querySelector('[data-testid="event-import-result"]')).toBeNull());
});

it('says when nothing new was made, and refuses a file too large before sending it', async () => {
  importReply = () => response({ created: 0, skipped: [] });
  await open();
  await choose(ics());
  await waitFor(() => expect(document.querySelector('[data-testid="event-import-result"]')?.textContent).toContain('No new events were made.'));
  apiFetch.mockClear();
  await choose(new File(['x'.repeat(513 * 1024)], 'big.ics'));
  await waitFor(() => expect(document.querySelector('.events-error')?.textContent).toBe('A calendar file can be at most 512 KB.'));
  expect(apiFetch.mock.calls.some(([url]) => String(url).endsWith('/events/import'))).toBe(false);
  await choose(null);
  expect(apiFetch.mock.calls.some(([url]) => String(url).endsWith('/events/import'))).toBe(false);
});

it.each([
  [() => response({ code: 'CALENDAR_INVALID' }, 400), 'This is not a calendar (.ics) file.'],
  [() => response({}, 403), 'Only people who can manage events can import them.'],
  [() => response({}, 500), 'The calendar file could not be imported. Try again.'],
  [() => { throw new Error('offline'); }, 'The calendar file could not be imported. Try again.'],
])('says why a file was refused', async (reply, text) => {
  importReply = reply as () => Response;
  await open();
  await choose(ics());
  await waitFor(() => expect(document.querySelector('.events-error')?.textContent).toBe(text));
  expect(document.querySelector('[data-testid="event-import-result"]')).toBeNull();
});

it('names every reason an event was left out, and reads an answer that lists none', async () => {
  const reasons = ['ALREADY_HERE', 'RECURRENCE_UNSUPPORTED', 'CANCELLED', 'CHANGED_OCCURRENCE', 'TIMEZONE_UNKNOWN', 'TOO_MANY'];
  importReply = () => response({ created: 0, skipped: reasons.map((reason, i) => ({ title: `E${i}`, reason })) });
  await open();
  await choose(ics());
  const result = await waitFor(() => { const el = document.querySelector('[data-testid="event-import-result"]'); expect(el).not.toBeNull(); return el!; });
  for (const words of ['already here (same name and start)', 'Bridge does not have this repetition', 'cancelled', 'a changed single date of a series', 'time zone not known', 'at most 50 events are taken from one file']) {
    expect(result.textContent).toContain(words);
  }
  (result.querySelector('button') as HTMLButtonElement).click();
  importReply = () => response({ created: 'x', skipped: 'none' });
  await choose(ics());
  await waitFor(() => expect(document.querySelector('[data-testid="event-import-result"]')?.textContent).toContain('No new events were made.'));
  importReply = () => response({ created: 0, skipped: [{ title: 5 }] });
  await choose(ics());
  await waitFor(() => expect(document.querySelector('[data-testid="event-import-result"]')?.textContent).toContain('Untitled event: could not be read'));
});

