// Last One Standing floors a community builds (D10-20-02): a manager draws a square of tiles and gaps, the editor reads it
// as the server does and names the first thing in the way, the keyboard moves over the cells and switches them, every
// change can be undone and redone; a member only looks. Only the network, the dialog and the server store are mocked.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { localeReady, setLocale } from '../js/core/i18n/index.ts';

type Reply = [number, unknown] | ((body: Record<string, unknown> | undefined) => [number, unknown]);
let replies: Record<string, Reply>;
let sent: Array<{ what: string; body: unknown }>;
const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));
vi.mock('../js/core/globals.ts', () => ({ getAPI: () => 'https://bridge.test' }));
vi.mock('../js/core/server-settings/stores/serverSettingsStore.ts', () => ({ isStillCurrentServer: () => true }));
vi.mock('../js/core/api-fetch.ts', () => ({
  apiFetch: async (url: string, init?: RequestInit) => {
    const what = `${init?.method ?? 'GET'} ${url.replace('https://bridge.test/api/servers/s1/game-courses', '')}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ what, body });
    const reply = replies[what] ?? [500, {}];
    const [status, answer] = typeof reply === 'function' ? reply(body) : reply;
    return { ok: status < 300, status, json: async () => answer } as Response;
  },
}));

import GolfCoursesTab from '../js/core/server-settings/tabs/GolfCoursesTab.svelte';

const square = (n: number) => Array.from({ length: n }, () => '#'.repeat(n));
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const asked = (what: string) => sent.filter((s) => s.what === what);
const cell = (r: number, c: number) => screen.getByRole('button', { name: new RegExp(`^Row ${r}, column ${c}: `) }) as HTMLButtonElement;
const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;

describe('LastOneFloors', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => {
    sent = []; confirm.mockClear(); confirm.mockResolvedValue(true);
    replies = { 'GET ': [200, { courses: [], may: { change: true } }] };
  });
  afterEach(() => { cleanup(); });

  it('draws a floor, names what is in the way, moves by keyboard, undoes and saves it', async () => {
    replies['GET ?game=last-one-standing'] = [200, { game: 'last-one-standing', courses: [], may: { change: true } }];
    replies['POST '] = body => [201, { ...body, id: 'f1', version: 1 }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Last One Standing');
    await press('New course');
    expect((screen.getByRole('button', { name: 'Mini Golf' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByRole('button', { name: /^Row \d+, column \d+: tile$/ })).toHaveLength(144);
    expect(screen.getByText('12 × 12 · 144 tiles')).toBeTruthy();
    expect(save().disabled).toBe(true);
    await fireEvent.input(screen.getByLabelText('Course name'), { target: { value: 'Crossroads' } });
    expect(save().disabled).toBe(false);
    // A whole row of gaps cuts the floor in two.
    for (let c = 1; c <= 12; c++) await fireEvent.click(cell(6, c));
    expect(cell(6, 3).getAttribute('aria-pressed')).toBe('false');
    expect((await screen.findByText('Some tiles cannot be reached by running from the others.')).getAttribute('role')).toBe('status');
    expect(save().disabled).toBe(true);
    await press('Undo');
    await waitFor(() => expect(screen.queryByText(/cannot be reached by running/)).toBeNull());
    await press('Redo');
    expect(await screen.findByText(/cannot be reached by running/)).toBeTruthy();
    await press('Undo');
    // The keyboard: only one cell is in the tab order, and the arrows, Home and End move it.
    expect(cell(6, 12).tabIndex).toBe(0);
    await fireEvent.keyDown(cell(6, 12), { key: 'ArrowDown' });
    await waitFor(() => expect(document.activeElement).toBe(cell(7, 12)));
    await fireEvent.keyDown(cell(7, 12), { key: 'Home' });
    await waitFor(() => expect(document.activeElement).toBe(cell(7, 1)));
    await fireEvent.keyDown(cell(7, 1), { key: 'ArrowLeft' });
    await fireEvent.keyDown(cell(7, 1), { key: 'ArrowUp' });
    await waitFor(() => expect(document.activeElement).toBe(cell(6, 1)));
    await fireEvent.keyDown(cell(6, 1), { key: 'End' });
    await fireEvent.keyDown(cell(6, 12), { key: 'ArrowRight' });
    await fireEvent.keyDown(cell(6, 12), { key: 'a' });
    expect(cell(6, 12).tabIndex).toBe(0);
    expect(cell(1, 1).tabIndex).toBe(-1);
    // Fewer rows keep what was drawn; below ten is refused by the field and the floor stays.
    const size = screen.getByLabelText('Rows and columns') as HTMLInputElement;
    await fireEvent.change(size, { target: { value: '9' } });
    expect(size.value).toBe('12');
    await fireEvent.change(size, { target: { value: '12' } });
    await fireEvent.change(size, { target: { value: '10' } });
    expect(screen.getAllByRole('button', { name: /^Row \d+, column \d+: / })).toHaveLength(100);
    // The one tile left in the cut row was the twelfth; at ten the row is all gaps again, until one is a tile.
    expect(await screen.findByText(/cannot be reached by running/)).toBeTruthy();
    await fireEvent.click(cell(6, 10));
    expect(screen.getByText('10 × 10 · 91 tiles')).toBeTruthy();
    await fireEvent.change(size, { target: { value: '11' } });
    expect(cell(11, 11).getAttribute('aria-pressed')).toBe('true');
    await press('Undo');
    await press('Save');
    await waitFor(() => expect(asked('POST ')).toHaveLength(1));
    const kept = asked('POST ')[0]!.body as { game: string; name: string; rows: string[] };
    expect(kept).toEqual({ game: 'last-one-standing', name: 'Crossroads', rows: square(10).map((r, j) => (j === 5 ? '.........#' : r)) });
    await waitFor(() => expect(asked('GET ?game=last-one-standing')).toHaveLength(2));
    expect(await screen.findByText('The course is kept; hosts can choose it now.')).toBeTruthy();
  });

  it('names a floor with too few tiles, and a member only looks', async () => {
    replies['GET ?game=last-one-standing'] = [200, { game: 'last-one-standing', courses: [{ id: 'f1', name: 'Plain', side: 10, tiles: 100, version: 1, updatedAt: 1 }], may: { change: false } }];
    replies['GET /f1'] = [200, { id: 'f1', game: 'last-one-standing', name: 'Plain', version: 1, rows: square(10) }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Last One Standing');
    expect(await screen.findByText('10 × 10 · 100 tiles')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New course' })).toBeNull();
    await press('Look');
    expect(await screen.findByText('10 × 10 · 100 tiles')).toBeTruthy();
    expect(cell(1, 1).disabled).toBe(true);
    await fireEvent.click(cell(1, 1));
    expect(cell(1, 1).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await press('Close');
    expect(await screen.findByText('Plain')).toBeTruthy();
  });

  it('edits a kept floor, says when it has too few tiles, keeps it from its version and deletes it', async () => {
    const half = square(10).map((r, j) => (j < 5 ? r : '.'.repeat(10)));
    let list = 0;
    replies['GET ?game=last-one-standing'] = () => (list++ === 0 ? [500, {}] : [200, { game: 'last-one-standing', courses: [{ id: 'f1', name: 'Half', side: 10, tiles: 50, version: 2, updatedAt: 1 }], may: { change: true } }]);
    replies['GET /f1'] = [200, { id: 'f1', game: 'last-one-standing', name: 'Half', version: 2, rows: half }];
    replies['PUT /f1'] = body => [200, { ...body, id: 'f1', version: 3 }];
    replies['DELETE /f1'] = [204, {}];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Last One Standing');
    await press('Try again');
    await press('Edit');
    await screen.findByRole('button', { name: /^Row 1, column 1: / });
    await fireEvent.click(cell(1, 1));
    expect(await screen.findByText('A floor has at least 50 tiles.')).toBeTruthy();
    await fireEvent.click(cell(6, 1));
    await press('Save');
    await waitFor(() => expect(asked('PUT /f1')).toHaveLength(1));
    expect(asked('PUT /f1')[0]!.body).toMatchObject({ game: 'last-one-standing', name: 'Half', version: 2 });
    await press('Close');
    await press('Delete');
    await waitFor(() => expect(asked('DELETE /f1')).toHaveLength(1));
    expect(confirm).toHaveBeenCalled();
  });

  it('refuses a reply that is not a floor of this game', async () => {
    replies['GET ?game=last-one-standing'] = [200, { game: 'last-one-standing', courses: [{ id: 'f1', name: 'Odd', version: 1, updatedAt: 1 }], may: { change: true } }];
    replies['GET /f1'] = [200, { id: 'f1', game: 'mini-kart-racing', name: 'Odd', version: 1, rows: square(10) }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Last One Standing');
    await press('Edit');
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Row 1, column 1/ })).toBeNull();
  });
});
