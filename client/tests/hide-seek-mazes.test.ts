// Hide & Seek mazes a community builds (D10-20-02): a manager starts from the usual garden, moves the seeker, the hiders
// and the walls by fields, the editor reads it as the server does and names the first thing in the way, every change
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
const YARD = [{ kind: 'seeker', x: 4, z: 4 }, { kind: 'hiders', x: 20, z: 36 }, { kind: 'wall', x: 8, z: 8, w: 24, d: 1 }];

describe('HideSeekMazes', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => {
    sent = []; confirm.mockClear(); confirm.mockResolvedValue(true);
    replies = { 'GET ': [200, { courses: [], may: { change: true } }] };
  });
  afterEach(() => { cleanup(); });

  it('builds a maze from the usual garden, names what is in the way, undoes and saves it', async () => {
    replies['GET ?game=hide-and-seek'] = [200, { game: 'hide-and-seek', courses: [], may: { change: true } }];
    replies['POST '] = body => [201, { ...body, id: 'm1', version: 1 }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Hide & Seek 3D');
    await press('New course');
    expect((screen.getByRole('button', { name: 'Mini Golf' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('img').querySelectorAll('rect.wall')).toHaveLength(15);
    expect(screen.getByRole('button', { name: 'Wall 15' })).toBeTruthy();
    expect(save().disabled).toBe(true);
    await fireEvent.input(field('Course name'), { target: { value: 'Garden' } });
    expect(save().disabled).toBe(false);
    // The seeker moved onto a wall.
    await fireEvent.change(field('Across'), { target: { value: '6.5' } });
    await fireEvent.change(field('Along'), { target: { value: '6.5' } });
    expect((await screen.findByText('The seeker stands on or right next to a wall.')).getAttribute('role')).toBe('status');
    expect(save().disabled).toBe(true);
    await press('Undo');
    await press('Undo');
    await waitFor(() => expect(screen.queryByText(/seeker stands on/)).toBeNull());
    // A wall where the hiders start; then one across the whole garden.
    await press('Add a wall');
    expect(screen.getByRole('button', { name: 'Wall 16' }).getAttribute('aria-pressed')).toBe('true');
    expect(await screen.findByText('A wall stands where the hiders start, two units around their place.')).toBeTruthy();
    await fireEvent.change(field('Along'), { target: { value: '16' } });
    await fireEvent.change(field('Across'), { target: { value: '0' } });
    await fireEvent.change(field('Width'), { target: { value: '40' } });
    expect(await screen.findByText('The hiders cannot be reached from the seeker by walking.')).toBeTruthy();
    await fireEvent.change(field('Width'), { target: { value: '50' } });
    expect(await screen.findByText(/stay inside the garden/)).toBeTruthy();
    await fireEvent.change(field('Depth'), { target: { value: '' } });
    expect(field('Depth').value).toBe('2');
    await press('Undo');
    await press('Redo');
    await press('Remove');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Wall 16' })).toBeNull());
    await press('Hiders');
    expect(field('Across').value).toBe('20');
    await press('Save');
    await waitFor(() => expect(asked('POST ')).toHaveLength(1));
    const kept = asked('POST ')[0]!.body as { game: string; name: string; pieces: Array<{ kind: string }> };
    expect(kept.game).toBe('hide-and-seek');
    expect(kept.name).toBe('Garden');
    expect(kept.pieces.map(p => p.kind)).toEqual(['seeker', 'hiders', ...Array(15).fill('wall')]);
    await waitFor(() => expect(asked('GET ?game=hide-and-seek')).toHaveLength(2));
    expect(await screen.findByText('The course is kept; hosts can choose it now.')).toBeTruthy();
  });

  it('lists a maze with its walls for a member to look at only', async () => {
    replies['GET ?game=hide-and-seek'] = [200, { game: 'hide-and-seek', courses: [{ id: 'm1', name: 'Yard', walls: 1, version: 1, updatedAt: 1 }], may: { change: false } }];
    replies['GET /m1'] = [200, { id: 'm1', game: 'hide-and-seek', name: 'Yard', version: 1, pieces: YARD }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Hide & Seek 3D');
    expect(await screen.findByText('Walls (1 of 24)')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New course' })).toBeNull();
    await press('Look');
    expect(await screen.findByRole('button', { name: 'Wall 1' })).toBeTruthy();
    expect(field('Course name').disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await press('Close');
    expect(await screen.findByText('Yard')).toBeTruthy();
  });

  it('keeps a changed maze from its version, refuses a reply of another game and deletes', async () => {
    let list = 0;
    replies['GET ?game=hide-and-seek'] = () => (list++ === 0 ? [500, {}] : [200, { game: 'hide-and-seek', courses: [{ id: 'm1', name: 'Yard', walls: 1, version: 2, updatedAt: 1 }, { id: 'm2', name: 'Odd', version: 1, updatedAt: 1 }], may: { change: true } }]);
    replies['GET /m1'] = [200, { id: 'm1', game: 'hide-and-seek', name: 'Yard', version: 2, pieces: YARD }];
    replies['GET /m2'] = [200, { id: 'm2', game: 'last-one-standing', name: 'Odd', version: 1, pieces: YARD }];
    replies['PUT /m1'] = body => [200, { ...body, id: 'm1', version: 3 }];
    replies['DELETE /m1'] = [204, {}];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Hide & Seek 3D');
    await press('Try again');
    const edits = await screen.findAllByRole('button', { name: 'Edit' });
    await fireEvent.click(edits[1]!);
    expect(await screen.findByRole('alert')).toBeTruthy();
    await fireEvent.click(edits[0]!);
    await press('Wall 1');
    await fireEvent.change(field('Depth'), { target: { value: '2' } });
    await press('Save');
    await waitFor(() => expect(asked('PUT /m1')).toHaveLength(1));
    expect(asked('PUT /m1')[0]!.body).toMatchObject({ game: 'hide-and-seek', name: 'Yard', version: 2 });
    await press('Close');
    const deletes = await screen.findAllByRole('button', { name: 'Delete' });
    await fireEvent.click(deletes[0]!);
    await waitFor(() => expect(asked('DELETE /m1')).toHaveLength(1));
  });
});
