// server/lib/personalExportPolicy.ts
//
// P10 (2026-12-10): which person-referencing tables the personal-data export (GET /api/account/export) leaves out,
// and why. Erasure has had a schema-wide policy (`LIFECYCLE`, checked against the schema by a test); the export had
// none, so a new table holding a person's own data was silently missing from it (41 of 65 erasure tables had no
// export decision). Every erasure table now needs exactly one decision: exported by the route, or listed here.
// tests/personal-export-coverage.test.ts enforces it.

export type ExportExclusionReason =
  /** Authentication or device secret: never written to a downloadable file. */
  | 'SECRET'
  /** Server-owned content or configuration; the person is only its uploader/creator. */
  | 'COMMUNITY_OWNED'
  /** Moderation or approval record kept for the community's safety. */
  | 'MODERATION_RECORD'
  /** Not exported yet: rows mix the person's data with other people's; needs the owner's decision. */
  | 'OWNER_DECISION_PENDING';

export interface ExportExclusion { table: string; reason: ExportExclusionReason; why: string }

export const EXPORT_EXCLUSIONS: readonly ExportExclusion[] = [
  { table: 'refresh_tokens', reason: 'SECRET', why: 'Session refresh token.' },
  { table: 'oauth_tokens', reason: 'SECRET', why: 'Third-party access token.' },
  { table: 'webauthn_credentials', reason: 'SECRET', why: 'Authenticator credential.' },
  { table: 'user_ap_keys', reason: 'SECRET', why: 'ActivityPub private key.' },
  { table: 'push_subscriptions', reason: 'SECRET', why: 'Push endpoint and keys.' },
  { table: 'native_push_tokens', reason: 'SECRET', why: 'Device push token.' },
  { table: 'fcm_tokens', reason: 'SECRET', why: 'Device push token.' },
  { table: 'bots', reason: 'SECRET', why: 'Row holds the bot token (account-lifecycle export contract).' },

  { table: 'invites', reason: 'COMMUNITY_OWNED', why: 'A server invite code is server access, not personal data.' },
  { table: 'server_emojis', reason: 'COMMUNITY_OWNED', why: 'Server asset.' },
  { table: 'server_gifs', reason: 'COMMUNITY_OWNED', why: 'Server asset.' },
  { table: 'soundboard', reason: 'COMMUNITY_OWNED', why: 'Server asset.' },
  { table: 'sticker_packs', reason: 'COMMUNITY_OWNED', why: 'Server asset.' },
  { table: 'server_templates', reason: 'COMMUNITY_OWNED', why: 'Server configuration.' },
  { table: 'automod_rules', reason: 'COMMUNITY_OWNED', why: 'Server moderation configuration.' },
  { table: 'reaction_roles', reason: 'COMMUNITY_OWNED', why: 'Server configuration.' },
  { table: 'channel_bridges', reason: 'COMMUNITY_OWNED', why: 'Server configuration.' },
  { table: 'webhooks', reason: 'COMMUNITY_OWNED', why: 'Channel integration; holds its secret token.' },
  { table: 'outgoing_webhooks', reason: 'COMMUNITY_OWNED', why: 'Server integration; holds its signing secret.' },
  { table: 'channel_overrides', reason: 'COMMUNITY_OWNED', why: 'Channel permission set by the server.' },
  { table: 'platform_roles', reason: 'COMMUNITY_OWNED', why: 'Installation configuration; the roles a person has are exported from platform_role_grants.' },
  { table: 'bot_marketplace', reason: 'COMMUNITY_OWNED', why: 'Public marketplace listing.' },
  { table: 'lab_switches', reason: 'COMMUNITY_OWNED', why: 'Installation configuration: a Labs switch of the operator.' },
  { table: 'lab_switch_history', reason: 'COMMUNITY_OWNED', why: 'History of the installation Labs switches.' },
  { table: 'channel_whiteboards', reason: 'COMMUNITY_OWNED', why: 'A whiteboard belongs to its channel and its strokes name nobody; the person is only who saved it, and it stays without their name.' },
  { table: 'incidents', reason: 'COMMUNITY_OWNED', why: 'An incident of the installation on the public status page; staff are only who wrote it, and it stays without their name.' },
  { table: 'automation_workflows', reason: 'COMMUNITY_OWNED', why: 'A server workflow; the person is only who made it.' },
  { table: 'automation_versions', reason: 'COMMUNITY_OWNED', why: 'Saved versions of a server workflow.' },
  { table: 'automation_runs', reason: 'COMMUNITY_OWNED', why: 'Run history of a server workflow, kept for its server.' },

  { table: 'audit_logs', reason: 'MODERATION_RECORD', why: 'Server audit trail (retained on erasure).' },
  { table: 'marketplace_versions', reason: 'MODERATION_RECORD', why: 'Who let a version of a package through or stopped it.' },
  { table: 'bot_marketplace_reviews', reason: 'MODERATION_RECORD', why: 'Administrator approval record.' },
];

/**
 * Tables the export route reads outside EXPORT_SOURCES, with their own privacy handling. Client error reports,
 * federation records and received notifications are exported privacy-filtered through explicit field allowlists
 * (lib/personalDataFilters.ts FILTERED_EXPORT_SOURCES, 2026-12-10: owner instruction "Include privacy-filtered
 * versions of client error reports and federation records"; received notifications reviewed under the same policy,
 * which replaces the earlier exclusion of the same day).
 */
export const EXPORT_SPECIAL_TABLES: readonly string[] = ['friendships', 'blocks', 'polls'];

/** Shown in the export's notes: what filtered records withhold, and where to ask for it. */
export const ACCESS_REQUEST_NOTE =
  'Some records are filtered: fields listed in "withheld" (IP address, user agent, page URL and stack of error '
  + 'reports; who caused a notification; the content of messages and activities other people sent you) are not '
  + 'part of this portability export. Ask for them with POST /api/account/data-requests.';

export interface ExportDecisionGaps {
  /** Person-referencing tables with no export decision. */
  undecided: string[];
  /** Tables both exported and excluded. */
  conflicting: string[];
  /** Exclusions for tables the erasure policy does not know (stale entries). */
  stale: string[];
  /** Tables excluded more than once. */
  duplicated: string[];
}

/** Compares the erasure policy's tables with the export's decisions; every list is empty when they agree. */
export function exportDecisionGaps(
  personTables: Iterable<string>,
  exportedTables: Iterable<string>,
  exclusions: readonly ExportExclusion[] = EXPORT_EXCLUSIONS,
): ExportDecisionGaps {
  const person = new Set(personTables);
  const exported = new Set(exportedTables);
  const excluded = new Set<string>();
  const duplicated: string[] = [];
  for (const e of exclusions) {
    if (excluded.has(e.table)) duplicated.push(e.table);
    excluded.add(e.table);
  }
  return {
    undecided: [...person].filter(t => !exported.has(t) && !excluded.has(t)).sort(),
    conflicting: [...excluded].filter(t => exported.has(t)).sort(),
    stale: [...excluded].filter(t => !person.has(t)).sort(),
    duplicated: duplicated.sort(),
  };
}
