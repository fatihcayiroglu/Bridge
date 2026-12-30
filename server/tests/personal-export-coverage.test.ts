// P10 (2026-12-10): every person-referencing table (the erasure policy's list) has exactly one export decision:
// read by GET /api/account/export, or excluded with a reason in lib/personalExportPolicy.ts.
import fs from 'fs';
import path from 'path';
import { LIFECYCLE } from '../lib/accountLifecycle';
import {
  ACCESS_REQUEST_NOTE, EXPORT_EXCLUSIONS, EXPORT_SPECIAL_TABLES, exportDecisionGaps,
} from '../lib/personalExportPolicy';
import { FILTERED_EXPORT_SOURCES } from '../lib/personalDataFilters';

const routeSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'account.ts'), 'utf8');

function exportSourceTables(): string[] {
  const start = routeSrc.indexOf('const EXPORT_SOURCES');
  const block = routeSrc.slice(start, routeSrc.indexOf('];', start));
  return [...block.matchAll(/table: '([a-z0-9_]+)'/g)].map(m => m[1]);
}

const personTables = [...new Set(LIFECYCLE.map(r => r.table))];
const filtered = FILTERED_EXPORT_SOURCES.map(s => s.table);
const exported = [...exportSourceTables(), ...EXPORT_SPECIAL_TABLES, ...filtered];

describe('personal-data export covers every person-referencing table', () => {
  it('reads the export source list from the route', () => {
    expect(exportSourceTables().length).toBeGreaterThan(20);
    // The special tables really are read by the route.
    for (const t of EXPORT_SPECIAL_TABLES) expect(routeSrc).toMatch(new RegExp(`FROM ${t} WHERE`));
  });

  it('has exactly one decision for each table, and no stale or duplicate exclusions', () => {
    expect(exportDecisionGaps(personTables, exported)).toEqual({ undecided: [], conflicting: [], stale: [], duplicated: [] });
  });

  it('reports a person-referencing table that has no decision (negative control)', () => {
    expect(exportDecisionGaps([...personTables, 'new_personal_table'], exported).undecided).toEqual(['new_personal_table']);
  });

  it('reports conflicting, stale and duplicated exclusions (negative controls)', () => {
    const extra = [...EXPORT_EXCLUSIONS,
      { table: 'messages', reason: 'SECRET' as const, why: 'x' },
      { table: 'gone_table', reason: 'SECRET' as const, why: 'x' },
      { table: 'refresh_tokens', reason: 'SECRET' as const, why: 'x' }];
    const gaps = exportDecisionGaps(personTables, exported, extra);
    expect(gaps.conflicting).toEqual(['messages']);
    expect(gaps.stale).toEqual(['gone_table']);
    expect(gaps.duplicated).toEqual(['refresh_tokens']);
  });

  it('keeps every secret-bearing table out of the export', () => {
    const secret = EXPORT_EXCLUSIONS.filter(e => e.reason === 'SECRET').map(e => e.table);
    for (const t of ['refresh_tokens', 'oauth_tokens', 'webauthn_credentials', 'user_ap_keys',
                     'push_subscriptions', 'native_push_tokens', 'fcm_tokens', 'bots']) {
      expect({ t, secret: secret.includes(t), exported: exported.includes(t) }).toEqual({ t, secret: true, exported: false });
    }
  });

  it('gives every exclusion a reason, and none is left pending', () => {
    for (const e of EXPORT_EXCLUSIONS) expect(e.why.length).toBeGreaterThan(5);
    expect(EXPORT_EXCLUSIONS.filter(e => e.reason === 'OWNER_DECISION_PENDING')).toEqual([]);
  });

  it('exports client error reports, federation records and received notifications only privacy-filtered', () => {
    expect(filtered.sort()).toEqual(['ap_activities', 'ap_announces', 'ap_follows', 'ap_likes', 'ap_messages',
      'client_error_events', 'notifications']);
    // Never through the raw-row path.
    for (const t of filtered) expect({ t, raw: exportSourceTables().includes(t) }).toEqual({ t, raw: false });
    expect(routeSrc).toContain('readFilteredPersonalData(p, present');
  });

  it('points the person to the access request for withheld fields', () => {
    expect(ACCESS_REQUEST_NOTE).toContain('/api/account/data-requests');
    expect(routeSrc).toContain('withheld: ACCESS_REQUEST_NOTE');
    expect(routeSrc).toContain("router.use('/data-requests', personalDataRequestsRouter)");
  });
});
