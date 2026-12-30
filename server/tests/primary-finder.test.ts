// server/tests/primary-finder.test.ts — which server of several regions takes the writes (db/postgres/primaryFinder.ts).
import { choosePrimary, parseDatabaseUrls, PrimaryFinder, timelineOfWalFile, type Probe } from '../db/postgres/primaryFinder';

const primary = (region: string, timeline: number, system = 'S1'): Probe => ({ region, reachable: true, standby: false, system, timeline, lagSeconds: null });
const standby = (region: string, lag = 0, system = 'S1'): Probe => ({ region, reachable: true, standby: true, system, timeline: null, lagSeconds: lag });
const down = (region: string): Probe => ({ region, reachable: false, error: 'ECONNREFUSED' });

describe('parseDatabaseUrls', () => {
  it('reads region=url pairs, and nothing set means one region as before', () => {
    expect(parseDatabaseUrls(undefined)).toBeNull();
    expect(parseDatabaseUrls('  ')).toBeNull();
    expect(parseDatabaseUrls('eu=postgresql://a/b, us=postgres://c/d')).toEqual([
      { region: 'eu', url: 'postgresql://a/b' }, { region: 'us', url: 'postgres://c/d' },
    ]);
  });

  it('refuses anything it would have to guess', () => {
    for (const bad of ['postgresql://a/b', 'eu=postgresql://a/b', 'EU=postgresql://a,us=postgresql://b', 'eu=http://a,us=postgresql://b',
      'eu=postgresql://a,eu=postgresql://b', '=postgresql://a,us=postgresql://b']) {
      expect(() => parseDatabaseUrls(bad)).toThrow(/DATABASE_URLS/);
    }
  });
});

describe('timelineOfWalFile', () => {
  it('reads the timeline from the first eight hexadecimal digits', () => {
    expect(timelineOfWalFile('000000010000000000000003')).toBe(1);
    expect(timelineOfWalFile('0000000A0000000000000003')).toBe(10);
    for (const bad of [null, '', 'xyz', '00000001000000000000000', '000000000000000000000003']) expect(timelineOfWalFile(bad)).toBeNull();
  });
});

describe('choosePrimary', () => {
  it('chooses the one primary; standbys and unreachable servers never take writes', () => {
    expect(choosePrimary([primary('eu', 1), standby('us')])).toEqual({ ok: true, region: 'eu', timeline: 1, fenced: [] });
    expect(choosePrimary([down('eu'), standby('us')])).toEqual({ ok: false, reason: 'no_primary', regions: [] });
  });

  it('after a promotion the higher timeline wins, and the old primary that comes back is fenced', () => {
    expect(choosePrimary([primary('eu', 1), primary('us', 2)])).toEqual({ ok: true, region: 'us', timeline: 2, fenced: ['eu'] });
    expect(choosePrimary([primary('us', 2), primary('eu', 1)])).toMatchObject({ region: 'us', fenced: ['eu'] });
  });

  it('refuses two primaries on one timeline, and servers of different clusters', () => {
    expect(choosePrimary([primary('eu', 3), primary('us', 3)])).toEqual({ ok: false, reason: 'split_brain', regions: ['eu', 'us'] });
    expect(choosePrimary([primary('eu', 1, 'S1'), standby('us', 0, 'S2')])).toEqual({ ok: false, reason: 'system_mismatch', regions: ['eu', 'us'] });
  });

  it('is the same on every node: the order of the probes does not matter', () => {
    const probes = [primary('eu', 1), primary('us', 2), standby('ap')];
    const reversed = [...probes].reverse();
    expect(choosePrimary(reversed)).toMatchObject({ ok: true, region: 'us', timeline: 2 });
    expect(choosePrimary(probes)).toMatchObject({ ok: true, region: 'us', timeline: 2 });
  });
});

describe('PrimaryFinder', () => {
  const endpoints = [{ region: 'eu', url: 'postgresql://eu/db' }, { region: 'us', url: 'postgresql://us/db' }];

  it('follows a failover and tells of the change once; the topology names regions only', async () => {
    let world: Probe[] = [primary('eu', 1), standby('us', 0.5)];
    const changes: Array<[string | null, string | null]> = [];
    const finder = new PrimaryFinder(endpoints, (from, to) => changes.push([from, to]), async (e) => world.find((p) => p.region === e.region)!);
    expect(finder.writeUrl()).toBeNull();
    await finder.check();
    expect(finder.writeUrl()).toBe('postgresql://eu/db');
    expect(finder.topology()).toMatchObject({
      writesTo: 'eu', refusal: null,
      regions: [{ region: 'eu', role: 'primary', lagSeconds: null }, { region: 'us', role: 'standby', lagSeconds: 0.5 }],
    });
    world = [down('eu'), standby('us')];
    await finder.check();
    expect(finder.writeUrl()).toBeNull();
    expect(finder.topology()).toMatchObject({ writesTo: null, refusal: 'no_primary' });
    world = [down('eu'), primary('us', 2)];
    await finder.check();
    expect(finder.writeUrl()).toBe('postgresql://us/db');
    world = [primary('eu', 1), primary('us', 2)];
    await finder.check();
    expect(finder.topology().regions).toEqual([
      { region: 'eu', role: 'fenced', lagSeconds: null }, { region: 'us', role: 'primary', lagSeconds: null },
    ]);
    expect(changes).toEqual([[null, 'eu'], ['eu', null], [null, 'us']]);
    expect(JSON.stringify(finder.topology())).not.toContain('postgresql://');
  });

  it('runs one check at a time, however often it is asked', async () => {
    let calls = 0;
    const finder = new PrimaryFinder(endpoints, () => {}, async (e) => { calls++; await new Promise((r) => setTimeout(r, 5)); return e.region === 'eu' ? primary('eu', 1) : standby('us'); });
    await Promise.all([finder.check(), finder.check(), finder.check()]);
    expect(calls).toBe(2);
  });
});
