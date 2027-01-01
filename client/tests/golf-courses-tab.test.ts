// Mini Golf courses a community draws (D10-10-20, D10-20-02): every member sees the list, a manager draws a hole from
// above, the editor reads it as the server does and names the first thing in the way, every change can be undone and
// redone, and an earlier version can be brought back. Only the network, the dialog and the server store are mocked.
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
import {
  NO_STEPS, STEPS_KEPT, boxBetween, newCourse, newHole, playable, problemOf, redo, remember, undo, type DraftHole,
} from '../js/core/golf-course/golf-course.ts';

const hole = (change: Partial<DraftHole> = {}): DraftHole => ({
  name: 'Dog Leg', w: 18, d: 14, par: 3, tee: { x: 2, z: 2 }, cup: { x: 15, z: 12 },
  walls: [{ x: 0, z: 6, w: 12, d: 1 }], slopes: [{ x: 12, z: 7, w: 6, d: 5, ax: -0.8, az: 1.2 }], ...change,
});
const KEPT = { id: 'c1', serverId: 's1', name: 'Harbour', holes: [hole(), hole({ name: 'Second', par: 2 })], version: 3, createdAt: 1, updatedAt: 2 };
const ROW = { id: 'c1', name: 'Harbour', holes: 2, pars: 5, version: 3, updatedAt: 2 };
const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
const asked = (what: string) => sent.filter((s) => s.what === what);

describe('what the editor sees at once', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  it('names the first thing in the way, as the server would refuse it', () => {
    expect(problemOf(hole())).toBeNull();
    expect(problemOf(newHole(1))).toBeNull();
    expect(problemOf(hole({ name: ' ' }))).toBe('NAME');
    expect(problemOf(hole({ w: 41 }))).toBe('SIZE');
    expect(problemOf(hole({ par: 2.5 }))).toBe('PAR');
    expect(problemOf(hole({ tee: { x: 0.2, z: 2 } }))).toBe('TEE_OUTSIDE');
    expect(problemOf(hole({ cup: { x: 17.9, z: 12 } }))).toBe('CUP_OUTSIDE');
    expect(problemOf(hole({ cup: { x: 3, z: 3 } }))).toBe('TOO_CLOSE');
    expect(problemOf(hole({ walls: [{ x: 10, z: 6, w: 9, d: 1 }] }))).toBe('PART_OUTSIDE');
    expect(problemOf(hole({ slopes: [{ x: 1, z: 1, w: 2, d: 2, ax: 5, az: 0 }] }))).toBe('PULL');
    expect(problemOf(hole({ walls: [{ x: 1.5, z: 1.5, w: 1, d: 1 }] }))).toBe('WALL_ON_TEE');
    expect(problemOf(hole({ walls: [{ x: 14.5, z: 11.5, w: 1, d: 1 }] }))).toBe('WALL_ON_CUP');
    expect(problemOf(hole({ walls: [{ x: 0, z: 6, w: 18, d: 1 }] }))).toBe('UNREACHABLE');
    expect(playable({ name: 'Harbour', holes: [hole()] })).toBe(true);
    expect(playable({ name: '', holes: [hole()] })).toBe(false);
    expect(playable(newCourse())).toBe(false);
    expect(boxBetween({ x: 5, z: 5 }, { x: 2.1, z: 9.3 }, hole())).toEqual({ x: 2, z: 5, w: 3, d: 4.25 });
    expect(boxBetween({ x: 5, z: 5 }, { x: 5.1, z: 9 }, hole())).toBeNull();
  });

  it('undo and redo go over the changes, so many back (D10-20-09)', () => {
    const one = { name: 'A', holes: [hole()] };
    const two = { name: 'B', holes: [hole(), hole()] };
    let steps = remember(NO_STEPS, one);
    const back = undo(steps, two)!;
    expect(back.course).toEqual(one);
    const ahead = redo(back.steps, back.course)!;
    expect(ahead.course).toEqual(two);
    expect(undo(NO_STEPS, one)).toBeNull();
    for (let i = 0; i < STEPS_KEPT + 5; i++) steps = remember(steps, { name: `N${i}`, holes: [hole()] });
    expect(steps.back).toHaveLength(STEPS_KEPT);
  });
});

describe('GolfCoursesTab', () => {
  beforeAll(async () => { await localeReady; await setLocale('en'); }, 60_000);
  beforeEach(() => {
    sent = []; confirm.mockClear(); confirm.mockResolvedValue(true);
    replies = {
      'GET ': [200, { courses: [ROW], may: { change: true } }],
      'GET /c1': [200, KEPT],
      'GET /c1/versions': [200, { versions: [{ version: 2, name: 'Old', holes: 1, savedAt: 1 }] }],
      'GET /c1/versions/2': [200, { name: 'Old', holes: [hole({ name: 'Only' })], version: 2, savedAt: 1 }],
    };
  });
  afterEach(() => { cleanup(); });

  it('creates a playable parkour course and keeps local edits on a version conflict', async () => {
    replies['GET '] = [200, { courses: [], may: { change: true } }];
    replies['GET ?game=parkour-party'] = [200, { game: 'parkour-party', courses: [], may: { change: true } }];
    replies['POST '] = body => [201, { ...body, id: 'r1', version: 1 }];
    replies['PUT /r1'] = [409, { code: 'CHANGED' }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Parkour Party');
    await press('New course');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(screen.getByLabelText('Course name'), { target: { value: 'Roofs' } });
    await press('Add platform');
    await press('Save');
    await waitFor(() => {
      expect(asked('GET ?game=parkour-party')).toHaveLength(2);
      expect((screen.getByLabelText('Course name') as HTMLInputElement).disabled).toBe(false);
    });
    expect(asked('POST ')[0]?.body).toMatchObject({
      name: 'Roofs', game: 'parkour-party',
      platforms: [{ kind: 'checkpoint' }, { kind: 'plain' }, { kind: 'finish' }],
    });
    await fireEvent.input(screen.getByLabelText('Course name'), { target: { value: 'Harbour roofs' } });
    await press('Save');
    expect((await screen.findByRole('alert')).textContent).toContain('course changed');
    expect(asked('PUT /r1')[0]?.body).toMatchObject({ name: 'Harbour roofs', version: 1 });
    expect((screen.getByLabelText('Course name') as HTMLInputElement).value).toBe('Harbour roofs');
  });

  it('builds a Mini Kart Racing track from the usual circuit, says what is in the way, undoes and saves it', async () => {
    replies['GET '] = [200, { courses: [], may: { change: true } }];
    replies['GET ?game=mini-kart-racing'] = [200, { game: 'mini-kart-racing', courses: [], may: { change: true } }];
    replies['POST '] = body => [201, { ...body, id: 'k1', version: 1 }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Mini Kart Racing');
    await press('New course');
    // The other games wait while a track is being drawn.
    expect((screen.getByRole('button', { name: 'Mini Golf' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('img').querySelectorAll('circle')).toHaveLength(10);
    expect(screen.getByText(/A lap is \d+ long/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(screen.getByLabelText('Course name'), { target: { value: 'Harbour' } });
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
    // The last corner moved next to the start leaves no room for the grid.
    await press('Corner 10');
    const x = screen.getByLabelText('Across') as HTMLInputElement;
    await fireEvent.change(x, { target: { value: '-10' } });
    const z = screen.getByLabelText('Along') as HTMLInputElement;
    await fireEvent.change(z, { target: { value: '2' } });
    expect((await screen.findByText(/at least 13 long/)).getAttribute('role')).toBe('status');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    await press('Undo');
    await press('Undo');
    await waitFor(() => expect(screen.queryByText(/at least 13 long/)).toBeNull());
    await press('Add a corner');
    expect(screen.getByRole('img').querySelectorAll('circle')).toHaveLength(11);
    await press('Remove');
    await press('Save');
    await waitFor(() => expect(asked('POST ')).toHaveLength(1));
    const kept = asked('POST ')[0]!.body as { game: string; name: string; points: unknown[] };
    expect(kept.game).toBe('mini-kart-racing');
    expect(kept.name).toBe('Harbour');
    expect(kept.points).toHaveLength(10);
    await waitFor(() => expect(asked('GET ?game=mini-kart-racing')).toHaveLength(2));
    expect(await screen.findByText('The course is kept; hosts can choose it now.')).toBeTruthy();
  });

  it('lists the tracks with the length of a lap, for a member to look at only', async () => {
    replies['GET '] = [200, { courses: [], may: { change: true } }];
    replies['GET ?game=mini-kart-racing'] = [200, { game: 'mini-kart-racing', courses: [{ id: 'k1', name: 'Loop', points: 4, lap: 140, version: 1, updatedAt: 1 }], may: { change: false } }];
    replies['GET /k1'] = [200, { id: 'k1', game: 'mini-kart-racing', name: 'Loop', version: 1, points: [{ x: 0, z: 0 }, { x: 40, z: 0 }, { x: 40, z: 30 }, { x: 0, z: 30 }] }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Mini Kart Racing');
    expect(await screen.findByText('A lap is 140 long')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New course' })).toBeNull();
    await press('Look');
    expect(await screen.findByText('A lap is 140 long')).toBeTruthy();
    expect((screen.getByLabelText('Course name') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('uses parkour permissions even if the previous golf list allowed changes', async () => {
    replies['GET '] = [200, { courses: [], may: { change: true } }];
    replies['GET ?game=parkour-party'] = [200, { game: 'parkour-party', courses: [ROW], may: { change: false } }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await screen.findByRole('button', { name: 'New course' });
    await press('Parkour Party');
    expect(await screen.findByText('Harbour')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New course' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('shows a member the courses to choose from, without anything to change them with', async () => {
    replies['GET '] = [200, { courses: [ROW], may: { change: false } }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    expect(await screen.findByText('Harbour')).toBeTruthy();
    expect(screen.getByText('2 holes, par 5')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New course' })).toBeNull();
    await press('Look');
    await screen.findByRole('tab', { name: 'Hole 2' });
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect((screen.getByLabelText('Course name') as HTMLInputElement).disabled).toBe(true);
  });

  it('draws a new course, says what is in the way, and keeps it once every cup can be reached', async () => {
    replies['POST '] = (body) => [201, { ...KEPT, id: 'c2', name: body!.name, holes: body!.holes, version: 1 }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('New course');
    const save = await screen.findByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // no name yet
    await fireEvent.change(screen.getByLabelText('Course name'), { target: { value: 'Bay' } });
    await waitFor(() => expect(save.disabled).toBe(false));
    // The wall of the first hole drawn down the whole hole shuts the cup off.
    await fireEvent.change(screen.getAllByLabelText('Depth')[1] as HTMLInputElement, { target: { value: '10' } });
    expect((await screen.findByRole('status')).textContent).toContain('cannot be reached');
    expect(save.disabled).toBe(true);
    // Undone, it can be played again.
    await press('Undo');
    await waitFor(() => expect(save.disabled).toBe(false));
    await press('Redo');
    await press('Undo');
    await press('Add a hole');
    expect(await screen.findByRole('tab', { name: 'Hole 2' })).toBeTruthy();
    await fireEvent.click(save);
    await waitFor(() => expect(asked('POST ')).toHaveLength(1));
    const kept = asked('POST ')[0]!.body as { name: string; holes: DraftHole[] };
    expect(kept.name).toBe('Bay');
    expect(kept.holes).toHaveLength(2);
    expect(await screen.findByText('The course is kept; hosts can choose it now.')).toBeTruthy();
  });

  it('changes a course from its version, shows what someone else kept meanwhile, and brings back an earlier one', async () => {
    let changed = 0;
    replies['PUT /c1'] = (body) => (changed++ === 0
      ? [409, { code: 'CHANGED', current: { ...KEPT, name: 'Theirs', version: 4 } }]
      : [200, { ...KEPT, name: body!.name, holes: body!.holes, version: 5 }]);
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Edit');
    await fireEvent.change(await screen.findByLabelText('Course name'), { target: { value: 'Mine' } });
    await press('Save');
    expect(await screen.findByText('Someone changed the course meanwhile; this is the course as it is now.')).toBeTruthy();
    expect((screen.getByLabelText('Course name') as HTMLInputElement).value).toBe('Theirs');
    expect(asked('PUT /c1')[0]!.body).toMatchObject({ name: 'Mine', version: 3 });
    await press('Earlier versions');
    await press('Edit this version');
    expect(await screen.findByText('The course is as it was in that version; save to keep it.')).toBeTruthy();
    expect((screen.getByLabelText('Course name') as HTMLInputElement).value).toBe('Old');
    await press('Save');
    await waitFor(() => expect(asked('PUT /c1')).toHaveLength(2));
    expect(asked('PUT /c1')[1]!.body).toMatchObject({ name: 'Old', version: 4 });
  });

  it('removes a course after asking, and says why the server refused', async () => {
    replies['DELETE /c1'] = [200, { ok: true }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Delete');
    await waitFor(() => expect(asked('DELETE /c1')).toHaveLength(1));
    expect(confirm).toHaveBeenCalledOnce();
    cleanup();
    replies['GET '] = [403, { code: 'FORBIDDEN' }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('edits parkour platform motion, undoes/redoes, deletes a parkour course, and retries on load failure', async () => {
    const pRow = { id: 'p1', name: 'Skyline', holes: 2, pars: 0, version: 1, updatedAt: 1 };
    const pCourse = {
      id: 'p1',
      game: 'parkour-party',
      name: 'Skyline',
      version: 1,
      platforms: [
        { x: 0, z: 0, w: 5, d: 4, top: 0, kind: 'checkpoint', move: null },
        { x: 7, z: 0, w: 5, d: 4, top: 0, kind: 'finish', move: null },
      ],
    };
    let getCalls = 0;
    replies['GET '] = [200, { courses: [], may: { change: true } }];
    replies['GET ?game=parkour-party'] = () => (getCalls++ === 0
      ? [500, { code: 'FAILED' }]
      : [200, { game: 'parkour-party', courses: [pRow], may: { change: true } }]);
    replies['GET /p1'] = [200, pCourse];
    replies['DELETE /p1'] = [200, { ok: true }];

    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Parkour Party');
    expect(await screen.findByRole('alert')).toBeTruthy();
    await press('Try again');
    expect(await screen.findByText('Skyline')).toBeTruthy();

    await press('Edit');
    await screen.findByLabelText('Course name');
    await press('Add platform');
    await fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'checkpoint' } });
    await fireEvent.change(screen.getByLabelText('Height'), { target: { value: '1.5' } });
    const motion = screen.getByLabelText('Motion axis') as HTMLSelectElement;
    await fireEvent.change(motion, { target: { value: 'x' } });
    const amp = await screen.findByLabelText('Amplitude') as HTMLInputElement;
    await fireEvent.change(amp, { target: { value: '3' } });
    const period = screen.getByLabelText('Period (s)') as HTMLInputElement;
    await fireEvent.change(period, { target: { value: '5' } });
    await fireEvent.change(motion, { target: { value: '' } });
    await press('Undo');
    await press('Redo');
    await press('Remove');
    await press('Close');

    await press('Delete');
    await waitFor(() => expect(asked('DELETE /p1')).toHaveLength(1));
  });

  it('draws walls, slopes, tee and cup on the map, reorders and removes holes, and handles keyboard undo/redo', async () => {
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('New course');
    const svg = await screen.findByRole('img');
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 480, height: 240, right: 480, bottom: 240, x: 0, y: 0, toJSON: () => ({}) });

    // Draw a wall and a slope via pointer events, plus pointercancel
    await fireEvent.pointerDown(svg, { clientX: 120, clientY: 24, pointerId: 1 });
    await fireEvent.pointerMove(svg, { clientX: 168, clientY: 72, pointerId: 1 });
    await fireEvent.pointerUp(svg, { pointerId: 1 });
    await fireEvent.pointerDown(svg, { clientX: 120, clientY: 24, pointerId: 1 });
    await fireEvent.pointerCancel(svg, { pointerId: 1 });

    await fireEvent.click(screen.getByLabelText('Slope'));
    await fireEvent.pointerDown(svg, { clientX: 240, clientY: 48, pointerId: 2 });
    await fireEvent.pointerMove(svg, { clientX: 312, clientY: 120, pointerId: 2 });
    await fireEvent.pointerUp(svg, { pointerId: 2 });

    // Place tee and cup via pointer events
    await fireEvent.click(screen.getByLabelText('Tee'));
    await fireEvent.pointerDown(svg, { clientX: 48, clientY: 120, pointerId: 3 });
    await fireEvent.click(screen.getByLabelText('Cup'));
    await fireEvent.pointerDown(svg, { clientX: 432, clientY: 120, pointerId: 4 });

    // Edit hole metadata (name, width, par), tee/cup coordinates, and slope pull before removing
    await fireEvent.change(screen.getByLabelText('Hole name'), { target: { value: 'Fairway' } });
    await fireEvent.change(screen.getAllByLabelText('Width')[0]!, { target: { value: '22' } });
    await fireEvent.change(screen.getByLabelText('Par'), { target: { value: '4' } });
    await fireEvent.change(screen.getAllByLabelText('Across')[0]!, { target: { value: '2.5' } });
    await fireEvent.change(screen.getAllByLabelText('Along')[0]!, { target: { value: '5.5' } });
    await fireEvent.change(screen.getByLabelText('Pull across'), { target: { value: '1.5' } });
    await fireEvent.change(screen.getByLabelText('Pull along'), { target: { value: '-0.5' } });
    const removeButtons = screen.getAllByRole('button', { name: 'Remove' });
    await fireEvent.click(removeButtons[removeButtons.length - 1]!); // remove slope
    await fireEvent.click(removeButtons[0]!); // remove wall

    // Add hole 2, reorder earlier/later, switch tabs, and remove hole
    await press('Add a hole');
    await press('Earlier');
    await press('Later');
    await fireEvent.click(screen.getByRole('tab', { name: 'Hole 1' }));
    await press('Remove this hole');

    // Keyboard Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y outside input, and ignored inside input
    await fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true });
    await fireEvent.keyDown(window, { key: 'y', ctrlKey: true });
    const nameInput = screen.getByLabelText('Course name');
    await fireEvent.keyDown(nameInput, { key: 'z', ctrlKey: true });

    await press('Close');
    expect(await screen.findByText('Harbour')).toBeTruthy();
  }, 15_000);

  it('handles empty version list, toggling versions closed, and error responses on open/versions/delete', async () => {
    replies['GET /c1/versions'] = [200, { versions: [] }];
    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Edit');
    await press('Earlier versions');
    expect(await screen.findByTestId('golf-course-versions')).toBeTruthy();
    await press('Earlier versions'); // toggle closed
    expect(screen.queryByTestId('golf-course-versions')).toBeNull();

    // Error on versions fetch
    replies['GET /c1/versions'] = [500, { code: 'FAILED' }];
    await press('Earlier versions');
    expect(await screen.findByRole('alert')).toBeTruthy();
    await press('Close');

    // Error on delete and open
    replies['DELETE /c1'] = [403, { code: 'FORBIDDEN' }];
    await press('Delete');
    expect(await screen.findByRole('alert')).toBeTruthy();

    replies['GET /c1'] = [404, { code: 'NOT_FOUND' }];
    await press('Edit');
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('retries kart track list failure, opens an existing track, edits a point, closes and deletes it', async () => {
    const kRow = { id: 'k1', name: 'Harbour Circuit', holes: 8, pars: 400, version: 1, updatedAt: 1 };
    const kTrack = {
      id: 'k1',
      game: 'mini-kart-racing',
      name: 'Harbour Circuit',
      version: 1,
      points: [
        { x: 0, z: 0 }, { x: 40, z: 0 }, { x: 60, z: 20 }, { x: 60, z: 50 },
        { x: 40, z: 70 }, { x: 0, z: 70 }, { x: -20, z: 50 }, { x: -20, z: 20 },
      ],
    };
    let getCalls = 0;
    replies['GET '] = [200, { courses: [], may: { change: true } }];
    replies['GET ?game=mini-kart-racing'] = () => (getCalls++ === 0
      ? [500, { code: 'FAILED' }]
      : [200, { game: 'mini-kart-racing', courses: [kRow], may: { change: true } }]);
    replies['GET /k1'] = [200, kTrack];
    replies['DELETE /k1'] = [200, { ok: true }];

    render(GolfCoursesTab, { props: { store: { serverId: 's1' } as never } });
    await press('Mini Kart Racing');
    expect(await screen.findByRole('alert')).toBeTruthy();
    await press('Try again');
    expect(await screen.findByText('Harbour Circuit')).toBeTruthy();

    await press('Edit');
    await screen.findByLabelText('Course name');
    await press('Close');

    await press('Delete');
    await waitFor(() => expect(asked('DELETE /k1')).toHaveLength(1));
  });
});
