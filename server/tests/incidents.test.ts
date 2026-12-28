// The rules of incidents and of the public status (D10-39-01, -07, -08, -09): what staff may write, how a part's state
// comes from the service's own checks and from open incidents, what the public sees, and the Atom feed.
import {
  PARTS, SHOWN_FOR_MS, TEXT_MAX, TITLE_MAX, atomFeed, openingOf, overall, partStates, partsOf, publicIncident,
  severityOf, stageOf, stillShown, textOf, type Incident,
} from '../lib/incidents';

const incident = (over: Partial<Incident> = {}): Incident => ({
  id: 'i1', title: 'Messages arrive late', severity: 'major', stage: 'investigating', parts: ['messaging'],
  maintenance: false, updates: [{ at: 1000, stage: 'investigating', text: 'We are looking into it.' }], postmortem: null,
  startedAt: 1000, resolvedAt: null, updatedAt: 1000, ...over,
});

describe('what staff may write', () => {
  it('keeps text within its length, without control characters, with line breaks', () => {
    expect(textOf('  a\r\nb\u0007c ', 10)).toBe('a\nbc');
    expect(textOf('x'.repeat(11), 10)).toBeNull();
    expect(textOf('   ', 10)).toBeNull();
    expect(textOf(5, 10)).toBeNull();
  });

  it('knows the severities, stages and parts', () => {
    expect(severityOf('critical')).toBe('critical');
    expect(severityOf('apocalyptic')).toBeNull();
    expect(stageOf('monitoring')).toBe('monitoring');
    expect(stageOf('done')).toBeNull();
    expect(partsOf(['voice', 'media'])).toEqual(['voice', 'media']);
    for (const bad of [[], ['voice', 'voice'], ['database'], 'voice', [...PARTS, 'messaging']]) expect(partsOf(bad)).toBeNull();
  });

  it('opens an incident only with a title, severity, parts and first words, and never already resolved', () => {
    const good = { title: 'Calls drop', severity: 'minor', parts: ['voice'], text: 'Some calls drop.' };
    expect(openingOf(good)).toEqual({ ok: true, title: 'Calls drop', severity: 'minor', parts: ['voice'], maintenance: false, text: 'Some calls drop.', stage: 'investigating' });
    expect(openingOf({ ...good, maintenance: true, stage: 'identified' })).toMatchObject({ ok: true, maintenance: true, stage: 'identified' });
    expect(openingOf({ ...good, title: 'x'.repeat(TITLE_MAX + 1) })).toEqual({ ok: false, field: 'title' });
    expect(openingOf({ ...good, severity: 'x' })).toEqual({ ok: false, field: 'severity' });
    expect(openingOf({ ...good, parts: [] })).toEqual({ ok: false, field: 'parts' });
    expect(openingOf({ ...good, text: 'x'.repeat(TEXT_MAX + 1) })).toEqual({ ok: false, field: 'text' });
    expect(openingOf({ ...good, stage: 'resolved' })).toEqual({ ok: false, field: 'stage' });
    expect(openingOf({ ...good, stage: 'nope' })).toEqual({ ok: false, field: 'stage' });
  });
});

describe('the state of each part', () => {
  it('is operational until a check fails or an incident says otherwise', () => {
    expect(partStates({}, [])).toEqual({ messaging: 'operational', voice: 'operational', media: 'operational', 'sign-in': 'operational' });
    expect(partStates({ messaging: false, voice: true }, [])).toMatchObject({ messaging: 'outage', voice: 'operational' });
  });

  it('takes the worst of what was found and what open incidents say', () => {
    const states = partStates({ media: false }, [
      incident({ parts: ['messaging', 'media'], severity: 'minor' }),
      incident({ id: 'i2', parts: ['voice'], severity: 'critical' }),
      incident({ id: 'i3', parts: ['sign-in'], maintenance: true }),
      incident({ id: 'i4', parts: ['messaging'], stage: 'resolved', severity: 'critical' }),
    ]);
    expect(states).toEqual({ messaging: 'degraded', media: 'outage', voice: 'outage', 'sign-in': 'maintenance' });
    expect(overall(states)).toBe('outage');
    expect(overall(partStates({}, [incident({ maintenance: true })]))).toBe('maintenance');
  });

  it('lets a fault outrank planned work on the same part', () => {
    expect(partStates({}, [incident({ maintenance: true }), incident({ id: 'b', severity: 'minor' })]).messaging).toBe('degraded');
  });
});

describe('what the public sees', () => {
  it('only what staff wrote for the public', () => {
    const shown = publicIncident({ ...incident(), createdBy: 'staff-1' } as Incident);
    expect(Object.keys(shown).sort()).toEqual(['id', 'maintenance', 'parts', 'postmortem', 'resolvedAt', 'severity', 'stage', 'startedAt', 'title', 'updatedAt', 'updates']);
    expect(JSON.stringify(shown)).not.toContain('staff-1');
  });

  it('keeps a resolved incident for thirty days', () => {
    expect(stillShown(incident())).toBe(true);
    const resolved = incident({ stage: 'resolved', resolvedAt: 1000 });
    expect(stillShown(resolved, 1000 + SHOWN_FOR_MS)).toBe(true);
    expect(stillShown(resolved, 1001 + SHOWN_FOR_MS)).toBe(false);
    expect(stillShown(incident({ stage: 'resolved', resolvedAt: null }))).toBe(false);
  });
});

describe('the Atom feed', () => {
  it('lists incidents newest first with their updates and postmortem, escaped', () => {
    const feed = atomFeed([
      incident({ title: 'Old <one> & "two"', updatedAt: 1000 }),
      incident({ id: 'i2', title: 'New', stage: 'resolved', resolvedAt: 9000, updatedAt: 9000, postmortem: 'It was the disk.',
        updates: [{ at: 2000, stage: 'investigating', text: 'Looking' }, { at: 9000, stage: 'resolved', text: 'Fixed' }] }),
    ], 'https://bridge.example/');
    expect(feed.startsWith('<?xml version="1.0" encoding="utf-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">')).toBe(true);
    expect(feed).toContain('<id>https://bridge.example/api/status/incidents.atom</id>');
    expect(feed).toContain('<link rel="self" href="https://bridge.example/api/status/incidents.atom"/>');
    expect(feed.indexOf('[resolved] New')).toBeLessThan(feed.indexOf('Old'));
    expect(feed).toContain('Old &lt;one&gt; &amp; &quot;two&quot;');
    expect(feed).toContain('<id>https://bridge.example/api/status#incident-i2</id>');
    expect(feed).toContain('Postmortem\nIt was the disk.');
    expect(feed.indexOf('Fixed')).toBeLessThan(feed.indexOf('Looking'));
    expect(feed).toContain('<category term="major"/>');
    expect(feed).toContain(`<updated>${new Date(9000).toISOString()}</updated>`);
  });

  it('never takes its address from anything but an http(s) base, and works without one', () => {
    const feed = atomFeed([incident()], 'javascript:alert(1)', 5000);
    expect(feed).toContain('<id>urn:bridge:status:incidents</id>');
    expect(feed).toContain('<id>urn:uuid:i1</id>');
    expect(feed).not.toContain('javascript');
    expect(feed).not.toContain('rel="self"');
    expect(atomFeed([], '', 5000)).toContain(`<updated>${new Date(5000).toISOString()}</updated>`);
  });
});
