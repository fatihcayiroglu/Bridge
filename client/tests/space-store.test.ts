// client/tests/space-store.test.ts — turning spaces on and off, and keeping them the same on every device (D10-16).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SpaceStore, SPACES_KEY, DEVICE_KEY, toRemovals, type ApplyTarget, type Snapshot, type SyncApi } from '../js/core/spaces/space-store.ts';
import { makeSpace, type Space } from '../js/core/spaces/space-model.ts';

const BEFORE: Snapshot = {
  theme: 'dark', mode: 'classic', density: 'comfortable', textSize: 'standard', memberList: true,
  cues: { volume: 60, sound: { message: true, mention: true, call: true, connectLost: true, connectBack: true, voiceJoin: true, voiceLeave: true }, channelMessages: false, show: true, announce: true, vibrate: false },
  device: { dnd: false, quietEnabled: false, quietStart: '22:00', quietEnd: '08:00' },
};

function fakeTarget(presenceOk = true) {
  const calls: Array<[string, unknown[]]> = [];
  const rec = (name: string) => (...args: unknown[]) => { calls.push([name, args]); };
  const target: ApplyTarget = {
    read: () => JSON.parse(JSON.stringify(BEFORE)),
    theme: rec('theme'), layout: rec('layout'), cues: rec('cues'), device: rec('device'),
    performance: rec('performance'), modules: rec('modules'),
    presence: async (choice) => { calls.push(['presence', [choice]]); return presenceOk; },
  };
  return { target, calls, last: (name: string) => [...calls].reverse().find(([n]) => n === name)?.[1] };
}

function fakeApi() {
  let server: { spaces: unknown[]; removed: unknown[]; version: number } = { spaces: [], removed: [], version: 0 };
  const api: SyncApi & { server: typeof server; down: boolean } = {
    get server() { return server; },
    set server(v) { server = v; },
    down: false,
    async get() { return api.down ? null : JSON.parse(JSON.stringify(server)); },
    async put(spaces, removed, version) {
      if (api.down) return null;
      if (version !== server.version) return 'conflict';
      server = { spaces: JSON.parse(JSON.stringify(spaces)), removed: JSON.parse(JSON.stringify(removed)), version: version + 1 };
      return { version: server.version };
    },
  };
  return api;
}

let clock = 1000;
const now = () => ++clock;

beforeEach(() => { localStorage.clear(); clock = 1000; });

describe('SpaceStore on one device', () => {
  it('turns a space on, keeps what the app had, and gives it back on leaving', async () => {
    const { target, calls, last } = fakeTarget();
    const store = new SpaceStore(target, null, now);
    const study = store.save(makeSpace('study', 'Study'))!;
    expect(calls).toEqual([]);
    const heard = vi.fn();
    const off = store.subscribe(heard);
    expect(await store.activate(study.id)).toBe(true);
    expect(store.active?.id).toBe(study.id);
    expect(last('theme')).toEqual(['midnight']);
    expect(last('layout')).toEqual(['focus', 'comfortable', 'large', false]);
    expect((last('cues')![0] as { volume: number; announce: boolean; sound: { message: boolean } })).toMatchObject({ volume: 40, announce: true, sound: { message: false } });
    expect(last('device')).toEqual([{ dnd: false, quietEnabled: true, quietStart: '22:00', quietEnd: '08:00' }]);
    expect(last('presence')).toEqual(['dnd']);
    expect(last('modules')).toEqual([['voiceMessages']]);
    expect(last('performance')).toEqual(['balanced']);
    expect(heard).toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(SPACES_KEY)!).before.theme).toBe('dark');

    store.leave();
    expect(store.active).toBeNull();
    expect(last('theme')).toEqual(['dark']);
    expect(last('layout')).toEqual(['classic', 'comfortable', 'standard', true]);
    expect(last('cues')).toEqual([BEFORE.cues]);
    expect(last('performance')).toEqual([null]);
    expect(last('modules')).toEqual([[]]);
    off();
    // Leaving twice gives back nothing a second time.
    calls.length = 0;
    store.leave();
    expect(calls).toEqual([]);
    expect(await store.activate('sp_nothing')).toBe(false);
  });

  it('keeps the first settings when one space follows another', async () => {
    const { target, last } = fakeTarget();
    const store = new SpaceStore(target, null, now);
    const a = store.save(makeSpace('gaming', 'Games'))!;
    const b = store.save(makeSpace('work', 'Work'))!;
    await store.activate(a.id);
    await store.activate(b.id);
    expect(last('theme')).toEqual(['light']);
    store.leave();
    expect(last('theme')).toEqual(['dark']);
  });

  it('goes through the spaces in order and then leaves them', async () => {
    const { target } = fakeTarget();
    const store = new SpaceStore(target, null, now);
    await store.next();
    const a = store.save(makeSpace('gaming', 'A'))!;
    const b = store.save(makeSpace('work', 'B'))!;
    await store.next();
    expect(store.activeId).toBe(a.id);
    await store.next();
    expect(store.activeId).toBe(b.id);
    await store.next();
    expect(store.activeId).toBeNull();
  });

  it('changes, orders and removes spaces, with at most twelve', async () => {
    const { target, last } = fakeTarget();
    const store = new SpaceStore(target, null, now);
    const made = Array.from({ length: 12 }, (_, i) => store.save(makeSpace('custom', `S${i}`))!);
    expect(store.save(makeSpace('custom', 'Thirteen'))).toBeNull();
    expect(store.save({ ...made[0], name: ' ' })).toBeNull();
    await store.activate(made[0].id);
    store.save({ ...made[0], theme: 'aurora' });
    await Promise.resolve();
    expect(last('theme')).toEqual(['aurora']);
    expect(store.spaces[0].updatedAt).toBeGreaterThan(made[0].updatedAt);
    store.move(made[0].id, 1);
    expect(store.spaces[1].id).toBe(made[0].id);
    store.move(made[0].id, -1);
    store.move(made[0].id, -1);
    store.move('sp_missing', 1);
    expect(store.spaces[0].id).toBe(made[0].id);
    store.remove(made[0].id);
    expect(store.active).toBeNull();
    expect(last('theme')).toEqual(['dark']);
    expect(store.spaces).toHaveLength(11);
    store.remove('sp_missing');
    expect(JSON.parse(localStorage.getItem(SPACES_KEY)!).removed[0].id).toBe(made[0].id);
  });

  it('lets this device keep its own layout, kept apart from the shared list', async () => {
    const { target, last } = fakeTarget();
    const store = new SpaceStore(target, null, now);
    const s = store.save(makeSpace('gaming', 'Games'))!;
    await store.activate(s.id);
    store.setOverride(s.id, { layout: { density: 'comfortable' }, performance: 'saver' });
    await Promise.resolve();
    expect(last('layout')).toEqual(['classic', 'comfortable', 'standard', true]);
    expect(last('performance')).toEqual(['saver']);
    expect(store.effective()?.performance).toBe('saver');
    expect(JSON.parse(localStorage.getItem(DEVICE_KEY)!)[s.id].performance).toBe('saver');
    expect(JSON.parse(localStorage.getItem(SPACES_KEY)!).spaces[0].performance).toBe('smooth');
    store.setOverride(s.id, {});
    expect(store.override(s.id)).toEqual({});
    store.setOverride('sp_other', { performance: 'saver' });
    expect(store.override('sp_other')).toEqual({ performance: 'saver' });
  });

  it('leaves status as it is for a space that says so, and reads what the app has now', async () => {
    const { target, calls } = fakeTarget();
    const store = new SpaceStore(target, null, now);
    const s = store.save(makeSpace('work', 'Work'))!;
    await store.activate(s.id);
    expect(calls.some(([n]) => n === 'presence')).toBe(false);
    expect(store.current()).toEqual({
      theme: 'dark', layout: { mode: 'classic', density: 'comfortable', textSize: 'standard', memberList: true },
      audio: { volume: 60, sounds: BEFORE.cues.sound, vibrate: false },
      notifications: { dnd: false, quiet: { enabled: false, start: '22:00', end: '08:00' }, channelMessages: false, show: true },
    });
    expect(store.effective()?.id).toBe(s.id);
    await store.apply('sp_missing');
  });

  it('starts from what this device kept, and survives what does not make sense', async () => {
    const { target } = fakeTarget();
    const first = new SpaceStore(target, null, now);
    const s = first.save(makeSpace('focus', 'Focus'))!;
    await first.activate(s.id);
    first.setOverride(s.id, { performance: 'smooth' });
    const second = new SpaceStore(target, null, now);
    expect(second.activeId).toBe(s.id);
    expect(second.override(s.id)).toEqual({ performance: 'smooth' });
    localStorage.setItem(SPACES_KEY, '{oops');
    localStorage.setItem(DEVICE_KEY, '{oops');
    const third = new SpaceStore(target, null, now);
    expect(third.spaces).toEqual([]);
    expect(third.override(s.id)).toEqual({});
    localStorage.setItem(SPACES_KEY, JSON.stringify({ spaces: [s, s, { id: 'bad' }], active: 'sp_gone', version: 'x', removed: 'x' }));
    localStorage.setItem(DEVICE_KEY, JSON.stringify({ [s.id]: { performance: 'nope' } }));
    const fourth = new SpaceStore(target, null, now);
    expect(fourth.spaces).toHaveLength(1);
    expect(fourth.activeId).toBeNull();
    expect(fourth.version).toBe(0);
    expect(fourth.override(s.id)).toEqual({});
  });

  it('a listener that fails does not stop the others', () => {
    const { target } = fakeTarget();
    const store = new SpaceStore(target, null, now);
    const second = vi.fn();
    store.subscribe(() => { throw new Error('x'); });
    store.subscribe(second);
    store.save(makeSpace('custom', 'X'));
    expect(second).toHaveBeenCalled();
  });
});

describe('keeping spaces the same on every device', () => {
  it('sends the list only when asked to, and reads what another device kept', async () => {
    const api = fakeApi();
    const one = new SpaceStore(fakeTarget().target, api, now);
    const a = one.save(makeSpace('gaming', 'Games'))!;
    await Promise.resolve();
    expect(api.server.version).toBe(0);
    expect(await one.setSync(true)).toBe('ok');
    expect(api.server.version).toBe(1);
    expect((api.server.spaces as Space[]).map((s) => s.id)).toEqual([a.id]);

    localStorage.clear();
    const two = new SpaceStore(fakeTarget().target, api, now);
    expect(await two.setSync(true)).toBe('ok');
    expect(two.spaces.map((s) => s.id)).toEqual([a.id]);
    expect(two.version).toBe(1);
    expect(await two.setSync(false)).toBe('ok');
    expect(two.syncing).toBe(false);
    expect(await two.pull()).toBe(false);
  });

  it('keeps the newer of a space changed on two devices, and a removal wins over an older change', async () => {
    const api = fakeApi();
    const { target } = fakeTarget();
    const here = new SpaceStore(target, api, now);
    await here.setSync(true);
    const a = here.save(makeSpace('gaming', 'Games'))!;
    const b = here.save(makeSpace('work', 'Work'))!;
    await new Promise((r) => setTimeout(r, 0));
    // Another device renamed one later and removed the other.
    const server = api.server.spaces as Space[];
    api.server = {
      spaces: [{ ...server.find((s) => s.id === a.id)!, name: 'Play', updatedAt: clock + 100 }],
      removed: [{ id: b.id, at: clock + 100 }],
      version: api.server.version + 1,
    };
    await here.activate(b.id);
    expect(await here.pull()).toBe(true);
    expect(here.spaces.map((s) => s.name)).toEqual(['Play']);
    expect(here.activeId).toBeNull();
  });

  it('keeps a space made here when the other device has never heard of it, and sends it', async () => {
    const api = fakeApi();
    const here = new SpaceStore(fakeTarget().target, api, now);
    const mine = here.save(makeSpace('study', 'Mine'))!;
    api.server = { spaces: [makeSpace('social', 'Theirs')], removed: [], version: 3 };
    const active = await here.activate(mine.id);
    expect(active).toBe(true);
    expect(await here.setSync(true)).toBe('ok');
    expect(here.spaces.map((s) => s.name)).toEqual(['Theirs', 'Mine']);
    expect(api.server.version).toBe(4);
    expect((api.server.spaces as Space[]).map((s) => s.name)).toEqual(['Theirs', 'Mine']);
  });

  it('reads and merges first when another device was faster', async () => {
    const api = fakeApi();
    const here = new SpaceStore(fakeTarget().target, api, now);
    await here.setSync(true);
    api.server = { spaces: [makeSpace('social', 'Theirs')], removed: [], version: 7 };
    here.save(makeSpace('study', 'Mine'));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(api.server.version).toBe(8);
    expect((api.server.spaces as Space[]).map((s) => s.name).sort()).toEqual(['Mine', 'Theirs']);
  });

  it('says when the account cannot be reached and keeps the spaces here', async () => {
    const api = fakeApi();
    api.down = true;
    const here = new SpaceStore(fakeTarget().target, api, now);
    here.save(makeSpace('study', 'Mine'));
    expect(await here.setSync(true)).toBe('failed');
    await here.push();
    expect(here.spaces).toHaveLength(1);
    const offline = new SpaceStore(fakeTarget().target, null, now);
    expect(await offline.setSync(true)).toBe('failed');
    await offline.push();
  });

  it('keeps the fifty newest removals', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `sp_${i}`, at: i + 1 }));
    const kept = toRemovals([...many, { id: 'sp_1', at: 99 }, { id: '', at: 3 }, { id: 'sp_x', at: -1 }, null]);
    expect(kept).toHaveLength(50);
    expect(kept[0]).toEqual({ id: 'sp_59', at: 60 });
    expect(toRemovals('x')).toEqual([]);
  });
});
