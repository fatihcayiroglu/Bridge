// Dodgeball Arena courts a community builds (D10-20-02): a manager starts from the usual court, sets its length, width
// and balls by fields, the editor reads it as the server does and names the first measure out of bounds, every change
// can be undone and redone; a member only looks. Only the network, the dialog and the server store are mocked.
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

const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const asked = (what: string) => sent.filter((s) => s.what === what);
const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

describe('DodgeballCourts', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => {
    sent = []; confirm.mockClear(); confirm.mockResolvedValue(true);
    replies = { 'GET ': [200, { courses: [], may: { change: true } }] };
  });
  afterEach(() => { cleanup(); });

  it('builds a court from the usual one, names the measure out of bounds, undoes and saves it', async () => {
    replies['GET ?game=dodgeball-arena'] = [200, { game: 'dodgeball-arena', courses: [], may: { change: true } }];
    replies['POST '] = body => [201, { ...body, id: 'd1', version: 1 }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Dodgeball Arena');
    await press('New course');
    expect((screen.getByRole('button', { name: 'Mini Golf' }) as HTMLButtonElement).disabled).toBe(true);
    expect([field('Length').value, field('Width').value, field('Balls').value]).toEqual(['24', '12', '5']);
    expect(screen.getByRole('img').querySelectorAll('circle.ball')).toHaveLength(5);
    expect(save().disabled).toBe(true);
    await fireEvent.input(field('Course name'), { target: { value: 'Gym' } });
    expect(save().disabled).toBe(false);
    await fireEvent.change(field('Length'), { target: { value: '12' } });
    expect((await screen.findByText('A court is 16 to 40 long.')).getAttribute('role')).toBe('status');
    expect(save().disabled).toBe(true);
    expect(screen.getByRole('img').querySelectorAll('circle')).toHaveLength(0);
    await press('Undo');
    await waitFor(() => expect(screen.queryByText(/is 16 to 40 long/)).toBeNull());
    await fireEvent.change(field('Balls'), { target: { value: '6' } });
    expect(await screen.findByText(/has 1 to 9 balls/)).toBeTruthy();
    await fireEvent.change(field('Width'), { target: { value: '30' } });
    expect(await screen.findByText('A court is 12 to 24 wide.')).toBeTruthy();
    await fireEvent.change(field('Width'), { target: { value: '' } });
    expect(field('Width').value).toBe('30');
    await press('Undo');
    await press('Redo');
    await press('Undo');
    await fireEvent.change(field('Width'), { target: { value: '16' } });
    await waitFor(() => expect(screen.getByRole('img').querySelectorAll('circle.ball')).toHaveLength(6));
    await press('Save');
    await waitFor(() => expect(asked('POST ')).toHaveLength(1));
    expect(asked('POST ')[0]!.body).toEqual({ game: 'dodgeball-arena', name: 'Gym', court: [24, 16, 6] });
    await waitFor(() => expect(asked('GET ?game=dodgeball-arena')).toHaveLength(2));
    expect(await screen.findByText('The course is kept; hosts can choose it now.')).toBeTruthy();
  });

  it('lists a court with its measures for a member to look at only', async () => {
    replies['GET ?game=dodgeball-arena'] = [200, { game: 'dodgeball-arena', courses: [{ id: 'd1', name: 'Gym', length: 16, width: 12, balls: 1, version: 1, updatedAt: 1 }], may: { change: false } }];
    replies['GET /d1'] = [200, { id: 'd1', game: 'dodgeball-arena', name: 'Gym', version: 1, court: [16, 12, 1] }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Dodgeball Arena');
    expect(await screen.findByText('16 × 12, 1 balls')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New course' })).toBeNull();
    await press('Look');
    expect((await screen.findByLabelText('Balls') as HTMLInputElement).value).toBe('1');
    expect(field('Course name').disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await press('Close');
    expect(await screen.findByText('Gym')).toBeTruthy();
  });

  it('keeps a changed court from its version, refuses a reply of another game and deletes', async () => {
    let list = 0;
    replies['GET ?game=dodgeball-arena'] = () => (list++ === 0 ? [500, {}] : [200, { game: 'dodgeball-arena', courses: [{ id: 'd1', name: 'Gym', length: 16, width: 12, balls: 1, version: 2, updatedAt: 1 }, { id: 'd2', name: 'Odd', version: 1, updatedAt: 1 }], may: { change: true } }]);
    replies['GET /d1'] = [200, { id: 'd1', game: 'dodgeball-arena', name: 'Gym', version: 2, court: [16, 12, 1] }];
    replies['GET /d2'] = [200, { id: 'd2', game: 'mini-football', name: 'Odd', version: 1, court: [16, 12, 1] }];
    replies['PUT /d1'] = body => [200, { ...body, id: 'd1', version: 3 }];
    replies['DELETE /d1'] = [204, {}];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Dodgeball Arena');
    await press('Try again');
    const edits = await screen.findAllByRole('button', { name: 'Edit' });
    await fireEvent.click(edits[1]!);
    expect(await screen.findByRole('alert')).toBeTruthy();
    await fireEvent.click(edits[0]!);
    await fireEvent.change(await screen.findByLabelText('Balls'), { target: { value: '3' } });
    await press('Save');
    await waitFor(() => expect(asked('PUT /d1')).toHaveLength(1));
    expect(asked('PUT /d1')[0]!.body).toEqual({ game: 'dodgeball-arena', name: 'Gym', court: [16, 12, 3], version: 2 });
    await press('Close');
    const deletes = await screen.findAllByRole('button', { name: 'Delete' });
    await fireEvent.click(deletes[0]!);
    await waitFor(() => expect(asked('DELETE /d1')).toHaveLength(1));
  });
});
